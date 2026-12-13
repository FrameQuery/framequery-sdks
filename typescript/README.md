# framequery (TypeScript)

TypeScript SDK for the [FrameQuery API](https://framequery.com): scene detection, frame captions and
transcripts for any video or audio file. Typed models, resumable uploads straight to cloud storage,
automatic retries with idempotency keys, auto-paging and webhook verification. Zero runtime
dependencies; Node 18+, Deno, Bun and edge runtimes (browsers: webhook verification and the keyless
endpoints only).

## Install

```bash
npm install framequery
```

## Quickstart

```ts
import FrameQuery from "framequery";

const fq = new FrameQuery(); // reads FRAMEQUERY_API_KEY
const result = await fq.process("./interview.mp4"); // upload, wait, fetch results

console.log(result.transcript?.text ?? "(no speech)");
for (const scene of result.scenes ?? []) {
  console.log(`${scene.startTime.toFixed(1)}s  ${scene.description}`);
}
```

`process()` rejects with `JobFailedError` (with `.code` and `.stage`), `JobCancelledError` or
`WaitTimeoutError`. A stage that did not run (an audio-only file has no scenes; a
`processingMode: "vision"` job has no transcript) gives `null`, not an error.

## URL jobs

An `https://` URL (string or `URL` object) is fetched by the server; nothing is downloaded to your
machine. It must return the media file itself, or be a share link of one file on Google Drive or
Dropbox (OneDrive, SharePoint and Box links work with an access token; see
[ways to send a video](https://www.framequery.com/docs/jobs#ways-to-send)).

```ts
const result = await fq.process("https://cdn.example.com/keynote.mp4", { processingMode: "transcript" });

// Or step by step:
let job = await fq.jobs.createFromUrl("https://www.googleapis.com/drive/v3/files/FILE_ID?alt=media", {
  provider: "gdrive",
  downloadToken: "ya29…", // forwarded to the fetcher, never stored
  metadata: { assetId: "A003_C008" }, // echoed on every Job and webhook
  callbackUrl: "https://example.com/webhooks/framequery",
});
job = await fq.jobs.wait(job.jobId); // resolves to the terminal Job; never rejects for "failed"
if (job.state === "completed") {
  const transcript = await fq.jobs.transcript(job.jobId);
  const scenes = await fq.jobs.scenes(job.jobId);
}
```

Branch on `job.state` (`queued`, `awaiting_upload`, `processing`, `completed`, `failed`,
`cancelled`, `expired`); `job.status` is the legacy pipeline string. Per-stage progress is in
`job.stages.ingest/vision/transcript.status`.

## Uploads

`fq.jobs.create(file)` creates the job and uploads the file directly to Google Cloud Storage with
the signed URL the API returns. Files are streamed and never read whole into memory; files over
32 MiB use a resumable session (16 MiB chunks) that survives network errors. Storage receives
exactly the signed `upload.headers` the API returned, never your API key.

```ts
let job = await fq.jobs.create("A003_C008.mov", {
  // a path, file: URL, Blob/File, ArrayBuffer, Uint8Array, ReadableStream or async iterable
  audioTracks: [{ file: "lav1.wav", label: "Host" }],
  onUploadProgress: (sent, total) => console.log(`${sent}/${total ?? "?"}`),
});
job = await fq.jobs.wait(job.jobId, { timeout: 3_600_000, onProgress: (j) => console.log(j.state) });

// Streams work too (pass fileSizeBytes if you know it):
const response = await fetch("https://example.com/live.ts");
await fq.jobs.create(response.body!, { fileName: "live.ts" });

// Upload with your own tooling instead:
const pending = await fq.jobs.createUpload({ fileName: "big.mxf", fileSizeBytes: 20_000_000_000 });
console.log(pending.upload?.resumableUrl, pending.upload?.headers); // send every header verbatim
```

The signed URL is single-use (its headers carry `x-goog-if-generation-match: 0`). If storage
answers 412 because the object already exists (a retry after a lost response, or a replayed create
whose upload already landed), the SDK treats the upload as done.

Batches of up to 100 URLs (with `independent`, at most your active-job limit: 50 by default):

```ts
const batch = await fq.batches.create(
  [{ sourceUrl: "https://cdn.example.com/a.mp4" }, { sourceUrl: "https://cdn.example.com/b.mp4" }],
  { mode: "independent" },
);
```

## Results

```ts
const t = await fq.jobs.transcript(jobId); // Transcript (segments, speakers, tracks)
const srt = await fq.jobs.transcript(jobId, { format: "srt" }); // also "vtt" and "txt"; rendered by the API
const lav = await fq.jobs.transcript(jobId, { track: 1 }); // one track of a multi-track job
for (const scene of await fq.jobs.scenes(jobId)) {
  console.log(scene.startTime, scene.endTime, scene.shotType, scene.objects);
}
```

`ResultsNotReadyError` means "not yet" (retry after `err.retryAfter` seconds);
`ResultsUnavailableError` means "never" (`err.reason`, e.g. `processing_mode`, `no_audio`).

## Listing jobs

```ts
for await (const job of fq.jobs.list({ state: "completed" })) {
  // walks every page
  console.log(job.jobId, job.originalFilename, job.metadata);
}

let page = await fq.jobs.list({ limit: 50 }); // or page by hand
while (page) {
  console.log(page.data.length, page.nextCursor);
  page = await page.getNextPage();
}
```

## Webhooks

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com), verified with WebCrypto.
Verify the **raw** body (re-serialised JSON never matches):

```ts
import { unwrapWebhook, WebhookVerificationError } from "framequery";

export async function POST(request: Request): Promise<Response> {
  // any runtime with fetch-style Request
  const body = await request.text();
  try {
    const event = await unwrapWebhook(body, request.headers); // FRAMEQUERY_WEBHOOK_SECRET
    if (event.type === "job.completed") enqueue(event.data.jobId); // respond 2xx within 10 s; dedupe on event.id
  } catch (err) {
    if (err instanceof WebhookVerificationError) return new Response(err.reason, { status: 400 });
    throw err;
  }
  return new Response(null, { status: 204 });
}
```

Headers can be a fetch `Headers`, Node's `req.headers`, a `Map` or a plain object. No API key is
needed to verify. `fq.webhooks.sendTest(url)` sends a signed `webhook.test` event and
`fq.webhooks.listDeliveries({ jobId })` shows the delivery log. See
[`examples/webhook_server.ts`](./examples/webhook_server.ts) for a `node:http` receiver.

## Prices, formats, balance

```ts
await fq.pricing.get(); // keyless
await fq.pricing.estimate(5400, { processingMode: "all", audioTracks: 2 }); // keyless, exact cents
await fq.formats.list(); // keyless
(await fq.quota.get()).api.availableCents;
```

## Errors

Every error extends `FrameQueryError`. API failures are `APIError` subclasses with `status`, `code`
(stable), `message`, `docUrl`, `param`, `requestId`, `retryAfter` (seconds) and the decoded `body`.

| Error | When |
|---|---|
| `InvalidRequestError` | 400/413/415/422; `param` names the field |
| `AuthenticationError` | 401, or no API key configured (thrown before any request) |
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

Retries are automatic: 429 and 503 always, connection errors/timeouts/500/502/504 for GETs and for
creates (which always carry an idempotency key, so a retry never creates a second job).
`Retry-After` is honoured; a wait longer than 60 s is thrown instead of slept. Pass
`idempotencyKey` yourself when a retry may come from another process.

## Configuration

```ts
const fq = new FrameQuery({
  apiKey: "YOUR_API_KEY", // default: FRAMEQUERY_API_KEY
  baseURL: "https://…/v1/api", // default: FRAMEQUERY_BASE_URL or production
  webhookSecret: "whsec_…", // default: FRAMEQUERY_WEBHOOK_SECRET
  timeout: 60_000, // ms per API request (uploads: 10 min per request)
  maxRetries: 3,
  defaultHeaders: { "X-Trace": "…" }, // API requests only, never storage
  fetch: myFetch, // wrap fetch for request hooks or proxies
  logger: console,
  logLevel: "info", // "off" (default), "error", "warn", "info", "debug"; or FRAMEQUERY_LOG
});
```

Times are milliseconds in TypeScript (`timeout`, `pollInterval`); `retryAfter` is seconds, as on
the wire. Keys, secrets, bodies and signed-URL query strings are never logged, and the key is not an
enumerable property of the client. Every returned object is the wire JSON plus normalised fields,
so fields newer than this SDK stay readable (`job.someNewField`).

Runtimes: Node 18+ (file paths use `fs.openAsBlob` on Node 19.8+, ranged reads on 18), Deno, Bun,
Cloudflare Workers and other fetch runtimes (pass a `Blob` or stream instead of a path). In a
browser the constructor refuses an API key unless you pass `dangerouslyAllowBrowser: true`: keys are
account-wide secrets.

## Development

```bash
cd typescript
npm ci
npm run typecheck   # src, tests and examples
npm run lint        # biome
npm test            # vitest; includes every case in ../conformance/*.json
npm run build       # tsup: ESM + CJS + .d.ts
```

The cross-language behaviour is specified in [DESIGN.md](../DESIGN.md) and pinned by
[conformance/](../conformance).

## License

MIT
