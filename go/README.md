# framequery-go

Go SDK for the [FrameQuery API](https://framequery.com): scene detection, frame captions and
transcripts for any video or audio file. Typed models, resumable uploads straight to cloud storage,
automatic retries with idempotency keys, auto-paging and webhook verification. Go 1.22+, standard
library only.

## Install

```bash
go get github.com/framequery/framequery-go
```

## Quickstart

```go
c := framequery.NewClient() // reads FRAMEQUERY_API_KEY
res, err := c.Process(ctx, "interview.mp4", nil) // or an https:// URL: upload, wait, fetch results
if err != nil {
	log.Fatal(err)
}
if res.Transcript != nil {
	fmt.Println(res.Transcript.Text)
}
for _, s := range res.Scenes {
	fmt.Printf("%.1fs  %s\n", s.StartTime, s.Description)
}
```

`Process` returns a `*framequery.JobFailedError` (with `Code` and `Stage`), `*JobCancelledError` or
`*WaitTimeoutError`. A stage that did not run (an audio-only file has no scenes; a
`ProcessingModeVision` job has no transcript) gives a nil `Transcript` / nil `Scenes`, not an error.
`Client.ProcessReader` does the same for any `io.Reader`.

## URL jobs

An `https://` URL is fetched by the server; nothing is downloaded to your machine. It must return
the media file itself, or be a share link of one file on Google Drive or Dropbox (OneDrive,
SharePoint and Box links work with an access token; see
[ways to send a video](https://www.framequery.com/docs/jobs#ways-to-send)).

```go
res, err := c.Process(ctx, "https://cdn.example.com/keynote.mp4",
	&framequery.ProcessParams{ProcessingMode: framequery.ProcessingModeTranscript})

// Or step by step:
job, err := c.Jobs.CreateFromURL(ctx, "https://www.googleapis.com/drive/v3/files/FILE_ID?alt=media", &framequery.CreateFromURLParams{
	Provider:      "gdrive",
	DownloadToken: "ya29…",                                   // forwarded to the fetcher, never stored
	Metadata:      map[string]string{"assetId": "A003_C008"}, // echoed on every Job and webhook
	CallbackURL:   "https://example.com/webhooks/framequery",
})
job, err = c.Jobs.Wait(ctx, job.JobID, nil) // the terminal Job; never an error for "failed"
if job.State == framequery.StateCompleted {
	transcript, _ := c.Jobs.Transcript(ctx, job.JobID, nil)
	scenes, _ := c.Jobs.Scenes(ctx, job.JobID)
}
```

Branch on `job.State` (`StateQueued`, `StateAwaitingUpload`, `StateProcessing`, `StateCompleted`,
`StateFailed`, `StateCancelled`, `StateExpired`; unknown future values are kept as strings);
`job.Status` is the legacy pipeline string. Per-stage progress is in
`job.Stages.Ingest/Vision/Transcript.Status`. Every context is honoured, including during polling
and uploads.

## Uploads

`c.Jobs.Create(ctx, file, params)` creates the job and uploads the file directly to Google Cloud
Storage with the signed URL the API returns. Files are streamed and never read whole into memory:
an `*os.File` (or any reader with `ReadAt` and `Size`, such as `bytes.Reader` or
`io.SectionReader`) is read chunk by chunk at offsets; any other `io.Reader` keeps at most one chunk
buffered. Files over 32 MiB use a resumable session (16 MiB chunks) that survives network errors.
Storage receives exactly the signed `Upload.Headers` the API returned, never your API key.

```go
f, _ := os.Open("A003_C008.mov")
defer f.Close()
lav, _ := os.Open("lav1.wav")
defer lav.Close()
job, err := c.Jobs.Create(ctx, f, &framequery.CreateJobParams{
	AudioTracks:      []framequery.AudioTrack{{File: lav, Label: "Host"}},
	OnUploadProgress: func(sent, total int64) { fmt.Printf("%d/%d\n", sent, total) }, // total -1 while unknown
})
job, err = c.Jobs.Wait(ctx, job.JobID, &framequery.WaitOptions{Timeout: time.Hour})

// Streams work too (set FileSizeBytes if you know it):
resp, _ := http.Get("https://example.com/live.ts")
job, err = c.Jobs.Create(ctx, resp.Body, &framequery.CreateJobParams{FileName: "live.ts"})

// Upload with your own tooling instead:
pending, err := c.Jobs.CreateUpload(ctx, &framequery.CreateUploadParams{FileName: "big.mxf", FileSizeBytes: 20_000_000_000})
fmt.Println(pending.Upload.ResumableURL, pending.Upload.Headers) // send every header verbatim
```

The signed URL is single-use (its headers carry `x-goog-if-generation-match: 0`). If storage
answers 412 because the object already exists (a retry after a lost response, or a replayed create
whose upload already landed), the SDK treats the upload as done.

Batches of up to 100 URLs (with `independent`, at most your active-job limit: 50 by default):

```go
batch, err := c.Batches.Create(ctx, []framequery.BatchClip{
	{SourceURL: "https://cdn.example.com/a.mp4"},
	{SourceURL: "https://cdn.example.com/b.mp4"},
}, &framequery.CreateBatchParams{Mode: framequery.BatchModeIndependent})
```

## Results

```go
t, err := c.Jobs.Transcript(ctx, jobID, nil)                                    // segments, speakers, tracks
srt, err := c.Jobs.TranscriptText(ctx, jobID, framequery.FormatSRT, nil)        // also FormatVTT, FormatTXT; rendered by the API
lav, err := c.Jobs.Transcript(ctx, jobID, &framequery.TranscriptParams{Track: framequery.Ptr(1)}) // one track
scenes, err := c.Jobs.Scenes(ctx, jobID)
```

`errors.Is(err, framequery.ErrResultsNotReady)` means "not yet" (retry after `RetryAfter`);
`errors.Is(err, framequery.ErrResultsUnavailable)` means "never" (`Reason`, e.g. `processing_mode`,
`no_audio`).

## Listing jobs

```go
// Go 1.23+: range over the auto-paging iterator (iter.Seq2[Job, error]).
for job, err := range c.Jobs.ListAutoPaging(ctx, &framequery.ListJobsParams{State: framequery.StateCompleted}) {
	if err != nil {
		return err
	}
	fmt.Println(job.JobID, job.OriginalFilename, job.Metadata)
}

// Or page by hand (any Go version):
page, err := c.Jobs.List(ctx, &framequery.ListJobsParams{Limit: 50})
for page != nil && err == nil {
	fmt.Println(len(page.Data), page.NextCursor)
	page, err = page.NextPage(ctx) // nil, nil after the last page
}
```

## Webhooks

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com), verified with the standard
library (HMAC-SHA256, constant-time compare). Verify the **raw** body (re-serialised JSON never
matches):

```go
http.HandleFunc("/webhooks/framequery", func(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	event, err := framequery.UnwrapWebhook(body, r.Header, "") // "" = FRAMEQUERY_WEBHOOK_SECRET
	var verr *framequery.WebhookVerificationError
	if errors.As(err, &verr) {
		http.Error(w, verr.Reason, http.StatusBadRequest)
		return
	}
	if event.Type == framequery.EventJobCompleted {
		enqueue(event.Data.JobID) // respond 2xx within 10 s; dedupe on event.ID
	}
	w.WriteHeader(http.StatusNoContent)
})
```

No API key is needed to verify. `framequery.VerifyWebhook` only verifies; `WithTolerance` changes
the 300 s clock-skew window. A client built with `WithWebhookSecret` offers
`c.Webhooks.Verify/Unwrap`, plus `c.Webhooks.SendTest(ctx, url)` (a signed `webhook.test` event) and
`c.Webhooks.ListDeliveries(ctx, &framequery.ListDeliveriesParams{JobID: id})` (the delivery log).
See [`examples/webhook_server`](./examples/webhook_server/main.go).

## Prices, formats, balance

```go
p, _ := c.Pricing.Get(ctx) // keyless
e, _ := c.Pricing.Estimate(ctx, &framequery.EstimateParams{DurationSeconds: 5400, AudioTracks: 2}) // keyless, exact cents
f, _ := c.Formats.List(ctx) // keyless
q, _ := c.Quota.Get(ctx)    // q.API.AvailableCents
```

## Errors

Failed API calls return a `*framequery.APIError` with `Status`, `Code` (stable), `Message`,
`DocURL`, `Param`, `RequestID`, `RetryAfter` (a `time.Duration`), the decoded `Body` and `Header`.
Branch on the class with `errors.Is`:

| Sentinel | When |
|---|---|
| `ErrInvalidRequest` | 400/413/415/422; `Param` names the field |
| `ErrAuthentication` | 401, or no API key configured (returned before any request) |
| `ErrInsufficientCredits` | 402 |
| `ErrPermissionDenied` | 403 |
| `ErrNotFound` | 404 `NOT_FOUND` |
| `ErrResultsUnavailable` | 404 `RESULTS_UNAVAILABLE` (`Reason`, `Stage`) |
| `ErrConflict` | 409 (`JOB_NOT_CANCELLABLE`, `IDEMPOTENCY_IN_PROGRESS`) |
| `ErrResultsNotReady` | 409 `RESULTS_NOT_READY` |
| `ErrRateLimit` | 429 |
| `ErrInternalServer` | 5xx |
| `ErrConnection` / `ErrTimeout` | no response / timed out (`ErrTimeout` also matches `ErrConnection`) |

```go
var apiErr *framequery.APIError
if errors.As(err, &apiErr) && errors.Is(err, framequery.ErrRateLimit) {
	log.Printf("retry in %s (request %s, %s)", apiErr.RetryAfter, apiErr.RequestID, apiErr.DocURL)
}
```

The other errors are types: `*JobFailedError`, `*JobCancelledError`, `*WaitTimeoutError` (carries
the last `Job`), `*UploadError` (`Status`, `Offset`) and `*WebhookVerificationError` (`Reason`).
Every SDK error matches `framequery.ErrFrameQuery`; a cancelled context is returned as the
context's error.

Retries are automatic: 429 and 503 always, connection errors/timeouts/500/502/504 for GETs and for
creates (which always carry an idempotency key, so a retry never creates a second job).
`Retry-After` is honoured; a wait longer than 60 s is returned instead of slept. Set
`IdempotencyKey` yourself when a retry may come from another process.

## Configuration

```go
c := framequery.NewClient(
	framequery.WithAPIKey("YOUR_API_KEY"),          // default: FRAMEQUERY_API_KEY
	framequery.WithBaseURL("https://…/v1/api"),  // default: FRAMEQUERY_BASE_URL or production
	framequery.WithWebhookSecret("whsec_…"),     // default: FRAMEQUERY_WEBHOOK_SECRET
	framequery.WithTimeout(60*time.Second),      // per API request attempt (uploads: 10 min per request)
	framequery.WithMaxRetries(3),
	framequery.WithHeader("X-Trace", "…"),       // API requests only, never storage
	framequery.WithHTTPClient(myHTTPClient),     // proxies, custom transports, request hooks
	framequery.WithLogger(slog.Default()),       // or FRAMEQUERY_LOG=debug|info|warn
)
```

A missing key is not a construction error: the keyless endpoints and webhook verification work
without one. Keys, secrets, bodies and signed-URL query strings are never logged. Every model keeps
the wire JSON (`job.RawJSON()`), so fields newer than this SDK stay readable, and models implement
`json.Unmarshaler` for the wire format. `jobs.Get` sends `include=none`; use
`GetWithParams(ctx, id, &framequery.GetJobParams{Include: "scenes,transcript"})` for the embedded
results.

## Development

```bash
cd go
gofmt -l .           # must print nothing
go vet ./...
go test -race ./...  # includes every case in ../conformance/*.json
```

The cross-language behaviour is specified in [DESIGN.md](../DESIGN.md) and pinned by
[conformance/](../conformance).

## License

MIT
