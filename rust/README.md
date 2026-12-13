# framequery (Rust)

Rust SDK for the [FrameQuery API](https://framequery.com): scene detection, frame captions and
transcripts for any video or audio file. Typed models, resumable uploads straight to cloud storage,
automatic retries with idempotency keys, auto-paging streams and webhook verification. Async on
tokio + reqwest (rustls).

## Install

```toml
[dependencies]
framequery = "0.2"
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

## Quickstart

```rust
#[tokio::main]
async fn main() -> framequery::Result<()> {
    let client = framequery::Client::from_env()?; // reads FRAMEQUERY_API_KEY
    let result = client.process("interview.mp4").await?; // or an https:// URL: upload, wait, fetch results
    if let Some(t) = &result.transcript {
        println!("{}", t.text);
    }
    for scene in result.scenes.unwrap_or_default() {
        println!("{:.1}s  {}", scene.start_time, scene.description.unwrap_or_default());
    }
    Ok(())
}
```

`process()` fails with `Error::JobFailed` (with `code()` and `stage()`), `Error::JobCancelled` or
`Error::WaitTimeout`. A stage that did not run (an audio-only file has no scenes; a
`ProcessingMode::Vision` job has no transcript) gives `None`, not an error. Every call with options
returns a builder that you `.await` directly (or `.send().await`).

## URL jobs

An `https://` URL is fetched by the server; nothing is downloaded to your machine. It must return
the media file itself, or be a share link of one file on Google Drive or Dropbox (OneDrive,
SharePoint and Box links work with an access token; see
[ways to send a video](https://www.framequery.com/docs/jobs#ways-to-send)).

```rust
use framequery::{JobState, ProcessingMode};

let result = client
    .process("https://cdn.example.com/keynote.mp4")
    .processing_mode(ProcessingMode::Transcript)
    .await?;

// Or step by step:
let job = client
    .jobs()
    .create_from_url("https://www.googleapis.com/drive/v3/files/FILE_ID?alt=media")
    .provider("gdrive")
    .download_token("ya29…") // forwarded to the fetcher, never stored
    .metadata([("assetId", "A003_C008")]) // echoed on every Job and webhook
    .callback_url("https://example.com/webhooks/framequery")
    .await?;
let job = client.jobs().wait(&job.job_id).await?; // the terminal Job; never an error for "failed"
if job.state == JobState::Completed {
    let transcript = client.jobs().transcript(&job.job_id).await?;
    let scenes = client.jobs().scenes(&job.job_id).await?;
}
```

Branch on `job.state` (`Queued`, `AwaitingUpload`, `Processing`, `Completed`, `Failed`,
`Cancelled`, `Expired`, or `Unknown(String)` for values newer than this SDK); `job.status` is the
legacy pipeline string. Per-stage progress is in `job.stages.ingest/vision/transcript.status`.

## Uploads

`client.jobs().create(file)` creates the job and uploads the file directly to Google Cloud Storage
with the signed URL the API returns. Files are never read whole into memory: paths are read range by
range, streams (`UploadSource::reader`, any `AsyncRead`) keep at most one chunk buffered. Files over
32 MiB use a resumable session (16 MiB chunks) that survives network errors. Storage receives
exactly the signed `upload.headers` the API returned, never your API key.

```rust
use std::time::Duration;
use framequery::{AudioTrack, UploadSource};

let job = client
    .jobs()
    .create("A003_C008.mov") // a path, Vec<u8>, or UploadSource
    .audio_track(AudioTrack::file("lav1.wav").label("Host"))
    .on_upload_progress(|sent, total| println!("{sent}/{total:?}"))
    .await?;
let job = client.jobs().wait(&job.job_id).timeout(Duration::from_secs(3600)).await?;

// Streams work too (pass the length if you know it):
let job = client.jobs().create(UploadSource::reader(tokio::io::stdin(), None)).file_name("live.ts").await?;

// Upload with your own tooling instead:
let pending = client.jobs().create_upload("big.mxf").file_size_bytes(20_000_000_000).await?;
let target = pending.upload.expect("create responses carry the upload target");
println!("{:?} {:?}", target.resumable_url, target.headers); // send every header verbatim
```

The signed URL is single-use (its headers carry `x-goog-if-generation-match: 0`). If storage
answers 412 because the object already exists (a retry after a lost response, or a replayed create
whose upload already landed), the SDK treats the upload as done.

Batches of up to 100 URLs (with `independent`, at most your active-job limit: 50 by default):

```rust
use framequery::{BatchClip, BatchMode};

let batch = client
    .batches()
    .create([BatchClip::new("https://cdn.example.com/a.mp4"), BatchClip::new("https://cdn.example.com/b.mp4")])
    .mode(BatchMode::Independent)
    .await?;
```

## Results

```rust
use framequery::Format;

let t = client.jobs().transcript(&job_id).await?; // segments, speakers, tracks
let srt = client.jobs().transcript_text(&job_id, Format::Srt).await?; // also Vtt, Txt; rendered by the API
let lav = client.jobs().transcript(&job_id).track(1).await?; // one track of a multi-track job
for scene in client.jobs().scenes(&job_id).await? {
    println!("{} {} {:?} {:?}", scene.start_time, scene.end_time, scene.shot_type, scene.objects);
}
```

`ErrorKind::ResultsNotReady` means "not yet" (retry after `retry_after()`);
`ErrorKind::ResultsUnavailable` means "never" (`reason()`, e.g. `processing_mode`, `no_audio`).

## Listing jobs

```rust
let mut jobs = client.jobs().list().state(JobState::Completed).into_stream(); // walks every page
while let Some(job) = jobs.next().await {
    let job = job?;
    println!("{} {:?} {:?}", job.job_id, job.original_filename, job.metadata);
}

let mut page = Some(client.jobs().list().limit(50).await?); // or page by hand
while let Some(p) = page {
    println!("{} {:?}", p.data.len(), p.next_cursor);
    page = p.next_page().await?;
}
```

`JobStream` is a `futures_core::Stream`; its inherent `next()` needs no extra import.

## Webhooks

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com), verified in-crate
(HMAC-SHA256, constant-time compare). Verify the **raw** body (re-serialised JSON never matches).
With axum (its `HeaderMap` is the `http` crate's, as is reqwest's):

```rust
use axum::{body::Bytes, http::{HeaderMap, StatusCode}};
use framequery::{webhooks, Error};

async fn framequery_webhook(headers: HeaderMap, body: Bytes) -> StatusCode {
    match webhooks::unwrap(&body, &headers, "") { // "" = FRAMEQUERY_WEBHOOK_SECRET
        Ok(event) => {
            if event.r#type == "job.completed" {
                enqueue(event.data.job_id); // respond 2xx within 10 s; dedupe on event.id
            }
            StatusCode::NO_CONTENT
        }
        Err(Error::WebhookVerification(_)) => StatusCode::BAD_REQUEST,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
```

Headers can also be a `HashMap`/`BTreeMap` of strings or a slice of name-value pairs. No API key
is needed to verify; `webhooks::verify_with` takes a tolerance and a fixed "now" for tests. A client
built with `.webhook_secret(...)` offers `client.webhooks().verify/unwrap`, plus
`send_test(url)` (a signed `webhook.test` event) and `list_deliveries().job_id(id)` (the
delivery log). See [`examples/webhook_verify.rs`](./examples/webhook_verify.rs).

## Prices, formats, balance

```rust
client.pricing().get().await?; // keyless
client.pricing().estimate(5400.0).audio_tracks(2).await?; // keyless, exact cents
client.formats().list().await?; // keyless
client.quota().get().await?.api.available_cents;
```

## Errors

Everything returns `framequery::Result<T>` with one `Error` enum. Failed API calls are
`Error::Api(ApiError)` with `kind()`, `status()`, `code()` (stable, `ErrorCode::Unknown(String)` for
new codes), `message()`, `doc_url()`, `param()`, `request_id()`, `retry_after()`, `body()` and
`headers()`:

| `ErrorKind` | When |
|---|---|
| `InvalidRequest` | 400/413/415/422; `param()` names the field |
| `Authentication` | 401, or no API key configured (returned before any request) |
| `InsufficientCredits` | 402 |
| `PermissionDenied` | 403 |
| `NotFound` | 404 `NOT_FOUND` |
| `ResultsUnavailable` | 404 `RESULTS_UNAVAILABLE` (`reason()`, `stage()`) |
| `Conflict` | 409 (`JOB_NOT_CANCELLABLE`, `IDEMPOTENCY_IN_PROGRESS`) |
| `ResultsNotReady` | 409 `RESULTS_NOT_READY` |
| `RateLimit` | 429 |
| `InternalServer` | 5xx |
| `Connection` / `Timeout` | no response / timed out (`is_connection()` is true for both) |
| `Other` | an unknown code and status |

The other variants are `Error::JobFailed`, `Error::JobCancelled`, `Error::WaitTimeout` (carries the
last `Job`), `Error::Upload` (`status()`, `offset()`) and `Error::WebhookVerification`
(`reason()`).

```rust
match client.jobs().get(&job_id).await {
    Err(framequery::Error::Api(e)) if e.kind() == framequery::ErrorKind::RateLimit => {
        eprintln!("retry in {:?} (request {:?}, {:?})", e.retry_after(), e.request_id(), e.doc_url());
    }
    other => { other?; }
}
```

Retries are automatic: 429 and 503 always, connection errors/timeouts/500/502/504 for GETs and for
creates (which always carry an idempotency key, so a retry never creates a second job).
`Retry-After` is honoured; a wait longer than 60 s is returned instead of slept. Set
`.idempotency_key(...)` yourself when a retry may come from another process.

## Configuration

```rust
let client = framequery::Client::builder() // also `framequery::FrameQuery::builder()`
    .api_key("YOUR_API_KEY") // default: FRAMEQUERY_API_KEY
    .base_url("https://…/v1/api") // default: FRAMEQUERY_BASE_URL or production
    .webhook_secret("whsec_…") // default: FRAMEQUERY_WEBHOOK_SECRET
    .timeout(std::time::Duration::from_secs(60)) // per API request attempt (uploads: 10 min per request)
    .max_retries(3)
    .default_header("X-Trace", "…") // API requests only, never storage
    .http_client(my_reqwest_client) // proxies, custom TLS (uploads always use a clean client)
    .build()?;
```

A missing key is not a construction error: the keyless endpoints and webhook verification work
without one. The client is cheap to clone. Requests emit [`tracing`](https://docs.rs/tracing)
events (`framequery.request`, `framequery.request.retry`, `framequery.upload.request`); keys,
secrets, bodies and signed-URL query strings are never logged, and `Debug` redacts the key. Every
model keeps unknown fields in `extra` and implements `serde::Deserialize` / `Serialize` for the wire
format. `jobs().get(id)` sends `include=none`; `.include("scenes,transcript")` embeds the results
(readable through `job.extra`).

## Development

```bash
cd rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test   # includes every case in ../conformance/*.json and a real-socket upload test
```

The cross-language behaviour is specified in [DESIGN.md](../DESIGN.md) and pinned by
[conformance/](../conformance).

## License

MIT
