"""Runs every case of every ``conformance/*.json`` file against the sync and async clients."""

from __future__ import annotations

import asyncio
import copy
import uuid
from typing import Any, Dict, List, Optional

import httpx
import pytest

import framequery
from framequery import AsyncFrameQuery, FrameQuery, Scene, Transcript
from framequery import _constants as constants
from framequery import webhooks as webhooks_module
from framequery._models import KNOWN_STATES, TERMINAL_STATES, Job
from framequery._uploads import (
    open_async_source,
    open_source,
    plan_upload,
    run_plan_async,
    run_plan_sync,
)

from .conftest import FakeClock, Script, assert_matches, install_clock, load

COVERED = {
    "errors.json",
    "job_states.json",
    "pagination.json",
    "polling.json",
    "pricing_estimate.json",
    "requests.json",
    "retry.json",
    "transcript_parsing.json",
    "uploads.json",
    "webhooks.json",
}

MODES = ["sync", "async"]


def test_every_conformance_file_is_covered() -> None:
    from .conftest import CONFORMANCE_DIR

    present = {p.name for p in CONFORMANCE_DIR.glob("*.json")}
    assert present == COVERED, f"uncovered fixture files: {sorted(present - COVERED)}"
    for name in COVERED:
        data = load(name)
        assert data.get("version") == 1, name


def _ids(cases: List[Dict[str, Any]]) -> List[str]:
    return [c["name"] for c in cases]


def make_client(mode: str, script: Script, **options: Any) -> Any:
    if mode == "sync":
        return FrameQuery(http_client=script.sync_client(), **options)
    return AsyncFrameQuery(http_client=script.async_client(), **options)


def call(client: Any, operation: str, args: Dict[str, Any]) -> Any:
    """Run ``operation`` ("jobs.get", ...) with snake_case ``args``; awaits for async clients."""
    resource, method = operation.split(".")
    fn = getattr(getattr(client, resource), method)
    if isinstance(client, AsyncFrameQuery):

        async def go() -> Any:
            return await fn(**args)

        return asyncio.run(go())
    return fn(**args)


def call_catching(client: Any, operation: str, args: Dict[str, Any]) -> Any:
    try:
        return call(client, operation, args)
    except framequery.FrameQueryError as exc:
        return exc


# ---------------------------------------------------------------------------------------
# errors.json

ERRORS = load("errors.json")
CLASSES: Dict[str, type] = {name: getattr(framequery, name) for name in ERRORS["class_tree"]}


def test_error_class_tree() -> None:
    for name, parent in ERRORS["class_tree"].items():
        cls = CLASSES[name]
        if parent is None:
            assert issubclass(cls, Exception)
        else:
            assert cls.__bases__[0] is CLASSES[parent], f"{name} must derive from {parent}"
    assert issubclass(framequery.WaitTimeoutError, TimeoutError)


def assert_api_error(err: Any, expected: Dict[str, Any]) -> None:
    assert type(err) is CLASSES[expected["class"]], f"{type(err).__name__} != {expected['class']}"
    for field in ("status", "code", "message", "doc_url", "param", "request_id", "retry_after"):
        if field in expected:
            assert_matches(getattr(err, field), expected[field], f"error.{field}")
    assert str(err) == err.message
    for name in expected.get("ancestors", []):
        assert isinstance(err, CLASSES[name])
    for key, value in (expected.get("extra") or {}).items():
        assert_matches(getattr(err, key), value, f"error.{key}")
    for key, value in (expected.get("body_has") or {}).items():
        assert err.body is not None and err.body.get(key) == value


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", ERRORS["cases"], ids=_ids(ERRORS["cases"]))
def test_errors(case: Dict[str, Any], mode: str) -> None:
    script = Script([{"status": case["status"], "headers": case["headers"], "body": case["body"]}])
    client = make_client(mode, script, api_key="fq_test", max_retries=0)
    err = call_catching(client, "jobs.get", {"job_id": "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10"})
    assert isinstance(err, framequery.APIError)
    assert_api_error(err, case["expected"])
    assert len(script.requests) == 1


