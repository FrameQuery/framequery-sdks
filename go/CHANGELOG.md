# Changelog

## 0.2.0

A rewrite against the public API contract (`openapi.yaml`) and the cross-language
[DESIGN.md](../DESIGN.md), at parity with the Python and TypeScript SDKs 0.2.0. **Breaking**: the
0.1 functions are removed, not aliased, because their return shapes changed.

### Fixed

- Scenes had no start time and read only the deprecated `endTs`. Models now read the wire names
  (`startTime`/`endTime`, falling back to `startTs`/`endTs`), and every model is parsed leniently:
  a field of an unexpected type is treated as absent instead of failing the whole response.

### Changed

- Resource-oriented surface: `framequery.NewClient(opts...)`, `c.Jobs.Create/CreateUpload/
  CreateFromURL/Get/GetWithParams/List/ListAutoPaging/Wait/Cancel/Transcript/TranscriptText/Scenes`,
  `c.Batches.Create`, `c.Pricing.Get/Estimate`, `c.Formats.List`, `c.Quota.Get`,
  `c.Webhooks.Verify/Unwrap/ListDeliveries/SendTest`, `c.Process` / `c.ProcessReader`.
  0.1 → 0.2: `framequery.New(key)` → `framequery.NewClient(framequery.WithAPIKey(key))`;
  `ProcessURL(u)` → `Process(ctx, u, nil)`; `Upload(f)` → `Jobs.Create(ctx, file, nil)`;
  `GetJob(id)` → `Jobs.Get(ctx, id)`; `ListJobs()` → `Jobs.List` / `Jobs.ListAutoPaging`;
  `GetQuota()` → `Quota.Get(ctx)`.
- Field names are the wire names in Go case (`job.JobID`, not `job.ID`). Completion is decided by
  `job.State` (a `JobState` with constants); `job.Status` is the legacy string.
- `Jobs.Wait` returns the terminal Job (never an error for `failed`); `Process` returns
  `*JobFailedError` / `*JobCancelledError`.
- Defaults: 60 s per request attempt, 3 retries, 2 h wait deadline. A missing API key is no longer
  a construction error (keyless endpoints and webhook verification work without one).
- `Jobs.Get` sends `include=none`; results come from `Jobs.Transcript` / `Jobs.Scenes`.

### Added

- One `*APIError` type with `Status`, `Code`, `Message`, `DocURL`, `Param`, `RequestID`,
  `RetryAfter` and `Body`, plus class sentinels (`ErrRateLimit`, `ErrNotFound`, …) for
  `errors.Is`; typed `*JobFailedError`, `*JobCancelledError`, `*WaitTimeoutError`, `*UploadError`,
  `*WebhookVerificationError`.
- Retries honouring `Retry-After`, with automatic idempotency keys on every create.
- Streaming, resumable uploads straight to Google Cloud Storage from an `*os.File`, any
  `io.ReaderAt` with `Size()`, or a plain `io.Reader`, with progress callbacks and extra audio
  tracks. Storage requests carry exactly the signed headers the API returned; a 412 from storage
  completes the upload instead of failing.
- `Jobs.ListAutoPaging` returns an `iter.Seq2[Job, error]`-shaped iterator (range over it on Go
  1.23+); `JobPage.NextPage` for manual paging.
- Server-rendered transcript exports: `Jobs.TranscriptText(ctx, id, framequery.FormatSRT, nil)`.
- `framequery.VerifyWebhook` / `UnwrapWebhook` (Standard Webhooks, standard library only).
- Batches, price table and estimates, formats, metadata passthrough, `RawJSON()` on every model,
  `context.Context` everywhere, `log/slog` logging (`WithLogger`, `FRAMEQUERY_LOG`).
- Test suite runs every case of the shared `conformance/*.json` fixtures, plus an end-to-end
  upload test over real sockets.

## 0.1.0

Initial release.
