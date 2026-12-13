# framequery (Ruby)

Ruby SDK for the [FrameQuery API](https://framequery.com): scene detection, frame captions and
transcripts for any video or audio file. Typed models, resumable uploads straight to cloud storage,
automatic retries with idempotency keys, auto-paging and webhook verification. Ruby 3.1+, `net/http`
only, no runtime dependencies.

## Install

```ruby
gem "framequery", "~> 0.2"
```

## Quickstart

```ruby
require "framequery"

client = FrameQuery::Client.new # reads FRAMEQUERY_API_KEY
result = client.process("interview.mp4") # or an https:// URL: upload, wait, fetch results

puts result.transcript ? result.transcript.text : "(no speech)"
(result.scenes || []).each { |scene| puts format("%.1fs  %s", scene.start_time, scene.description) }
```

`process` raises `FrameQuery::JobFailedError` (with `code` and `stage`), `JobCancelledError` or
`WaitTimeoutError`. A stage that did not run (an audio-only file has no scenes; a
`processing_mode: "vision"` job has no transcript) gives `nil`, not an error. A block receives every
polled Job.

## URL jobs

An `https://` URL is fetched by the server; nothing is downloaded to your machine. It must return
the media file itself, or be a share link of one file on Google Drive or Dropbox (OneDrive,
SharePoint and Box links work with an access token; see
[ways to send a video](https://www.framequery.com/docs/jobs#ways-to-send)).

```ruby
result = client.process("https://cdn.example.com/keynote.mp4", processing_mode: "transcript")

# Or step by step:
job = client.jobs.create_from_url(
  "https://www.googleapis.com/drive/v3/files/FILE_ID?alt=media",
  provider: "gdrive",
  download_token: "ya29…",                 # forwarded to the fetcher, never stored
  metadata: { "assetId" => "A003_C008" },  # echoed on every Job and webhook
  callback_url: "https://example.com/webhooks/framequery"
)
job = client.jobs.wait(job.job_id) { |j| puts j.state } # the terminal Job; never raises for "failed"
if job.complete?
  transcript = client.jobs.transcript(job.job_id)
  scenes = client.jobs.scenes(job.job_id)
end
```

Branch on `job.state` (`queued`, `awaiting_upload`, `processing`, `completed`, `failed`,
`cancelled`, `expired`; unknown future values are kept as strings); `job.status` is the legacy
pipeline string. Per-stage progress is in `job.stages.ingest/vision/transcript.status`.

## Uploads

`client.jobs.create(file)` creates the job and uploads the file directly to Google Cloud Storage
with the signed URL the API returns. Files are never read whole into memory: paths and seekable IOs
(`File`, `StringIO`, `Tempfile`) are read range by range, read-only IOs and Enumerables of String
chunks keep at most one chunk buffered. Files over 32 MiB use a resumable session (16 MiB chunks)
that survives network errors. Storage receives exactly the signed `upload.headers` the API returned,
never your API key.

```ruby
job = client.jobs.create(
  "A003_C008.mov", # a path (String or Pathname), an IO, or an Enumerable of String chunks
  audio_tracks: [FrameQuery::AudioTrack.new(file: "lav1.wav", label: "Host")] # or plain Hashes
) { |sent, total| puts "#{sent}/#{total || '?'}" }
job = client.jobs.wait(job.job_id, timeout: 3600)

# Streams work too (pass file_size_bytes if you know it):
client.jobs.create($stdin, file_name: "live.ts")

# Upload with your own tooling instead:
pending = client.jobs.create_upload(file_name: "big.mxf", file_size_bytes: 20_000_000_000)
p pending.upload.resumable_url, pending.upload.headers # send every header verbatim
```

The signed URL is single-use (its headers carry `x-goog-if-generation-match: 0`). If storage
answers 412 because the object already exists (a retry after a lost response, or a replayed create
whose upload already landed), the SDK treats the upload as done.

Batches of up to 100 URLs (with `independent`, at most your active-job limit: 50 by default):

```ruby
batch = client.batches.create(
  [{ source_url: "https://cdn.example.com/a.mp4" }, { source_url: "https://cdn.example.com/b.mp4" }],
  mode: "independent"
)
```

## Results

```ruby
t = client.jobs.transcript(job_id)                  # Transcript (segments, speakers, tracks)
srt = client.jobs.transcript(job_id, format: "srt") # also "vtt" and "txt"; rendered by the API
lav = client.jobs.transcript(job_id, track: 1)      # one track of a multi-track job
client.jobs.scenes(job_id).each do |scene|
  puts [scene.start_time, scene.end_time, scene.shot_type, scene.objects].inspect
end
```

`ResultsNotReadyError` means "not yet" (retry after `retry_after` seconds);
`ResultsUnavailableError` means "never" (`reason`, e.g. `processing_mode`, `no_audio`).

## Listing jobs

```ruby
client.jobs.list(state: "completed").auto_paging_each do |job| # walks every page
  puts "#{job.job_id} #{job.original_filename} #{job.metadata}"
end

page = client.jobs.list(limit: 50) # or page by hand
while page
  puts "#{page.data.size} #{page.next_cursor.inspect}"
  page = page.next_page
end
```

## Webhooks

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com), verified with `OpenSSL::HMAC`
and a constant-time compare. Verify the **raw** body (re-serialised JSON never matches). In Rails:

```ruby
class FramequeryWebhooksController < ActionController::API
  def create
    event = FrameQuery::Webhooks.unwrap(request.raw_post, request.headers) # FRAMEQUERY_WEBHOOK_SECRET
    ProcessJobResults.perform_later(event.data.job_id) if event.type == "job.completed" # dedupe on event.id
    head :no_content
  rescue FrameQuery::WebhookVerificationError => e
    render plain: e.reason, status: :bad_request
  end
end
```

Headers can be a Hash (any case), Rails' `request.headers` or a Rack env (`HTTP_WEBHOOK_ID`). No API
key is needed to verify; `FrameQuery::Webhooks.verify(payload, headers, secret)` only verifies,
`tolerance:` changes the 300 s window and `now:` fixes the clock in tests. A client built with
`webhook_secret:` offers `client.webhooks.verify/unwrap`, plus `client.webhooks.send_test(url)` (a
signed `webhook.test` event) and `client.webhooks.list_deliveries(job_id:)` (the delivery log). See
[`examples/webhook_server.rb`](./examples/webhook_server.rb).

## Prices, formats, balance

```ruby
client.pricing.get                                       # keyless
client.pricing.estimate(5400, audio_tracks: 2).cents     # keyless, exact cents
client.formats.list                                      # keyless
client.quota.get.api.available_cents
```

## Errors

Every error inherits from `FrameQuery::Error` (also `FrameQuery::FrameQueryError`). API failures are
`FrameQuery::APIError` subclasses with `status`, `code` (stable), `message`, `doc_url`, `param`,
`request_id`, `retry_after` (seconds), the decoded `body` and `headers`.

| Error | When |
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
| `JobFailedError`, `JobCancelledError`, `WaitTimeoutError` | `process` / `wait` outcomes |
| `UploadError` | the storage upload failed (`status`, `offset`) |
| `WebhookVerificationError` | bad webhook (`reason`) |

```ruby
begin
  client.jobs.get(job_id)
rescue FrameQuery::RateLimitError => e
  warn "retry in #{e.retry_after}s (request #{e.request_id}, #{e.doc_url})"
end
```

Retries are automatic: 429 and 503 always, connection errors/timeouts/500/502/504 for GETs and for
creates (which always carry an idempotency key, so a retry never creates a second job).
`Retry-After` is honoured; a wait longer than 60 s is raised instead of slept. Pass
`idempotency_key:` yourself when a retry may come from another process.

## Configuration

```ruby
client = FrameQuery::Client.new(
  api_key: "YOUR_API_KEY",                    # default: FRAMEQUERY_API_KEY
  base_url: "https://…/v1/api",            # default: FRAMEQUERY_BASE_URL or production
  webhook_secret: "whsec_…",               # default: FRAMEQUERY_WEBHOOK_SECRET
  timeout: 60,                             # seconds per API request (uploads: 10 min per request)
  max_retries: 3,
  default_headers: { "X-Trace" => "…" },   # API requests only, never storage
  logger: Logger.new($stdout)              # anything with debug/info; or FRAMEQUERY_LOG=debug|info|warn
)
```

A missing key is not a construction error: the keyless endpoints and webhook verification work
without one. Keys, secrets, bodies and signed-URL query strings are never logged, and `inspect`
redacts the key. Every model keeps the wire JSON (`job.to_h`, `job["statusHistory"]`), so fields
newer than this SDK stay readable. `jobs.get` sends `include=none`; pass
`include: "scenes,transcript"` for the embedded results.

## Development

```bash
cd ruby
bundle install
bundle exec rake test   # Minitest; includes every case in ../conformance/*.json
```

The cross-language behaviour is specified in [DESIGN.md](../DESIGN.md) and pinned by
[conformance/](../conformance).

## License

MIT
