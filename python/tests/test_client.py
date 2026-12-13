"""Behaviour beyond the conformance fixtures: process(), uploads through jobs.create, config."""

from __future__ import annotations

import asyncio
import io
import json
import logging
from typing import Any, Dict, List, Optional

import httpx
import pytest

import framequery
from framequery import AsyncFrameQuery, AudioTrack, FrameQuery
from framequery._errors import parse_retry_after

from .conftest import FakeClock, Script, install_clock

JOB_ID = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10"
PUT_URL = "https://storage.googleapis.com/b/job/source.mp4?X-Goog-Signature=put"
POST_URL = "https://storage.googleapis.com/b/job/source.mp4?X-Goog-Signature=post"
SESSION = "https://storage.googleapis.com/upload/b/o?upload_id=s1"


def job(state: str, **extra: Any) -> Dict[str, Any]:
    stages = extra.pop(
        "stages",
        {
            "ingest": {"status": "completed"},
            "vision": {"status": "completed" if state == "completed" else "running"},
            "transcript": {"status": "completed" if state == "completed" else "running"},
        },
    )
    return {
        "jobId": JOB_ID,
        "state": state,
        "status": "X",
        "processingMode": "all",
        "format": {"tier": "standard"},
        "stages": stages,
        "metadata": {},
        **extra,
    }


def ok(data: Any, **headers: str) -> Dict[str, Any]:
    return {"status": 200, "headers": headers, "body": {"data": data, "requestId": "req"}}


def created(**extra: Any) -> Dict[str, Any]:
    return ok(
        job(
            "awaiting_upload",
            uploadUrl=PUT_URL,
            resumableUploadUrl=POST_URL,
            uploadMethod="PUT",
            uploadHeaders={"Content-Type": "application/octet-stream"},
            expiresInSeconds=3600,
            maxUploadBytes=10**10,
            **extra,
        )
    )


TRANSCRIPT = {
    "jobId": JOB_ID,
    "language": "en",
    "speakers": ["Speaker 1"],
    "text": "Hi.",
    "segments": [{"startTime": 1.5, "endTime": 2.25, "text": "Hi.", "speaker": "Speaker 1"}],
}
SCENES = {
    "jobId": JOB_ID,
    "scenes": [{"index": 0, "startTime": 0, "endTime": 4.2, "description": "A"}],
}


def sync_client(script: Script, **kw: Any) -> FrameQuery:
    client = FrameQuery(api_key="fq_test", http_client=script.sync_client(), **kw)
    install_clock(client, FakeClock(), False)
    return client


def async_client(script: Script, **kw: Any) -> AsyncFrameQuery:
    client = AsyncFrameQuery(api_key="fq_test", http_client=script.async_client(), **kw)
    install_clock(client, FakeClock(), True)
    return client


# --- process() -----------------------------------------------------------------------------


def test_process_url_returns_transcript_and_scenes() -> None:
    script = Script(
        [
            ok(job("queued")),
            ok(job("processing")),
            ok(job("completed")),
            ok(TRANSCRIPT),
            ok(SCENES),
        ]
    )
    seen: List[str] = []
    result = sync_client(script).process(
        "https://cdn.example.com/a.mp4",
        metadata={"assetId": "A1"},
        on_progress=lambda j: seen.append(j.state),
    )
    assert script.requests[0].url.path.endswith("/jobs/from-url")
    assert json.loads(script.bodies[0])["metadata"] == {"assetId": "A1"}
    assert seen == ["processing", "completed"]
    assert result.job.is_complete
    assert result.transcript is not None and result.transcript.segments[0].start_time == 1.5
    assert result.scenes is not None and result.scenes[0].end_time == 4.2


def test_process_skipped_stage_gives_none() -> None:
    stages = {
        "ingest": {"status": "completed"},
        "vision": {"status": "skipped"},
        "transcript": {"status": "completed"},
    }
    script = Script([ok(job("queued")), ok(job("completed", stages=stages)), ok(TRANSCRIPT)])
    result = sync_client(script).process("https://cdn.example.com/a.mp3")
    assert result.scenes is None
    assert result.transcript is not None
    assert len(script.requests) == 3


def test_process_failed_raises_job_failed_error_with_code_and_stage() -> None:
    err = {"code": "VISION_FAILED", "message": "Scene analysis failed.", "stage": "vision"}
    script = Script([ok(job("queued")), ok(job("failed", error=err))])
    with pytest.raises(framequery.JobFailedError) as info:
        sync_client(script).process("https://cdn.example.com/a.mp4")
    assert info.value.code == "VISION_FAILED"
    assert info.value.stage == "vision"
    assert info.value.job.job_id == JOB_ID


