"""Standard Webhooks verification (DESIGN.md section 12). Needs no API key.

::

    from framequery import webhooks

    event = webhooks.unwrap(request.body, request.headers, secret="whsec_...")
    if event.type == "job.completed":
        ...

Verify the **raw** request body: re-serialised JSON never matches the signature.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import time
from typing import Any, Iterable, Optional, Protocol, Tuple, Union

from ._constants import ENV_WEBHOOK_SECRET
from ._errors import WebhookVerificationError
from ._models import WebhookEvent

__all__ = [
    "DEFAULT_TOLERANCE",
    "HeadersLike",
    "Payload",
    "WebhookVerificationError",
    "unwrap",
    "verify",
]

DEFAULT_TOLERANCE = 300

Payload = Union[str, bytes, bytearray, memoryview]


class SupportsItems(Protocol):
    """Anything with ``.items()``: dict, Mapping, ``http.server`` / Starlette / Django headers."""

    def items(self) -> Iterable[Tuple[Any, Any]]: ...


HeadersLike = Union[SupportsItems, Iterable[Tuple[str, Any]]]

_now = time.time  # patched by tests
_DIGITS = re.compile(r"[0-9]+")


def _header_map(headers: HeadersLike) -> dict[str, str]:
    """Lower-cased header names from a dict, Mapping, framework header object or pairs."""
    items: Iterable[Tuple[Any, Any]] = headers.items() if hasattr(headers, "items") else headers
    out: dict[str, str] = {}
    for key, value in items:
        if isinstance(value, (list, tuple)):
            value = value[0] if value else None
        if isinstance(value, bytes):
            value = value.decode("latin-1")
        if isinstance(key, bytes):
            key = key.decode("latin-1")
        if isinstance(key, str) and isinstance(value, str):
            out.setdefault(key.lower(), value)
    return out


def _payload_bytes(payload: Payload) -> bytes:
    if isinstance(payload, str):
        return payload.encode("utf-8")
    return bytes(payload)


def _secret_key(secret: Optional[str]) -> bytes:
    if secret is None:
        secret = os.environ.get(ENV_WEBHOOK_SECRET)
    if not secret:
        raise WebhookVerificationError(
            "No webhook secret. Pass secret=... or set the "
            f"{ENV_WEBHOOK_SECRET} environment variable.",
            reason="invalid_secret",
        )
    raw = secret[len("whsec_") :] if secret.startswith("whsec_") else secret
    try:
        key = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError):
        raise WebhookVerificationError(
            "The webhook secret is not valid base64.", reason="invalid_secret"
        ) from None
    if not key:
        raise WebhookVerificationError("The webhook secret is empty.", reason="invalid_secret")
    return key


def verify(
    payload: Payload,
    headers: HeadersLike,
    secret: Optional[str] = None,
    *,
    tolerance: float = DEFAULT_TOLERANCE,
) -> None:
    """Verify a webhook delivery; raise :class:`WebhookVerificationError` if it is not genuine.

    ``payload`` is the raw body (``bytes`` or ``str``); ``headers`` any mapping of header names
    (case-insensitive). ``secret`` defaults to ``FRAMEQUERY_WEBHOOK_SECRET``.
    """
    h = _header_map(headers)
    msg_id = h.get("webhook-id")
    timestamp = h.get("webhook-timestamp")
    signature = h.get("webhook-signature")
    if msg_id is None or timestamp is None or signature is None:
        missing = [
            name
            for name, value in (
                ("webhook-id", msg_id),
                ("webhook-timestamp", timestamp),
                ("webhook-signature", signature),
            )
            if value is None
        ]
        raise WebhookVerificationError(
            f"Missing webhook header(s): {', '.join(missing)}", reason="missing_header"
        )

    ts_text = timestamp.strip()
    if not _DIGITS.fullmatch(ts_text):
        raise WebhookVerificationError(
            "webhook-timestamp is not an integer Unix time.", reason="invalid_timestamp"
        )
    ts = int(ts_text)
    now = int(_now())
    if now - ts > tolerance:
        raise WebhookVerificationError(
            "The webhook timestamp is too old (possible replay).", reason="timestamp_too_old"
        )
    if ts - now > tolerance:
        raise WebhookVerificationError(
            "The webhook timestamp is in the future.", reason="timestamp_too_new"
        )

    key = _secret_key(secret)
    signed = f"{msg_id}.{ts_text}.".encode() + _payload_bytes(payload)
    expected = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest())

    matched = False
    for entry in signature.split(" "):
        version, sep, value = entry.partition(",")
        if not sep or version != "v1":
            continue
        if hmac.compare_digest(expected, value.encode("utf-8", "replace")):
            matched = True
    if not matched:
        raise WebhookVerificationError(
            "No webhook signature matches the payload.", reason="invalid_signature"
        )


def unwrap(
    payload: Payload,
    headers: HeadersLike,
    secret: Optional[str] = None,
    *,
    tolerance: float = DEFAULT_TOLERANCE,
) -> WebhookEvent:
    """Verify, then parse the body into a :class:`WebhookEvent` (``event.id`` is
    ``webhook-id``: stable across retries of one event, so dedupe on it)."""
    verify(payload, headers, secret, tolerance=tolerance)
    try:
        body = json.loads(_payload_bytes(payload).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise WebhookVerificationError(
            "The webhook body is not valid JSON.", reason="invalid_payload"
        ) from None
    if not isinstance(body, dict):
        raise WebhookVerificationError(
            "The webhook body is not a JSON object.", reason="invalid_payload"
        )
    return WebhookEvent.from_dict(body, _header_map(headers)["webhook-id"])
