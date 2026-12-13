# framequery (Python)

Python SDK for the [FrameQuery API](https://framequery.com): scene detection, frame captions and
transcripts for any video or audio file. Sync and asyncio clients, typed models, resumable
uploads straight to cloud storage, automatic retries with idempotency keys, and webhook
verification. Python 3.9+, depends only on `httpx` and `typing_extensions`.

## Install

```bash
pip install framequery
```

## Quickstart

```python
from framequery import FrameQuery

fq = FrameQuery()  # reads FRAMEQUERY_API_KEY
result = fq.process("interview.mp4")  # upload, wait, fetch results

print(result.transcript.text if result.transcript else "(no speech)")
for scene in result.scenes or []:
    print(f"{scene.start_time:.1f}s  {scene.description}")
```

`process()` raises `JobFailedError` (with `.code` and `.stage`), `JobCancelledError` or
`WaitTimeoutError`. A stage that did not run (an audio-only file has no scenes; a
`processing_mode="vision"` job has no transcript) gives `None`, not an error.

## URL jobs

An `https://` URL is fetched by the server; nothing is downloaded to your machine. It must return
the media file itself, or be a share link of one file on Google Drive or Dropbox (OneDrive,
SharePoint and Box links work with an access token; see
[ways to send a video](https://www.framequery.com/docs/jobs#ways-to-send)).

```python
result = fq.process("https://cdn.example.com/keynote.mp4", processing_mode="transcript")

# Or step by step:
job = fq.jobs.create_from_url(
    "https://www.googleapis.com/drive/v3/files/FILE_ID?alt=media",
    provider="gdrive",
    download_token="ya29…",           # forwarded to the fetcher, never stored
    metadata={"assetId": "A003_C008"},  # echoed on every Job and webhook
    callback_url="https://example.com/webhooks/framequery",
)
job = fq.jobs.wait(job.job_id)          # returns the terminal Job; never raises for failed
if job.state == "completed":
    transcript = fq.jobs.transcript(job.job_id)
    scenes = fq.jobs.scenes(job.job_id)
```

Branch on `job.state` (`queued`, `awaiting_upload`, `processing`, `completed`, `failed`,
`cancelled`, `expired`); `job.status` is the legacy pipeline string. Per-stage progress is in
`job.stages.ingest/vision/transcript.status`.

## Uploads

`fq.jobs.create(file)` creates the job and uploads the file directly to Google Cloud Storage
with the signed URL the API returns. Files are streamed in chunks and never read into memory;
files over 32 MiB use a resumable session (16 MiB chunks) that survives network errors. Your API
key is never sent to storage.

```python
from framequery import AudioTrack, BatchClip

job = fq.jobs.create(
    "A003_C008.mov",                     # path, bytes, binary file object or iterable of bytes
    audio_tracks=[AudioTrack(file="lav1.wav", label="Host")],
    on_upload_progress=lambda sent, total: print(f"{sent}/{total}"),
)
job = fq.jobs.wait(job.job_id, timeout=3600, on_progress=lambda j: print(j.state))

# Non-seekable streams work too (pass file_size_bytes if you know it):
fq.jobs.create(iter_chunks(), file_name="live.ts")

# Upload with your own tooling instead:
job = fq.jobs.create_upload(file_name="big.mxf", file_size_bytes=20_000_000_000)
print(job.upload.resumable_url, job.upload.headers)  # send every header verbatim
```

Batches of up to 100 URLs (with `independent`, at most your active-job limit: 50 by default):

```python
batch = fq.batches.create(
    [BatchClip(source_url="https://cdn.example.com/a.mp4"), {"source_url": "https://…/b.mp4"}],
    mode="independent",
)
```

## Results

```python
t = fq.jobs.transcript(job_id)                   # Transcript (segments, speakers, tracks)
srt = fq.jobs.transcript(job_id, format="srt")   # also "vtt" and "txt"; rendered by the API
lav = fq.jobs.transcript(job_id, track=1)        # one track of a multi-track job
for scene in fq.jobs.scenes(job_id):
    print(scene.start_time, scene.end_time, scene.shot_type, scene.objects)
```

`ResultsNotReadyError` means "not yet" (retry after `err.retry_after`);
`ResultsUnavailableError` means "never" (`err.reason`, e.g. `processing_mode`, `no_audio`).

## Listing jobs

```python
for job in fq.jobs.list(state="completed"):   # walks every page
    print(job.job_id, job.original_filename, job.metadata)

page = fq.jobs.list(limit=50)                 # or page by hand
while page is not None:
    print(len(page.data), page.next_cursor)
    page = page.next_page()
```

## Webhooks

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com). Verify the **raw**
body (re-serialised JSON never matches):

```python
from framequery import WebhookVerificationError, webhooks

@app.post("/webhooks/framequery")             # any framework
async def receive(request):
    body = await request.body()
    try:
        event = webhooks.unwrap(body, request.headers)  # FRAMEQUERY_WEBHOOK_SECRET
    except WebhookVerificationError as err:
        return Response(status_code=400, content=err.reason)
    if event.type == "job.completed":
        enqueue(event.data.job_id)            # respond 2xx within 10 s; dedupe on event.id
    return Response(status_code=204)
```

No API key is needed to verify. `fq.webhooks.send_test(url)` sends a signed `webhook.test`
event and `fq.webhooks.list_deliveries(job_id=...)` shows the delivery log.

## Prices, formats, balance

```python
fq.pricing.get()                                      # keyless
fq.pricing.estimate(5400, processing_mode="all", audio_tracks=2)  # keyless, exact cents
fq.formats.list()                                     # keyless
fq.quota.get().api.available_cents
```

## Errors

Every exception derives from `framequery.FrameQueryError`. API failures are `APIError`
subclasses with `status`, `code` (stable), `message`, `doc_url`, `param`, `request_id`,
`retry_after` and the decoded `body`.

| Exception | When |
|---|---|
| `InvalidRequestError` | 400/413/415/422; `param` names the field |
| `AuthenticationError` | 401, or no API key configured (raised before any request) |
| `InsufficientCreditsError` | 402 |
| `PermissionDeniedError` | 403 |
| `NotFoundError` | 404 `NOT_FOUND` |
| `ResultsUnavailableError` | 404 `RESULTS_UNAVAILABLE` (`reason`, `stage`) |
| `ConflictError` | 409 (`JOB_NOT_CANCELLABLE`, `IDEMPOTENCY_IN_PROGRESS`) |
| `ResultsNotReadyError` | 409 `RESULTS_NOT_READY` |
| `RateLimitError` | 429 |
| `InternalServerError` | 5xx |
| `APIConnectionError` / `APITimeoutError` | no response / timed out |
| `JobFailedError`, `JobCancelledError`, `WaitTimeoutError` | `process()` / `wait()` outcomes |
| `UploadError` | the storage upload failed (`status`, `offset`) |
| `WebhookVerificationError` | bad webhook (`reason`) |

Retries are automatic: 429 and 503 always, connection errors/timeouts/500/502/504 for GETs and
for creates (which always carry an idempotency key, so a retry never creates a second job).
`Retry-After` is honoured; a wait longer than 60 s is raised instead of slept. Pass
`idempotency_key=` yourself when a retry may come from another process.

## Async

```python
from framequery import AsyncFrameQuery

async with AsyncFrameQuery() as fq:
    result = await fq.process("https://cdn.example.com/keynote.mp4")
    async for job in fq.jobs.list(state="failed"):
        print(job.job_id, job.error.code if job.error else None)
```

Same methods as coroutines (asyncio). Callbacks may be plain functions or coroutines.

## Configuration

```python
fq = FrameQuery(
    api_key="YOUR_API_KEY",          # default: FRAMEQUERY_API_KEY
    base_url="https://…/v1/api",  # default: FRAMEQUERY_BASE_URL or production
    webhook_secret="whsec_…",     # default: FRAMEQUERY_WEBHOOK_SECRET
    timeout=60.0,                 # seconds per API request (uploads: 10 min per request)
    max_retries=3,
    default_headers={"X-Trace": "…"},
    http_client=httpx.Client(event_hooks={...}),  # bring your own for hooks/proxies
)
```

Logging uses the standard `framequery` logger; `FRAMEQUERY_LOG=debug|info|warn` prints to
stderr. Keys, secrets, bodies and signed-URL query strings are never logged. Every model keeps
the JSON it was parsed from: `job.to_dict()` (fields newer than this SDK stay readable).

## Development

```bash
cd python
pip install -e ".[dev]"
ruff check src tests examples && ruff format --check src tests examples
mypy                      # strict, configured in pyproject.toml
pytest                    # includes every case in ../conformance/*.json
```

The cross-language behaviour is specified in [DESIGN.md](../DESIGN.md) and pinned by
[conformance/](../conformance).

## License

MIT
