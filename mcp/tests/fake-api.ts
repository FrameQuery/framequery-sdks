/**
 * An in-memory FrameQuery API behind a `fetch` function, for the SDK client's `fetch` option.
 * It implements the routes the MCP server uses, idempotent replay of creates, signed-URL uploads
 * and canned failures. Jobs are plain wire objects that tests mutate with `update()`.
 */

import { randomUUID } from "node:crypto";

export const BASE_URL = "https://api.test/v1/api";
export const STORAGE_URL = "https://storage.test";

// biome-ignore lint/suspicious/noExplicitAny: wire objects are free-form JSON
export type Wire = Record<string, any>;

export interface Recorded {
  method: string;
  /** Path below the base URL (API) or the full URL (storage). */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Uint8Array;
  json: Wire | null;
}

interface Canned {
  status: number;
  code?: string;
  message?: string;
  headers?: Record<string, string>;
  extra?: Wire;
  networkError?: boolean;
  /** Never answer. */
  hang?: boolean;
}

const RATES: Record<string, Record<string, number>> = {
  standard: { vision: 115, transcript: 35 },
  raw: { vision: 215, transcript: 35 },
};

export function priceCents(durationSeconds: number, mode = "all", tier = "standard", audioTracks = 1): number {
  const billable = Math.max(30, Math.ceil(durationSeconds));
  const r = RATES[tier] ?? (RATES.standard as Record<string, number>);
  const perHour =
    (mode !== "transcript" ? (r.vision as number) : 0) +
    (mode !== "vision" ? (r.transcript as number) * audioTracks : 0);
  return Math.ceil((billable * perHour) / 3600);
}

export function errorBody(code: string, message: string, extra: Wire = {}): Wire {
  return {
    error: message,
    code,
    docUrl: `https://www.framequery.com/docs/errors#${code}`,
    requestId: "req_test",
    ...extra,
  };
}

export class FakeApi {
  readonly jobs = new Map<string, Wire>();
  /** jobId -> JSON transcript (`data` of GET /transcript). */
  readonly transcripts = new Map<string, Wire>();
  /** jobId -> server-rendered exports. */
  readonly captions = new Map<string, { srt?: string; vtt?: string }>();
  readonly scenes = new Map<string, Wire[]>();
  /** jobId -> uploaded bytes. */
  readonly uploads = new Map<string, Uint8Array>();
  readonly requests: Recorded[] = [];
  quota: Wire = {
    api: {
      available: true,
      balanceCents: 5000,
      heldCents: 180,
      availableCents: 4820,
      payAsYouGo: false,
      monthUsageSeconds: 44640,
      tier: "standard",
      volumeThresholdSeconds: 1_800_000,
    },
  };
  formats: Wire = {
    standard: ["mp4", "mov", "mkv", "wav", "mp3"],
    audioOnly: ["wav", "mp3"],
    raw: { r3d: true, braw: false, arri: false },
    rawExtensions: { r3d: "r3d", nev: "r3d", braw: "braw", ari: "arri" },
    blocked: ["exe", "zip"],
    unknownExtensions: "accepted",
    limits: {
      standardMaxBytes: 1_000_000,
      rawMaxBytes: 5_000_000,
      maxDurationSec: 43200,
      uploadUrlExpirySeconds: 3600,
    },
  };
  /** Applied to a job on each `GET /jobs/{id}` (one entry per poll; the last one sticks). */
  readonly pollScript = new Map<string, Wire[]>();
  /** Storage PUTs to fail with 403 before succeeding. */
  uploadFailures = 0;

  private readonly idempotency = new Map<string, { body: string; response: Wire }>();
  private readonly canned = new Map<string, Canned[]>();
  private created = 0;

  /** The next `count` requests matching `METHOD /path` (path without query) get this response. */
  failNext(route: string, failure: Canned, count = 1): void {
    const list = this.canned.get(route) ?? [];
    for (let i = 0; i < count; i++) list.push(failure);
    this.canned.set(route, list);
  }

  update(jobId: string, patch: Wire): Wire {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    const { stages, billing, ...rest } = patch;
    Object.assign(job, rest);
    if (stages) for (const [k, v] of Object.entries(stages)) job.stages[k] = { ...job.stages[k], ...(v as Wire) };
    if (billing) job.billing = { ...job.billing, ...billing };
    return job;
  }

