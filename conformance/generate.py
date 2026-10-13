#!/usr/bin/env python3
"""Generate conformance/webhooks.json with real Standard Webhooks signatures.

Run from anywhere:

    python conformance/generate.py          # rewrite webhooks.json
    python conformance/generate.py --check  # exit 1 if webhooks.json is stale

Everything is deterministic (fixed secrets, ids, timestamps and bodies), so the
output is byte-for-byte reproducible. The secrets are test values generated for
this file only; they protect nothing.

Signature scheme (https://www.standardwebhooks.com, DESIGN.md section 12):
    key       = base64decode(secret without the "whsec_" prefix)
    signed    = f"{webhook-id}.{webhook-timestamp}.{raw body}"
    signature = "v1," + base64(HMAC-SHA256(key, signed))
The webhook-signature header is a space-separated list of such entries.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
OUT = HERE / "webhooks.json"

# Test-only secrets: "whsec_" + base64 of 24 fixed bytes.
SECRET = "whsec_" + base64.b64encode(bytes(range(1, 25))).decode()
OLD_SECRET = "whsec_" + base64.b64encode(bytes(range(101, 125))).decode()
OTHER_SECRET = "whsec_" + base64.b64encode(bytes(range(201, 225))).decode()

NOW = 1760356800  # 2025-10-13T12:00:00Z
MSG_ID = "3f2a8b1c-9d4e-5f60-8a7b-1c2d3e4f5a6b"  # UUIDv5-shaped, like the server's ids
JOB_ID = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10"


def _job(state: str, **extra: Any) -> dict[str, Any]:
    job: dict[str, Any] = {
        "jobId": JOB_ID,
        "state": state,
        "status": {"completed": "VISION_COMPLETED", "failed": "VISION_FAILED", "cancelled": "CANCELLED"}.get(
            state, "PROCESSING"
        ),
        "processingMode": "all",
        "format": {"tier": "standard", "extension": "mp4"},
        "stages": {
            "ingest": {"status": "completed"},
            "vision": {"status": "failed" if state == "failed" else "completed"},
            "transcript": {"status": "completed"},
        },
        "metadata": {"assetId": "A003_C008"},
        "links": {"self": f"https://api.framequery.com/v1/api/jobs/{JOB_ID}"},
        "statusHistory": [],
    }
    job.update(extra)
    return job


def _body(event_type: str, state: str, **extra: Any) -> str:
    payload = {
        "type": event_type,
        "timestamp": "2025-10-13T12:00:00Z",
        "data": _job(state, **extra),
        "links": {"self": f"https://api.framequery.com/v1/api/jobs/{JOB_ID}"},
    }
    # Compact separators, exactly like Go's json.Marshal: the signature covers these bytes.
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False)


def sign(secret: str, msg_id: str, timestamp: int | str, body: str) -> str:
    key = base64.b64decode(secret.removeprefix("whsec_"))
    signed = f"{msg_id}.{timestamp}.".encode() + body.encode("utf-8")
    digest = hmac.new(key, signed, hashlib.sha256).digest()
    return "v1," + base64.b64encode(digest).decode()


def _headers(msg_id: str, ts: int | str, signature: str) -> dict[str, str]:
    return {"webhook-id": msg_id, "webhook-timestamp": str(ts), "webhook-signature": signature}


def build() -> dict[str, Any]:
    completed = _body("job.completed", "completed", billing={"tier": "standard", "currency": "USD", "billableSeconds": 1848, "estimatedCents": 77, "chargedCents": 77})
    failed = _body("job.failed", "failed", error={"code": "VISION_FAILED", "message": "Scene analysis failed.", "stage": "vision"})
    cancelled = _body("job.cancelled", "cancelled")
    test_event = _body("webhook.test", "completed")
    unicode_body = _body("job.completed", "completed", originalFilename="Präsentation – Café ☕.mp4")
    future_type = _body("job.archived", "completed")

    good = sign(SECRET, MSG_ID, NOW, completed)
    cases: list[dict[str, Any]] = []

    def case(name: str, body: str, headers: dict[str, str], *, now: int = NOW, secret: str = SECRET,
             valid: bool, reason: str | None = None, event_type: str | None = None, **extra: Any) -> None:
        entry: dict[str, Any] = {"name": name, "secret": secret, "now": now, "headers": headers, "payload": body}
        entry.update(extra)
        expected: dict[str, Any] = {"valid": valid}
        if valid:
            expected["event_type"] = event_type
            expected["event_id"] = headers.get("webhook-id") or headers.get("Webhook-Id")
            expected["job_id"] = JOB_ID
        else:
            expected["reason"] = reason
        entry["expected"] = expected
        cases.append(entry)

    case("valid_job_completed", completed, _headers(MSG_ID, NOW, good), valid=True, event_type="job.completed")
    case("valid_job_failed", failed, _headers(MSG_ID, NOW, sign(SECRET, MSG_ID, NOW, failed)),
         valid=True, event_type="job.failed")
    case("valid_job_cancelled", cancelled, _headers(MSG_ID, NOW, sign(SECRET, MSG_ID, NOW, cancelled)),
         valid=True, event_type="job.cancelled")
    case("valid_webhook_test", test_event, _headers(MSG_ID, NOW, sign(SECRET, MSG_ID, NOW, test_event)),
         valid=True, event_type="webhook.test")
    case("rotation_new_secret_second_signature", completed,
         _headers(MSG_ID, NOW, sign(OLD_SECRET, MSG_ID, NOW, completed) + " " + good),
         valid=True, event_type="job.completed",
         note="Rotation window: the server signs with the previous secret and the current one; the receiver holds the current secret.")
    case("rotation_receiver_still_on_old_secret", completed,
         _headers(MSG_ID, NOW, good + " " + sign(OLD_SECRET, MSG_ID, NOW, completed)),
         secret=OLD_SECRET, valid=True, event_type="job.completed",
         note="A receiver that has not updated yet verifies with the previous secret during the 24 h overlap.")
    case("non_v1_entries_are_ignored", completed,
         _headers(MSG_ID, NOW, "v1a,bm90LWEtcmVhbC1zaWduYXR1cmU= v2,AAAA " + good),
         valid=True, event_type="job.completed")
    case("garbage_entry_before_valid_signature", completed,
         _headers(MSG_ID, NOW, "v1,not-base64!!! " + good), valid=True, event_type="job.completed")
    case("secret_without_whsec_prefix", completed, _headers(MSG_ID, NOW, good),
         secret=SECRET.removeprefix("whsec_"), valid=True, event_type="job.completed")
    case("header_names_are_case_insensitive", completed,
         {"Webhook-Id": MSG_ID, "Webhook-Timestamp": str(NOW), "Webhook-Signature": good},
         valid=True, event_type="job.completed")
    case("timestamp_exactly_at_tolerance_old", completed,
         _headers(MSG_ID, NOW - 300, sign(SECRET, MSG_ID, NOW - 300, completed)),
         valid=True, event_type="job.completed")
    case("timestamp_exactly_at_tolerance_new", completed,
         _headers(MSG_ID, NOW + 300, sign(SECRET, MSG_ID, NOW + 300, completed)),
         valid=True, event_type="job.completed")
    case("unicode_body_signed_over_utf8_bytes", unicode_body,
         _headers(MSG_ID, NOW, sign(SECRET, MSG_ID, NOW, unicode_body)),
         valid=True, event_type="job.completed")
    case("unknown_event_type_is_kept", future_type,
         _headers(MSG_ID, NOW, sign(SECRET, MSG_ID, NOW, future_type)),
         valid=True, event_type="job.archived")

    case("timestamp_too_old", completed,
         _headers(MSG_ID, NOW - 301, sign(SECRET, MSG_ID, NOW - 301, completed)),
         valid=False, reason="timestamp_too_old")
    case("timestamp_too_new", completed,
         _headers(MSG_ID, NOW + 301, sign(SECRET, MSG_ID, NOW + 301, completed)),
         valid=False, reason="timestamp_too_new")
    case("replayed_old_delivery", completed,
         _headers(MSG_ID, NOW - 86400, sign(SECRET, MSG_ID, NOW - 86400, completed)),
         valid=False, reason="timestamp_too_old")
    case("tampered_body", completed.replace('"chargedCents":77', '"chargedCents":1'),
         _headers(MSG_ID, NOW, good), valid=False, reason="invalid_signature")
    case("reformatted_json_body", json.dumps(json.loads(completed), indent=2),
         _headers(MSG_ID, NOW, good), valid=False, reason="invalid_signature",
         note="Verify the raw bytes you received; re-serialised JSON never matches.")
    case("wrong_secret", completed, _headers(MSG_ID, NOW, good), secret=OTHER_SECRET,
         valid=False, reason="invalid_signature")
    case("signature_for_other_message_id", completed,
         _headers("another-message-id", NOW, good), valid=False, reason="invalid_signature")
    case("signature_for_other_timestamp", completed,
         _headers(MSG_ID, NOW - 1, good), valid=False, reason="invalid_signature")
    case("only_non_v1_entries", completed,
         _headers(MSG_ID, NOW, "v1a," + good.split(",", 1)[1]), valid=False, reason="invalid_signature")
    case("empty_signature_header", completed, _headers(MSG_ID, NOW, ""), valid=False, reason="invalid_signature")
    case("missing_webhook_id", completed,
         {"webhook-timestamp": str(NOW), "webhook-signature": good}, valid=False, reason="missing_header")
    case("missing_webhook_timestamp", completed,
         {"webhook-id": MSG_ID, "webhook-signature": good}, valid=False, reason="missing_header")
    case("missing_webhook_signature", completed,
         {"webhook-id": MSG_ID, "webhook-timestamp": str(NOW)}, valid=False, reason="missing_header")
    case("non_numeric_timestamp", completed,
         _headers(MSG_ID, "yesterday", sign(SECRET, MSG_ID, "yesterday", completed)),
         valid=False, reason="invalid_timestamp")
    case("invalid_secret_not_base64", completed, _headers(MSG_ID, NOW, good), secret="whsec_%%%not-base64%%%",
         valid=False, reason="invalid_secret")

    return {
        "description": (
            "Standard Webhooks verification (DESIGN.md section 12). Generated by conformance/generate.py - do not "
            "edit by hand. For each case call verify/unwrap(payload, headers, secret) with the clock fixed at 'now' "
            "(Unix seconds) and the default 300 s tolerance. 'payload' is the raw body (UTF-8). Valid cases must "
            "unwrap to an event with type 'event_type', id 'event_id' (the webhook-id header) and data.job_id "
            "'job_id'. Invalid cases must raise WebhookVerificationError with the given 'reason': missing_header | "
            "invalid_timestamp | timestamp_too_old | timestamp_too_new | invalid_secret | invalid_signature."
        ),
        "version": 1,
        "tolerance_seconds": 300,
        "cases": cases,
    }


def render() -> str:
    return json.dumps(build(), indent=2, ensure_ascii=False) + "\n"


def main(argv: list[str]) -> int:
    text = render()
    if "--check" in argv:
        current = OUT.read_text(encoding="utf-8") if OUT.exists() else ""
        if current != text:
            print(f"{OUT.name} is stale; run: python conformance/generate.py", file=sys.stderr)
            return 1
        print(f"{OUT.name} is up to date")
        return 0
    OUT.write_text(text, encoding="utf-8", newline="\n")
    print(f"wrote {OUT} ({len(build()['cases'])} cases)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
