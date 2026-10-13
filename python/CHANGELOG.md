# Changelog

## 0.2.0

A rewrite against the public API contract (`openapi.yaml`) and the cross-language
[DESIGN.md](../DESIGN.md). **Breaking**: the 0.1 methods are removed, not aliased, because their
return shapes changed.

### Fixed

- Transcript segment times were always `0.0`: 0.1 read `StartTime`/`EndTime`/`Text` while the
  API sends camelCase `startTime`/`endTime`/`text`. Models now read the wire names.

### Changed

- Resource-oriented surface: `fq.jobs.create/create_upload/create_from_url/get/list/wait/cancel/
  transcript/scenes`, `fq.batches.create`, `fq.pricing.get/estimate`, `fq.formats.list`,
  `fq.quota.get`, `fq.webhooks.verify/unwrap/list_deliveries/send_test`, `fq.process()`.
  0.1 → 0.2: `process_url(u)` → `process(u)`; `upload(f)` → `jobs.create(f)`;
  `get_job(id)` → `jobs.get(id)`; `list_jobs()` → `jobs.list()`; `get_quota()` → `quota.get()`.
- Field names are the wire names in snake_case (`job.job_id`, not `job.id`). Completion is
  decided by `job.state`; `job.status` is the legacy string.
- `jobs.wait()` returns the terminal Job (it never raises for `failed`); `process()` raises
  `JobFailedError` / `JobCancelledError`.
- Defaults: 60 s request timeout, 3 retries, 2 h wait deadline. A missing API key is no longer a
  construction error (keyless endpoints and webhook verification work without one).
- `jobs.get()` sends `include=none`; results come from `jobs.transcript()` / `jobs.scenes()`.

### Added

- Typed error hierarchy with stable `code`, `doc_url`, `param`, `request_id`, `retry_after`.
- Retries honouring `Retry-After`, with automatic idempotency keys on every create.
- Streaming, resumable uploads straight to Google Cloud Storage (paths, file objects, bytes,
  iterables; async iterables on `AsyncFrameQuery`), with upload progress callbacks and extra
  audio tracks. Storage requests carry exactly the signed `upload.headers` the API returned
  (never the `http_client`'s default headers, auth or cookies), and a 412 from storage (the
  single-use signed URL already created the object) completes the upload instead of failing.
- Auto-paging `jobs.list()` (sync iterator; async iterator + awaitable on the async client).
- Server-rendered transcript exports: `jobs.transcript(id, format="srt" | "vtt" | "txt")`.
- `framequery.webhooks.verify/unwrap` (Standard Webhooks, standard library only).
- Batches, price table and estimates, formats, metadata passthrough, `model.to_dict()`.
- Test suite runs every case of the shared `conformance/*.json` fixtures on both clients.

## 0.1.0

Initial release.
