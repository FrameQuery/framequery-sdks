import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  FrameQueryError,
  JobCancelledError,
  JobFailedError,
  makeAPIError,
  UploadError,
  WaitTimeoutError,
} from "./errors.js";
import {
  type Batch,
  type Formats,
  isObj,
  type Job,
  type JobState,
  type PriceEstimate,
  type Pricing,
  type ProcessingMode,
  type ProcessResult,
  parseBatch,
  parseFormats,
  parseJob,
  parsePriceEstimate,
  parsePricing,
  parseQuota,
  parseScene,
  parseTranscript,
  parseWebhookDelivery,
  parseWebhookTestResult,
  type Quota,
  type Scene,
  type Transcript,
  type UploadTarget,
  type WebhookDelivery,
  type WebhookEvent,
  type WebhookTestResult,
} from "./models.js";
import { JobPagePromise } from "./pagination.js";
import { DEFAULT_MAX_RETRIES, nextPollInterval, retryDelay } from "./retry.js";
import {
  importNodeModule,
  isBrowser,
  Log,
  type Logger,
  type LogLevel,
  readEnv,
  sleep,
  timeoutSignal,
  USER_AGENT,
} from "./runtime.js";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_RESUMABLE_THRESHOLD,
  defaultFileName,
  openSource,
  roundChunkSize,
  type Source,
  singlePut,
  type UploadContext,
  type UploadProgressCallback,
  type UploadSource,
  uploadToTarget,
} from "./uploads.js";
import { type HeadersLike, unwrapWebhook, type VerifyOptions, verifyWebhook, type WebhookPayload } from "./webhooks.js";

export const DEFAULT_BASE_URL = "https://api.framequery.com/v1/api";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 7_200_000;

export interface ClientOptions {
  /** Default: `FRAMEQUERY_API_KEY`. Optional: keyless endpoints and webhook checks work without it. */
  apiKey?: string;
  /** Default: `FRAMEQUERY_BASE_URL`, else production. */
  baseURL?: string;
  /** Default: `FRAMEQUERY_WEBHOOK_SECRET`. */
  webhookSecret?: string;
  /** Per API request, in milliseconds (default 60 000). Uploads use 10 minutes per request. */
  timeout?: number;
  /** Default 3 (at most 4 attempts). */
  maxRetries?: number;
  defaultHeaders?: Record<string, string>;
  /** Custom fetch (proxies, request hooks, tests). Default: `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Default `console`. */
  logger?: Logger;
  /** Default `"off"`, or `FRAMEQUERY_LOG`. */
  logLevel?: LogLevel;
  /** API keys are account-wide secrets: set this only if you understand the risk. */
  dangerouslyAllowBrowser?: boolean;
}

/** An extra audio track. Upload flow: `file`; URL flow: `url`. */
export interface AudioTrackParam {
  file?: UploadSource;
  url?: string;
  fileName?: string;
  label?: string;
  syncMode?: "auto" | "timecode" | "offset";
  offsetMs?: number;
  perChannelTranscription?: boolean;
  channels?: number[];
  downloadToken?: string;
}

export interface BatchClip {
  sourceUrl: string;
  fileName?: string;
  downloadToken?: string;
  provider?: "gdrive" | "dropbox" | "onedrive" | "box" | (string & {});
  metadata?: Record<string, string>;
}

interface CommonCreateOptions {
  processingMode?: ProcessingMode;
  callbackUrl?: string;
  metadata?: Record<string, string>;
  audioTracks?: AudioTrackParam[];
  /** Default: a fresh UUIDv4 per call, reused on every retry of that call. */
  idempotencyKey?: string;
}

export interface CreateUploadParams extends CommonCreateOptions {
  fileName: string;
  fileSizeBytes?: number;
}

export interface CreateJobOptions extends CommonCreateOptions {
  /** Default: the path's basename / File name, else "upload.bin". */
  fileName?: string;
  /** For streams of known length (sent so oversize files fail fast). */
  fileSizeBytes?: number;
  onUploadProgress?: UploadProgressCallback;
  /** Resumable chunk size in bytes (rounded up to 256 KiB; default 16 MiB). */
  chunkSize?: number;
  /** Files larger than this use a resumable session (default 32 MiB). */
  resumableThreshold?: number;
}

export interface CreateFromUrlOptions extends CommonCreateOptions {
  fileName?: string;
  downloadToken?: string;
  provider?: "gdrive" | "dropbox" | "onedrive" | "box" | (string & {});
}