# ---------------------------------------------------------------------------------------
# job_states.json

JOB_STATES = load("job_states.json")


def test_known_and_terminal_states() -> None:
    assert set(JOB_STATES["known_states"]) == KNOWN_STATES
    assert set(JOB_STATES["terminal_states"]) == TERMINAL_STATES


@pytest.mark.parametrize("case", JOB_STATES["cases"], ids=_ids(JOB_STATES["cases"]))
def test_job_states(case: Dict[str, Any]) -> None:
    job = Job.from_dict(copy.deepcopy(case["job"]))
    e = case["expected"]
    assert job.job_id == e["job_id"]
    assert job.state == e["state"]
    assert (job.state in KNOWN_STATES) == e["known_state"]
    assert job.is_terminal == e["is_terminal"]
    assert job.is_complete == e["is_complete"]
    assert job.status == e["status"]
    assert job.processing_mode == e["processing_mode"]
    assert {
        "ingest": job.stages.ingest.status,
        "vision": job.stages.vision.status,
        "transcript": job.stages.transcript.status,
    } == e["stages"]
    assert (job.error.code if job.error else None) == e["error_code"]
    assert (job.error.stage if job.error else None) == e["error_stage"]
    assert job.metadata == e["metadata"]
    assert sorted(job.links) == e["link_keys"]
    if e["billing"] is None:
        assert job.billing is None
    else:
        assert_matches(job.billing, e["billing"], "billing")
    if "duration_seconds" in e:
        assert job.duration_seconds == e["duration_seconds"]
    if "estimated_completion_time_seconds" in e:
        assert job.estimated_completion_time_seconds == e["estimated_completion_time_seconds"]
    for key in e.get("raw_has_keys", []):
        assert key in job.to_dict()
    assert job.to_dict() == case["job"]


# ---------------------------------------------------------------------------------------
# pagination.json

PAGINATION = load("pagination.json")


def _query(request: httpx.Request) -> Dict[str, str]:
    return dict(request.url.params.items())


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", PAGINATION["cases"], ids=_ids(PAGINATION["cases"]))
def test_pagination_auto_paging(case: Dict[str, Any], mode: str) -> None:
    pages = case["pages"]
    script = Script([{"status": 200, "headers": p["headers"], "body": p["body"]} for p in pages])
    client = make_client(mode, script, api_key="fq_test")
    if mode == "sync":
        ids = [job.job_id for job in client.jobs.list(**case["params"])]
    else:

        async def walk() -> List[str]:
            return [job.job_id async for job in client.jobs.list(**case["params"])]

        ids = asyncio.run(walk())
    assert ids == case["expected_job_ids"]
    assert len(script.requests) == case["expected_requests"]
    for request, page in zip(script.requests, pages):
        assert request.method == "GET"
        assert request.url.path.endswith("/jobs")
        assert _query(request) == page["expected_query"]


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", PAGINATION["cases"], ids=_ids(PAGINATION["cases"]))
def test_pagination_first_page(case: Dict[str, Any], mode: str) -> None:
    pages = case["pages"]
    script = Script([{"status": 200, "headers": p["headers"], "body": p["body"]} for p in pages])
    client = make_client(mode, script, api_key="fq_test")
    page = call(client, "jobs.list", case["params"])
    e = case["expected_first_page"]
    assert [j.job_id for j in page.data] == e["job_ids"]
    assert page.has_more == e["has_more"]
    assert page.next_cursor == e["next_cursor"]
    assert page.request_id == e["request_id"]
    assert len(script.requests) == 1
    # Manual paging walks the same pages as the iterator.
    if mode == "sync":
        walked = [j.job_id for pg in page.iter_pages() for j in pg.data]
        assert walked == case["expected_job_ids"]


