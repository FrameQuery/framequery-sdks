/** Runs every case of every `conformance/*.json` file against the TypeScript SDK. */

import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as framequery from "../src/index.js";
import { FrameQuery, unwrapWebhook, verifyWebhook } from "../src/index.js";
import { KNOWN_STATES, parseJob, parseScene, parseTranscript, TERMINAL_STATES } from "../src/models.js";
import { JobPage } from "../src/pagination.js";
import * as retry from "../src/retry.js";
import { Log, USER_AGENT } from "../src/runtime.js";
import { openSource, type UploadSource, uploadToTarget } from "../src/uploads.js";
import { DEFAULT_TOLERANCE_SECONDS } from "../src/webhooks.js";
import {
  assertMatches,
  type Canned,
  CONFORMANCE_DIR,
  camel,
  camelizeDeep,
  clearEnv,
  FakeClock,
  installClock,
  type Json,
  load,
  Script,
  sourceBytes,
} from "./helpers.js";

const COVERED = [
  "errors.json",
  "job_states.json",
  "pagination.json",
  "polling.json",
  "pricing_estimate.json",
  "requests.json",
  "retry.json",
  "transcript_parsing.json",
  "uploads.json",
  "webhooks.json",
];

beforeEach(clearEnv);
afterEach(() => {
  vi.restoreAllMocks();
});