def test_process_expired_and_cancelled() -> None:
    script = Script([ok(job("queued")), ok(job("expired"))])
    with pytest.raises(framequery.JobFailedError) as info:
        sync_client(script).process("https://cdn.example.com/a.mp4")
    assert info.value.code == "EXPIRED"
    script = Script([ok(job("queued")), ok(job("cancelled"))])
    with pytest.raises(framequery.JobCancelledError):
        sync_client(script).process("https://cdn.example.com/a.mp4")


def test_process_wait_timeout_is_a_timeout_error() -> None:
    script = Script([ok(job("queued")), ok(job("processing")), ok(job("processing"))])
    with pytest.raises(TimeoutError) as info:
        sync_client(script).process("https://cdn.example.com/a.mp4", timeout=1)
    assert isinstance(info.value, framequery.WaitTimeoutError)
    assert info.value.job.state == "processing"


def test_process_upload_bytes_end_to_end() -> None:
    data = b"\x00\x01" * 500
    script = Script(
        [
            created(),
            {"status": 200, "headers": {}},
            ok(job("completed")),
            ok(TRANSCRIPT),
            ok(SCENES),
        ]
    )
    progress: List[Any] = []
    result = sync_client(script).process(
        data, file_name="clip.mp4", on_upload_progress=lambda s, t: progress.append((s, t))
    )
    create_body = json.loads(script.bodies[0])
    assert create_body["fileName"] == "clip.mp4"
    assert create_body["fileSizeBytes"] == 1000
    put = script.requests[1]
    assert put.method == "PUT" and str(put.url) == PUT_URL
    assert script.bodies[1] == data
    assert "authorization" not in put.headers
    assert put.headers["content-type"] == "application/octet-stream"
    assert progress == [(1000, 1000)]
    assert result.transcript is not None


def test_process_async_fetches_results_concurrently() -> None:
    async def go() -> Any:
        script = Script([ok(job("queued")), ok(job("completed")), ok(TRANSCRIPT), ok(SCENES)])
        async with async_client(script) as fq:
            return await fq.process("https://cdn.example.com/a.mp4"), script

    result, script = asyncio.run(go())
    assert result.transcript.text == "Hi."
    assert result.scenes[0].description == "A"
    paths = sorted(r.url.path.rsplit("/", 1)[-1] for r in script.requests[2:])
    assert paths == ["scenes", "transcript"]


# --- jobs.create uploads ---------------------------------------------------------------------


def test_create_from_path_uses_basename_and_resumable_with_rounded_chunks(tmp_path: Any) -> None:
    size = 300 * 1024  # > one 256 KiB chunk
    path = tmp_path / "interview.mov"
    data = bytes(i % 7 for i in range(size))
    path.write_bytes(data)
    script = Script(
        [
            created(),
            {"status": 201, "headers": {"Location": SESSION}},
            {"status": 308, "headers": {"Range": f"bytes=0-{256 * 1024 - 1}"}},
            {"status": 200, "headers": {}},
        ]
    )
    fq = sync_client(script)
    created_job = fq.jobs.create(path, chunk_size=1, resumable_threshold=0)
    assert created_job.state == "awaiting_upload"
    assert json.loads(script.bodies[0])["fileName"] == "interview.mov"
    assert script.requests[1].headers["x-goog-resumable"] == "start"
    assert script.requests[2].headers["content-range"] == f"bytes 0-{256 * 1024 - 1}/{size}"
    assert script.requests[3].headers["content-range"] == f"bytes {256 * 1024}-{size - 1}/{size}"
    assert b"".join(script.bodies[2:]) == data


def test_audio_tracks_are_uploaded_before_the_main_file() -> None:
    audio_urls = [
        {"index": 0, "uploadUrl": "https://storage.googleapis.com/b/a0?sig=1"},
        {"index": 1, "uploadUrl": "https://storage.googleapis.com/b/a1?sig=2"},
    ]
    script = Script(
        [
            created(
                audioTrackUploadUrls=audio_urls, audioUploadHeaders={"x-goog-meta-kind": "audio"}
            ),
            {"status": 200, "headers": {}},
            {"status": 200, "headers": {}},
            {"status": 200, "headers": {}},
        ]
    )
    fq = sync_client(script)
    fq.jobs.create(
        b"video",
        file_name="v.mp4",
        audio_tracks=[
            AudioTrack(file=io.BytesIO(b"lav-one"), file_name="lav1.wav", label="Host"),
            {"file": b"lav-two", "file_name": "lav2.wav", "sync_mode": "offset", "offset_ms": 250},
        ],
    )
    body = json.loads(script.bodies[0])
    assert body["audioTracks"] == [
        {"fileName": "lav1.wav", "label": "Host"},
        {"fileName": "lav2.wav", "syncMode": "offset", "offsetMs": 250},
    ]
    assert [str(r.url) for r in script.requests[1:]] == [
        audio_urls[0]["uploadUrl"],
        audio_urls[1]["uploadUrl"],
        PUT_URL,
    ]
    assert script.bodies[1:] == [b"lav-one", b"lav-two", b"video"]
    assert script.requests[1].headers["x-goog-meta-kind"] == "audio"
    assert script.requests[1].headers["content-length"] == "7"


