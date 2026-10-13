# Changelog

## 0.2.0

A rewrite against the public API contract (`openapi.yaml`) and the cross-language
[DESIGN.md](../DESIGN.md), at parity with the Python SDK 0.2.0. **Breaking**: the 0.1 methods are
removed, not aliased, because their return shapes changed.

### Fixed

- Transcript segment times were always `0`: 0.1 read `StartTime`/`EndTime`/`Text` while the API
  sends camelCase `startTime`/`endTime`/`text`. Models now read the wire names.

### Changed

- Resource-oriented surface: `fq.jobs.create/createUpload/createFromUrl/get/list/wait/cancel/
  transcript/scenes`, `fq.batches.create`, `fq.pricing.get/estimate`, `fq.formats.list`,
  `fq.quota.get`, `fq.webhooks.verify/unwrap/listDeliveries/sendTest`, `fq.process()`.
  0.1 → 0.2: `processUrl(u)` → `process(u)`; `upload(f)` → `jobs.create(f)`;
  `getJob(id)` → `jobs.get(id)`; `listJobs()` → `jobs.list()`; `getQuota()` → `quota.get()`.
- Field names are the wire names (`job.jobId`, not `job.id`). Completion is decided by
  `job.state`; `job.status` is the legacy string.
- `jobs.wait()` resolves to the terminal Job (it never rejects for `failed`); `process()` rejects
  with `JobFailedError` / `JobCancelledError`.
- Defaults: 60 s request timeout, 3 retries, 2 h wait deadline (all options in milliseconds). A
  missing API key is no longer a construction error (keyless endpoints and webhook verification work
  without one).
- `jobs.get()` sends `include=none`; results come from `jobs.transcript()` / `jobs.scenes()`.

### Added

- Typed error hierarchy with stable `code`, `docUrl`, `param`, `requestId`, `retryAfter`.
- Retries honouring `Retry-After`, with automatic idempotency keys on every create.
- Streaming, resumable uploads straight to Google Cloud Storage from a path, `file:` URL,
  `Blob`/`File`, `ArrayBuffer`, `Uint8Array`, `ReadableStream` or async iterable (Node `Readable`),
  with upload progress callbacks and extra audio tracks. Storage requests carry exactly the signed
  `upload.headers` the API returned; a 412 from storage (the single-use URL already created the
  object) completes the upload instead of failing.
- Auto-paging `jobs.list()`: awaitable (first page) and `for await`-able (every job).
- Server-rendered transcript exports: `jobs.transcript(id, { format: "srt" | "vtt" | "txt" })`.
- `verifyWebhook` / `unwrapWebhook` and `fq.webhooks.verify/unwrap` (Standard Webhooks, WebCrypto).
- Batches, price table and estimates, formats, metadata passthrough, unknown fields kept.
- Zero runtime dependencies; Node 18+, Deno, Bun, edge runtimes; a browser guard
  (`dangerouslyAllowBrowser`); `logger` / `logLevel` / `FRAMEQUERY_LOG`.
- Test suite runs every case of the shared `conformance/*.json` fixtures, plus an end-to-end test
  over real sockets that checks the exact headers storage receives.

## 0.1.0

Initial release.
