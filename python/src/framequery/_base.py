"""Shared client plumbing: configuration, request specs, retry policy, logging."""

from __future__ import annotations

import logging
import os
import random
import sys
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, Mapping, Optional, Union
from urllib.parse import quote

import httpx

from ._constants import (
    BACKOFF_JITTER,
    DEFAULT_BASE_URL,
    DEFAULT_MAX_RETRIES,
    DEFAULT_TIMEOUT,
    ENV_API_KEY,
    ENV_BASE_URL,
    ENV_LOG,
    ENV_WEBHOOK_SECRET,
    INITIAL_BACKOFF,
    MAX_BACKOFF,
    MAX_RETRY_AFTER,
    USER_AGENT,
)
from ._errors import (
    APIConnectionError,
    APIError,
    APITimeoutError,
    AuthenticationError,
    make_api_error,
)

logger = logging.getLogger("framequery")

QueryValue = Union[str, int, float, bool, None]


def _setup_logging() -> None:
    level_name = os.environ.get(ENV_LOG, "").strip().lower()
    levels = {
        "debug": logging.DEBUG,
        "info": logging.INFO,
        "warn": logging.WARNING,
        "warning": logging.WARNING,
        "error": logging.ERROR,
    }
    level = levels.get(level_name)
    if level is None:
        return
    if not any(getattr(h, "_framequery", False) for h in logger.handlers):
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(logging.Formatter("[framequery] %(levelname)s %(message)s"))
        handler._framequery = True  # type: ignore[attr-defined]
        logger.addHandler(handler)
    logger.setLevel(level)


def backoff_delay(attempt: int) -> float:
    """Jittered exponential backoff before retry ``attempt`` (1-based), DESIGN.md 7.1."""
    base: float = min(MAX_BACKOFF, INITIAL_BACKOFF * 2.0 ** (attempt - 1))
    return base * (1.0 - BACKOFF_JITTER * random.random())


def new_idempotency_key() -> str:
    return str(uuid.uuid4())


def path_segment(value: str) -> str:
    return quote(str(value), safe="")


def format_number(value: Union[int, float]) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


@dataclass
class RequestSpec:
    """One API call, independent of sync/async execution."""

    method: str
    path: str
    query: Dict[str, QueryValue] = field(default_factory=dict)
    body: Optional[Dict[str, Any]] = None
    auth: bool = True
    idempotency_key: Optional[str] = None
    text: bool = False

    @property
    def retry_safe(self) -> bool:
        """GET, or a POST that carries an idempotency key (DESIGN.md 7.1)."""
        return self.method == "GET" or self.idempotency_key is not None