export interface WaitOptions {
  /** Milliseconds (default 2 h); `null` = no deadline. */
  timeout?: number | null;
  /** Fixed interval in milliseconds (default: ETA-driven backoff). */
  pollInterval?: number;
  /** Called after every poll, including the terminal one. */
  onProgress?: (job: Job) => void | Promise<void>;
}

export interface ProcessOptions extends CreateJobOptions, CreateFromUrlOptions, WaitOptions {}

export interface ListJobsParams {
  /** Filter by state (`queued`, `awaiting_upload`, `processing`, `completed`, `failed`, `cancelled`, `expired`). */
  state?: JobState;
  limit?: number;
  cursor?: string;
}

export interface EstimateOptions {
  processingMode?: ProcessingMode;
  tier?: "standard" | "raw" | (string & {});
  audioTracks?: number;
  priorUsageSeconds?: number;
}

export interface BatchOptions {
  mode?: "independent" | "continuous";
  processingMode?: ProcessingMode;
  callbackUrl?: string;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
}

type QueryValue = string | number | boolean | null | undefined;

interface RequestSpec {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, QueryValue>;
  body?: Record<string, unknown>;
  /** false = keyless discovery endpoint: never sends a key. */
  auth?: boolean;
  idempotencyKey?: string;
}

const TEXT_FORMATS = new Set(["srt", "vtt", "txt"]);

/** A fresh UUIDv4 from a cryptographic source (Node 18 has no global `crypto`: use node:crypto). */
async function uuid4(): Promise<string> {
  let c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.randomUUID && !c?.getRandomValues) {
    c = await importNodeModule<{ webcrypto: Crypto }>("crypto").then(
      (m) => m.webcrypto,
      () => undefined,
    );
  }
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function put(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value;
}

function audioTracksBody(tracks: AudioTrackParam[] | undefined, upload: boolean): unknown[] | undefined {
  if (!tracks) return undefined;
  return tracks.map((t) => {
    const out: Record<string, unknown> = {};
    put(out, "fileName", t.fileName ?? (upload && t.file !== undefined ? defaultFileName(t.file) : undefined));
    put(out, "url", t.url);
    put(out, "downloadToken", t.downloadToken);
    put(out, "syncMode", t.syncMode);
    put(out, "offsetMs", t.offsetMs);
    put(out, "label", t.label);
    put(out, "perChannelTranscription", t.perChannelTranscription);
    put(out, "channels", t.channels);
    return out;
  });
}

function isHttpUrl(source: unknown): source is string | URL {
  if (typeof URL !== "undefined" && source instanceof URL)
    return source.protocol === "http:" || source.protocol === "https:";
  return typeof source === "string" && /^https?:\/\//i.test(source);
}

/**
 * FrameQuery API client.
 *
 * ```ts
 * import FrameQuery from "framequery";
 * const fq = new FrameQuery(); // reads FRAMEQUERY_API_KEY
 * const { transcript, scenes } = await fq.process("./interview.mp4");
 * ```
 */
export class FrameQuery {
  readonly jobs: Jobs;
  readonly batches: Batches;
  readonly pricing: PricingResource;
  readonly formats: FormatsResource;
  readonly quota: QuotaResource;
  readonly webhooks: Webhooks;

  readonly baseURL: string;
  readonly maxRetries: number;
  readonly timeout: number;

  // Non-enumerable (set in the constructor), so console.log(fq) / JSON.stringify(fq) never show them.
  /** @internal */ declare readonly _apiKey: string | undefined;
  /** @internal */ declare readonly _webhookSecret: string | undefined;
  /** @internal */ readonly _defaultHeaders: Record<string, string>;
  /** @internal */ readonly _fetch: typeof fetch;
  /** @internal */ readonly _log: Log;
  /** @internal (tests replace it) */ _sleep: (ms: number) => Promise<void> = sleep;
  /** @internal (tests replace it) */ _now: () => number = () => Date.now();