# ---------------------------------------------------------------------------------------
# polling.json

POLLING = load("polling.json")


def _poll_response(entry: Dict[str, Any]) -> Dict[str, Any]:
    if isinstance(entry.get("status"), int):
        return entry
    return {"status": 200, "headers": {}, "body": {"data": entry, "requestId": "req_poll"}}


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", POLLING["cases"], ids=_ids(POLLING["cases"]))
def test_polling(case: Dict[str, Any], mode: str) -> None:
    script = Script([_poll_response(p) for p in case["polls"]])
    client = make_client(mode, script, api_key="fq_test")
    clock = FakeClock()
    install_clock(client, clock, mode == "async")
    progress: List[Job] = []
    options = dict(case["options"])
    if mode == "async":

        async def on_progress(job: Job) -> None:  # async callbacks are awaited
            progress.append(job)
    else:
        on_progress = progress.append  # type: ignore[assignment]
    result = call_catching(
        client, "jobs.wait", {"job_id": POLLING["job_id"], "on_progress": on_progress, **options}
    )
    e = case["expected"]
    assert len(script.requests) == e["polls"]
    for request in script.requests:
        assert request.method == "GET"
        assert request.url.path.endswith(f"/jobs/{POLLING['job_id']}")
        assert _query(request) == {"include": "none"}
    assert clock.sleeps == pytest.approx(e["sleeps"], abs=1e-9)
    assert len(progress) == e["progress_calls"]
    if e["result"] == "returned":
        assert isinstance(result, Job)
        assert result.state == e["final_state"]
    else:
        assert type(result).__name__ == e["result"]["error_class"]
        if "last_state" in e["result"]:
            assert result.job.state == e["result"]["last_state"]


# ---------------------------------------------------------------------------------------
# pricing_estimate.json

PRICING = load("pricing_estimate.json")


@pytest.mark.parametrize("mode", MODES)
def test_pricing_get_is_keyless(mode: str) -> None:
    fixture = PRICING["pricing"]
    script = Script([{"status": 200, "headers": {}, "body": fixture["response"]}])
    client = make_client(mode, script)  # no API key at all
    pricing = call(client, "pricing.get", {})
    assert "authorization" not in script.requests[0].headers
    assert fixture["auth"] is False
    assert script.requests[0].url.path.endswith("/pricing")
    assert_matches(pricing, fixture["expected"])


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", PRICING["estimates"], ids=_ids(PRICING["estimates"]))
def test_pricing_estimate(case: Dict[str, Any], mode: str) -> None:
    script = Script([{"status": 200, "headers": {}, "body": case["response"]}])
    client = make_client(mode, script, api_key="fq_should_not_be_sent")
    estimate = call(client, "pricing.estimate", case["args"])
    request = script.requests[0]
    assert request.url.path.endswith("/pricing/estimate")
    assert _query(request) == case["expected_query"]
    assert "authorization" not in request.headers
    assert_matches(estimate, case["expected"])


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", PRICING["errors"], ids=_ids(PRICING["errors"]))
def test_pricing_estimate_errors(case: Dict[str, Any], mode: str) -> None:
    script = Script([{"status": case["status"], "headers": {}, "body": case["response"]}])
    client = make_client(mode, script)
    err = call_catching(client, "pricing.estimate", case["args"])
    assert _query(script.requests[0]) == case["expected_query"]
    assert type(err).__name__ == case["expected"]["error_class"]
    assert err.param == case["expected"]["param"]


# ---------------------------------------------------------------------------------------
# requests.json

REQUESTS = load("requests.json")


def _is_uuid4(value: Any) -> bool:
    try:
        return isinstance(value, str) and uuid.UUID(value).version == 4
    except ValueError:
        return False