  /** Marks a job completed with every stage of its mode completed and the full price charged. */
  complete(jobId: string, durationSeconds = 120): Wire {
    const job = this.jobs.get(jobId) as Wire;
    const mode = job.processingMode as string;
    const cents = priceCents(durationSeconds, mode);
    return this.update(jobId, {
      state: "completed",
      status: "COMPLETED",
      durationSeconds,
      stages: {
        ingest: { status: "completed" },
        vision: { status: mode === "transcript" ? "skipped" : "completed" },
        transcript: { status: mode === "vision" ? "skipped" : "completed" },
      },
      billing: { estimatedCents: cents, chargedCents: cents, billableSeconds: Math.max(30, durationSeconds) },
    });
  }

  /** Inserts a job directly (as if created earlier by someone else). */
  addJob(patch: Wire = {}): Wire {
    const job = this.newJob({ fileName: "existing.mp4", processingMode: "all", source: "api", state: "processing" });
    this.jobs.set(job.jobId, job);
    this.update(job.jobId, patch);
    return job;
  }

  count(method: string, pathPrefix: string): number {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(pathPrefix)).length;
  }

  private newJob(o: {
    fileName: string;
    processingMode: string;
    source: string;
    state: string;
    metadata?: Wire;
  }): Wire {
    const jobId = randomUUID();
    this.created++;
    return {
      jobId,
      state: o.state,
      status: o.state === "queued" ? "QUEUED" : "UPLOADING",
      processingMode: o.processingMode,
      format: { tier: o.fileName.toLowerCase().endsWith(".r3d") ? "raw" : "standard" },
      stages: { ingest: { status: "pending" }, vision: { status: "pending" }, transcript: { status: "pending" } },
      metadata: o.metadata ?? {},
      links: { self: `${BASE_URL}/jobs/${jobId}` },
      originalFilename: o.fileName,
      source: o.source,
      createdAt: new Date(Date.UTC(2026, 9, 13, 12, 0, this.created)).toISOString(),
      billing: { tier: "standard", currency: "USD", estimatedCents: 13 },
      statusHistory: [],
    };
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const body =
      init.body === undefined || init.body === null
        ? new Uint8Array(0)
        : new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
    const text = new TextDecoder().decode(body);
    let json: Wire | null = null;
    if (headers["content-type"]?.includes("application/json") && text) json = JSON.parse(text);
    const isStorage = url.origin === STORAGE_URL;
    const path = isStorage ? url.href : url.pathname.replace(new URL(BASE_URL).pathname, "");
    this.requests.push({ method, path, query: Object.fromEntries(url.searchParams), headers, body, json });

    const canned = this.canned.get(`${method} ${path}`)?.shift();
    if (canned) {
      if (canned.networkError) throw new TypeError("fetch failed");
      if (canned.hang) return new Promise<Response>(() => {});
      return this.json(
        canned.status,
        errorBody(canned.code ?? "INTERNAL_ERROR", canned.message ?? "Canned failure.", canned.extra),
        canned.headers,
      );
    }
    if (isStorage) return this.storage(method, url, body);
    if (!url.href.startsWith(BASE_URL)) throw new TypeError(`unexpected host: ${url.href}`);
    return this.route(method, path, url.searchParams, headers, json);
  };

  private json(status: number, body: Wire, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "x-request-id": "req_test", ...headers },
    });
  }

  private data(data: Wire): Response {
    return this.json(200, { data, requestId: "req_test" });
  }

  private storage(method: string, url: URL, body: Uint8Array): Response {
    const m = /^\/upload\/([^/]+)$/.exec(url.pathname);
    if (method !== "PUT" || !m) return new Response("bad storage request", { status: 400 });
    if (this.uploadFailures > 0) {
      this.uploadFailures--;
      return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
    }
    const jobId = m[1] as string;
    if (this.uploads.has(jobId)) return new Response("", { status: 412 });
    this.uploads.set(jobId, body);
    const job = this.jobs.get(jobId);
    if (job?.state === "awaiting_upload") {
      this.update(jobId, { state: "processing", status: "PROCESSING", stages: { ingest: { status: "running" } } });
    }
    return new Response("", { status: 200 });
  }

  /** Makes every create so far replay like the API does once its upload URLs expired. */
  expireUploads(): void {
    for (const { response } of this.idempotency.values()) {
      for (const field of ["uploadUrl", "uploadMethod", "uploadHeaders"]) delete response[field];
      response.expiresInSeconds = 0;
    }
  }

  private create(key: string | undefined, body: Wire, make: () => Wire): Response {
    if (key) {
      const seen = this.idempotency.get(key);
      const canonical = JSON.stringify(body);
      if (seen) {
        if (seen.body !== canonical) {
          return this.json(
            422,
            errorBody("IDEMPOTENCY_BODY_MISMATCH", "Idempotency key reused with a different body."),
          );
        }
        return this.json(
          200,
          { data: structuredClone(seen.response), requestId: "req_test" },
          { "idempotent-replayed": "true" },
        );
      }
      const response = make();
      this.idempotency.set(key, { body: canonical, response: structuredClone(response) });
      return this.data(response);
    }
    return this.data(make());
  }

  private route(
    method: string,
    path: string,
    q: URLSearchParams,
    headers: Record<string, string>,
    body: Wire | null,
  ): Response {
    const keyed = path !== "/formats" && path !== "/pricing/estimate" && path !== "/pricing";
    if (keyed && headers.authorization !== "Bearer fq_test_key") {
      return this.json(401, errorBody("UNAUTHORIZED", "Missing or invalid API key."));
    }
    if (keyed && body?.idempotencyKey && headers["idempotency-key"] !== body.idempotencyKey) {
      return this.json(400, errorBody("INVALID_REQUEST", "Idempotency key header and body differ."));
    }

    if (method === "GET" && path === "/formats") return this.data(this.formats);
    if (method === "GET" && path === "/quota") return this.data(this.quota);
    if (method === "GET" && path === "/pricing/estimate") {
      const d = Number(q.get("durationSeconds"));
      const mode = q.get("mode") ?? "all";
      const tier = q.get("tier") ?? "standard";
      const tracks = Number(q.get("audioTracks") ?? 1);
      const cents = priceCents(d, mode, tier, tracks);
      return this.data({
        cents,
        usd: cents / 100,
        currency: "USD",
        billableSeconds: Math.max(30, Math.ceil(d)),
        durationSeconds: d,
        tier,
        mode,
        audioTracks: tracks,
        priorUsageSeconds: 0,
      });
    }
    if (method === "POST" && path === "/jobs") {
      const b = body as Wire;
      return this.create(headers["idempotency-key"], b, () => {
        const job = this.newJob({
          fileName: b.fileName,
          processingMode: b.processingMode ?? "all",
          source: "api",
          state: "awaiting_upload",
          metadata: b.metadata,
        });
        this.jobs.set(job.jobId, job);
        return {
          ...structuredClone(job),
          uploadUrl: `${STORAGE_URL}/upload/${job.jobId}?X-Goog-Signature=abc`,
          uploadMethod: "PUT",
          uploadHeaders: {
            "content-type": "application/octet-stream",
            "x-goog-content-length-range": "0,1000000",
            "x-goog-if-generation-match": "0",
          },
          expiresInSeconds: 3600,
          maxUploadBytes: 1_000_000,
        };
      });
    }
    if (method === "POST" && path === "/jobs/from-url") {
      const b = body as Wire;
      return this.create(headers["idempotency-key"], b, () => {
        const job = this.newJob({
          fileName: new URL(b.url).pathname.split("/").pop() || "video",
          processingMode: b.processingMode ?? "all",
          source: "url",
          state: "queued",
          metadata: b.metadata,
        });
        this.jobs.set(job.jobId, job);
        return structuredClone(job);
      });
    }
    if (method === "GET" && path === "/jobs") {
      let all = [...this.jobs.values()].reverse();
      const state = q.get("state");
      if (state) all = all.filter((j) => j.state === state);
      const limit = Number(q.get("limit") ?? 20);
      const cursor = q.get("cursor");
      const start = cursor ? all.findIndex((j) => j.jobId === cursor) : 0;
      if (start < 0) return this.json(400, errorBody("INVALID_REQUEST", "Unknown cursor.", { param: "cursor" }));
      const page = all.slice(start, start + limit).map((j) => {
        const { billing: _b, statusHistory: _s, ...summary } = structuredClone(j);
        return summary;
      });
      const next = all[start + limit];
      return this.json(200, {
        data: page,
        hasMore: !!next,
        nextCursor: next ? next.jobId : null,
        requestId: "req_test",
      });
    }

    const m = /^\/jobs\/([^/]+)(\/cancel|\/transcript|\/scenes)?$/.exec(path);
    const job = m ? this.jobs.get(decodeURIComponent(m[1] as string)) : undefined;
    if (m && !job) return this.json(404, errorBody("NOT_FOUND", "Job not found."));
    if (job && method === "GET" && !m?.[2]) {
      const script = this.pollScript.get(job.jobId);
      if (script?.length) {
        const patch = script.length > 1 ? script.shift() : script[0];
        this.update(job.jobId, patch as Wire);
      }
      return this.data(structuredClone(job));
    }
    if (job && method === "POST" && m?.[2] === "/cancel") {
      if (["completed", "failed", "cancelled", "expired"].includes(job.state)) {
        return this.json(
          409,
          errorBody("JOB_NOT_CANCELLABLE", `Job is already ${job.state}.`, { jobId: job.jobId, state: job.state }),
        );
      }
      const stages: Wire = {};
      for (const [k, v] of Object.entries(job.stages as Wire)) {
        if ((v as Wire).status !== "completed")
          stages[k] = { status: "skipped", error: { code: "CANCELLED", message: "Cancelled." } };
      }
      this.update(job.jobId, { state: "cancelled", status: "CANCELLED", stages, billing: { chargedCents: 0 } });
      return this.data(structuredClone(job));
    }
    if (job && method === "GET" && (m?.[2] === "/transcript" || m?.[2] === "/scenes")) {
      const stage = m[2] === "/transcript" ? "transcript" : "vision";
      const status = job.stages[stage].status;
      if (status === "skipped" || status === "failed") {
        return this.json(
          404,
          errorBody("RESULTS_UNAVAILABLE", `The ${stage} output does not exist.`, {
            state: job.state,
            stage,
            stageStatus: status,
            reason: status === "skipped" ? "processing_mode" : "stage_failed",
          }),
        );
      }
      if (status !== "completed") {
        return this.json(
          409,
          errorBody("RESULTS_NOT_READY", `The ${stage} stage is ${status}.`, {
            state: job.state,
            stage,
            stageStatus: status,
          }),
          { "retry-after": "15" },
        );
      }
      if (stage === "vision") return this.data({ jobId: job.jobId, scenes: this.scenes.get(job.jobId) ?? [] });
      const format = q.get("format");
      if (format === "srt" || format === "vtt") {
        const doc = this.captions.get(job.jobId)?.[format] ?? "";
        return new Response(doc, {
          status: 200,
          headers: { "content-type": format === "vtt" ? "text/vtt" : "text/plain" },
        });
      }
      const t = this.transcripts.get(job.jobId) ?? {
        jobId: job.jobId,
        language: "en",
        speakers: [],
        text: "",
        segments: [],
      };
      const track = q.get("track");
      if (track !== null && Array.isArray(t.tracks)) {
        const tr = t.tracks.find((x: Wire) => x.trackIndex === Number(track));
        return this.data({ jobId: job.jobId, trackIndex: tr.trackIndex, trackName: tr.trackName, ...tr });
      }
      return this.data(t);
    }
    return this.json(404, errorBody("NOT_FOUND", `No route ${method} ${path}.`));
  }
}