class ClientConfig:
    """Options shared by :class:`FrameQuery` and :class:`AsyncFrameQuery`."""

    def __init__(
        self,
        api_key: Optional[str],
        base_url: Optional[str],
        webhook_secret: Optional[str],
        timeout: float,
        max_retries: int,
        default_headers: Optional[Mapping[str, str]],
    ) -> None:
        _setup_logging()
        self.api_key: Optional[str] = api_key or os.environ.get(ENV_API_KEY) or None
        self.base_url: str = (base_url or os.environ.get(ENV_BASE_URL) or DEFAULT_BASE_URL).rstrip(
            "/"
        )
        self.webhook_secret: Optional[str] = (
            webhook_secret or os.environ.get(ENV_WEBHOOK_SECRET) or None
        )
        self.timeout = float(timeout)
        self.max_retries = max(0, int(max_retries))
        self.default_headers: Dict[str, str] = dict(default_headers or {})

    def url(self, path: str) -> str:
        return self.base_url + path

    def headers_for(self, spec: RequestSpec) -> Dict[str, str]:
        headers: Dict[str, str] = {"Accept": "application/json", "User-Agent": USER_AGENT}
        headers.update(self.default_headers)
        if spec.auth:
            if not self.api_key:
                raise AuthenticationError(
                    "No API key provided. Pass api_key=... or set the "
                    f"{ENV_API_KEY} environment variable."
                )
            headers["Authorization"] = f"Bearer {self.api_key}"
        else:
            # Keyless discovery: never send a key, even one set through default_headers.
            for name in list(headers):
                if name.lower() in ("authorization", "x-api-key"):
                    del headers[name]
        if spec.idempotency_key is not None:
            headers["Idempotency-Key"] = spec.idempotency_key
        return headers

    def query_for(self, spec: RequestSpec) -> Dict[str, str]:
        out: Dict[str, str] = {}
        for key, value in spec.query.items():
            if value is None:
                continue
            if isinstance(value, bool):
                out[key] = "true" if value else "false"
            elif isinstance(value, (int, float)):
                out[key] = format_number(value)
            else:
                out[key] = value
        return out

    def body_for(self, spec: RequestSpec) -> Optional[Dict[str, Any]]:
        if spec.body is None:
            return None
        body = dict(spec.body)
        if spec.idempotency_key is not None:
            body["idempotencyKey"] = spec.idempotency_key
        return body

    def retry_delay(self, spec: RequestSpec, error: APIError, attempt: int) -> Optional[float]:
        """Seconds to wait before retrying after ``error`` on attempt ``attempt`` (1-based),
        or ``None`` to raise it now."""
        if attempt > self.max_retries:
            return None
        status = error.status
        if isinstance(error, APIConnectionError):
            retryable = spec.retry_safe
        elif status == 429 or status == 503:
            retryable = True
        elif status == 409 and error.code == "IDEMPOTENCY_IN_PROGRESS":
            retryable = spec.idempotency_key is not None
        elif status in (408, 500, 502, 504):
            retryable = spec.retry_safe
        else:
            retryable = False
        if not retryable:
            return None
        if error.retry_after is not None:
            if error.retry_after > MAX_RETRY_AFTER:
                return None
            return error.retry_after
        return backoff_delay(attempt)

    def error_from_response(self, response: httpx.Response) -> APIError:
        return make_api_error(response.status_code, response.headers, response.text)

    @staticmethod
    def error_from_exception(exc: httpx.TransportError) -> APIConnectionError:
        if isinstance(exc, httpx.TimeoutException):
            return APITimeoutError()
        return APIConnectionError(f"Connection error: {exc}" if str(exc) else "Connection error.")


def envelope(response: httpx.Response) -> tuple[Dict[str, Any], Optional[str]]:
    """``{"data": ..., "requestId": ...}`` -> (data, request_id)."""
    try:
        payload = response.json()
    except ValueError as exc:
        raise APIError(
            f"Expected a JSON response, got: {response.text[:200]!r}",
            status=response.status_code,
            headers=response.headers,
        ) from exc
    if not isinstance(payload, dict):
        raise APIError("Expected a JSON object response.", status=response.status_code)
    request_id = payload.get("requestId")
    if not isinstance(request_id, str):
        request_id = response.headers.get("x-request-id")
    data = payload.get("data")
    return (data if isinstance(data, dict) else {}), request_id


def envelope_list(response: httpx.Response) -> tuple[list[Dict[str, Any]], Dict[str, Any]]:
    payload = response.json()
    if not isinstance(payload, dict):
        raise APIError("Expected a JSON object response.", status=response.status_code)
    data = payload.get("data")
    items = [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []
    return items, payload


def log_request(spec: RequestSpec, attempt: int, status: Optional[int], request_id: Any) -> None:
    if logger.isEnabledFor(logging.DEBUG):
        logger.debug(
            "%s %s -> %s (attempt %d, requestId=%s)",
            spec.method,
            spec.path,
            status if status is not None else "no response",
            attempt,
            request_id,
        )


def log_retry(spec: RequestSpec, error: APIError, attempt: int, delay: float) -> None:
    logger.info(
        "%s %s failed (%s%s); retrying in %.2f s (attempt %d)",
        spec.method,
        spec.path,
        error.status if error.status is not None else "connection error",
        f" {error.code}" if error.code else "",
        delay,
        attempt + 1,
    )


DEFAULTS: Dict[str, Any] = {"timeout": DEFAULT_TIMEOUT, "max_retries": DEFAULT_MAX_RETRIES}