def assert_request(
    request: httpx.Request, raw_body: bytes, spec: Dict[str, Any], base_path: str, key: str
) -> None:
    import json

    assert request.method == spec["method"]
    assert request.url.path == base_path + spec["path"]
    assert _query(request) == spec["query"]
    body = json.loads(raw_body) if raw_body else None
    idem_header = request.headers.get("idempotency-key")
    body_key = body.pop("idempotencyKey", None) if isinstance(body, dict) else None
    assert body == spec["body"]
    if spec["auth"]:
        assert request.headers.get("authorization") == f"Bearer {key}"
    else:
        assert "authorization" not in request.headers
    if spec["idempotency"] == "auto":
        assert _is_uuid4(idem_header) and idem_header == body_key
    elif spec["idempotency"] == "explicit":
        assert idem_header == spec["idempotency_key"] == body_key
    else:
        assert idem_header is None and body_key is None
    assert request.headers["user-agent"].startswith("framequery-python/")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", REQUESTS["cases"], ids=_ids(REQUESTS["cases"]))
def test_requests(case: Dict[str, Any], mode: str) -> None:
    script = Script([case["response"]])
    client = make_client(mode, script, api_key=REQUESTS["api_key"], base_url=REQUESTS["base_url"])
    result = call(client, case["operation"], copy.deepcopy(case["args"]))
    assert len(script.requests) == 1
    base_path = httpx.URL(REQUESTS["base_url"]).path
    assert_request(
        script.requests[0], script.bodies[0], case["request"], base_path, REQUESTS["api_key"]
    )
    expected = case["expected_result"]
    if isinstance(result, str):
        assert result == expected["text"]
    elif isinstance(result, list):
        # jobs.scenes -> List[Scene]; webhooks.list_deliveries -> List[WebhookDelivery]
        (only_key,) = expected.keys()
        assert_matches(result, expected[only_key])
    else:
        assert_matches(result, expected)


# ---------------------------------------------------------------------------------------
# retry.json

RETRY = load("retry.json")


def test_retry_defaults_match_constants() -> None:
    d = RETRY["defaults"]
    assert d["max_retries"] == constants.DEFAULT_MAX_RETRIES
    assert d["initial_backoff_seconds"] == constants.INITIAL_BACKOFF
    assert d["max_backoff_seconds"] == constants.MAX_BACKOFF
    assert d["jitter"] == constants.BACKOFF_JITTER
    assert d["max_retry_after_seconds"] == constants.MAX_RETRY_AFTER


def _resolve_body(value: Any) -> Any:
    if isinstance(value, str) and value.startswith("$"):
        return RETRY["bodies"][value[1:]]
    if isinstance(value, dict):
        return {k: _resolve_body(v) for k, v in value.items()}
    return value


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("case", RETRY["cases"], ids=_ids(RETRY["cases"]))
def test_retry(case: Dict[str, Any], mode: str) -> None:
    responses = []
    for r in case["responses"]:
        r = dict(r)
        if "body" in r:
            r["body"] = _resolve_body(r["body"])
        responses.append(r)
    script = Script(responses)
    client = make_client(mode, script, api_key="fq_test", **case.get("client", {}))
    clock = FakeClock()
    install_clock(client, clock, mode == "async")
    result = call_catching(client, case["operation"], copy.deepcopy(case["args"]))
    e = case["expected"]
    assert len(script.requests) == e["attempts"]
    assert len(clock.sleeps) == len(e["delays"])
    for slept, delay in zip(clock.sleeps, e["delays"]):
        if "exact" in delay:
            assert slept == pytest.approx(delay["exact"])
        else:
            assert delay["min"] <= slept <= delay["max"]
    if e["result"] == "ok":
        assert not isinstance(result, Exception), result
    else:
        assert type(result).__name__ == e["result"]["error_class"]
        assert result.code == e["result"]["code"]
        if "retry_after" in e["result"]:
            assert result.retry_after == e["result"]["retry_after"]
    if e.get("same_idempotency_key"):
        keys = {r.headers.get("idempotency-key") for r in script.requests}
        assert len(keys) == 1 and None not in keys
        for i in range(len(script.requests)):
            assert script.json_body(i)["idempotencyKey"] in keys
        if "idempotency_key" in e:
            assert keys == {e["idempotency_key"]}