def test_async_create_from_async_iterator_streams_without_size() -> None:
    async def chunks() -> Any:
        for _ in range(3):
            yield b"abc"

    async def go() -> Script:
        script = Script(
            [
                created(),
                {"status": 201, "headers": {"Location": SESSION}},
                {"status": 200, "headers": {}},
            ]
        )
        async with async_client(script) as fq:
            await fq.jobs.create(chunks(), file_name="live.ts")
        return script

    script = asyncio.run(go())
    assert "fileSizeBytes" not in json.loads(script.bodies[0])
    assert script.requests[2].headers["content-range"] == "bytes 0-8/9"
    assert script.bodies[2] == b"abcabcabc"


def test_storage_requests_carry_exactly_the_signed_headers() -> None:
    signed = {
        "Content-Type": "application/octet-stream",
        "x-goog-meta-job-id": "job1",
        "x-goog-if-generation-match": "0",
        "x-goog-content-length-range": "0,1000",
    }
    target = job(
        "awaiting_upload",
        uploadUrl=PUT_URL,
        uploadMethod="PUT",
        uploadHeaders=signed,
        expiresInSeconds=3600,
        maxUploadBytes=1000,
    )
    script = Script([ok(target), {"status": 200, "headers": {}}])
    http = script.sync_client(
        headers={"X-Trace": "t1", "X-Api-Key": "leak"},
        auth=("user", "pass"),
        cookies={"session": "leak"},
    )
    fq = FrameQuery(api_key="fq_test", http_client=http, default_headers={"X-Team": "a"})
    fq.jobs.create(b"x" * 10, file_name="a.mp4")
    api, put = script.requests
    assert api.headers["x-trace"] == "t1" and api.headers["x-team"] == "a"
    sent = {k.lower(): v for k, v in put.headers.items()}
    expected = {k.lower(): v for k, v in signed.items()}
    assert {k: sent[k] for k in expected} == expected
    extra = set(sent) - set(expected)
    assert extra == {"content-length", "user-agent", "host"}, extra


@pytest.mark.parametrize("state", ["completed", "failed", "awaiting_upload", "expired"])
def test_replayed_create_with_expired_urls_reads_the_job(state: str) -> None:
    replay = ok(job("awaiting_upload", expiresInSeconds=0, maxUploadBytes=1000))

    def run_sync(script: Script) -> Any:
        return sync_client(script).jobs.create(b"x", file_name="a.mp4", idempotency_key="k")

    def run_async(script: Script) -> Any:
        async def go() -> Any:
            async with async_client(script) as fq:
                return await fq.jobs.create(b"x", file_name="a.mp4", idempotency_key="k")

        return asyncio.run(go())

    for run in (run_sync, run_async):
        script = Script([replay, ok(job(state))])
        if state in ("awaiting_upload", "expired"):
            with pytest.raises(framequery.UploadError, match=f"{JOB_ID}.*new idempotency key"):
                run(script)
        else:
            assert run(script).state == state
        assert [r.method for r in script.requests] == ["POST", "GET"]


def test_upload_error_carries_status() -> None:
    script = Script([created(), {"status": 403, "headers": {}}])
    with pytest.raises(framequery.UploadError) as info:
        sync_client(script).jobs.create(b"x" * 10, file_name="a.mp4")
    assert info.value.status == 403


# --- configuration --------------------------------------------------------------------------


def test_missing_key_raises_before_any_request() -> None:
    script = Script([])
    fq = FrameQuery(http_client=script.sync_client())
    with pytest.raises(framequery.AuthenticationError) as info:
        fq.jobs.get(JOB_ID)
    assert "FRAMEQUERY_API_KEY" in str(info.value)
    assert script.requests == []


