import { afterEach, describe, expect, it } from "vitest";

import { FakeApi } from "./fake-api.js";
import { connect, type Harness } from "./harness.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const JOB = "7d3c5c52-5b4e-4b8e-9d55-1f1d2c3b4a59";

describe("tools/list", () => {
  it("lists the nine tools with output schemas, strict inputs and the spec's annotations", async () => {
    h = await connect();
    const { tools } = await h.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "cancel_job",
        "estimate_cost",
        "get_balance",
        "get_job",
        "get_scenes",
        "get_transcript",
        "list_jobs",
        "process_video",
        "wait_for_job",
      ].sort(),
    );
    for (const t of tools) {
      expect(t.outputSchema, t.name).toBeDefined();
      expect(t.inputSchema.additionalProperties, t.name).toBe(false);
      expect(t.description?.length, t.name).toBeGreaterThan(40);
    }
    for (const name of [
      "wait_for_job",
      "get_job",
      "get_transcript",
      "get_scenes",
      "list_jobs",
      "get_balance",
      "estimate_cost",
    ]) {
      expect(byName[name]?.annotations?.readOnlyHint, name).toBe(true);
      expect(byName[name]?.annotations?.openWorldHint, name).toBe(false);
    }
    expect(byName.process_video?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(byName.cancel_job?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // The billable tool states the price.
    expect(byName.process_video?.description).toContain("$1.50 per footage-hour");
    expect(byName.process_video?.inputSchema.required).toEqual(["source"]);
    expect(byName.get_transcript?.inputSchema.properties?.maxChars).toMatchObject({
      default: 24000,
      minimum: 1000,
      maximum: 100000,
    });
  });

  it("FRAMEQUERY_READ_ONLY hides process_video and cancel_job", async () => {
    h = await connect({ config: { readOnly: true } });
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("process_video");
    expect(names).not.toContain("cancel_job");
    expect(names).toHaveLength(7);
  });

  it("serves instructions describing the workflow", async () => {
    h = await connect();
    expect(h.client.getInstructions()).toContain("wait_for_job");
    expect(h.client.getServerVersion()).toMatchObject({ name: "framequery" });
  });
});

describe("configuration errors", () => {
  it("a missing key does not stop the server: keyed tools return API_KEY_MISSING, estimate_cost still works", async () => {
    h = await connect({ config: { apiKey: undefined } });
    const res = await h.call("get_job", { jobId: JOB });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toBeUndefined();
    expect(res.text).toMatch(
      /^API_KEY_MISSING: FRAMEQUERY_API_KEY is not set \(https:\/\/github\.com\/.+#configuration\)\./,
    );
    expect(res.text).toContain("https://www.framequery.com/profile/api-keys");
    expect(h.fake.requests).toHaveLength(0);

    const est = await h.call("estimate_cost", { durationSeconds: 3600 });
    expect(est.isError).toBeFalsy();
    expect(est.data.cents).toBe(150);
    expect(h.fake.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("invalid limits make every tool explain the problem", async () => {
    h = await connect({
      config: { problems: ['FRAMEQUERY_MAX_SPEND_CENTS must be a whole number ≥ 0 (got "lots").'] },
    });
    const res = await h.call("estimate_cost", { durationSeconds: 60 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("CONFIG_INVALID");
    expect(res.text).toContain("FRAMEQUERY_MAX_SPEND_CENTS");
  });
});

describe("input validation", () => {
  it("rejects unknown properties and malformed ids as isError results", async () => {
    h = await connect();
    const extra = await h.call("get_job", { jobId: JOB, include: "scenes" });
    expect(extra.isError).toBe(true);
    expect(extra.text).toMatch(/Input validation error/);
    const bad = await h.call("get_job", { jobId: "not-a-uuid" });
    expect(bad.isError).toBe(true);
    const range = await h.call("wait_for_job", { jobId: JOB, timeoutSeconds: 120 });
    expect(range.isError).toBe(true);
    expect(h.fake.requests).toHaveLength(0);
  });

  it("caps metadata at 16 keys", async () => {
    h = await connect();
    const metadata = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
    const res = await h.call("process_video", { source: "https://example.com/a.mp4", metadata });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("at most 16 keys");
  });
});

describe("API error mapping", () => {
  it("maps API errors to '<CODE>: <message> (<docUrl>). What to do: <hint>'", async () => {
    const fake = new FakeApi();
    fake.failNext(`GET /jobs/${JOB}`, { status: 401, code: "UNAUTHORIZED", message: "Invalid API key." });
    h = await connect({ fake });
    const res = await h.call("get_job", { jobId: JOB });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(
      "UNAUTHORIZED: Invalid API key (https://www.framequery.com/docs/errors#UNAUTHORIZED). What to do: Check FRAMEQUERY_API_KEY in this MCP server's config (keys start fq_live_; manage them at https://www.framequery.com/profile/api-keys). Request id: req_test.",
    );
  });

  it("NOT_FOUND, rate limits with Retry-After, and connection failures", async () => {
    h = await connect();
    const missing = await h.call("get_job", { jobId: JOB });
    expect(missing.text).toMatch(
      /^NOT_FOUND: Job not found \(https:\/\/www\.framequery\.com\/docs\/errors#NOT_FOUND\)\. What to do: Check the jobId/,
    );

    h.fake.failNext("GET /quota", {
      status: 429,
      code: "THROTTLED",
      message: "Account restricted.",
      headers: { "retry-after": "3600" },
    });
    const throttled = await h.call("get_balance");
    expect(throttled.isError).toBe(true);
    expect(throttled.text).toContain("THROTTLED: Account restricted");
    expect(throttled.text).toContain("Retry after 3600 s.");

    h.fake.failNext("GET /quota", { status: 0, networkError: true });
    const offline = await h.call("get_balance");
    expect(offline.text).toMatch(/^CONNECTION_ERROR: /);
    expect(offline.text).toContain("could not be reached");
  });

  it("insufficient credits on create points to the top-up page", async () => {
    const fake = new FakeApi();
    fake.failNext("POST /jobs/from-url", {
      status: 402,
      code: "INSUFFICIENT_CREDITS",
      message: "Insufficient credits.",
    });
    h = await connect({ fake });
    const res = await h.call("process_video", { source: "https://example.com/talk.mp4" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(
      /^INSUFFICIENT_CREDITS: Insufficient credits \(https:\/\/www\.framequery\.com\/docs\/errors#INSUFFICIENT_CREDITS\)\. What to do: Top up credits at https:\/\/www\.framequery\.com\/profile\/api-keys/,
    );
  });

  it("works with the client built from ServerOptions.fetch", async () => {
    h = await connect({ viaFetchOption: true });
    const res = await h.call("estimate_cost", { durationSeconds: 120, mode: "transcript" });
    expect(res.isError).toBeFalsy();
    expect(res.data).toMatchObject({ cents: 2, usd: "0.02", mode: "transcript", billableSeconds: 120 });
  });
});