# ---------------------------------------------------------------------------------------
# transcript_parsing.json

TRANSCRIPTS = load("transcript_parsing.json")


@pytest.mark.parametrize("case", TRANSCRIPTS["transcripts"], ids=_ids(TRANSCRIPTS["transcripts"]))
def test_transcript_parsing(case: Dict[str, Any]) -> None:
    transcript = Transcript.from_dict(copy.deepcopy(case["data"]))
    assert_matches(transcript, case["expected"])
    for segment in transcript.segments:
        assert isinstance(segment.start_time, float) and isinstance(segment.end_time, float)


@pytest.mark.parametrize("case", TRANSCRIPTS["scenes"], ids=_ids(TRANSCRIPTS["scenes"]))
def test_scene_parsing(case: Dict[str, Any]) -> None:
    scenes = [Scene.from_dict(x) for x in case["data"]["scenes"]]
    assert_matches(scenes, case["expected"])
    for scene in scenes:
        assert isinstance(scene.start_time, float) and isinstance(scene.end_time, float)


# ---------------------------------------------------------------------------------------
# uploads.json

UPLOADS = load("uploads.json")


def _source_bytes(size: int) -> bytes:
    return bytes(i % 251 for i in range(size))


class _NonSeekable:
    """A binary file object that cannot seek and returns short reads."""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        n = min(n if n >= 0 else len(self._data), 97)
        out = self._data[self._pos : self._pos + n]
        self._pos += len(out)
        return out

    def seekable(self) -> bool:
        return False


def _make_source(kind: str, data: bytes, tmp_path: Any) -> Any:
    if kind == "bytes":
        return data
    if kind == "path":
        path = tmp_path / "source.mp4"
        path.write_bytes(data)
        return str(path)
    if kind == "fileobj":
        import io

        return io.BytesIO(data)
    if kind == "iterator":
        return (data[i : i + 100] for i in range(0, len(data), 100))
    if kind == "nonseekable_file":
        return _NonSeekable(data)
    if kind == "async_iterator":

        async def gen() -> Any:
            for i in range(0, len(data), 333):
                yield data[i : i + 333]

        return gen()
    raise AssertionError(kind)


_UPLOAD_PARAMS = []
for _case in UPLOADS["cases"]:
    _kinds = (
        ["bytes", "path", "fileobj"]
        if _case["source"] == "seekable"
        else ["iterator", "nonseekable_file"]
    )
    for _mode in MODES:
        for _kind in _kinds + (
            ["async_iterator"] if _mode == "async" and _case["source"] == "stream" else []
        ):
            _UPLOAD_PARAMS.append(
                pytest.param(_case, _mode, _kind, id=f"{_case['name']}-{_mode}-{_kind}")
            )


