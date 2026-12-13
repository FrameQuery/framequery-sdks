"""Exception hierarchy (DESIGN.md section 6)."""

from __future__ import annotations

import email.utils
import json
import time
from typing import TYPE_CHECKING, Any, Mapping

from ._constants import ERROR_DOCS_URL

if TYPE_CHECKING:
    from ._models import Job

__all__ = [
    "APIConnectionError",
    "APIError",
    "APITimeoutError",
    "AuthenticationError",
    "ConflictError",
    "FrameQueryError",
    "InsufficientCreditsError",
    "InternalServerError",
    "InvalidRequestError",
    "JobCancelledError",
    "JobFailedError",
    "NotFoundError",
    "PermissionDeniedError",
    "RateLimitError",
    "ResultsNotReadyError",
    "ResultsUnavailableError",
    "UploadError",
    "WaitTimeoutError",
    "WebhookVerificationError",
]


class FrameQueryError(Exception):
    """Base class of every exception the SDK raises."""

    message: str

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message

    def __str__(self) -> str:
        return self.message


class APIError(FrameQueryError):
    """A failed API call. Also the fallback for unknown codes and statuses."""

    status: int | None
    code: str | None
    doc_url: str | None
    param: str | None
    request_id: str | None
    retry_after: float | None
    body: dict[str, Any] | None
    headers: dict[str, str]

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str | None = None,
        doc_url: str | None = None,
        param: str | None = None,
        request_id: str | None = None,
        retry_after: float | None = None,
        body: dict[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.doc_url = doc_url
        self.param = param
        self.request_id = request_id
        self.retry_after = retry_after
        self.body = body
        self.headers = dict(headers or {})

    def __repr__(self) -> str:
        return (
            f"{type(self).__name__}(message={self.message!r}, status={self.status!r}, "
            f"code={self.code!r}, request_id={self.request_id!r})"
        )


class InvalidRequestError(APIError):
    """400 / 413 / 415 / 422: fix the request (``param`` names the field)."""


class AuthenticationError(APIError):
    """401, or no API key configured (raised locally before any network I/O)."""


class InsufficientCreditsError(APIError):
    """402: buy API credits or use a pay-as-you-go plan."""


class PermissionDeniedError(APIError):
    """403: account suspended (or a scope the key lacks)."""


class NotFoundError(APIError):
    """404 ``NOT_FOUND``: no such job (or track) for this key."""


class ResultsUnavailableError(APIError):
    """404 ``RESULTS_UNAVAILABLE``: the stage's output will never exist. Stop polling."""

    reason: str | None
    state: str | None
    stage: str | None
    stage_status: str | None
    error_code: str | None
    track_index: int | None

    def __init__(self, message: str, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        body = self.body or {}
        self.reason = _opt_str(body.get("reason"))
        self.state = _opt_str(body.get("state"))
        self.stage = _opt_str(body.get("stage"))
        self.stage_status = _opt_str(body.get("stageStatus"))
        self.error_code = _opt_str(body.get("errorCode"))
        track = body.get("trackIndex")
        self.track_index = track if isinstance(track, int) and not isinstance(track, bool) else None


class ConflictError(APIError):
    """409: ``JOB_NOT_CANCELLABLE`` or ``IDEMPOTENCY_IN_PROGRESS``."""


class ResultsNotReadyError(APIError):
    """409 ``RESULTS_NOT_READY``: the stage may still complete. Retry after ``retry_after``."""

    state: str | None
    stage: str | None
    stage_status: str | None

    def __init__(self, message: str, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        body = self.body or {}
        self.state = _opt_str(body.get("state"))
        self.stage = _opt_str(body.get("stage"))
        self.stage_status = _opt_str(body.get("stageStatus"))


class RateLimitError(APIError):
    """429: ``RATE_LIMITED``, ``TOO_MANY_ACTIVE_JOBS`` or ``THROTTLED`` (see ``retry_after``)."""


class InternalServerError(APIError):
    """5xx."""


class APIConnectionError(APIError):
    """No HTTP response: DNS, TCP, TLS or a reset connection."""

    def __init__(self, message: str = "Connection error.", **kwargs: Any) -> None:
        super().__init__(message, **kwargs)


class APITimeoutError(APIConnectionError):
    """The request timed out."""

    def __init__(self, message: str = "Request timed out.", **kwargs: Any) -> None:
        super().__init__(message, **kwargs)


class JobFailedError(FrameQueryError):
    """``process()``: the job ended ``failed`` or ``expired``.

    Completed stages stay readable: ``fq.jobs.transcript(err.job.job_id)`` still works.
    """

    job: Job
    code: str | None
    stage: str | None

    def __init__(self, job: Job) -> None:
        err = job.error
        self.job = job
        self.code = err.code if err is not None else ("EXPIRED" if job.state == "expired" else None)
        self.stage = err.stage if err is not None else None
        detail = f": {err.message}" if err is not None and err.message else ""
        code = f" ({self.code})" if self.code else ""
        super().__init__(f"Job {job.job_id} {job.state}{code}{detail}")


class JobCancelledError(FrameQueryError):
    """``process()``: the job was cancelled."""

    job: Job

    def __init__(self, job: Job) -> None:
        self.job = job
        super().__init__(f"Job {job.job_id} was cancelled")


class WaitTimeoutError(FrameQueryError, TimeoutError):
    """``jobs.wait()`` / ``process()`` reached its deadline. ``job`` is the last Job seen."""

    job: Job

    def __init__(self, job: Job, timeout: float | None = None) -> None:
        self.job = job
        after = f" after {timeout:g} s" if timeout is not None else ""
        super().__init__(f"Job {job.job_id} still {job.state or 'unknown'}{after}")


class UploadError(FrameQueryError):
    """The direct upload to Google Cloud Storage failed."""

    status: int | None
    offset: int

    def __init__(self, message: str, *, status: int | None = None, offset: int = 0) -> None:
        super().__init__(message)
        self.status = status
        self.offset = offset


class WebhookVerificationError(FrameQueryError):
    """A webhook failed verification.

    ``reason`` is one of ``missing_header``, ``invalid_timestamp``, ``timestamp_too_old``,
    ``timestamp_too_new``, ``invalid_secret``, ``invalid_signature``, ``invalid_payload``.
    """

    reason: str

    def __init__(self, message: str, *, reason: str) -> None:
        super().__init__(message)
        self.reason = reason


# --------------------------------------------------------------------------------------
# Response -> error mapping (DESIGN.md section 6.3)

_CODE_CLASSES: dict[str, type[APIError]] = {
    "INVALID_REQUEST": InvalidRequestError,
    "INVALID_URL": InvalidRequestError,
    "URL_NOT_ALLOWED": InvalidRequestError,
    "INVALID_CALLBACK_URL": InvalidRequestError,
    "FILE_TOO_LARGE": InvalidRequestError,
    "UNSUPPORTED_FORMAT": InvalidRequestError,
    "IDEMPOTENCY_BODY_MISMATCH": InvalidRequestError,
    "UNAUTHORIZED": AuthenticationError,
    "INSUFFICIENT_CREDITS": InsufficientCreditsError,
    "INSUFFICIENT_SCOPE": PermissionDeniedError,
    "ACCOUNT_SUSPENDED": PermissionDeniedError,
    "NOT_FOUND": NotFoundError,
    "RESULTS_UNAVAILABLE": ResultsUnavailableError,
    "JOB_NOT_CANCELLABLE": ConflictError,
    "IDEMPOTENCY_IN_PROGRESS": ConflictError,
    "RESULTS_NOT_READY": ResultsNotReadyError,
    "RATE_LIMITED": RateLimitError,
    "TOO_MANY_ACTIVE_JOBS": RateLimitError,
    "THROTTLED": RateLimitError,
    "INTERNAL_ERROR": InternalServerError,
    "SERVICE_UNAVAILABLE": InternalServerError,
}

_STATUS_CLASSES: dict[int, type[APIError]] = {
    400: InvalidRequestError,
    401: AuthenticationError,
    402: InsufficientCreditsError,
    403: PermissionDeniedError,
    404: NotFoundError,
    409: ConflictError,
    413: InvalidRequestError,
    415: InvalidRequestError,
    422: InvalidRequestError,
    429: RateLimitError,
}


def error_class_for(status: int, code: str | None) -> type[APIError]:
    """The code decides first; the status decides when the code is missing or unknown."""
    if code is not None and code in _CODE_CLASSES:
        return _CODE_CLASSES[code]
    if status in _STATUS_CLASSES:
        return _STATUS_CLASSES[status]
    if status >= 500:
        return InternalServerError
    return APIError


def parse_retry_after(value: str | None, *, now: float | None = None) -> float | None:
    """``Retry-After`` as seconds: delta-seconds (fractions allowed) or an HTTP date."""
    if value is None:
        return None
    value = value.strip()
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            when = email.utils.parsedate_to_datetime(value)
        except (TypeError, ValueError, IndexError):
            return None
        if when is None:
            return None
        current = time.time() if now is None else now
        return max(0.0, when.timestamp() - current)
    if seconds != seconds or seconds < 0:  # NaN or negative
        return None
    return seconds


def make_api_error(status: int, headers: Mapping[str, str], text: str) -> APIError:
    """Build the typed error for a non-2xx response. ``headers`` must be case-insensitive."""
    body: dict[str, Any] | None = None
    if text.strip():
        try:
            decoded = json.loads(text)
        except ValueError:
            decoded = None
        if isinstance(decoded, dict):
            body = decoded

    if body is not None:
        message = _opt_str(body.get("error")) or f"HTTP {status}"
        code = _opt_str(body.get("code"))
        doc_url = _opt_str(body.get("docUrl"))
        param = _opt_str(body.get("param"))
        request_id = _opt_str(body.get("requestId"))
    else:
        snippet = text.strip()[:200]
        message = f"HTTP {status}: {snippet}" if snippet else f"HTTP {status}"
        code = doc_url = param = request_id = None

    if doc_url is None and code:
        doc_url = ERROR_DOCS_URL + code
    if request_id is None:
        request_id = headers.get("x-request-id") or None

    cls = error_class_for(status, code)
    return cls(
        message,
        status=status,
        code=code,
        doc_url=doc_url,
        param=param,
        request_id=request_id,
        retry_after=parse_retry_after(headers.get("retry-after")),
        body=body,
        headers=dict(headers.items()),
    )


def _opt_str(value: Any) -> str | None:
    return value if isinstance(value, str) else None