/** `count` transcript segments of 5 s each, two alternating speakers. */
export function makeTranscript(jobId: string, count: number): Wire {
  const segments = Array.from({ length: count }, (_, i) => ({
    startTime: i * 5,
    endTime: i * 5 + 4.5,
    text: `Segment ${i} talks about topic number ${i} in some detail.`,
    speaker: `Speaker ${(i % 2) + 1}`,
  }));
  return {
    jobId,
    language: "en",
    speakers: ["Speaker 1", "Speaker 2"],
    text: segments.map((s) => s.text).join(" "),
    segments,
  };
}

export function makeScenes(count: number): Wire[] {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    startTime: i * 10,
    endTime: i * 10 + 10,
    description: `Scene ${i} description.`,
    objects: [`object${i}`, "table"],
    colorPalette: ["#112233", "#445566"],
    shotType: i % 2 ? "close-up" : "wide",
    shotAngle: "eye-level",
  }));
}

export function srtFor(count: number): string {
  const ts = (s: number) => {
    const h = String(Math.floor(s / 3600)).padStart(2, "0");
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
    const sec = String(Math.floor(s % 60)).padStart(2, "0");
    return `${h}:${m}:${sec},${String(Math.round((s % 1) * 1000)).padStart(3, "0")}`;
  };
  return Array.from(
    { length: count },
    (_, i) => `${i + 1}\n${ts(i * 5)} --> ${ts(i * 5 + 4.5)}\nSpeaker ${(i % 2) + 1}: line ${i}\n`,
  ).join("\n");
}

export function vttFor(count: number): string {
  const ts = (s: number) => {
    const m = String(Math.floor(s / 60)).padStart(2, "0");
    const sec = (s % 60).toFixed(3).padStart(6, "0");
    return `${m}:${sec}`;
  };
  return `WEBVTT\n\n${Array.from(
    { length: count },
    (_, i) => `${ts(i * 5)} --> ${ts(i * 5 + 4.5)}\n<v Speaker ${(i % 2) + 1}>line ${i}\n`,
  ).join("\n")}`;
}