it("covers every conformance file", () => {
  const present = readdirSync(CONFORMANCE_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort();
  expect(present).toEqual([...COVERED].sort());
  for (const name of COVERED) expect(load(name).version, name).toBe(1);
});

/** Positional (required) arguments per operation, in order; the rest form the options object. */
const POSITIONAL: Record<string, string[]> = {
  "jobs.get": ["job_id"],
  "jobs.cancel": ["job_id"],
  "jobs.transcript": ["job_id"],
  "jobs.scenes": ["job_id"],
  "jobs.wait": ["job_id"],
  "jobs.create_from_url": ["url"],
  "jobs.create_upload": [],
  "jobs.list": [],
  "batches.create": ["clips"],
  "pricing.get": [],
  "pricing.estimate": ["duration_seconds"],
  "formats.list": [],
  "quota.get": [],
  "webhooks.list_deliveries": [],
  "webhooks.send_test": ["url"],
};

/** Run `operation` ("jobs.get", ...) with the fixture's snake_case `args`, the TypeScript way. */
async function call(client: FrameQuery, operation: string, args: Json = {}): Promise<Json> {
  const positional = POSITIONAL[operation];
  if (!positional) throw new Error(`no adapter for ${operation}`);
  const [resource, method] = operation.split(".") as [string, string];
  const rest = { ...args };
  const params = positional.map((name) => {
    const value = rest[name];
    delete rest[name];
    return camelizeDeep(value);
  });
  if (Object.keys(rest).length > 0) params.push(camelizeDeep(rest));
  // biome-ignore lint/suspicious/noExplicitAny: dynamic dispatch over the public surface
  const target = (client as any)[camel(resource)];
  return await target[camel(method)](...params);
}

async function callCatching(client: FrameQuery, operation: string, args: Json = {}): Promise<Json> {
  try {
    return await call(client, operation, args);
  } catch (err) {
    if (err instanceof framequery.FrameQueryError) return err;
    throw err;
  }
}

function client(script: Script, options: framequery.ClientOptions = {}): FrameQuery {
  return new FrameQuery({ fetch: script.fetch, ...options });
}

// ---------------------------------------------------------------------------------------
// errors.json

const ERRORS = load("errors.json");
// biome-ignore lint/suspicious/noExplicitAny: class lookup by canonical name
const CLASSES: Record<string, any> = Object.fromEntries(
  Object.keys(ERRORS.class_tree).map((name) => [name, (framequery as Json)[name]]),
);

describe("errors.json", () => {
  it("class tree", () => {
    for (const [name, parent] of Object.entries(ERRORS.class_tree) as [string, string | null][]) {
      const cls = CLASSES[name];
      expect(typeof cls, name).toBe("function");
      expect(Object.getPrototypeOf(cls), `${name} must derive from ${parent ?? "Error"}`).toBe(
        parent === null ? Error : CLASSES[parent],
      );
      const job = parseJob({ jobId: "j", state: "failed" });
      const args = ["JobFailedError", "JobCancelledError", "WaitTimeoutError"].includes(name)
        ? [job]
        : name === "WebhookVerificationError"
          ? ["x", "missing_header"]
          : ["x"];
      const instance = new cls(...args);
      expect(instance.name).toBe(name);
      expect(instance).toBeInstanceOf(Error);
    }
  });

  it.each(ERRORS.cases as Json[])("$name", async (c) => {
    const script = new Script([{ status: c.status, headers: c.headers, body: c.body }]);
    const err = await callCatching(client(script, { apiKey: "fq_test", maxRetries: 0 }), "jobs.get", {
      job_id: "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10",
    });
    const e = c.expected;
    expect(err).toBeInstanceOf(framequery.APIError);
    expect(err.constructor.name, "class").toBe(e.class);
    expect(err.constructor).toBe(CLASSES[e.class]);
    expect(err.name).toBe(e.class);
    for (const field of ["status", "code", "message", "doc_url", "param", "request_id", "retry_after"]) {
      if (field in e) assertMatches(err[camel(field)], e[field], `error.${field}`);
    }
    for (const name of e.ancestors ?? []) expect(err).toBeInstanceOf(CLASSES[name]);
    for (const [key, value] of Object.entries(e.extra ?? {})) assertMatches(err[camel(key)], value, `error.${key}`);
    for (const [key, value] of Object.entries(e.body_has ?? {})) expect(err.body?.[key]).toEqual(value);
    expect(script.requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------
// job_states.json

const JOB_STATES = load("job_states.json");

describe("job_states.json", () => {
  it("known and terminal states", () => {
    expect([...KNOWN_STATES].sort()).toEqual([...JOB_STATES.known_states].sort());
    expect([...TERMINAL_STATES].sort()).toEqual([...JOB_STATES.terminal_states].sort());
  });

  it.each(JOB_STATES.cases as Json[])("$name", (c) => {
    const raw = structuredClone(c.job);
    const job = parseJob(raw);
    const e = c.expected;
    expect(job.jobId).toBe(e.job_id);
    expect(job.state).toBe(e.state);
    expect((KNOWN_STATES as readonly string[]).includes(job.state)).toBe(e.known_state);
    expect(job.isTerminal).toBe(e.is_terminal);
    expect(job.isComplete).toBe(e.is_complete);
    expect(job.status).toBe(e.status);
    expect(job.processingMode).toBe(e.processing_mode);
    expect({
      ingest: job.stages.ingest.status,
      vision: job.stages.vision.status,
      transcript: job.stages.transcript.status,
    }).toEqual(e.stages);
    expect(job.error?.code ?? null).toBe(e.error_code);
    expect(job.error?.stage ?? null).toBe(e.error_stage);
    expect(job.metadata).toEqual(e.metadata);
    expect(Object.keys(job.links).sort()).toEqual(e.link_keys);
    if (e.billing === null) expect(job.billing).toBeNull();
    else assertMatches(job.billing, e.billing, "billing");
    if ("duration_seconds" in e) expect(job.durationSeconds).toBe(e.duration_seconds);
    if ("estimated_completion_time_seconds" in e) {
      expect(job.estimatedCompletionTimeSeconds).toBe(e.estimated_completion_time_seconds);
    }
    for (const key of e.raw_has_keys ?? []) expect(key in job).toBe(true);
    // The returned object is the wire object plus normalised fields: every wire key stays readable.
    for (const key of Object.keys(c.job)) expect(key in job, key).toBe(true);
    expect(raw).toEqual(c.job); // parsing never mutates its input
  });
});

// ---------------------------------------------------------------------------------------
// pagination.json

const PAGINATION = load("pagination.json");

function pageScript(c: Json): Script {
  return new Script(c.pages.map((p: Json) => ({ status: 200, headers: p.headers, body: p.body })));
}

describe("pagination.json", () => {
  it.each(PAGINATION.cases as Json[])("auto-paging: $name", async (c) => {
    const script = pageScript(c);
    const ids: string[] = [];
    for await (const job of client(script, { apiKey: "fq_test" }).jobs.list(camelizeDeep(c.params))) {
      ids.push(job.jobId);
    }
    expect(ids).toEqual(c.expected_job_ids);
    expect(script.requests).toHaveLength(c.expected_requests);
    c.pages.forEach((p: Json, i: number) => {
      const r = script.requests[i];
      if (!r) return;
      expect(r.method).toBe("GET");
      expect(new URL(r.url).pathname.endsWith("/jobs")).toBe(true);
      expect(script.query(i)).toEqual(p.expected_query);
    });
  });

  it.each(PAGINATION.cases as Json[])("first page: $name", async (c) => {
    const script = pageScript(c);
    const page = await call(client(script, { apiKey: "fq_test" }), "jobs.list", c.params);
    expect(page).toBeInstanceOf(JobPage);
    const e = c.expected_first_page;
    expect(page.data.map((j: Json) => j.jobId)).toEqual(e.job_ids);
    expect(page.hasMore).toBe(e.has_more);
    expect(page.nextCursor).toBe(e.next_cursor);
    expect(page.requestId).toBe(e.request_id);
    expect(script.requests).toHaveLength(1);
    // Manual paging walks the same pages as the iterator.
    const walked: string[] = [];
    for await (const pg of page.iterPages()) walked.push(...pg.data.map((j: Json) => j.jobId));
    expect(walked).toEqual(c.expected_job_ids);
  });
});

// ---------------------------------------------------------------------------------------
// polling.json

const POLLING = load("polling.json");

function pollResponse(entry: Json): Canned {
  if (typeof entry.status === "number") return entry;
  return { status: 200, headers: {}, body: { data: entry, requestId: "req_poll" } };
}

describe("polling.json", () => {
  it.each(POLLING.cases as Json[])("$name", async (c) => {
    const script = new Script(c.polls.map(pollResponse));
    const fq = client(script, { apiKey: "fq_test" });
    const clock = new FakeClock();
    installClock(fq, clock);
    const progress: framequery.Job[] = [];
    const options: framequery.WaitOptions = {
      // Async callbacks are awaited.
      onProgress: async (job) => {
        progress.push(job);
      },
    };
    if ("timeout" in c.options) options.timeout = c.options.timeout === null ? null : c.options.timeout * 1000;
    if ("poll_interval" in c.options) options.pollInterval = c.options.poll_interval * 1000;
    let result: Json;
    try {
      result = await fq.jobs.wait(POLLING.job_id, options);
    } catch (err) {
      result = err;
    }
    const e = c.expected;
    expect(script.requests).toHaveLength(e.polls);
    script.requests.forEach((r, i) => {
      expect(r.method).toBe("GET");
      expect(new URL(r.url).pathname.endsWith(`/jobs/${POLLING.job_id}`)).toBe(true);
      expect(script.query(i)).toEqual({ include: "none" });
    });
    expect(clock.sleepsSeconds).toHaveLength(e.sleeps.length);
    clock.sleepsSeconds.forEach((s, i) => {
      expect(s).toBeCloseTo(e.sleeps[i], 9);
    });
    expect(progress).toHaveLength(e.progress_calls);
    if (e.result === "returned") {
      expect(result).not.toBeInstanceOf(Error);
      expect(result.state).toBe(e.final_state);
    } else {
      expect(result?.constructor?.name).toBe(e.result.error_class);
      if ("last_state" in e.result) expect(result.job.state).toBe(e.result.last_state);
    }
  });
});

// ---------------------------------------------------------------------------------------
// pricing_estimate.json

const PRICING = load("pricing_estimate.json");

describe("pricing_estimate.json", () => {
  it("pricing.get is keyless", async () => {
    const fixture = PRICING.pricing;
    const script = new Script([{ status: 200, headers: {}, body: fixture.response }]);
    const pricing = await call(client(script), "pricing.get"); // no API key at all
    expect(fixture.auth).toBe(false);
    expect(script.requests[0]?.headers.authorization).toBeUndefined();
    expect(new URL(script.requests[0]?.url ?? "").pathname.endsWith("/pricing")).toBe(true);
    assertMatches(pricing, fixture.expected);
  });

  it.each(PRICING.estimates as Json[])("$name", async (c) => {
    const script = new Script([{ status: 200, headers: {}, body: c.response }]);
    const estimate = await call(client(script, { apiKey: "fq_should_not_be_sent" }), "pricing.estimate", c.args);
    const r = script.requests[0];
    expect(new URL(r?.url ?? "").pathname.endsWith("/pricing/estimate")).toBe(true);
    expect(script.query(0)).toEqual(c.expected_query);
    expect(r?.headers.authorization).toBeUndefined();
    assertMatches(estimate, c.expected);
  });

  it.each(PRICING.errors as Json[])("error: $name", async (c) => {
    const script = new Script([{ status: c.status, headers: {}, body: c.response }]);
    const err = await callCatching(client(script), "pricing.estimate", c.args);
    expect(script.query(0)).toEqual(c.expected_query);
    expect(err.constructor.name).toBe(c.expected.error_class);
    expect(err.param).toBe(c.expected.param);
  });
});

// ---------------------------------------------------------------------------------------
// requests.json

const REQUESTS = load("requests.json");
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("requests.json", () => {
  it.each(REQUESTS.cases as Json[])("$name", async (c) => {
    const script = new Script([c.response]);
    const fq = client(script, { apiKey: REQUESTS.api_key, baseURL: REQUESTS.base_url });
    const result = await call(fq, c.operation, structuredClone(c.args));
    expect(script.requests).toHaveLength(1);
    const r = script.requests[0] as (typeof script.requests)[number];
    const spec = c.request;
    expect(r.method).toBe(spec.method);
    expect(new URL(r.url).pathname).toBe(new URL(REQUESTS.base_url).pathname + spec.path);
    expect(script.query(0)).toEqual(spec.query);
    const body = script.json(0);
    const idemHeader = r.headers["idempotency-key"];
    const bodyKey = body && typeof body === "object" ? body.idempotencyKey : undefined;
    if (body && typeof body === "object") delete body.idempotencyKey;
    expect(body).toEqual(spec.body);
    if (spec.auth) expect(r.headers.authorization).toBe(`Bearer ${REQUESTS.api_key}`);
    else expect(r.headers.authorization).toBeUndefined();
    if (spec.idempotency === "auto") {
      expect(idemHeader).toMatch(UUID4);
      expect(bodyKey).toBe(idemHeader);
    } else if (spec.idempotency === "explicit") {
      expect(idemHeader).toBe(spec.idempotency_key);
      expect(bodyKey).toBe(spec.idempotency_key);
    } else {
      expect(idemHeader).toBeUndefined();
      expect(bodyKey).toBeUndefined();
    }
    expect(r.headers["user-agent"]).toMatch(/^framequery-typescript\//);
    const expected = c.expected_result;
    if (typeof result === "string") expect(result).toBe(expected.text);
    else if (Array.isArray(result)) {
      // jobs.scenes -> Scene[]; webhooks.listDeliveries -> WebhookDelivery[]
      const keys = Object.keys(expected);
      expect(keys).toHaveLength(1);
      assertMatches(result, expected[keys[0] as string]);
    } else assertMatches(result, expected);
  });
});

// ---------------------------------------------------------------------------------------
// retry.json

const RETRY = load("retry.json");

function resolveBody(value: Json): Json {
  if (typeof value === "string" && value.startsWith("$")) return RETRY.bodies[value.slice(1)];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBody(v)]));
  }
  return value;
}

describe("retry.json", () => {
  it("defaults match the constants", () => {
    const d = RETRY.defaults;
    expect(retry.DEFAULT_MAX_RETRIES).toBe(d.max_retries);
    expect(retry.INITIAL_BACKOFF_MS).toBe(d.initial_backoff_seconds * 1000);
    expect(retry.MAX_BACKOFF_MS).toBe(d.max_backoff_seconds * 1000);
    expect(retry.BACKOFF_JITTER).toBe(d.jitter);
    expect(retry.MAX_RETRY_AFTER_SECONDS).toBe(d.max_retry_after_seconds);
    expect(new FrameQuery().maxRetries).toBe(d.max_retries);
  });

  it.each(RETRY.cases as Json[])("$name", async (c) => {
    const responses = c.responses.map((r: Json) => ("body" in r ? { ...r, body: resolveBody(r.body) } : r));
    const script = new Script(responses);
    const fq = client(script, { apiKey: "fq_test", ...camelizeDeep(c.client ?? {}) });
    const clock = new FakeClock();
    installClock(fq, clock);
    const result = await callCatching(fq, c.operation, structuredClone(c.args));
    const e = c.expected;
    expect(script.requests).toHaveLength(e.attempts);
    expect(clock.sleepsSeconds).toHaveLength(e.delays.length);
    clock.sleepsSeconds.forEach((slept, i) => {
      const delay = e.delays[i];
      if ("exact" in delay) expect(slept).toBeCloseTo(delay.exact, 9);
      else {
        expect(slept).toBeGreaterThanOrEqual(delay.min);
        expect(slept).toBeLessThanOrEqual(delay.max);
      }
    });
    if (e.result === "ok") expect(result).not.toBeInstanceOf(Error);
    else {
      expect(result.constructor.name).toBe(e.result.error_class);
      expect(result.code).toBe(e.result.code);
      if ("retry_after" in e.result) expect(result.retryAfter).toBe(e.result.retry_after);
    }
    if (e.same_idempotency_key) {
      const keys = new Set(script.requests.map((r) => r.headers["idempotency-key"]));
      expect(keys.size).toBe(1);
      expect(keys.has(undefined as unknown as string)).toBe(false);
      script.requests.forEach((_, i) => {
        expect(keys.has(script.json(i).idempotencyKey)).toBe(true);
      });
      if ("idempotency_key" in e) expect([...keys]).toEqual([e.idempotency_key]);
    }
  });
});

// ---------------------------------------------------------------------------------------
// transcript_parsing.json

const TRANSCRIPTS = load("transcript_parsing.json");

describe("transcript_parsing.json", () => {
  it.each(TRANSCRIPTS.transcripts as Json[])("transcript: $name", (c) => {
    const transcript = parseTranscript(structuredClone(c.data));
    assertMatches(transcript, c.expected);
    for (const segment of transcript.segments) {
      expect(typeof segment.startTime).toBe("number");
      expect(typeof segment.endTime).toBe("number");
    }
  });

  it.each(TRANSCRIPTS.scenes as Json[])("scenes: $name", (c) => {
    const scenes = c.data.scenes.map(parseScene);
    assertMatches(scenes, c.expected);
  });
});

// ---------------------------------------------------------------------------------------
// uploads.json

const UPLOADS = load("uploads.json");
const SEEKABLE_KINDS = ["uint8array", "arraybuffer", "blob", "path"] as const;
const STREAM_KINDS = ["readablestream", "asyncgenerator", "node-readable"] as const;
type Kind = (typeof SEEKABLE_KINDS)[number] | (typeof STREAM_KINDS)[number];

function makeSource(kind: Kind, data: Uint8Array<ArrayBuffer>): UploadSource {
  switch (kind) {
    case "uint8array":
      return data;
    case "arraybuffer":
      return data.slice().buffer;
    case "blob":
      return new Blob([data], { type: "video/mp4" }); // a typed Blob must not leak its type to GCS
    case "path": {
      const dir = mkdtempSync(join(tmpdir(), "fq-upload-"));
      const path = join(dir, "source.mp4");
      writeFileSync(path, data);
      return path;
    }
    case "readablestream": {
      let pos = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pos >= data.length) controller.close();
          else {
            controller.enqueue(data.slice(pos, pos + 100));
            pos += 100;
          }
        },
      });
    }
    case "asyncgenerator":
      return (async function* () {
        for (let i = 0; i < data.length; i += 333) yield data.slice(i, i + 333);
      })();
    case "node-readable":
      return Readable.from(
        (function* () {
          for (let i = 0; i < data.length; i += 97) yield Buffer.from(data.slice(i, i + 97));
        })(),
      );
  }
}

