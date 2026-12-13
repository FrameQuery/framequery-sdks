# FrameQuery SDK 0.2: cross-language design

Status: **normative** for every SDK in this repo. Python and TypeScript (the reference
implementations) and the Go, Rust and Ruby ports implement it in 0.2.0; the ports' language-specific
choices are recorded in [Notes for the Go/Rust/Ruby ports](#14-notes-for-the-gorustruby-ports).

Sources of truth, in order:

1. The API contract: `openapi.yaml`, served live at `GET https://api.framequery.com/v1/api/openapi.json`.
   When this document and the contract disagree, the contract wins and this document is a bug.
2. This document: SDK behaviour the contract does not dictate (retries, polling, uploads, naming).
3. `conformance/*.json`: executable examples of 1 and 2. Every SDK test suite loads every file.

Goals: a developer (or an LLM writing code for one) can guess the method name, the field name and the
error class without reading the docs, in any of the five languages, and the guess is right.

---

## 1. Principles

* **Resource-oriented.** `fq.jobs.create(...)`, not `fq.create_job(...)`. Nouns come from the OpenAPI
  tags and operationIds; casing is idiomatic per language (section 3).
* **Wire names, idiomatic case.** Every model field is the JSON field converted to the language's
  casing: `jobId` → `job_id` (Python/Rust/Ruby), `jobId` (TS), `JobID` (Go). No renames such as
  `jobId` → `id`. Docs, curl examples and SDK code read the same.
* **`state`, never `status`.** Completion and failure are decided by `state` only (the legacy `status`
  string is exposed but documented as informational).
* **Safe by default.** Every create carries an idempotency key; retries never double-bill; uploads go
  straight to Google Cloud Storage and are never buffered whole; the API key is never sent anywhere
  except the FrameQuery API.
* **Forward compatible.** Unknown fields are kept (section 5.4); unknown enum values are kept as their
  raw string and never raise.
* **Small.** Python depends on `httpx` + `typing_extensions`; TypeScript has zero runtime
  dependencies and runs on Node 18+, Deno, Bun, edge runtimes and browsers (webhook verification and
  keyless discovery only in browsers).

---

## 2. Client

| Option | Python | TypeScript | Go (`framequery.With…`) | Rust (`ClientBuilder::…`) | Ruby | Default | Env var |
|---|---|---|---|---|---|---|---|
| API key | `api_key` | `apiKey` | `WithAPIKey` | `api_key` | `api_key:` | env | `FRAMEQUERY_API_KEY` |
| Base URL | `base_url` | `baseURL` | `WithBaseURL` | `base_url` | `base_url:` | `https://api.framequery.com/v1/api` | `FRAMEQUERY_BASE_URL` |
| Webhook secret | `webhook_secret` | `webhookSecret` | `WithWebhookSecret` | `webhook_secret` | `webhook_secret:` | env | `FRAMEQUERY_WEBHOOK_SECRET` |
| Request timeout | `timeout` (s) | `timeout` (ms) | `WithTimeout` (`time.Duration`) | `timeout` (`Duration`) | `timeout:` (s) | 60 s | |
| Max retries | `max_retries` | `maxRetries` | `WithMaxRetries` | `max_retries` | `max_retries:` | 3 | |
| Extra headers | `default_headers` | `defaultHeaders` | `WithHeader` | `default_header` | `default_headers:` | none | |
| HTTP stack | `http_client` (`httpx.Client` / `httpx.AsyncClient`) | `fetch` | `WithHTTPClient` (`*http.Client`) | `http_client` (`reqwest::Client`, API calls only) | `transport:` (advanced) | built in | |
| Logging | `logging.getLogger("framequery")` | `logger`, `logLevel` | `WithLogger` (`*slog.Logger`) | `tracing` events | `logger:` | off | `FRAMEQUERY_LOG=debug\|info\|warn` (not Rust) |

* **Missing key is not a construction error.** Keyless endpoints (`pricing.get`, `pricing.estimate`,
  `formats.list`) and webhook verification work without one. The first call that needs a key raises
  `AuthenticationError` locally, before any network I/O, with a message naming `FRAMEQUERY_API_KEY`.
* **Auth header:** `Authorization: Bearer <key>` on keyed endpoints only. Keyless discovery requests
  carry no key (they stay cacheable, `Cache-Control: public, max-age=300`). Upload requests to the
  signed GCS URLs never carry the key (GCS rejects a signed URL plus an `Authorization` header).
* **User agent:** `framequery-<lang>/0.2.0 (<runtime> <version>; <os>)`, e.g.
  `framequery-python/0.2.0 (CPython 3.11.9; Windows)`, `framequery-typescript/0.2.0 (node 22.20.0; linux)`.
  Browsers forbid setting `User-Agent`, so the TS SDK sets it only outside browsers.
* **Browser guard (TS):** constructing a client with an API key inside a browser throws unless
  `dangerouslyAllowBrowser: true` (OpenAI's flag name; keys are account-wide secrets).
* **Timeouts:** `timeout` applies to each API request. Upload requests to GCS use 10 minutes each.
  A timeout raises `APITimeoutError` (retried like a connection error, section 7).
* **Lifecycle:** Python clients are context managers (`with FrameQuery() as fq`,
  `async with AsyncFrameQuery() as fq`) and own their `httpx` client unless one was passed in.
  `AsyncFrameQuery` runs on asyncio; its callbacks may be plain functions or coroutines.

### 2.1 Logging hooks

* Python: standard `logging` under the `framequery` logger. `FRAMEQUERY_LOG=debug` attaches a stderr
  handler. For request/response hooks pass your own `httpx.Client(event_hooks=...)` as `http_client`.
* TypeScript: `logger` (anything with `debug/info/warn/error`, default `console`) and `logLevel`
  (`"off"` default, `"error"`, `"warn"`, `"info"`, `"debug"`); `FRAMEQUERY_LOG` sets the level. For
  request hooks pass a wrapping `fetch`.
* Log lines carry method, path, status, attempt, retry delay and `requestId`. Never logged: the API
  key, webhook secrets, request bodies, and the query string of signed upload URLs (it is a credential).

---

## 3. Surface and naming parity

`fq` is a client instance. Python shows the sync client; `AsyncFrameQuery` has the same methods as
coroutines. Go methods take `ctx context.Context` first.

| Operation | HTTP | Python | TypeScript | Go | Rust | Ruby |
|---|---|---|---|---|---|---|
| Client | | `FrameQuery()` / `AsyncFrameQuery()` | `new FrameQuery()` | `framequery.NewClient(opts...)` | `Client::from_env()` / `Client::builder()` | `FrameQuery::Client.new` |
| **Process** (upload or URL, wait, fetch results) | create + poll + results | `fq.process(src, processing_mode=...)` | `fq.process(src, { processingMode })` | `c.Process(ctx, src, &framequery.ProcessParams{})` | `c.process(src).processing_mode(m).send().await?` | `c.process(src, processing_mode: "all")` |
| Create + upload a file | `POST /jobs` + upload | `fq.jobs.create(file, ...)` | `fq.jobs.create(file, {...})` | `c.Jobs.Create(ctx, file, &CreateJobParams{})` | `c.jobs().create(file)` | `c.jobs.create(file, ...)` |
| Create, upload elsewhere | `POST /jobs` | `fq.jobs.create_upload(file_name=...)` | `fq.jobs.createUpload({ fileName })` | `c.Jobs.CreateUpload(ctx, params)` | `c.jobs().create_upload(file_name)` | `c.jobs.create_upload(file_name:)` |
| Create from URL | `POST /jobs/from-url` | `fq.jobs.create_from_url(url, ...)` | `fq.jobs.createFromUrl(url, {...})` | `c.Jobs.CreateFromURL(ctx, url, params)` | `c.jobs().create_from_url(url)` | `c.jobs.create_from_url(url, ...)` |
| Get | `GET /jobs/{id}` | `fq.jobs.get(job_id)` | `fq.jobs.get(jobId)` | `c.Jobs.Get(ctx, id)` | `c.jobs().get(id)` | `c.jobs.get(id)` |
| List (auto-paging) | `GET /jobs` | `for job in fq.jobs.list(state=...)` | `for await (const job of fq.jobs.list({ state }))` | `for job, err := range c.Jobs.ListAutoPaging(ctx, p)` | `c.jobs().list().state(s).into_stream()` | `c.jobs.list(state:).auto_paging_each { }` |
| Wait | poll `GET /jobs/{id}` | `fq.jobs.wait(job_id, timeout=...)` | `fq.jobs.wait(jobId, { timeout })` | `c.Jobs.Wait(ctx, id, &WaitOptions{})` | `c.jobs().wait(id)` | `c.jobs.wait(id)` |
| Cancel | `POST /jobs/{id}/cancel` | `fq.jobs.cancel(job_id)` | `fq.jobs.cancel(jobId)` | `c.Jobs.Cancel(ctx, id)` | `c.jobs().cancel(id)` | `c.jobs.cancel(id)` |
| Transcript (JSON) | `GET /jobs/{id}/transcript` | `fq.jobs.transcript(job_id)` | `fq.jobs.transcript(jobId)` | `c.Jobs.Transcript(ctx, id, p)` | `c.jobs().transcript(id)` | `c.jobs.transcript(id)` |
| Transcript (srt/vtt/txt) | `…/transcript?format=` | `fq.jobs.transcript(job_id, format="srt")` → `str` | `fq.jobs.transcript(jobId, { format: "srt" })` → `string` | `c.Jobs.TranscriptText(ctx, id, framequery.FormatSRT, p)` | `c.jobs().transcript_text(id, Format::Srt)` | `c.jobs.transcript(id, format: "srt")` |
| Scenes | `GET /jobs/{id}/scenes` | `fq.jobs.scenes(job_id)` | `fq.jobs.scenes(jobId)` | `c.Jobs.Scenes(ctx, id)` | `c.jobs().scenes(id)` | `c.jobs.scenes(id)` |
| Batch | `POST /jobs/batch` | `fq.batches.create(clips, mode=...)` | `fq.batches.create(clips, { mode })` | `c.Batches.Create(ctx, clips, p)` | `c.batches().create(clips)` | `c.batches.create(clips, mode:)` |
| Price table | `GET /pricing` | `fq.pricing.get()` | `fq.pricing.get()` | `c.Pricing.Get(ctx)` | `c.pricing().get()` | `c.pricing.get` |
| Price estimate | `GET /pricing/estimate` | `fq.pricing.estimate(duration_seconds, ...)` | `fq.pricing.estimate(durationSeconds, {...})` | `c.Pricing.Estimate(ctx, p)` | `c.pricing().estimate(duration_seconds)` | `c.pricing.estimate(duration_seconds, ...)` |
| Formats | `GET /formats` | `fq.formats.list()` | `fq.formats.list()` | `c.Formats.List(ctx)` | `c.formats().list()` | `c.formats.list` |
| Balance | `GET /quota` | `fq.quota.get()` | `fq.quota.get()` | `c.Quota.Get(ctx)` | `c.quota().get()` | `c.quota.get` |
| Verify webhook | | `fq.webhooks.verify(payload, headers)` / `framequery.webhooks.verify(payload, headers, secret)` | `await fq.webhooks.verify(payload, headers)` / `verifyWebhook(payload, headers, secret)` | `framequery.VerifyWebhook(payload, r.Header, secret)` | `framequery::webhooks::verify(&payload, &headers, &secret)` | `FrameQuery::Webhooks.verify(payload, headers, secret)` |
| Verify + parse webhook | | `fq.webhooks.unwrap(payload, headers)` | `await fq.webhooks.unwrap(payload, headers)` | `framequery.UnwrapWebhook(payload, r.Header, secret)` | `framequery::webhooks::unwrap(...)` | `FrameQuery::Webhooks.unwrap(...)` |
| Delivery log | `GET /webhooks/deliveries` | `fq.webhooks.list_deliveries(job_id=...)` | `fq.webhooks.listDeliveries({ jobId })` | `c.Webhooks.ListDeliveries(ctx, p)` | `c.webhooks().list_deliveries().job_id(id)` | `c.webhooks.list_deliveries(job_id:)` |
| Test delivery | `POST /webhooks/test` | `fq.webhooks.send_test(url)` | `fq.webhooks.sendTest(url)` | `c.Webhooks.SendTest(ctx, url)` | `c.webhooks().send_test(url)` | `c.webhooks.send_test(url)` |

Not exposed in 0.2 (reachable with any HTTP client): `GET /jobs/{id}/audioTracks[/{i}]` (the
transcript endpoint's `tracks[]` and `track=` cover it), the deprecated `DELETE /jobs/{id}`, the
dashboard-only `/keys*` and `/webhooks/secret*` (session JWT, not an API key), and `GET /openapi.json`.

### 3.1 Parameters

Method parameters use the wire field name in the language's casing. The required argument is
positional (`file`, `url`, `job_id`, `clips`, `duration_seconds`, `payload` + `headers`); everything
else is keyword (Python, Ruby), an options object (TS), a params struct (Go) or a builder (Rust).

| Wire (body / query) | Python | TS | Notes |
|---|---|---|---|
| `fileName` | `file_name` | `fileName` | defaults to the file's basename, else `"upload.bin"` |
| `fileSizeBytes` | `file_size_bytes` | `fileSizeBytes` | sent automatically when the source size is known (early 413) |
| `processingMode` | `processing_mode` | `processingMode` | `"all"` (default), `"transcript"`, `"vision"` |
| `callbackUrl` | `callback_url` | `callbackUrl` | public HTTPS |
| `metadata` | `metadata` | `metadata` | `dict[str, str]` / `Record<string, string>`, section 5.3 |
| `idempotencyKey` | `idempotency_key` | `idempotencyKey` | auto UUIDv4 when omitted, section 7.2 |
| `audioTracks[]` | `audio_tracks=[AudioTrack(...)]` | `audioTracks: [{...}]` | upload flow: `file` per track; URL flow: `url` per track |
| `downloadToken`, `provider` | `download_token`, `provider` | `downloadToken`, `provider` | URL flow only; the token is never stored by the server |
| `mode` (batch) | `mode` | `mode` | `"independent"` (default) or `"continuous"` |
| `mode` (estimate query) | `processing_mode` | `processingMode` | same concept as on create, so the same SDK name |
| `include` (get) | `include` | `include` | SDK default `"none"`, section 5.2 |
| `format`, `track` (transcript) | `format`, `track` | `format`, `track` | |

The single-audio-file fields (`audioFileName`, `audioUrl`, `audioSyncMode`, `audioOffsetMs`) are not
exposed; pass one `audio_tracks` entry instead.

---

## 4. `process()`

```python
result = fq.process("interview.mp4")           # or "https://…/clip.mp4", a file object, bytes
print(result.transcript.text)
for scene in result.scenes:
    print(scene.start_time, scene.description)
```

1. Dispatch: a string starting with `http://` or `https://` (or a URL object) → `jobs.create_from_url`.
   Anything else (path, file object, bytes, Blob, stream) → `jobs.create` (create + upload).
2. `jobs.wait(job_id, timeout, poll_interval, on_progress)`.
3. Terminal state:
   * `completed` → fetch `/transcript` if `stages.transcript.status == "completed"` and `/scenes` if
     `stages.vision.status == "completed"`, concurrently in async clients. A stage that was skipped
     (mode, audio-only input, no audio) gives `None`/`null`, not an error.
   * `failed` / `expired` → raise `JobFailedError` (carries `job`, `code`, `stage`). Completed stages
     stay readable: `fq.jobs.transcript(err.job.job_id)` still works.
   * `cancelled` → raise `JobCancelledError` (carries `job`).
4. Returns `ProcessResult { job, transcript, scenes }`.

All create options (`processing_mode`, `callback_url`, `metadata`, `audio_tracks`, `idempotency_key`,
`file_name`, `file_size_bytes`, `download_token`, `provider`) plus `timeout`, `poll_interval`,
`on_progress`, `on_upload_progress`, `chunk_size` and `resumable_threshold` are accepted.

---

## 5. Models

### 5.1 Shapes

Field lists use Python names; TS uses the wire camelCase. "?" = `None`/`null` when absent.

| Model | Fields |
|---|---|
| `Job` | `job_id`, `state`, `status` (legacy), `processing_mode`, `format: JobFormat{tier, container?, extension?}`, `stages: Stages{ingest, vision, transcript}` each `Stage{status, started_at?, completed_at?, error?}`, `error?: JobError{code, message, stage?}`, `metadata: dict[str,str]`, `links: dict[str,str]` (`self`, `transcript`, `scenes`, `cancel`, only when applicable), `original_filename?`, `source?`, `duration_seconds?`, `batch_id?`, `created_at?`, `updated_at?`, `completed_at?`, `billing?: Billing{tier, currency, billable_seconds?, estimated_cents?, charged_cents?}`, `estimated_completion_time_seconds?`, `audio_track_count?`, `audio_tracks_completed?`, `audio_track_names` (list), `clip_count?`, `continuous_shoot?`, `upload?: UploadTarget` (create responses only), `request_id?`; derived `is_terminal`, `is_complete` |
| `UploadTarget` | `url`, `method`, `headers`, `resumable_url?`, `expires_in_seconds`, `max_upload_bytes`, `audio_upload_url?`, `audio_track_upload_urls: list[{index, upload_url}]`, `audio_upload_headers` |
| `BatchJob` | `Job` + `index` (clip index). A clip whose job could not be created has `job_id == ""`, `state == "failed"`, `error.code == "INTERNAL_ERROR"` |
| `Batch` | `batch_id`, `mode`, `jobs: list[BatchJob]`, `request_id?` |
| `Scene` | `index`, `start_time`, `end_time` (seconds, float), `description?`, `objects: list[str]`, `color_palette: list[str]`, `shot_type?`, `shot_angle?` |
| `TranscriptSegment` | `start_time`, `end_time` (seconds, float), `text`, `speaker?` (an entry of `speakers`, or none) |
| `TranscriptTrack` | `track_index`, `track_name?`, `status?`, `language?`, `speakers`, `text`, `segments`, `error_code?` |
| `Transcript` | `job_id`, `language`, `speakers: list[str]`, `text`, `segments`, `tracks: list[TranscriptTrack]`, `track_index?`, `track_name?`, `request_id?` |
| `ProcessResult` | `job`, `transcript?`, `scenes?` |
| `Quota` | `api: ApiQuota{available, balance_cents?, held_cents?, available_cents?, pay_as_you_go?, month_usage_seconds?, tier?, volume_threshold_seconds?}`, `request_id?` (legacy desktop fields via the raw accessor) |
| `Pricing` | `currency`, `unit`, `standard: PricingTier`, `raw: PricingTier` (the camera-RAW tier), `volume_threshold_seconds`, `min_billable_seconds`, `rounding?`, `request_id?` |
| `PricingTier` | `vision_cents_per_hour`, `transcript_cents_per_hour`, `volume_vision_cents_per_hour`, `volume_transcript_cents_per_hour`, `all_cents_per_hour`, `volume_all_cents_per_hour` |
| `PriceEstimate` | `cents`, `usd`, `currency`, `billable_seconds`, `duration_seconds?`, `tier`, `mode`, `audio_tracks`, `prior_usage_seconds`, `request_id?` |
| `Formats` | `standard`, `audio_only`, `raw: {r3d, braw, arri}` (bools), `raw_extensions`, `blocked`, `unknown_extensions?`, `limits: {standard_max_bytes?, raw_max_bytes?, max_duration_sec?, upload_url_expiry_seconds?}`, `request_id?` |
| `WebhookEvent` | `id` (the `webhook-id` header), `type`, `timestamp`, `data: Job` |
| `WebhookDelivery` | `id`, `job_id`, `event_type`, `url_host?`, `status`, `attempts`, `last_status?`, `last_error?`, `disabled`, `delivered_at?`, `created_at?` |
| `WebhookTestResult` | `delivered`, `status_code`, `latency_ms?`, `error?` |

Collections without their own model are plain lists: `jobs.scenes()` returns `list[Scene]` /
`Scene[]` and `webhooks.list_deliveries()` returns `list[WebhookDelivery]` / `WebhookDelivery[]`
(in `conformance/requests.json` the single `expected_result` key `scenes` / `deliveries` names that
list).

Normalisation rules (pinned by `conformance/job_states.json` and `conformance/transcript_parsing.json`):

* `state`: kept verbatim; the pre-rename value `uploading` normalises to `awaiting_upload`; a missing
  `state` is `""`. Known values: `queued`, `awaiting_upload`, `processing`, `completed`, `failed`,
  `cancelled`, `expired`. `is_terminal` = state ∈ {completed, failed, cancelled, expired};
  `is_complete` = state == completed. Unknown values are neither.
* A missing stage is `Stage(status="")`, never null, so `job.stages.vision.status` is always safe.
* `metadata` and `links` are always maps (empty when absent); list fields are always lists.
* Times are floats in seconds (`12` → `12.0`). Timestamps (`created_at`, …) are RFC 3339 strings.
* Scenes: `startTime`/`endTime`, falling back to the deprecated `startTs`/`endTs`.
* Transcript segments: `speaker` falls back to `"Speaker {speakerTag}"` when only the deprecated
  `speakerTag` is present; `speakerTag` itself is not exposed. Transcript `text` falls back to the
  segment texts joined by single spaces when absent.

### 5.2 `jobs.get` and `include`

The API's default representation embeds `processedData` (every scene and transcript entry). The SDK
sends `include=none` by default because results have typed endpoints (`transcript`, `scenes`) and the
embedded copy can be megabytes per poll. Pass `include="scenes,transcript"` to get it; it is then
available through the raw accessor.

### 5.3 Metadata passthrough

`metadata` is accepted on `jobs.create`, `jobs.create_upload`, `jobs.create_from_url`, `process` and
`batches.create` (batch-level, plus per-clip in independent mode), sent verbatim, and echoed as
`job.metadata` (always a map) on every Job, list item and webhook `data`. The SDK does not validate the
limits (16 keys, key 1–40 chars, value ≤ 512 chars); the server answers 400 `INVALID_REQUEST` with
`param` = `metadata` or `metadata.<key>`, raised as `InvalidRequestError`.

### 5.4 Raw access (forward compatibility)

| Language | Raw wire JSON |
|---|---|
| Python | `model.to_dict()` (the decoded JSON object, unchanged) |
| TypeScript | the returned object *is* the wire object plus normalised fields; unknown keys are present |
| Go | `model.RawJSON()` (`json.RawMessage`) |
| Rust | `#[serde(flatten)] pub extra: serde_json::Map<String, Value>` on each model |
| Ruby | `model.to_h` |

The accessor is never called `raw`: `Pricing.raw` is the camera-RAW price tier.

---

## 6. Errors

### 6.1 Hierarchy

```
FrameQueryError                       base of everything the SDK raises
├── APIError                          any failed API call; fallback for unknown codes/statuses
│   ├── InvalidRequestError           400 / 413 / 415 / 422 (`param` names the field)
│   ├── AuthenticationError           401 (also raised locally when no key is configured)
│   ├── InsufficientCreditsError      402
│   ├── PermissionDeniedError         403
│   ├── NotFoundError                 404 NOT_FOUND
│   ├── ResultsUnavailableError       404 RESULTS_UNAVAILABLE (`reason`, `stage`, …): stop polling
│   ├── ConflictError                 409 (JOB_NOT_CANCELLABLE, IDEMPOTENCY_IN_PROGRESS)
│   ├── ResultsNotReadyError          409 RESULTS_NOT_READY (`retry_after`): retry later
│   ├── RateLimitError                429 (`retry_after`)
│   ├── InternalServerError           5xx
│   └── APIConnectionError            no HTTP response (DNS, TCP, TLS, reset)
│       └── APITimeoutError           request timed out
├── JobFailedError                    process(): state failed or expired (`job`, `code`, `stage`)
├── JobCancelledError                 process(): state cancelled (`job`)
├── WaitTimeoutError                  jobs.wait()/process() deadline passed (`job` = last seen); Python: also a `TimeoutError`
├── UploadError                       the GCS upload failed (`status`, `offset`)
└── WebhookVerificationError          bad signature/headers/timestamp (`reason`)
```

`ResultsUnavailableError` and `ResultsNotReadyError` deliberately do not inherit from
`NotFoundError`/`ConflictError`: "no such job", "never coming" and "not yet" need different handling,
and a broad `except NotFoundError` must not swallow a skipped stage.

### 6.2 Fields on every `APIError`

| Field | Python | TS | Source |
|---|---|---|---|
| message | `message` (also `str(err)`) | `message` | body `error`, else `HTTP <status>` (non-JSON body: first 200 chars of text) |
| HTTP status | `status` | `status` | `None`/`null` for connection errors |
| code | `code` | `code` | body `code` (stable; `None` when absent) |
| doc URL | `doc_url` | `docUrl` | body `docUrl`, else `https://framequery.com/docs/errors#<code>` when a code exists |
| param | `param` | `param` | body `param` |
| request id | `request_id` | `requestId` | body `requestId`, else the `X-Request-Id` response header |
| retry after | `retry_after` (float s) | `retryAfter` (seconds) | `Retry-After` header (delta-seconds or HTTP date) |
| body | `body` | `body` | decoded JSON (dict) or `None` |
| headers | `headers` | `headers` | response headers |

`ResultsUnavailableError` adds `reason`, `state`, `stage`, `stage_status`, `error_code`, `track_index`.
`ResultsNotReadyError` adds `state`, `stage`, `stage_status`. Extra body fields
(`maxUploadBytes`, `maxActiveJobs`, `jobId`, …) stay readable through `body`.

### 6.3 Code → class mapping

The code decides first; the status decides when the code is missing or unknown.

| `code` | HTTP | Class | Retried by the SDK? |
|---|---|---|---|
| `INVALID_REQUEST` | 400 | `InvalidRequestError` | no |
| `INVALID_URL` | 400 | `InvalidRequestError` | no |
| `URL_NOT_ALLOWED` | 400 | `InvalidRequestError` | no |
| `INVALID_CALLBACK_URL` | 400 | `InvalidRequestError` | no |
| `FILE_TOO_LARGE` | 413 | `InvalidRequestError` | no |
| `UNSUPPORTED_FORMAT` | 415 | `InvalidRequestError` | no |
| `IDEMPOTENCY_BODY_MISMATCH` | 422 | `InvalidRequestError` | no |
| `UNAUTHORIZED` | 401 | `AuthenticationError` | no |
| `INSUFFICIENT_CREDITS` | 402 | `InsufficientCreditsError` | no |
| `INSUFFICIENT_SCOPE` (reserved) | 403 | `PermissionDeniedError` | no |
| `ACCOUNT_SUSPENDED` | 403 | `PermissionDeniedError` | no |
| `NOT_FOUND` | 404 | `NotFoundError` | no |
| `RESULTS_UNAVAILABLE` | 404 | `ResultsUnavailableError` | no |
| `JOB_NOT_CANCELLABLE` | 409 | `ConflictError` | no |
| `IDEMPOTENCY_IN_PROGRESS` | 409 | `ConflictError` | yes (after `Retry-After`, same key) |
| `RESULTS_NOT_READY` | 409 | `ResultsNotReadyError` | no (it is a polling signal; see `jobs.wait`) |
| `RATE_LIMITED` | 429 | `RateLimitError` | yes |
| `TOO_MANY_ACTIVE_JOBS` | 429 | `RateLimitError` | yes (`Retry-After: 30`) |
| `THROTTLED` | 429 | `RateLimitError` | no in practice (`Retry-After: 3600` exceeds the 60 s cap) |
| `INTERNAL_ERROR` | 500 | `InternalServerError` | only when retry-safe (section 7) |
| `SERVICE_UNAVAILABLE` | 503 | `InternalServerError` | yes |

Status fallback for missing/unknown codes: 400/413/415/422 → `InvalidRequestError`, 401 →
`AuthenticationError`, 402 → `InsufficientCreditsError`, 403 → `PermissionDeniedError`, 404 →
`NotFoundError`, 409 → `ConflictError`, 429 → `RateLimitError`, ≥ 500 → `InternalServerError`,
anything else → `APIError`.

Job and stage failure codes (`job.error.code`, `stages.*.error.code`: `VALIDATION_FAILED`,
`INSUFFICIENT_CREDITS`, `INGEST_FAILED`, `FETCH_FAILED`, `EXTERNAL_AUDIO_FAILED`, `VISION_FAILED`,
`CONTENT_BLOCKED`, `TRANSCRIPT_FAILED`, `PROCESSING_FAILED`, `EXPIRED`, `CANCELLED`) are data on the
Job, not exceptions, except that `process()` copies them onto `JobFailedError.code`.

---

## 7. Retries and idempotency

### 7.1 Policy

`max_retries` (default **3**, so at most 4 attempts) applies per API call.

| Outcome | Retried when |
|---|---|
| 429 (any code), 503 | always: the server did not act on the request |
| 409 `IDEMPOTENCY_IN_PROGRESS` | always (only possible on a request that carries a key) |
| connection error, timeout, 408, 500, 502, 504 | only if the request is **retry-safe**: `GET`, or a `POST` that carries an `Idempotency-Key` |
| any other status | never |

`POST /jobs/{id}/cancel` and `POST /webhooks/test` carry no idempotency key, so they are retried only on
429/503.

**Delay** before retry *n* (1-based):

* `Retry-After` present → exactly that many seconds. If it exceeds **60 s** the SDK does not retry and
  raises at once (e.g. `THROTTLED`, 3600 s), with `retry_after` set so the caller can schedule it.
* otherwise → `min(8, 0.5 × 2^(n-1)) × (1 − 0.25 × r)`, `r` uniform in [0, 1): 0.375–0.5 s, 0.75–1 s,
  1.5–2 s, 3–4 s, 6–8 s.

When retries are exhausted the last error is raised. Pinned by `conformance/retry.json`.

### 7.2 Idempotency keys

Every create (`POST /jobs`, `/jobs/from-url`, `/jobs/batch`) carries an idempotency key: the caller's
`idempotency_key`, else a fresh UUIDv4 generated once per method call. It is sent **both** as the
`Idempotency-Key` header and the body field `idempotencyKey` (the server requires them to match when
both are present) and reused on every retry of that call, so a retried create replays the original
response (`Idempotent-Replayed: true`) instead of creating a second job. Pass your own key when the
retry crosses process boundaries (a queue worker re-running a task); keys live 24 h.

---

## 8. Waiting (polling)

`jobs.wait(job_id, timeout=7200, poll_interval=None, on_progress=None)`:

1. `GET /jobs/{id}?include=none` immediately.
2. Call `on_progress(job)` after **every** poll, including the terminal one.
3. If `job.is_terminal` → return the Job. `wait()` never raises for `failed`, `cancelled` or `expired`:
   branch on `job.state` (partial results of a failed job stay readable). `process()` is the method that
   raises `JobFailedError` / `JobCancelledError`.
4. Otherwise sleep and repeat. Interval:
   * `poll_interval` when given (fixed);
   * else, when `estimatedCompletionTimeSeconds` > 0: `clamp(eta / 3, 2, 30)`;
   * else backoff `min(30, 2 × 1.5^k)` for the k-th sleep (k from 0): 2, 3, 4.5, 6.75, 10.125, … 30.
   * never sleep past the deadline: `sleep(min(interval, deadline − now))`.
5. If a poll returns a non-terminal Job at or after the deadline → raise `WaitTimeoutError` with the
   last Job. 429/503 during a poll are absorbed by the transport retry (section 7).

`timeout` is seconds in Python (`None` = no deadline) and milliseconds in TS (`timeout`, `pollInterval`).
`awaiting_upload` is not terminal: another process may still upload (the job expires after 1 h).
Pinned by `conformance/polling.json` (the test harness uses a fake clock that only advances in `sleep`).

---

## 9. Uploads (direct to GCS)

`POST /jobs` returns `uploadUrl` (signed PUT), `resumableUploadUrl` (signed POST, may be absent) and
`uploadHeaders`. **Every header in `uploadHeaders` is part of the signature** and is sent verbatim
(including its `Content-Type: application/octet-stream`, `x-goog-content-length-range` and the
precondition `x-goog-if-generation-match: 0`, which lets each signed URL create the object only
once). SDKs never hardcode, add to or filter that set: whatever the API returned is what GCS gets.

* **Sources:** path (string/`PathLike`), binary file object, bytes; TS also `Blob`/`File`,
  `ArrayBuffer`, `Uint8Array`, `ReadableStream<Uint8Array>` and `AsyncIterable<Uint8Array>` (Node
  `Readable`). The size is taken from the file, the buffer, or `file_size_bytes` for streams.
* **Never read the whole file into memory.** Paths and seekable file objects are read chunk by chunk
  at offsets; non-seekable streams keep at most one chunk + 1 byte buffered.
* **Strategy:**
  * size known and ≤ **32 MiB**, or no `resumableUploadUrl` → one `PUT uploadUrl` with
    `uploadHeaders` + `Content-Length`, body streamed from the source (TS: a file-backed `Blob` from
    `fs.openAsBlob` on Node ≥ 19.8; Node 18 reads that ≤ 32 MiB file into one buffer). Retried
    (re-read from offset 0) on network errors, 408, 429 and 5xx when the source is seekable.
  * otherwise → resumable session:
    1. `POST resumableUploadUrl` with `uploadHeaders` + `x-goog-resumable: start`, empty body →
       `201` + `Location: <session URI>`.
    2. `PUT <session URI>` per chunk of **16 MiB** (multiple of 256 KiB; the last may be shorter) with
       `Content-Range: bytes <first>-<last>/<total>` (`/*` while a stream's total is unknown; the
       chunk that reaches EOF carries the total).
    3. `308` → the next offset is the `Range: bytes=0-<n>` end + 1 (no `Range` → 0), so a partially
       persisted chunk is resent from where GCS stopped. `200`/`201` → done.
    4. Network error, 408, 429 or 5xx → back off (section 7.1 formula), then query the session with
       `PUT <session URI>`, empty body, `Content-Range: bytes */<total or *>`; `308` gives the offset to
       resume from, `200`/`201` means the upload already finished. Up to 5 consecutive failures
       without progress, then `UploadError`.
    5. Any other status (403 signature, 404/410 expired session, 400) → `UploadError`, except 412.
* **412 Precondition Failed** (single `PUT`, session start, a chunk or a status query) means the
  object already exists: the precondition header makes the signed URL single-use, so a retry whose
  first response was lost, or a replayed create (same idempotency key) whose upload already landed,
  gets 412. The upload is complete, not failed; progress reports `(total, total)` when the total is
  known. Without this a lost response would surface as an error and invite a duplicate job.
* **No `uploadUrl` in the create response** means a replayed create whose upload URLs expired (1 h).
  `create()` then reads the job: it returns it unless it is `awaiting_upload` or `expired`, where it
  raises `UploadError` naming the job and asking for a new idempotency key.
* No `Authorization` header, no SDK default headers and none of the HTTP stack's defaults (headers,
  auth, cookies of a caller-supplied `httpx` client) are sent to GCS; only `uploadHeaders` (on the
  single `PUT` and the session-start `POST`, never on session-URI requests), `Content-Length`,
  `Content-Range`, `x-goog-resumable` and the user agent. Python builds these requests itself
  instead of with `http_client.build_request` and sends them with `auth=None`; TS passes only these
  headers to `fetch` (the runtime may add its own transport headers such as `accept-encoding`).
* `fileSizeBytes` is sent on create whenever the size is known, so oversize files fail fast with 413.
* A single `PUT` of a non-seekable stream (no `resumableUploadUrl`) cannot be re-read, so it is not
  retried; it is sent without `Content-Length` (chunked) unless `file_size_bytes` was given, and
  reports progress once, with the number of bytes streamed.
* Audio tracks (upload flow): each `audio_tracks[i].file` is uploaded with one streamed `PUT` to
  `audioTrackUploadUrls[i]` with `audioUploadHeaders`, **before** the main file (processing starts
  when the main upload lands, so the tracks are already there).
* `UploadError.status` is the last HTTP status, or `None`/`null` when GCS never answered.
* `on_upload_progress(bytes_sent, total_bytes)` fires after each chunk GCS acknowledges (`total` is
  `None` until a stream ends).
* Chunk size and threshold are options on `jobs.create` / `process`: `chunk_size` / `chunkSize`
  (rounded up to a 256 KiB multiple) and `resumable_threshold` / `resumableThreshold` (bytes).

Pinned by `conformance/uploads.json`.

---

## 10. Pagination

`jobs.list(state=None, limit=None, cursor=None)`:

* Python sync: returns the first `JobPage` (fetched eagerly, so errors raise at the call). Iterating the
  page yields every Job across all pages; `page.data`, `page.has_more`, `page.next_cursor`,
  `page.request_id`, `page.next_page()`, `page.iter_pages()`.
* Python async: returns an `AsyncJobPager`: `async for job in fq.jobs.list()` walks every page;
  `await fq.jobs.list()` gives the first page.
* TS: returns a `JobPagePromise`, both `await`-able (first `JobPage`) and `AsyncIterable<Job>`
  (`for await` walks every page). `JobPage` has `data`, `hasMore`, `nextCursor`, `requestId`,
  `hasNextPage()`, `getNextPage()`, `iterPages()`.
* Rules: request the next page with `cursor=<nextCursor>` and the same `state`/`limit`; continue while
  `hasMore` is true **even if a page is short or empty**; stop when `hasMore` is false or `nextCursor` is
  null. Pinned by `conformance/pagination.json`.

---

## 11. Transcripts

* `jobs.transcript(job_id)` → `Transcript` (JSON). `track=N` selects one audio track of a multi-track
  job; without it multi-track jobs fill `tracks[]`.
* Exports are rendered by the server so every SDK produces identical files:
  `jobs.transcript(job_id, format="srt" | "vtt" | "txt", track=None)` → string. Multi-track jobs need
  `track` for text formats (server 400 otherwise).
* 409 `RESULTS_NOT_READY` → `ResultsNotReadyError` (retry after `retry_after` or wait for the job);
  404 `RESULTS_UNAVAILABLE` → `ResultsUnavailableError` (`reason` says why; never retry).

---

## 12. Webhooks

Standard Webhooks (<https://www.standardwebhooks.com>), implemented in-SDK with the standard library
(HMAC-SHA256; WebCrypto in TS), no extra dependency:

1. Read `webhook-id`, `webhook-timestamp`, `webhook-signature` case-insensitively from the headers
   (a `dict`, `Mapping`, framework header object, fetch `Headers`, or Node `IncomingHttpHeaders`).
   Missing → `WebhookVerificationError(reason="missing_header")`.
2. Timestamp: integer Unix seconds, else `invalid_timestamp`. Reject when `now − ts > 300`
   (`timestamp_too_old`) or `ts − now > 300` (`timestamp_too_new`); exactly 300 s is accepted.
   `tolerance` is configurable.
3. Secret: strip the `whsec_` prefix if present, base64-decode (invalid → `invalid_secret`).
4. Expected = base64(HMAC-SHA256(key, `"{id}.{timestamp}.{payload}"`)) over the **raw body bytes**.
5. The header is a space-separated list of `<version>,<signature>`. Only `v1` entries are compared,
   in constant time; any match passes (two entries during the 24 h secret-rotation window). No match →
   `invalid_signature`.

`verify(payload, headers, secret=None, tolerance=300)` returns nothing (or raises); `unwrap(...)`
verifies, then parses the body into a `WebhookEvent` whose `id` is `webhook-id` (stable across retries
of one event: dedupe on it). A verified body that is not a JSON object raises
`WebhookVerificationError(reason="invalid_payload")`; no secret at all is `invalid_secret`. `secret` defaults to the client's `webhook_secret` /
`FRAMEQUERY_WEBHOOK_SECRET`; the standalone functions need no API key. Event types: `job.completed`,
`job.failed`, `job.cancelled`, `webhook.test`; unknown types are kept as strings. Respond 2xx within
10 s and do the work asynchronously. Pinned by `conformance/webhooks.json` (HMACs computed by
`conformance/generate.py`).

---

## 13. MCP server: `@framequery/mcp` (implemented in [mcp/](./mcp))

A stdio MCP **action** server, TypeScript, thin over this TS SDK, runnable with `npx -y @framequery/mcp`,
documented for Claude Desktop, Claude Code and Cursor (plan §15; detailed spec in the DX review §5).

| Tool | SDK call | Billable | Annotations |
|---|---|---|---|
| `process_video` | `jobs.createFromUrl`, or `jobs.createUpload` then `jobs.create` (same idempotency key, resumable upload in the background); returns at once, never waits | yes | `openWorldHint`, `idempotentHint` |
| `wait_for_job` | `jobs.wait` with a ≤ 50 s deadline + MCP progress notifications | no | `readOnlyHint` |
| `get_job` | `jobs.get` (`include=none`) | no | `readOnlyHint` |
| `get_transcript` | `jobs.transcript` (compact text, paged by time, `maxChars` budget) | no | `readOnlyHint` |
| `get_scenes` | `jobs.scenes` (paged, selectable fields) | no | `readOnlyHint` |
| `list_jobs` | `jobs.list` | no | `readOnlyHint` |
| `get_balance` | `quota.get` | no | `readOnlyHint` |
| `estimate_cost` | `pricing.estimate` | no | `readOnlyHint` |
| `cancel_job` | `jobs.cancel` | no | `destructiveHint` |

SDK requirements it relies on (all met by 0.2): `wait()` with a deadline that returns the last Job
instead of hanging, an `on_progress` hook, deterministic idempotency keys supplied by the caller
(the MCP derives them from `sha256(source + size + mtime + mode)`), typed errors with `code`/`docUrl`
for `isError` results, streaming uploads, and a browser-safe core. Env: `FRAMEQUERY_API_KEY`,
`FRAMEQUERY_BASE_URL`, `FRAMEQUERY_ALLOWED_DIRS`, `FRAMEQUERY_MAX_SPEND_CENTS`,
`FRAMEQUERY_MAX_JOB_MINUTES`, `FRAMEQUERY_MAX_ACTIVE_JOBS`, `FRAMEQUERY_READ_ONLY`.

---

## 14. Notes for the Go/Rust/Ruby ports

* **Conformance first.** Load every `conformance/*.json` file and every case; fail the suite if a file
  or case is skipped (both reference suites assert this). Fixture keys are snake_case; class names are
  the canonical names from section 6.1.
* **Go:** one `*framequery.APIError` type with `Status`, `Code`, `Message`, `DocURL`, `Param`,
  `RequestID`, `RetryAfter time.Duration`, `Body`, plus sentinels for the class names
  (`ErrInvalidRequest`, `ErrAuthentication`, `ErrInsufficientCredits`, `ErrPermissionDenied`,
  `ErrNotFound`, `ErrResultsUnavailable`, `ErrConflict`, `ErrResultsNotReady`, `ErrRateLimit`,
  `ErrInternalServer`, `ErrConnection`, `ErrTimeout`) so `errors.Is(err, framequery.ErrRateLimit)`
  works; `errors.As` gives the details. `JobState` is a `string` type with constants; unknown values
  are just strings. `ListAutoPaging` returns `iter.Seq2[Job, error]` (Go 1.23). Uploads read with
  `io.ReaderAt` (`*os.File`) and `io.SectionReader` per chunk; plain `io.Reader` sources use the
  one-chunk buffer. `Wait` honours `ctx` cancellation in addition to its deadline.

  As built (0.2.0, Go 1.22+, standard library only):
  * The tree's root and `APIError` class are the sentinels `ErrFrameQuery` (every SDK error matches
    it) and `ErrAPI` (every `*APIError`); `ErrTimeout` also matches `ErrConnection`.
    `APIError.Kind()` returns the most specific sentinel and `HasRetryAfter()` tells a missing
    `Retry-After` from `0`. The `ResultsUnavailableError` / `ResultsNotReadyError` extras are
    fields on `APIError` (`Reason`, `State`, `Stage`, `StageStatus`, `ErrorCode`, `TrackIndex`).
    The other classes are types: `*JobFailedError`, `*JobCancelledError`, `*WaitTimeoutError`,
    `*UploadError`, `*WebhookVerificationError`. A cancelled `ctx` returns the context's error.
  * `ListAutoPaging` returns `func(yield func(Job, error) bool)`: the exact shape of
    `iter.Seq2[Job, error]` without importing `iter`, so the module still builds on Go 1.22 and Go
    1.23+ callers range over it. `Jobs.List` returns the first `*JobPage` (`NextPage(ctx)`).
  * `Process(ctx, src string, p)` takes a URL or a file path; `ProcessReader(ctx, r, p)` uploads any
    `io.Reader` (Go has no union type for "path, file object, bytes or stream").
    `Jobs.GetWithParams` carries `include`.
  * Absent optional strings are `""`; absent optional numbers and booleans are `nil` pointers
    (`framequery.Ptr(1)` builds one); maps and slices are never nil. An unknown upload total is
    reported as `-1` (like `http.Request.ContentLength`), not `null`.
  * Models implement `json.Unmarshaler` (lenient: a field of the wrong type is absent) and keep the
    wire JSON for `RawJSON()`. `VerifyWebhook` takes `http.Header` (case-insensitive, also for
    hand-built maps); `WithTolerance` changes the window.
* **Rust:** `Error::Api(ApiError)` with `kind: ErrorKind` (`#[non_exhaustive]`, one variant per class)
  and `code: ErrorCode` (`#[non_exhaustive]`, `Unknown(String)` variant); `JobState::Unknown(String)`.
  Async on tokio + reqwest (`rustls`), streaming bodies via `reqwest::Body::wrap_stream`; `list()`
  returns a `Stream` (`into_stream()`); builders for optional params. Webhooks with `hmac` + `sha2` +
  `base64` + `subtle::ConstantTimeEq`.

  As built (0.2.0):
  * `ApiError` is a struct with accessors (`kind()`, `status()`, `code()`, `message()`, `doc_url()`,
    `param()`, `request_id()`, `retry_after()`, `body()`, `headers()`, plus `reason()`, `state()`,
    `stage()`, `stage_status()`, `error_code()`, `track_index()`) over a boxed inner value, so
    `Error` stays small. The base `APIError` class is `ErrorKind::Other`; `APITimeoutError` is
    `ErrorKind::Timeout` and `ErrorKind::is_connection()` is true for it (its parent class). The
    non-API classes are the variants `JobFailed`, `JobCancelled`, `WaitTimeout`, `Upload`,
    `WebhookVerification` (`reason()` is a `WebhookErrorReason` enum with `as_str()`).
  * Every builder implements `IntoFuture`, so `.await` works without `.send()`. The required
    argument is positional: `create(file)`, `create_upload(file_name)`, `create_from_url(url)`,
    `estimate(duration_seconds)`; `list()` and `list_deliveries()` take only builder options.
    `list().into_stream()` returns a named `JobStream` (`Stream<Item = Result<Job>>` with an inherent
    `next()`); `list().await` is the first `JobPage` (`next_page()`).
  * Uploads take an `UploadSource` (`path`, `bytes`, or `reader(AsyncRead, Option<len>)`; `&str`,
    `PathBuf` and `Vec<u8>` convert). `process()` takes a `Source`: a `&str`/`String` starting with
    `http(s)://` is a URL, anything else a path. Progress totals are `Option<u64>` (`None` while a
    stream's size is unknown). Uploads always use their own reqwest client (no default headers,
    cookies or redirects), whatever `http_client(...)` configured.
  * `extra` holds only the fields the model did not read (`statusHistory`, `processedData`, ...);
    models implement `Deserialize` (lenient: a wrong-typed field is absent) and `Serialize` back to
    the wire names. `WebhookEvent.r#type` is the event type. `webhooks::verify` takes any `Headers`
    (`http::HeaderMap`, string maps, name-value slices); `verify_with` / `unwrap_with` take a
    tolerance and a fixed "now". `FrameQuery` is an alias of `Client`.
  * Logging is `tracing` events (`framequery.request`, `framequery.request.retry`,
    `framequery.upload.request`); a library does not install a subscriber, so `FRAMEQUERY_LOG` does
    not apply. The user agent is `framequery-rust/0.2.0 (rust; <os>)` (the compiler version is not
    known at run time without a build script).
  * The conformance suite is in-crate (`src/tests/`) so it can swap the HTTP transport and the clock
    without public test hooks.
* **Ruby:** sync, `Net::HTTP` (no runtime deps), keyword args, `FrameQuery::Error` hierarchy with the
  canonical names under `FrameQuery::` (`FrameQuery::RateLimitError`, …), `auto_paging_each`,
  `OpenSSL::HMAC` + `Rack::Utils.secure_compare`-style constant-time compare (implement it locally).

  As built (0.2.0, Ruby 3.1+, CI-tested on 3.1-3.4):
  * `FrameQuery::Error` is the root and `FrameQuery::FrameQueryError` an alias of it, so every
    canonical class name resolves under `FrameQuery::`.
  * `jobs.list` returns the first `JobPage`: `each` walks that page (Enumerable),
    `auto_paging_each` walks every page (an Enumerator without a block), and a block passed to
    `jobs.list` auto-pages. `jobs.wait` and `process` take the progress callback as `on_progress:`
    or a block; `jobs.create` takes `on_upload_progress:` or a block.
  * Upload sources: a `String`/`Pathname` is a path (as Python's `str`); in-memory bytes go through
    `StringIO`. Seekable IOs (`File`, `StringIO`, `Tempfile`) are read at offsets; other IOs and
    Enumerables of String chunks are streams. A stream's single `PUT` is sent with
    `Transfer-Encoding: chunked`. Requests use a `Net::HTTPGenericRequest` subclass that never adds
    Net::HTTP's default `Content-Type: application/x-www-form-urlencoded` (it would break signed
    uploads); storage requests send `Content-Length: 0` explicitly when there is no body, and
    `Net::HTTP#max_retries` is 0 (Net::HTTP would otherwise re-send a PUT once on its own with an
    already consumed body stream, truncating a streamed upload).
  * Predicates are `terminal?` / `complete?` with `is_terminal` / `is_complete` aliases;
    `UploadTarget#method` returns the upload method (with an argument it is still `Object#method`).
  * Webhook headers may be a Hash (any case), Rails `request.headers` or a Rack env
    (`HTTP_WEBHOOK_ID`); `verify`/`unwrap` take `tolerance:` and `now:`. Base64 uses
    `pack("m0")`/`unpack1("m0")` (strict) because the `base64` gem is not a default gem from 3.4.
  * No `logger` require (it warns on 3.4): `logger:` takes any object with `debug`/`info`, and
    `FRAMEQUERY_LOG` uses a tiny built-in stderr logger.
  * The suite is Minitest (`bundle exec rake test`): every conformance case, unit tests, and a
    real-socket test of the bytes Net::HTTP sends. The Ruby port was written on a machine without
    Ruby and is verified in CI only.
* **All:** the README skeleton is the same (install → ≤ 10-line quickstart → URL jobs → uploads →
  webhooks → errors → configuration); the user agent is `framequery-<lang>/<version> (...)`; the 0.1
  APIs (`process_url`, `get_job`, `get_quota`, `upload`, `list_jobs`) are removed, not aliased: their
  return types changed shape, so aliases would compile and then misbehave.

---

## 15. Deviations from the plan and the DX review (decided here)

| Topic | Plan / DX review | 0.2 decision | Why |
|---|---|---|---|
| Result method names | DX §6.1: `get_transcript`, `get_scenes` | `transcript`, `scenes` | the H1 brief's names; reads naturally (`fq.jobs.transcript(id)`); the MCP keeps `get_*` tool names |
| `wait()` on failure | DX §6.2: raises `JobFailedError` / `JobCancelledError` | returns the terminal Job; `process()` raises | partial results: a failed job can still have a completed transcript; the API says "branch on `state`" |
| Error classes | DX §6.2: `BadRequestError`, `UnprocessableEntityError`, … | `InvalidRequestError` (400/413/415/422), plus `ResultsNotReadyError` / `ResultsUnavailableError` | H1 brief; one class for "fix your request" with `param`; the two results errors need distinct handling |
| Default retries | DX §6.2: 2 | 3 | H1 brief |
| Retry-After cap | DX: 60 s cap | larger values are not retried at all; raised with `retry_after` | sleeping an hour inside a library call is never what the caller wants |
| Processing-mode param | DX §6.1: `mode=` | `processing_mode=` everywhere (incl. the estimate's `mode` query) | batch create has both `mode` and `processingMode` |
| `jobs.get` default | API default embeds `processedData` | SDK sends `include=none` | results have typed endpoints; DX §3C already asks SDKs to send `include=none` |
| 0.1 aliases | DX §6.4: thin deprecated aliases for one minor | removed | the return shapes changed; an alias that silently returns a different shape is worse than an `AttributeError` |
| Webhook library | DX §4.7: Standard Webhooks reference libs | implemented in-SDK (~60 lines, stdlib/WebCrypto) | zero extra dependencies; identical behaviour pinned by the fixture |
| Raw-response access | DX §6.2: `with_raw_response` | not in 0.2; `request_id` on models and errors, raw JSON via section 5.4 | scope; additive later |
| Word timings, `speakerLabels`, `maxLineChars` | DX D1/D16 | not exposed | not in `openapi.yaml` (the contract wins) |
| Audio-tracks endpoints | in the API | not wrapped | the transcript endpoint covers them |
| Upload 412 | not covered | treated as "already uploaded" (section 9) | the signed headers carry `x-goog-if-generation-match: 0`; a retried PUT whose first response was lost must not fail |
| "billing" resource name | H1 brief lists `billing` | `fq.quota.get()` (balance) + `job.billing` + `fq.pricing` | nouns come from the contract: `GET /quota`, operationId `getQuota` |
