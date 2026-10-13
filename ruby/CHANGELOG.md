# Changelog

## 0.2.0

A rewrite against the public API contract (`openapi.yaml`) and the cross-language
[DESIGN.md](../DESIGN.md), at parity with the Python and TypeScript SDKs 0.2.0. **Breaking**: the
0.1 methods are removed, not aliased, because their return shapes changed. Requires Ruby 3.1+.

### Fixed

- Transcript segment times were always `0.0`: 0.1 read `StartTime`/`EndTime`/`Text` while the API
  sends camelCase `startTime`/`endTime`/`text`, and scenes had no start time. Models now read the
  wire names (scenes fall back to the deprecated `startTs`/`endTs`).

### Changed

- Resource-oriented surface: `client.jobs.create/create_upload/create_from_url/get/list/wait/
  cancel/transcript/scenes`, `client.batches.create`, `client.pricing.get/estimate`,
  `client.formats.list`, `client.quota.get`, `client.webhooks.verify/unwrap/list_deliveries/
  send_test`, `client.process`, and `FrameQuery::Webhooks.verify/unwrap`. 0.1 → 0.2:
  `process_url(u)` → `process(u)`; `upload(path)` → `jobs.create(path)`; `get_job(id)` →
  `jobs.get(id)`; `list_jobs(...)` → `jobs.list(...)`; `get_quota` → `quota.get`;
  `create_batch(clips)` → `batches.create(clips)`.
- Attribute names are the wire names in snake_case (`job.job_id`, not `job.id`). Completion is
  decided by `job.state` (`job.terminal?`, `job.complete?`); `job.status` is the legacy string.
- `jobs.wait` returns the terminal Job (it never raises for `failed`); `process` raises
  `JobFailedError` / `JobCancelledError`.
- The error tree mirrors the other SDKs: `FrameQuery::Error` → `APIError` → `InvalidRequestError`,
  `AuthenticationError`, `InsufficientCreditsError`, `PermissionDeniedError`, `NotFoundError`,
  `ResultsUnavailableError`, `ConflictError`, `ResultsNotReadyError`, `RateLimitError`,
  `InternalServerError`, `APIConnectionError` → `APITimeoutError`; plus `JobFailedError`,
  `JobCancelledError`, `WaitTimeoutError`, `UploadError`, `WebhookVerificationError`.
  `FrameQuery::TimeoutError` (0.1) is now `WaitTimeoutError`.
- Defaults: 60 s request timeout, 3 retries, 2 h wait deadline. A missing API key is no longer a
  construction error (keyless endpoints and webhook verification work without one).
- `jobs.get` sends `include=none`; results come from `jobs.transcript` / `jobs.scenes`.

### Added

- Retries honouring `Retry-After`, with automatic idempotency keys on every create.
- Streaming, resumable uploads straight to Google Cloud Storage from a path, a seekable IO, a
  read-only IO or an Enumerable of String chunks, with progress callbacks and extra audio tracks.
  Storage requests carry exactly the signed headers the API returned (no invented Content-Type); a
  412 from storage completes the upload instead of failing.
- `JobPage#auto_paging_each` (and a block on `jobs.list`) walks every page.
- Server-rendered transcript exports: `jobs.transcript(id, format: "srt" | "vtt" | "txt")`.
- Standard Webhooks verification with `OpenSSL::HMAC` and a constant-time compare; headers from a
  Hash, Rails `request.headers` or a Rack env.
- Batches, price table and estimates, formats, metadata passthrough, `to_h` with the wire JSON on
  every model, `logger:` / `FRAMEQUERY_LOG`.
- Test suite (Minitest) runs every case of the shared `conformance/*.json` fixtures, plus unit
  tests and a real-socket upload test.

## 0.1.0

Initial release.