  constructor(options: ClientOptions = {}) {
    const apiKey = options.apiKey ?? readEnv("FRAMEQUERY_API_KEY");
    if (apiKey && isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new FrameQueryError(
        "Refusing to use an API key in a browser: it is an account-wide secret. Call FrameQuery " +
          "from your server, or pass dangerouslyAllowBrowser: true if you understand the risk.",
      );
    }
    this.baseURL = (options.baseURL ?? readEnv("FRAMEQUERY_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    Object.defineProperty(this, "_apiKey", { value: apiKey, enumerable: false });
    Object.defineProperty(this, "_webhookSecret", {
      value: options.webhookSecret ?? readEnv("FRAMEQUERY_WEBHOOK_SECRET"),
      enumerable: false,
    });
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this._defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    const f = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!f) throw new FrameQueryError("No fetch implementation found: use Node 18+ or pass options.fetch.");
    this._fetch = options.fetch ? f : f.bind(globalThis);
    this._log = new Log(options.logger ?? console, Log.resolveLevel(options.logLevel));

    this.jobs = new Jobs(this);
    this.batches = new Batches(this);
    this.pricing = new PricingResource(this);
    this.formats = new FormatsResource(this);
    this.quota = new QuotaResource(this);
    this.webhooks = new Webhooks(this);
  }

  /** @internal */
  _uploadContext(): UploadContext {
    return {
      fetch: this._fetch,
      sleep: (ms) => this._sleep(ms),
      userAgent: isBrowser() ? null : USER_AGENT,
      log: this._log,
    };
  }

  /** @internal Send one API call with retries; resolves to the 2xx Response. */
  async _request(spec: RequestSpec): Promise<Response> {
    const auth = spec.auth !== false;
    // Lower-case names, so a default header can never duplicate one the SDK sets.
    const headers: Record<string, string> = { accept: "application/json" };
    if (!isBrowser()) headers["user-agent"] = USER_AGENT;
    for (const [k, v] of Object.entries(this._defaultHeaders)) {
      const name = k.toLowerCase();
      // The SDK owns Authorization; keyless discovery never carries any key.
      if (name === "authorization" || (!auth && name === "x-api-key")) continue;
      headers[name] = v;
    }
    if (auth) {
      if (!this._apiKey) {
        throw new AuthenticationError(
          "No API key provided. Pass { apiKey } or set the FRAMEQUERY_API_KEY environment variable.",
        );
      }
      headers.authorization = `Bearer ${this._apiKey}`;
    }
    let body: string | undefined;
    if (spec.body !== undefined) {
      const payload: Record<string, unknown> = { ...spec.body };
      if (spec.idempotencyKey !== undefined) payload.idempotencyKey = spec.idempotencyKey;
      body = JSON.stringify(payload);
      headers["content-type"] = "application/json";
    }
    if (spec.idempotencyKey !== undefined) headers["idempotency-key"] = spec.idempotencyKey;

    const url = new URL(this.baseURL + spec.path);
    for (const [k, v] of Object.entries(spec.query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const retrySafe = spec.method === "GET" || spec.idempotencyKey !== undefined;

    for (let attempt = 1; ; attempt++) {
      let error: APIError;
      try {
        const response = await this._fetch(url.toString(), {
          method: spec.method,
          headers,
          body,
          signal: timeoutSignal(this.timeout),
        });
        const requestId = response.headers.get("x-request-id");
        this._log.debug(
          `${spec.method} ${spec.path} -> ${response.status} (attempt ${attempt}, requestId=${requestId})`,
        );
        if (response.ok) return response;
        error = makeAPIError(response.status, response.headers, await response.text().catch(() => ""));
      } catch (e) {
        if (e instanceof APIError) throw e;
        const name = (e as { name?: string } | null)?.name;
        error =
          name === "TimeoutError" || name === "AbortError"
            ? new APITimeoutError()
            : new APIConnectionError(`Connection error: ${e instanceof Error ? e.message : String(e)}`);
        this._log.debug(`${spec.method} ${spec.path} -> no response (attempt ${attempt}): ${error.message}`);
      }
      const delay = retryDelay(error, attempt, this.maxRetries, retrySafe, spec.idempotencyKey !== undefined);
      if (delay === null) throw error;
      this._log.info(
        `${spec.method} ${spec.path} failed (${error.status ?? "connection error"}${error.code ? ` ${error.code}` : ""}); retrying in ${(delay / 1000).toFixed(2)} s`,
      );
      await this._sleep(delay);
    }
  }

  /** @internal */
  async _json(
    spec: RequestSpec,
  ): Promise<{ data: Record<string, unknown>; requestId: string | null; body: Record<string, unknown> }> {
    const response = await this._request(spec);
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new APIError(`Expected a JSON response, got: ${text.slice(0, 200)}`, { status: response.status });
    }
    if (!isObj(body)) throw new APIError("Expected a JSON object response.", { status: response.status });
    const requestId = typeof body.requestId === "string" ? body.requestId : response.headers.get("x-request-id");
    return { data: isObj(body.data) ? body.data : {}, requestId, body };
  }

  /**
   * Create a job (an https URL is fetched by the server; anything else is uploaded), wait for
   * it, and fetch its results. Rejects with {@link JobFailedError} (failed / expired),
   * {@link JobCancelledError} or {@link WaitTimeoutError}. A stage that did not run gives `null`.
   */
  async process(source: UploadSource | URL, options: ProcessOptions = {}): Promise<ProcessResult> {
    const { timeout, pollInterval, onProgress, ...create } = options;
    let job: Job;
    if (isHttpUrl(source)) {
      job = await this.jobs.createFromUrl(source, {
        fileName: create.fileName,
        downloadToken: create.downloadToken,
        provider: create.provider,
        processingMode: create.processingMode,
        callbackUrl: create.callbackUrl,
        metadata: create.metadata,
        audioTracks: create.audioTracks,
        idempotencyKey: create.idempotencyKey,
      });
    } else {
      job = await this.jobs.create(source, create);
    }
    job = await this.jobs.wait(job.jobId, { timeout, pollInterval, onProgress });
    if (job.state === "cancelled") throw new JobCancelledError(job);
    if (job.state !== "completed") throw new JobFailedError(job);
    const [transcript, scenes] = await Promise.all([
      job.stages.transcript.status === "completed" ? this.jobs.transcript(job.jobId) : Promise.resolve(null),
      job.stages.vision.status === "completed" ? this.jobs.scenes(job.jobId) : Promise.resolve(null),
    ]);
    return { job, transcript, scenes };
  }
}

const seg = (id: string): string => encodeURIComponent(id);

class Resource {
  constructor(protected readonly client: FrameQuery) {}
}

/** `fq.jobs`: create, inspect, wait for, list and cancel jobs; read results. */
export class Jobs extends Resource {
  /**
   * Create a job and upload `file` straight to Google Cloud Storage (streamed; resumable above
   * 32 MiB). Resolves to the created Job (`awaiting_upload`; processing starts once it lands).
   */
  async create(file: UploadSource, options: CreateJobOptions = {}): Promise<Job> {
    const source = await openSource(file, options.fileSizeBytes);
    try {
      const job = await this.createUpload({
        fileName: options.fileName ?? defaultFileName(file),
        fileSizeBytes: source.size ?? undefined,
        processingMode: options.processingMode,
        callbackUrl: options.callbackUrl,
        metadata: options.metadata,
        audioTracks: options.audioTracks,
        idempotencyKey: options.idempotencyKey,
      });
      const target = job.upload;
      if (!target?.url) {
        // A replayed create (same idempotency key) whose upload URLs expired.
        const current = await this.get(job.jobId);
        if (current.state === "awaiting_upload" || current.state === "expired") {
          throw new UploadError(
            `The upload URLs of job ${job.jobId} have expired. Create a new job with a new idempotency key.`,
          );
        }
        return current;
      }
      if (options.audioTracks?.length) await this.uploadAudioTracks(target, options.audioTracks);
      await uploadToTarget(this.client._uploadContext(), target, source, {
        chunkSize: options.chunkSize ? roundChunkSize(options.chunkSize) : DEFAULT_CHUNK_SIZE,
        threshold: options.resumableThreshold ?? DEFAULT_RESUMABLE_THRESHOLD,
        onProgress: options.onUploadProgress,
      });
      return job;
    } finally {
      await source.close();
    }
  }

  private async uploadAudioTracks(target: UploadTarget, tracks: AudioTrackParam[]): Promise<void> {
    const urls = new Map(target.audioTrackUploadUrls.map((u) => [u.index, u.uploadUrl]));
    for (const [index, track] of tracks.entries()) {
      if (track.file === undefined) continue;
      const url = urls.get(index);
      if (!url) throw new UploadError(`The create response carried no upload URL for audio track ${index}.`);
      const src: Source = await openSource(track.file);
      try {
        await singlePut(this.client._uploadContext(), url, target.audioUploadHeaders, src);
      } finally {
        await src.close();
      }
    }
  }

  /** `POST /jobs` without uploading: `job.upload` holds the signed targets. */
  async createUpload(params: CreateUploadParams): Promise<Job> {
    const body: Record<string, unknown> = { fileName: params.fileName };
    put(body, "fileSizeBytes", params.fileSizeBytes);
    put(body, "processingMode", params.processingMode);
    put(body, "callbackUrl", params.callbackUrl);
    put(body, "metadata", params.metadata);
    put(body, "audioTracks", audioTracksBody(params.audioTracks, true));
    const { data, requestId } = await this.client._json({
      method: "POST",
      path: "/jobs",
      body,
      idempotencyKey: params.idempotencyKey ?? (await uuid4()),
    });
    return parseJob(data, requestId);
  }

  /** `POST /jobs/from-url`: the server fetches the media (state `queued`). */
  async createFromUrl(url: string | URL, options: CreateFromUrlOptions = {}): Promise<Job> {
    const body: Record<string, unknown> = { url: String(url) };
    put(body, "fileName", options.fileName);
    put(body, "downloadToken", options.downloadToken);
    put(body, "provider", options.provider);
    put(body, "processingMode", options.processingMode);
    put(body, "callbackUrl", options.callbackUrl);
    put(body, "metadata", options.metadata);
    put(body, "audioTracks", audioTracksBody(options.audioTracks, false));
    const { data, requestId } = await this.client._json({
      method: "POST",
      path: "/jobs/from-url",
      body,
      idempotencyKey: options.idempotencyKey ?? (await uuid4()),
    });
    return parseJob(data, requestId);
  }

  /**
   * `GET /jobs/{id}`. The SDK sends `include=none` (small polls); pass
   * `include: "scenes,transcript"` to embed `processedData`.
   */
  async get(jobId: string, options: { include?: string | string[] } = {}): Promise<Job> {
    const include = Array.isArray(options.include) ? options.include.join(",") : options.include || "none";
    const { data, requestId } = await this.client._json({
      method: "GET",
      path: `/jobs/${seg(jobId)}`,
      query: { include },
    });
    return parseJob(data, requestId);
  }

  /** Jobs, newest first: `await` for the first page, `for await` for every job. */
  list(params: ListJobsParams = {}): JobPagePromise {
    const fetchPage = async (cursor: string | null) => {
      const { body } = await this.client._json({
        method: "GET",
        path: "/jobs",
        query: { state: params.state, limit: params.limit, cursor },
      });
      return body;
    };
    return new JobPagePromise(fetchPage, params.cursor ?? null);
  }

  /** `POST /jobs/{id}/cancel`. Completed stages stay charged and readable. */
  async cancel(jobId: string): Promise<Job> {
    const { data, requestId } = await this.client._json({ method: "POST", path: `/jobs/${seg(jobId)}/cancel` });
    return parseJob(data, requestId);
  }

  /**
   * Poll until the job is terminal and resolve to it. Never rejects for failed / cancelled /
   * expired: branch on `job.state`. Rejects with {@link WaitTimeoutError} at the deadline.
   */
  async wait(jobId: string, options: WaitOptions = {}): Promise<Job> {
    const client = this.client;
    const timeout = options.timeout === undefined ? DEFAULT_WAIT_TIMEOUT_MS : options.timeout;
    const deadline = timeout === null ? null : client._now() + timeout;
    for (let sleeps = 0; ; sleeps++) {
      const job = await this.get(jobId);
      await options.onProgress?.(job);
      if (job.isTerminal) return job;
      const now = client._now();
      if (deadline !== null && now >= deadline) throw new WaitTimeoutError(job, timeout);
      let interval = nextPollInterval(job.estimatedCompletionTimeSeconds, options.pollInterval, sleeps);
      if (deadline !== null) interval = Math.min(interval, deadline - now);
      await client._sleep(interval);
    }
  }

  /**
   * The transcript: a {@link Transcript}, or `srt` / `vtt` / `txt` text rendered by the server
   * (multi-track jobs need `track` for text formats).
   */
  transcript(jobId: string, options: { format: "srt" | "vtt" | "txt"; track?: number }): Promise<string>;
  transcript(jobId: string, options?: { format?: "json"; track?: number }): Promise<Transcript>;
  async transcript(
    jobId: string,
    options: { format?: "json" | "srt" | "vtt" | "txt"; track?: number } = {},
  ): Promise<Transcript | string> {
    const format = options.format;
    if (format !== undefined && format !== "json" && !TEXT_FORMATS.has(format)) {
      throw new TypeError(`format must be one of json, srt, vtt, txt (got ${String(format)})`);
    }
    const isText = format !== undefined && TEXT_FORMATS.has(format);
    const spec: RequestSpec = {
      method: "GET",
      path: `/jobs/${seg(jobId)}/transcript`,
      query: { format: isText ? format : undefined, track: options.track },
    };
    if (isText) return (await this.client._request(spec)).text();
    const { data, requestId } = await this.client._json(spec);
    return parseTranscript(data, requestId);
  }

  /** Detected scenes with captions (empty when the video has no cuts). */
  async scenes(jobId: string): Promise<Scene[]> {
    const { data } = await this.client._json({ method: "GET", path: `/jobs/${seg(jobId)}/scenes` });
    return Array.isArray(data.scenes) ? data.scenes.filter(isObj).map(parseScene) : [];
  }
}

/** `fq.batches`: up to 100 URL clips in one request. */
export class Batches extends Resource {
  async create(clips: BatchClip[], options: BatchOptions = {}): Promise<Batch> {
    const body: Record<string, unknown> = {
      clips: clips.map((c) => {
        const out: Record<string, unknown> = { sourceUrl: c.sourceUrl };
        put(out, "fileName", c.fileName);
        put(out, "downloadToken", c.downloadToken);
        put(out, "provider", c.provider);
        put(out, "metadata", c.metadata);
        return out;
      }),
      mode: options.mode ?? "independent",
    };
    put(body, "processingMode", options.processingMode);
    put(body, "callbackUrl", options.callbackUrl);
    put(body, "metadata", options.metadata);
    const { data, requestId } = await this.client._json({
      method: "POST",
      path: "/jobs/batch",
      body,
      idempotencyKey: options.idempotencyKey ?? (await uuid4()),
    });
    return parseBatch(data, requestId);
  }
}

/** `fq.pricing` (keyless). */
export class PricingResource extends Resource {
  async get(): Promise<Pricing> {
    const { data, requestId } = await this.client._json({ method: "GET", path: "/pricing", auth: false });
    return parsePricing(data, requestId);
  }

  /** The exact charge for one job, computed by the billing code itself. */
  async estimate(durationSeconds: number, options: EstimateOptions = {}): Promise<PriceEstimate> {
    const { data, requestId } = await this.client._json({
      method: "GET",
      path: "/pricing/estimate",
      auth: false,
      query: {
        durationSeconds,
        mode: options.processingMode,
        tier: options.tier,
        audioTracks: options.audioTracks,
        priorUsageSeconds: options.priorUsageSeconds,
      },
    });
    return parsePriceEstimate(data, requestId);
  }
}

/** `fq.formats` (keyless). */
export class FormatsResource extends Resource {
  async list(): Promise<Formats> {
    const { data, requestId } = await this.client._json({ method: "GET", path: "/formats", auth: false });
    return parseFormats(data, requestId);
  }
}

/** `fq.quota`: credits and usage. */
export class QuotaResource extends Resource {
  async get(): Promise<Quota> {
    const { data, requestId } = await this.client._json({ method: "GET", path: "/quota" });
    return parseQuota(data, requestId);
  }
}

/** `fq.webhooks`: verify deliveries and read the delivery log. */
export class Webhooks extends Resource {
  /** Verify with `secret` or the client's `webhookSecret`. */
  verify(payload: WebhookPayload, headers: HeadersLike, secret?: string, options?: VerifyOptions): Promise<void> {
    return verifyWebhook(payload, headers, secret ?? this.client._webhookSecret, options);
  }

  /** Verify, then parse the delivery into a {@link WebhookEvent}. */
  unwrap(
    payload: WebhookPayload,
    headers: HeadersLike,
    secret?: string,
    options?: VerifyOptions,
  ): Promise<WebhookEvent> {
    return unwrapWebhook(payload, headers, secret ?? this.client._webhookSecret, options);
  }

  /** The last 100 deliveries, newest first. */
  async listDeliveries(params: { jobId?: string } = {}): Promise<WebhookDelivery[]> {
    const { body } = await this.client._json({
      method: "GET",
      path: "/webhooks/deliveries",
      query: { jobId: params.jobId },
    });
    return Array.isArray(body.data) ? body.data.filter(isObj).map(parseWebhookDelivery) : [];
  }

  /** Send a signed `webhook.test` event to `url` and report the attempt. */
  async sendTest(url: string): Promise<WebhookTestResult> {
    const { data, requestId } = await this.client._json({ method: "POST", path: "/webhooks/test", body: { url } });
    return parseWebhookTestResult(data, requestId);
  }
}

export default FrameQuery;
