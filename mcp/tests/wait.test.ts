import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Progress } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeApi } from "./fake-api.js";
import { connect, type Harness, tempDir, until } from "./harness.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("wait_for_job", () => {
  it("returns the finished job with a next hint naming the result tools", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({ state: "processing", stages: { ingest: { status: "running" } } });
    fake.pollScript.set(job.jobId, [
      {},
      { stages: { ingest: { status: "completed" }, vision: { status: "running" }, transcript: { status: "running" } } },
      {
        state: "completed",
        durationSeconds: 1847.5,
        stages: { vision: { status: "completed" }, transcript: { status: "completed" } },
        billing: { estimatedCents: 77, chargedCents: 77 },
      },
    ]);
    h = await connect({ fake });
    const res = await h.call("wait_for_job", { jobId: job.jobId });
    expect(res.isError).toBeFalsy();
    expect(res.data).toMatchObject({
      jobId: job.jobId,
      state: "completed",
      done: true,
      stages: { ingest: "completed", vision: "completed", transcript: "completed" },
      durationSeconds: 1847.5,
      chargedCents: 77,
      estimatedCompletionAt: null,
    });
    expect(res.data.next).toBe("Done. Read the results with get_transcript and get_scenes.");
    expect(res.text).toContain("charged $0.77");
    expect(fake.count("GET", `/jobs/${job.jobId}`)).toBe(3);
    expect(fake.requests.every((r) => r.query.include === "none")).toBe(true);
    expect(h.slept()).toBeLessThan(50_000);
  });

  it("returns the job as still running at the deadline instead of blocking", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({
      state: "processing",
      estimatedCompletionTimeSeconds: 360,
      stages: { ingest: { status: "completed" }, vision: { status: "running" } },
    });
    h = await connect({ fake });
    const res = await h.call("wait_for_job", { jobId: job.jobId, timeoutSeconds: 20 });
    expect(res.isError).toBeFalsy();
    expect(res.data).toMatchObject({ state: "processing", done: false });
    expect(res.data.next).toMatch(
      /^Still processing \(ingest completed, vision running, transcript pending\)\. Call wait_for_job again\. About 6 min left\./,
    );
    expect(res.data.estimatedCompletionAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    // Waited exactly up to the deadline (virtual clock), polling more than once.
    expect(h.slept()).toBe(20_000);
    expect(fake.count("GET", `/jobs/${job.jobId}`)).toBeGreaterThan(1);
  });

  it("defaults to 50 s", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({ state: "queued" });
    h = await connect({ fake });
    const res = await h.call("wait_for_job", { jobId: job.jobId });
    expect(res.data.done).toBe(false);
    expect(h.slept()).toBe(50_000);
  });

  it("sends monotonic progress notifications on stage transitions", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({ state: "processing", processingMode: "all" });
    fake.pollScript.set(job.jobId, [
      { stages: { ingest: { status: "running" } } },
      { stages: { ingest: { status: "running" } } },
      { stages: { ingest: { status: "completed" }, vision: { status: "running" } } },
      { stages: { vision: { status: "completed" }, transcript: { status: "running" } } },
      { state: "completed", stages: { transcript: { status: "completed" } } },
    ]);
    h = await connect({ fake });
    const events: Progress[] = [];
    const res = await h.call("wait_for_job", { jobId: job.jobId }, (p) => events.push(p));
    expect(res.data.done).toBe(true);
    expect(events.map((e) => e.progress)).toEqual([0.5, 1.5, 2.5, 3]);
    expect(events.every((e) => e.total === 3)).toBe(true);
    expect(events.map((e) => e.message)).toEqual([
      "ingest running",
      "vision running",
      "transcript running",
      "completed",
    ]);
  });

  it("transcript-only jobs count two stages", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({ state: "completed", processingMode: "transcript" });
    h = await connect({ fake });
    const events: Progress[] = [];
    await h.call("wait_for_job", { jobId: job.jobId }, (p) => events.push(p));
    expect(events).toEqual([expect.objectContaining({ progress: 2, total: 2 })]);
  });

  it("stops early when the background upload of the job failed", async () => {
    const t = tempDir();
    try {
      const file = join(t.dir, "clip.mp4");
      writeFileSync(file, Buffer.alloc(1000, 1));
      const fake = new FakeApi();
      fake.uploadFailures = 1;
      h = await connect({ fake, config: { allowedDirs: [t.dir] } });
      const created = await h.call("process_video", { source: file });
      const jobId = created.data.jobId as string;
      await until(() => h?.mcp.session.get(jobId)?.upload?.state === "failed");
      const res = await h.call("wait_for_job", { jobId });
      expect(res.data).toMatchObject({ state: "awaiting_upload", done: false, upload: { state: "failed" } });
      expect(res.data.next).toContain("Call process_video again");
      expect(h.slept()).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  it("never outlives its deadline, even when the API hangs", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({ state: "processing" });
    fake.failNext(`GET /jobs/${job.jobId}`, { status: 0, hang: true });
    h = await connect({ fake });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = h.call("wait_for_job", { jobId: job.jobId, timeoutSeconds: 5 });
      await vi.advanceTimersByTimeAsync(13_500);
      const res = await pending;
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/^TIMEOUT: The FrameQuery API did not answer within 5 s/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps a missing job to NOT_FOUND", async () => {
    h = await connect();
    const res = await h.call("wait_for_job", { jobId: "00000000-0000-4000-8000-000000000000" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^NOT_FOUND/);
  });
});
