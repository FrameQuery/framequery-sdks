/** Behaviour beyond the conformance fixtures: process(), uploads through jobs.create, configuration. */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRetryAfter } from "../src/errors.js";
import FrameQueryDefault, {
  APITimeoutError,
  AuthenticationError,
  FrameQuery,
  FrameQueryError,
  JobCancelledError,
  JobFailedError,
  ResultsUnavailableError,
  UploadError,
  VERSION,
  WaitTimeoutError,
  type WebhookVerificationError,
} from "../src/index.js";
import { USER_AGENT } from "../src/runtime.js";
import { type Canned, clearEnv, FakeClock, installClock, type Json, Script } from "./helpers.js";

const JOB_ID = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10";
const PUT_URL = "https://storage.googleapis.com/b/job/source.mp4?X-Goog-Signature=put";
const POST_URL = "https://storage.googleapis.com/b/job/source.mp4?X-Goog-Signature=post";
const SESSION = "https://storage.googleapis.com/upload/b/o?upload_id=s1";
const SIGNED = {
  "Content-Type": "application/octet-stream",
  "x-goog-meta-job-id": "job1",
  "x-goog-if-generation-match": "0",
  "x-goog-content-length-range": "0,10000000000",
};

function job(state: string, extra: Json = {}): Json {
  const done = state === "completed";
  return {
    jobId: JOB_ID,
    state,
    status: "X",
    processingMode: "all",
    format: { tier: "standard" },
    stages: {
      ingest: { status: "completed" },
      vision: { status: done ? "completed" : "running" },
      transcript: { status: done ? "completed" : "running" },
    },
    metadata: {},
    ...extra,
  };
}

const ok = (data: Json, headers: Record<string, string> = {}): Canned => ({
  status: 200,
  headers,
  body: { data, requestId: "req" },
});

const created = (extra: Json = {}): Canned =>
  ok(
    job("awaiting_upload", {
      uploadUrl: PUT_URL,
      resumableUploadUrl: POST_URL,
      uploadMethod: "PUT",
      uploadHeaders: SIGNED,
      expiresInSeconds: 3600,
      maxUploadBytes: 10 ** 10,
      ...extra,
    }),
  );

const TRANSCRIPT = {
  jobId: JOB_ID,
  language: "en",
  speakers: ["Speaker 1"],
  text: "Hi.",
  segments: [{ startTime: 1.5, endTime: 2.25, text: "Hi.", speaker: "Speaker 1" }],
};
const SCENES = { jobId: JOB_ID, scenes: [{ index: 0, startTime: 0, endTime: 4.2, description: "A" }] };

function client(script: Script, options: ConstructorParameters<typeof FrameQuery>[0] = {}): FrameQuery {
  const fq = new FrameQuery({ apiKey: "fq_test", fetch: script.fetch, ...options });
  installClock(fq, new FakeClock());
  return fq;
}

const path = (r: { url: string }): string => new URL(r.url).pathname;

beforeEach(clearEnv);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// --- process() ---------------------------------------------------------------------------------