@pytest.mark.parametrize(("case", "mode", "kind"), _UPLOAD_PARAMS)
def test_uploads(case: Dict[str, Any], mode: str, kind: str, tmp_path: Any) -> None:
    data = _source_bytes(case["file_size"])
    target = dict(UPLOADS["target"])
    target.update(case.get("target_override") or {})
    script = Script(case["responses"])
    clock = FakeClock()
    progress: List[List[Optional[int]]] = []
    source_obj = _make_source(kind, data, tmp_path)
    error: Optional[Exception] = None

    def on_progress(sent: int, total: Optional[int]) -> None:
        progress.append([sent, total])

    # The http client carries a default Authorization header: it must never reach GCS.
    if mode == "sync":
        http = script.sync_client(headers={"Authorization": "Bearer leak", "X-Api-Key": "leak"})
        source = open_source(source_obj)
        plan = plan_upload(
            target["uploadUrl"],
            target["resumableUploadUrl"],
            target["uploadHeaders"],
            source.size,
            source.seekable,
            case["chunk_size"],
            case["threshold"],
        )
        try:
            run_plan_sync(plan, source, http, sleep=clock.sleep, on_progress=on_progress)
        except framequery.UploadError as exc:
            error = exc
        finally:
            source.close()
    else:

        async def go() -> None:
            nonlocal error
            http = script.async_client(headers={"Authorization": "Bearer leak"})
            asource = open_async_source(source_obj)
            plan = plan_upload(
                target["uploadUrl"],
                target["resumableUploadUrl"],
                target["uploadHeaders"],
                asource.size,
                asource.seekable,
                case["chunk_size"],
                case["threshold"],
            )
            try:
                await run_plan_async(
                    plan, asource, http, sleep=clock.asleep, on_progress=on_progress
                )
            except framequery.UploadError as exc:
                error = exc
            finally:
                asource.close()

        asyncio.run(go())

    expected_requests = case["expected_requests"]
    assert len(script.requests) == len(expected_requests)
    for i, (request, spec) in enumerate(zip(script.requests, expected_requests)):
        assert request.method == spec["method"], i
        assert str(request.url) == spec["url"], i
        for name, value in spec["headers"].items():
            assert request.headers.get(name) == value, (i, name, request.headers.get(name))
        start, end = spec["body"]
        assert script.bodies[i] == data[start:end], (i, len(script.bodies[i]))
        for name in UPLOADS["absent_headers"]:
            assert name.lower() not in request.headers, (i, name)
        if str(request.url) == UPLOADS["session_url"]:
            for name in UPLOADS["session_absent_headers"]:
                assert name.lower() not in request.headers, (i, name)
        assert request.headers["user-agent"].startswith("framequery-python/")
    e = case["expected"]
    assert len(clock.sleeps) == len(e["sleeps"])
    for slept, window in zip(clock.sleeps, e["sleeps"]):
        assert window["min"] <= slept <= window["max"]
    assert progress == e["progress"]
    if e["result"] == "ok":
        assert error is None, error
    else:
        assert type(error).__name__ == e["result"]["error_class"]
        assert getattr(error, "status", None) == e["result"]["status"]


# ---------------------------------------------------------------------------------------
# webhooks.json

WEBHOOKS = load("webhooks.json")


def test_webhook_tolerance_default() -> None:
    assert WEBHOOKS["tolerance_seconds"] == webhooks_module.DEFAULT_TOLERANCE


@pytest.mark.parametrize("via", ["module", "client", "async_client"])
@pytest.mark.parametrize("case", WEBHOOKS["cases"], ids=_ids(WEBHOOKS["cases"]))
def test_webhooks(case: Dict[str, Any], via: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(webhooks_module, "_now", lambda: float(case["now"]))
    payload, headers, secret = case["payload"], case["headers"], case["secret"]
    if via == "module":
        verify = lambda: webhooks_module.verify(payload, headers, secret)  # noqa: E731
        unwrap = lambda: webhooks_module.unwrap(payload.encode("utf-8"), headers, secret)  # noqa: E731
    else:
        cls = FrameQuery if via == "client" else AsyncFrameQuery
        client = cls(webhook_secret=secret)  # no API key needed
        verify = lambda: client.webhooks.verify(payload, headers)  # noqa: E731
        unwrap = lambda: client.webhooks.unwrap(payload, headers)  # noqa: E731
    e = case["expected"]
    if e["valid"]:
        verify()
        event = unwrap()
        assert event.type == e["event_type"]
        assert event.id == e["event_id"]
        assert event.data.job_id == e["job_id"]
    else:
        for fn in (verify, unwrap):
            with pytest.raises(framequery.WebhookVerificationError) as info:
                fn()
            assert info.value.reason == e["reason"]