const UPLOAD_PARAMS = (UPLOADS.cases as Json[]).flatMap((c) =>
  (c.source === "seekable" ? SEEKABLE_KINDS : STREAM_KINDS).map((kind) => ({ ...c, kind, id: `${c.name}-${kind}` })),
);

describe("uploads.json", () => {
  it.each(UPLOAD_PARAMS)("$id", async (c) => {
    const data = sourceBytes(c.file_size);
    const target = { ...UPLOADS.target, ...(c.target_override ?? {}) };
    const script = new Script(c.responses);
    const clock = new FakeClock();
    const progress: [number, number | null][] = [];
    const source = await openSource(makeSource(c.kind, data));
    let error: unknown = null;
    try {
      await uploadToTarget(
        { fetch: script.fetch, sleep: clock.sleep, userAgent: USER_AGENT, log: new Log(console, "off") },
        { url: target.uploadUrl, resumableUrl: target.resumableUploadUrl ?? null, headers: target.uploadHeaders },
        source,
        {
          chunkSize: c.chunk_size,
          threshold: c.threshold,
          onProgress: (sent, total) => {
            progress.push([sent, total]);
          },
        },
      );
    } catch (err) {
      error = err;
    } finally {
      await source.close();
    }

    expect(script.requests).toHaveLength(c.expected_requests.length);
    c.expected_requests.forEach((spec: Json, i: number) => {
      const r = script.requests[i] as (typeof script.requests)[number];
      expect(r.method, `${i}`).toBe(spec.method);
      expect(r.url, `${i}`).toBe(spec.url);
      for (const [name, value] of Object.entries(spec.headers)) {
        expect(r.headers[name.toLowerCase()], `${i} ${name}`).toBe(value);
      }
      const [start, end] = spec.body as [number, number];
      expect(Buffer.from(r.body).equals(Buffer.from(data.subarray(start, end))), `${i} body`).toBe(true);
      for (const name of UPLOADS.absent_headers) expect(r.headers[name.toLowerCase()], `${i} ${name}`).toBeUndefined();
      if (r.url === UPLOADS.session_url) {
        for (const name of UPLOADS.session_absent_headers) {
          expect(r.headers[name.toLowerCase()], `${i} ${name}`).toBeUndefined();
        }
      }
      expect(r.headers["user-agent"]).toMatch(/^framequery-typescript\//);
    });
    const e = c.expected;
    expect(clock.sleepsSeconds).toHaveLength(e.sleeps.length);
    clock.sleepsSeconds.forEach((slept, i) => {
      expect(slept).toBeGreaterThanOrEqual(e.sleeps[i].min);
      expect(slept).toBeLessThanOrEqual(e.sleeps[i].max);
    });
    expect(progress).toEqual(e.progress);
    if (e.result === "ok") expect(error).toBeNull();
    else {
      expect((error as Json)?.constructor?.name).toBe(e.result.error_class);
      expect((error as Json).status).toBe(e.result.status);
    }
  });
});

// ---------------------------------------------------------------------------------------
// webhooks.json

const WEBHOOKS = load("webhooks.json");
const VIA = ["function", "client", "fetch-headers"] as const;
const WEBHOOK_PARAMS = (WEBHOOKS.cases as Json[]).flatMap((c) =>
  VIA.map((via) => ({ ...c, via, id: `${c.name}-${via}` })),
);

describe("webhooks.json", () => {
  it("default tolerance", () => {
    expect(DEFAULT_TOLERANCE_SECONDS).toBe(WEBHOOKS.tolerance_seconds);
  });

  it.each(WEBHOOK_PARAMS)("$id", async (c) => {
    vi.spyOn(Date, "now").mockReturnValue(c.now * 1000);
    const { payload, headers, secret } = c;
    let verify: () => Promise<void>;
    let unwrap: () => Promise<framequery.WebhookEvent>;
    if (c.via === "function") {
      verify = () => verifyWebhook(payload, headers, secret);
      unwrap = () => unwrapWebhook(new TextEncoder().encode(payload), headers, secret);
    } else if (c.via === "client") {
      const fq = new FrameQuery({ webhookSecret: secret }); // no API key needed
      verify = () => fq.webhooks.verify(payload, headers);
      unwrap = () => fq.webhooks.unwrap(payload, headers);
    } else {
      const fq = new FrameQuery({ webhookSecret: secret });
      const h = new Headers(headers);
      const bytes = new TextEncoder().encode(payload);
      verify = () => fq.webhooks.verify(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), h);
      unwrap = () => fq.webhooks.unwrap(Buffer.from(bytes), h);
    }
    const e = c.expected;
    if (e.valid) {
      await verify();
      const event = await unwrap();
      expect(event.type).toBe(e.event_type);
      expect(event.id).toBe(e.event_id);
      expect(event.data.jobId).toBe(e.job_id);
    } else {
      for (const fn of [verify, unwrap]) {
        const err = await fn().then(
          () => null,
          (x: unknown) => x,
        );
        expect(err).toBeInstanceOf(framequery.WebhookVerificationError);
        expect((err as framequery.WebhookVerificationError).reason).toBe(e.reason);
      }
    }
  });
});