describe("process()", () => {
  it("a URL job returns the transcript and scenes, fetched concurrently", async () => {
    const script = new Script([ok(job("queued")), ok(job("completed")), ok(TRANSCRIPT), ok(SCENES)]);
    const progress: string[] = [];
    const result = await client(script).process(new URL("https://cdn.example.com/a.mp4"), {
      onProgress: (j) => {
        progress.push(j.state);
      },
    });
    expect(result.transcript?.text).toBe("Hi.");
    expect(result.transcript?.segments[0]?.startTime).toBe(1.5);
    expect(result.scenes?.[0]?.description).toBe("A");
    expect(result.job.state).toBe("completed");
    expect(progress).toEqual(["completed"]);
    expect(path(script.requests[0] as Json)).toMatch(/\/jobs\/from-url$/);
    expect(script.json(0)).toMatchObject({ url: "https://cdn.example.com/a.mp4" });
    expect(
      script.requests
        .slice(2)
        .map((r) => path(r).split("/").pop())
        .sort(),
    ).toEqual(["scenes", "transcript"]);
  });

  it("a skipped stage gives null, not an error", async () => {
    const stages = {
      ingest: { status: "completed" },
      vision: { status: "skipped" },
      transcript: { status: "completed" },
    };
    const script = new Script([ok(job("queued")), ok(job("completed", { stages })), ok(TRANSCRIPT)]);
    const result = await client(script).process("https://cdn.example.com/a.mp3");
    expect(result.scenes).toBeNull();
    expect(result.transcript).not.toBeNull();
    expect(script.requests).toHaveLength(3);
  });

  it("failed raises JobFailedError with code and stage; partial results stay readable", async () => {
    const error = { code: "VISION_FAILED", message: "Scene analysis failed.", stage: "vision" };
    const script = new Script([ok(job("queued")), ok(job("failed", { error }))]);
    const err = await client(script)
      .process("https://cdn.example.com/a.mp4")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobFailedError);
    expect(err).toBeInstanceOf(FrameQueryError);
    expect((err as JobFailedError).code).toBe("VISION_FAILED");
    expect((err as JobFailedError).stage).toBe("vision");
    expect((err as JobFailedError).job.jobId).toBe(JOB_ID);
    expect((err as Error).message).toContain("VISION_FAILED");
  });

  it("expired is a JobFailedError (EXPIRED); cancelled is a JobCancelledError", async () => {
    let script = new Script([ok(job("queued")), ok(job("expired"))]);
    let err = await client(script)
      .process("https://cdn.example.com/a.mp4")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobFailedError);
    expect((err as JobFailedError).code).toBe("EXPIRED");
    script = new Script([ok(job("queued")), ok(job("cancelled"))]);
    err = await client(script)
      .process("https://cdn.example.com/a.mp4")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobCancelledError);
  });

  it("the wait deadline raises WaitTimeoutError carrying the last Job", async () => {
    const script = new Script([ok(job("queued")), ok(job("processing")), ok(job("processing"))]);
    const err = await client(script)
      .process("https://cdn.example.com/a.mp4", { timeout: 2000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WaitTimeoutError);
    expect((err as WaitTimeoutError).job.state).toBe("processing");
  });

  it("uploads bytes end to end with the signed headers and no API key", async () => {
    const data = new Uint8Array(1000).fill(7);
    const script = new Script([created(), { status: 200 }, ok(job("completed")), ok(TRANSCRIPT), ok(SCENES)]);
    const progress: [number, number | null][] = [];
    const result = await client(script).process(data, {
      fileName: "clip.mp4",
      onUploadProgress: (sent, total) => {
        progress.push([sent, total]);
      },
    });
    expect(script.json(0)).toMatchObject({ fileName: "clip.mp4", fileSizeBytes: 1000 });
    const put = script.requests[1] as Json;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe(PUT_URL);
    expect(Buffer.from(put.body).equals(Buffer.from(data))).toBe(true);
    expect(put.headers.authorization).toBeUndefined();
    expect(put.headers["content-type"]).toBe("application/octet-stream");
    expect(progress).toEqual([[1000, 1000]]);
    expect(result.transcript).not.toBeNull();
  });
});

// --- jobs.create uploads -----------------------------------------------------------------------

