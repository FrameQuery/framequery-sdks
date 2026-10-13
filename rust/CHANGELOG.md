# Changelog

## 0.2.0

A rewrite against the public API contract (`openapi.yaml`) and the cross-language
[DESIGN.md](../DESIGN.md), at parity with the Python and TypeScript SDKs 0.2.0. **Breaking**: the
0.1 methods are removed, not aliased, because their return shapes changed.

### Fixed

- Transcript segment times were always `0`: 0.1 deserialized `StartTime`/`EndTime`/`Text` while the
  API sends camelCase `startTime`/`endTime`/`text`, and scenes had no start time. Models now read
  the wire names (scenes fall back to the deprecated `startTs`/`endTs`).

### Changed

- Resource-oriented surface: `client.jobs().create/create_upload/create_from_url/get/list/wait/
  cancel/transcript/transcript_text/scenes`, `client.batches().create`,
  `client.pricing().get/estimate`, `client.formats().list`, `client.quota().get`,
  `client.webhooks().verify/unwrap/list_deliveries/send_test`, `client.process(source)`, and the
  free functions `framequery::webhooks::verify/unwrap`. Calls with options are builders that can be
  `.await`ed directly. 0.1 → 0.2: `Client::new(key)` → `Client::builder().api_key(key).build()?`;
  `process_url(u, opts)` → `process(u)`; `upload(path, opts)` → `jobs().create(path)`;
  `get_job(id)` → `jobs().get(id)`; `list_jobs(..)` → `jobs().list()`; `get_quota()` →
  `quota().get()`; `create_batch(opts)` → `batches().create(clips)`.
- One `Error` enum mirroring the cross-language class tree: `Error::Api(ApiError)` with
  `kind()` (`ErrorKind`, `#[non_exhaustive]`) and `code()` (`ErrorCode` with `Unknown(String)`),
  plus `JobFailed`, `JobCancelled`, `WaitTimeout`, `Upload`, `WebhookVerification`.
- Field names are the wire names in `snake_case` (`job.job_id`, not `job.id`). Completion is decided
  by `job.state` (`JobState`, with `Unknown(String)`); `job.status` is the legacy string.
- `jobs().wait()` returns the terminal Job (never an error for `failed`); `process()` returns
  `Error::JobFailed` / `Error::JobCancelled`.
- Defaults: 60 s per request attempt, 3 retries, 2 h wait deadline. A missing API key is no longer
  a construction error (keyless endpoints and webhook verification work without one).
- TLS is rustls (no OpenSSL); reqwest default features are off.

### Added

- Retries honouring `Retry-After`, with automatic idempotency keys on every create.
- Streaming, resumable uploads straight to Google Cloud Storage from a path, bytes or any
  `AsyncRead` (`UploadSource`), with progress callbacks and extra audio tracks. Storage requests use
  a separate client and carry exactly the signed headers the API returned; a 412 from storage
  completes the upload instead of failing.
- `jobs().list().into_stream()`: a `Stream` of every job across pages; `JobPage::next_page()`.
- Server-rendered transcript exports: `jobs().transcript_text(id, Format::Srt)`.
- Standard Webhooks verification with `hmac` + `sha2` + `base64` + `subtle` (constant time).
- Batches, price table and estimates, formats, metadata passthrough, unknown fields kept in
  `extra`, `serde` support on every model, `tracing` events, `Client` is `Clone`.
- Test suite runs every case of the shared `conformance/*.json` fixtures, plus a real-socket test of
  the exact headers storage receives.

## 0.1.1

Initial release.