def test_env_configuration(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FRAMEQUERY_API_KEY", "fq_env")
    monkeypatch.setenv("FRAMEQUERY_BASE_URL", "https://example.test/v1/api/")
    script = Script([ok(job("queued"))])
    fq = FrameQuery(http_client=script.sync_client(), default_headers={"X-Trace": "t1"})
    fq.jobs.get(JOB_ID)
    request = script.requests[0]
    assert str(request.url).startswith("https://example.test/v1/api/jobs/")
    assert request.headers["authorization"] == "Bearer fq_env"
    assert request.headers["x-trace"] == "t1"
    ua = request.headers["user-agent"]
    assert ua.startswith(f"framequery-python/{framequery.__version__} (")


def test_keyless_endpoint_strips_key_from_default_headers() -> None:
    script = Script([ok({"standard": []})])
    fq = FrameQuery(
        api_key="fq_x",
        http_client=script.sync_client(),
        default_headers={"Authorization": "Bearer other"},
    )
    fq.formats.list()
    assert "authorization" not in script.requests[0].headers


def test_to_dict_keeps_unknown_fields_and_context_manager_closes() -> None:
    script = Script([ok(job("processing", futureField={"a": 1}))])
    with FrameQuery(api_key="fq_x", http_client=script.sync_client()) as fq:
        result = fq.jobs.get(JOB_ID)
    assert result.to_dict()["futureField"] == {"a": 1}
    assert result.request_id == "req"


def test_transcript_format_validation() -> None:
    fq = FrameQuery(api_key="fq_x", http_client=Script([]).sync_client())
    with pytest.raises(ValueError):
        fq.jobs.transcript(JOB_ID, format="docx")  # type: ignore[call-overload]


def test_retry_after_http_date() -> None:
    assert parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT", now=1445412470.0) == 10.0
    assert parse_retry_after("garbage") is None
    assert parse_retry_after("-1") is None


def test_logging_never_contains_key_or_signed_query(caplog: pytest.LogCaptureFixture) -> None:
    script = Script([created(), {"status": 200, "headers": {}}])
    with caplog.at_level(logging.DEBUG, logger="framequery"):
        sync_client(script).jobs.create(b"abc", file_name="a.mp4")
    text = caplog.text
    assert "fq_test" not in text
    assert "X-Goog-Signature" not in text
    assert "upload PUT https://storage.googleapis.com/b/job/source.mp4 -> 200" in text


def test_async_pager_await_and_iterate() -> None:
    page_a = {
        "status": 200,
        "headers": {},
        "body": {"data": [{"jobId": "a"}], "hasMore": True, "nextCursor": "a"},
    }
    page_b = {
        "status": 200,
        "headers": {},
        "body": {"data": [{"jobId": "b"}], "hasMore": False, "nextCursor": None},
    }

    async def go() -> Any:
        script = Script([page_a, page_a, page_b, page_b])
        fq = async_client(script)
        first = await fq.jobs.list(limit=1)
        ids = [j.job_id async for j in fq.jobs.list(limit=1)]
        nxt: Optional[Any] = await first.next_page()
        return first, ids, nxt

    first, ids, nxt = asyncio.run(go())
    assert [j.job_id for j in first.data] == ["a"]
    assert ids == ["a", "b"]
    assert nxt is not None and [j.job_id for j in nxt.data] == ["b"]


def test_webhook_headers_as_pairs_and_bytes(monkeypatch: pytest.MonkeyPatch) -> None:
    import base64
    import hashlib
    import hmac

    secret_bytes = b"0123456789abcdef01234567"
    secret = "whsec_" + base64.b64encode(secret_bytes).decode()
    body = json.dumps({"type": "job.completed", "timestamp": "t", "data": job("completed")})
    sig = base64.b64encode(
        hmac.new(secret_bytes, f"m1.1000.{body}".encode(), hashlib.sha256).digest()
    ).decode()
    monkeypatch.setattr(framequery.webhooks, "_now", lambda: 1000.0)
    headers = [
        ("Webhook-Id", "m1"),
        ("Webhook-Timestamp", "1000"),
        ("Webhook-Signature", f"v1,{sig}"),
    ]
    event = framequery.webhooks.unwrap(body.encode(), headers, secret)
    assert event.id == "m1" and event.data.is_complete
    monkeypatch.setenv("FRAMEQUERY_WEBHOOK_SECRET", secret)
    framequery.webhooks.verify(body, dict(headers))  # secret from the environment


def test_http_client_not_closed_when_passed_in() -> None:
    http = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200)))
    FrameQuery(http_client=http).close()
    assert not http.is_closed