describe("jobs.create uploads", () => {
  it.each(["completed", "failed", "awaiting_upload", "expired"])(
    "a replayed create with expired upload URLs reads the job (%s)",
    async (state) => {
      const replay = ok(job("awaiting_upload", { expiresInSeconds: 0, maxUploadBytes: 1000 }));
      const script = new Script([replay, ok(job(state))]);
      const call = client(script).jobs.create(new Uint8Array(1), { fileName: "a.mp4", idempotencyKey: "k" });
      if (state === "awaiting_upload" || state === "expired") {
        await expect(call).rejects.toThrow(new RegExp(`${JOB_ID}.*new idempotency key`));
      } else {
        expect((await call).state).toBe(state);
      }
      expect(script.requests.map((r) => (r as Json).method)).toEqual(["POST", "GET"]);
    },
  );

  it("a path uses its basename; chunk sizes round up to 256 KiB", async () => {
    const size = 300 * 1024;
    const dir = mkdtempSync(join(tmpdir(), "fq-test-"));
    const file = join(dir, "interview.mov");
    const data = new Uint8Array(size).map((_, i) => i % 7);
    writeFileSync(file, data);
    const script = new Script([
      created(),
      { status: 201, headers: { Location: SESSION } },
      { status: 308, headers: { Range: `bytes=0-${256 * 1024 - 1}` } },
      { status: 200 },
    ]);
    const createdJob = await client(script).jobs.create(file, { chunkSize: 1, resumableThreshold: 0 });
    expect(createdJob.state).toBe("awaiting_upload");
    expect(createdJob.upload?.headers).toEqual(SIGNED);
    expect(script.json(0).fileName).toBe("interview.mov");
    expect(script.json(0).fileSizeBytes).toBe(size);
    const [, start, first, second] = script.requests as Json[];
    expect(start.headers["x-goog-resumable"]).toBe("start");
    expect(start.headers["x-goog-if-generation-match"]).toBe("0");
    expect(first.headers["content-range"]).toBe(`bytes 0-${256 * 1024 - 1}/${size}`);
    expect(second.headers["content-range"]).toBe(`bytes ${256 * 1024}-${size - 1}/${size}`);
    expect(first.headers["x-goog-if-generation-match"]).toBeUndefined();
    expect(Buffer.concat([first.body, second.body]).equals(readFileSync(file))).toBe(true);
  });

  it("audio tracks are uploaded before the main file, with audioUploadHeaders", async () => {
    const audioUrls = [
      { index: 0, uploadUrl: "https://storage.googleapis.com/b/a0?sig=1" },
      { index: 1, uploadUrl: "https://storage.googleapis.com/b/a1?sig=2" },
    ];
    const script = new Script([
      created({ audioTrackUploadUrls: audioUrls, audioUploadHeaders: { "x-goog-meta-kind": "audio" } }),
      { status: 200 },
      { status: 200 },
      { status: 200 },
    ]);
    const enc = new TextEncoder();
    await client(script).jobs.create(enc.encode("video"), {
      fileName: "v.mp4",
      audioTracks: [
        { file: new Blob([enc.encode("lav-one")]), fileName: "lav1.wav", label: "Host" },
        { file: enc.encode("lav-two"), fileName: "lav2.wav", syncMode: "offset", offsetMs: 250 },
      ],
    });
    expect(script.json(0).audioTracks).toEqual([
      { fileName: "lav1.wav", label: "Host" },
      { fileName: "lav2.wav", syncMode: "offset", offsetMs: 250 },
    ]);
    expect(script.requests.slice(1).map((r) => r.url)).toEqual([
      audioUrls[0]?.uploadUrl,
      audioUrls[1]?.uploadUrl,
      PUT_URL,
    ]);
    expect(script.requests.slice(1).map((r) => new TextDecoder().decode(r.body))).toEqual([
      "lav-one",
      "lav-two",
      "video",
    ]);
    expect(script.requests[1]?.headers["x-goog-meta-kind"]).toBe("audio");
    expect(script.requests[1]?.headers["content-length"]).toBe("7");
    expect(script.requests[1]?.headers["x-goog-if-generation-match"]).toBeUndefined();
  });

  it("a ReadableStream of unknown size streams through a resumable session", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 3; i++) controller.enqueue(enc.encode("abc"));
        controller.close();
      },
    });
    const script = new Script([created(), { status: 201, headers: { Location: SESSION } }, { status: 200 }]);
    await client(script).jobs.create(stream, { fileName: "live.ts" });
    expect("fileSizeBytes" in script.json(0)).toBe(false);
    expect(script.requests[2]?.headers["content-range"]).toBe("bytes 0-8/9");
    expect(new TextDecoder().decode(script.requests[2]?.body)).toBe("abcabcabc");
  });

  it("fileSizeBytes is sent for streams of known length", async () => {
    async function* gen() {
      yield new Uint8Array(10);
    }
    const script = new Script([created({ resumableUploadUrl: undefined }), { status: 200 }]);
    await client(script).jobs.create(gen(), { fileName: "a.bin", fileSizeBytes: 10 });
    expect(script.json(0).fileSizeBytes).toBe(10);
    expect(script.requests[1]?.headers["content-length"]).toBe("10");
  });

  it("an upload failure is an UploadError carrying the status", async () => {
    const script = new Script([created(), { status: 403 }]);
    const err = await client(script)
      .jobs.create(new Uint8Array(10), { fileName: "a.mp4" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).status).toBe(403);
  });

  it("storage requests carry exactly the signed headers (no key, no default headers)", async () => {
    const script = new Script([created(), { status: 200 }]);
    const fq = client(script, { defaultHeaders: { "X-Team": "a", "X-API-Key": "leak" } });
    await fq.jobs.create(new Uint8Array(10), { fileName: "a.mp4" });
    const [api, put] = script.requests as Json[];
    expect(api.headers["x-team"]).toBe("a");
    expect(api.headers.authorization).toBe("Bearer fq_test");
    const expected = Object.fromEntries(Object.entries(SIGNED).map(([k, v]) => [k.toLowerCase(), v]));
    expect(Object.keys(put.headers).sort()).toEqual([...Object.keys(expected), "content-length", "user-agent"].sort());
    for (const [k, v] of Object.entries(expected)) expect(put.headers[k]).toBe(v);
  });

  it("createUpload returns the signed targets without uploading", async () => {
    const script = new Script([created()]);
    const j = await client(script).jobs.createUpload({ fileName: "big.mxf", fileSizeBytes: 8e10 });
    expect(j.upload?.url).toBe(PUT_URL);
    expect(j.upload?.resumableUrl).toBe(POST_URL);
    expect(j.upload?.headers).toEqual(SIGNED);
    expect(script.requests).toHaveLength(1);
  });
});

// --- results, listing, errors --------------------------------------------------------------------

describe("results and listing", () => {
  it("transcript format is validated locally", async () => {
    const script = new Script([]);
    const err = await client(script)
      .jobs.transcript(JOB_ID, { format: "docx" as never })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(script.requests).toHaveLength(0);
  });

  it("RESULTS_UNAVAILABLE carries reason and stage", async () => {
    const body = {
      error: "no",
      code: "RESULTS_UNAVAILABLE",
      reason: "processing_mode",
      stage: "vision",
      state: "completed",
    };
    const script = new Script([{ status: 404, body }]);
    const err = await client(script)
      .jobs.scenes(JOB_ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResultsUnavailableError);
    expect((err as ResultsUnavailableError).reason).toBe("processing_mode");
    expect((err as ResultsUnavailableError).stage).toBe("vision");
  });

  it("jobs.list is awaitable and async-iterable", async () => {
    const page = (ids: string[], more: boolean, cursor: string | null): Canned => ({
      status: 200,
      body: {
        data: ids.map((id) => ({ ...job("completed"), jobId: id })),
        hasMore: more,
        nextCursor: cursor,
        requestId: "r",
      },
    });
    let script = new Script([page(["a", "b"], true, "b"), page(["c"], false, null)]);
    const first = await client(script).jobs.list({ limit: 2 });
    expect(first.data.map((j) => j.jobId)).toEqual(["a", "b"]);
    expect(first.hasNextPage()).toBe(true);
    const second = await first.getNextPage();
    expect(second?.data.map((j) => j.jobId)).toEqual(["c"]);
    expect(await second?.getNextPage()).toBeNull();
    script = new Script([page(["a", "b"], true, "b"), page(["c"], false, null)]);
    const all: string[] = [];
    for await (const j of client(script).jobs.list({ state: "completed" })) all.push(j.jobId);
    expect(all).toEqual(["a", "b", "c"]);
  });

  it("jobs.get accepts include as a list and keeps unknown fields", async () => {
    const script = new Script([ok(job("completed", { someFutureField: 1, processedData: { length: 3 } }))]);
    const j = await client(script).jobs.get(JOB_ID, { include: ["scenes", "transcript"] });
    expect(script.query(0)).toEqual({ include: "scenes,transcript" });
    expect(j.someFutureField).toBe(1);
    expect((j.processedData as Json).length).toBe(3);
    expect(j.requestId).toBe("req");
  });

  it("Retry-After accepts an HTTP date", () => {
    const now = Date.parse("Tue, 13 Oct 2026 12:00:00 GMT");
    expect(parseRetryAfter("Tue, 13 Oct 2026 12:00:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("7", now)).toBe(7);
    expect(parseRetryAfter("soon", now)).toBeNull();
  });

  it("a request timeout is an APITimeoutError", async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const fq = new FrameQuery({ apiKey: "fq_test", fetch: hang, timeout: 20, maxRetries: 0 });
    const err = await fq.jobs.get(JOB_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APITimeoutError);
  });
});

// --- configuration -------------------------------------------------------------------------------

describe("configuration", () => {
  it("a missing key raises AuthenticationError before any request", async () => {
    const script = new Script([]);
    const fq = new FrameQuery({ fetch: script.fetch });
    const err = await fq.jobs.get(JOB_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect((err as Error).message).toContain("FRAMEQUERY_API_KEY");
    expect(script.requests).toHaveLength(0);
  });

  it("reads FRAMEQUERY_API_KEY and FRAMEQUERY_BASE_URL", async () => {
    process.env.FRAMEQUERY_API_KEY = "fq_env";
    process.env.FRAMEQUERY_BASE_URL = "https://api.example.test/v1/api/";
    const script = new Script([ok(job("queued"))]);
    const fq = new FrameQuery({ fetch: script.fetch });
    expect(fq.baseURL).toBe("https://api.example.test/v1/api");
    await fq.jobs.get(JOB_ID);
    expect(script.requests[0]?.headers.authorization).toBe("Bearer fq_env");
    expect(script.requests[0]?.url.startsWith("https://api.example.test/v1/api/jobs/")).toBe(true);
  });

  it("keyless endpoints strip a key from defaultHeaders", async () => {
    const script = new Script([ok({ standard: [] })]);
    await client(script, { defaultHeaders: { Authorization: "Bearer x", "X-API-Key": "y" } }).formats.list();
    expect(script.requests[0]?.headers.authorization).toBeUndefined();
    expect(script.requests[0]?.headers["x-api-key"]).toBeUndefined();
  });

  it("defaultHeaders never duplicate or replace the SDK's Authorization", async () => {
    const script = new Script([ok(job("queued"))]);
    await client(script, { defaultHeaders: { authorization: "Bearer other", "X-Trace": "t" } }).jobs.get(JOB_ID);
    expect(script.requests[0]?.headers.authorization).toBe("Bearer fq_test");
    expect(script.requests[0]?.headers["x-trace"]).toBe("t");
  });

  it("user agent and version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
    expect(VERSION).toBe(pkg.version);
    expect(VERSION).toBe("0.2.0");
    expect(USER_AGENT).toMatch(/^framequery-typescript\/0\.2\.0 \(node \d+\.\d+\.\d+; \w+\)$/);
    expect(FrameQueryDefault).toBe(FrameQuery);
  });

  it("logs never contain the API key or a signed query string", async () => {
    const lines: string[] = [];
    const logger = {
      debug: (m: string) => lines.push(m),
      info: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
    };
    const script = new Script([
      { status: 503, headers: { "Retry-After": "0" }, body: { error: "x", code: "SERVICE_UNAVAILABLE" } },
      created(),
      { status: 200 },
    ]);
    await client(script, { logger, logLevel: "debug" }).jobs.create(new Uint8Array(4), { fileName: "a.mp4" });
    expect(lines.length).toBeGreaterThan(2);
    const all = lines.join("\n");
    expect(all).not.toContain("fq_test");
    expect(all).not.toContain("X-Goog-Signature");
    expect(all).toContain("retrying");
  });

  it("the API key and webhook secret are not enumerable (console.log never shows them)", () => {
    const fq = new FrameQuery({ apiKey: "fq_live_hidden", webhookSecret: "whsec_hidden" });
    expect(inspect(fq, { depth: 5 })).not.toContain("hidden");
    expect(Object.values(fq)).not.toContain("fq_live_hidden");
    expect(Object.values(fq)).not.toContain("whsec_hidden");
    expect(Object.keys(fq)).not.toContain("_apiKey");
  });

  it("refuses an API key in a browser unless dangerouslyAllowBrowser", () => {
    const realProcess = globalThis.process;
    vi.stubGlobal("window", { document: {} });
    Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
    try {
      expect(() => new FrameQuery({ apiKey: "fq_x" })).toThrow(FrameQueryError);
      expect(() => new FrameQuery({ apiKey: "fq_x", dangerouslyAllowBrowser: true })).not.toThrow();
      expect(() => new FrameQuery()).not.toThrow(); // keyless discovery and webhooks are fine
    } finally {
      Object.defineProperty(globalThis, "process", { value: realProcess, configurable: true, writable: true });
    }
  });

  it("browsers do not get a User-Agent header", async () => {
    const script = new Script([ok({ standard: [] })]);
    const realProcess = globalThis.process;
    vi.stubGlobal("window", { document: {} });
    Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
    let pending: Promise<unknown>;
    try {
      pending = new FrameQuery({ fetch: script.fetch }).formats.list();
    } finally {
      Object.defineProperty(globalThis, "process", { value: realProcess, configurable: true, writable: true });
    }
    await pending;
    expect(script.requests[0]?.headers["user-agent"]).toBeUndefined();
  });
});

// --- webhooks ------------------------------------------------------------------------------------

describe("webhooks", () => {
  const secret = `whsec_${Buffer.from(Array.from({ length: 24 }, (_, i) => i + 1)).toString("base64")}`;

  async function sign(id: string, ts: number, body: string): Promise<string> {
    const { createHmac } = await import("node:crypto");
    const key = Buffer.from(secret.slice(6), "base64");
    return `v1,${createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")}`;
  }

  it("accepts Map, pairs and Node IncomingHttpHeaders (array values)", async () => {
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ type: "job.completed", timestamp: "t", data: job("completed") });
    const sig = await sign("msg_1", ts, body);
    const forms = [
      new Map([
        ["Webhook-Id", "msg_1"],
        ["Webhook-Timestamp", String(ts)],
        ["Webhook-Signature", sig],
      ]),
      [
        ["webhook-id", "msg_1"],
        ["webhook-timestamp", String(ts)],
        ["webhook-signature", sig],
      ] as [string, string][],
      { "webhook-id": ["msg_1"], "webhook-timestamp": String(ts), "webhook-signature": sig, "x-other": undefined },
    ];
    const fq = new FrameQuery({ webhookSecret: secret });
    for (const headers of forms) {
      const event = await fq.webhooks.unwrap(body, headers);
      expect(event.id).toBe("msg_1");
      expect(event.data.jobId).toBe(JOB_ID);
      expect(event.data.isComplete).toBe(true);
    }
  });

  it("a verified body that is not a JSON object is invalid_payload; no secret is invalid_secret", async () => {
    const ts = Math.floor(Date.now() / 1000);
    const headers = {
      "webhook-id": "m",
      "webhook-timestamp": String(ts),
      "webhook-signature": await sign("m", ts, "[1]"),
    };
    const err = await new FrameQuery({ webhookSecret: secret }).webhooks
      .unwrap("[1]", headers)
      .catch((e: unknown) => e);
    expect((err as WebhookVerificationError).reason).toBe("invalid_payload");
    const noSecret = await new FrameQuery().webhooks.verify("[1]", headers).catch((e: unknown) => e);
    expect((noSecret as WebhookVerificationError).reason).toBe("invalid_secret");
  });

  it("parsed JSON instead of the raw body is a TypeError", async () => {
    const headers = {
      "webhook-id": "m",
      "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
      "webhook-signature": "v1,x",
    };
    const err = await new FrameQuery({ webhookSecret: secret }).webhooks
      .verify({ a: 1 } as never, headers)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
  });
});
