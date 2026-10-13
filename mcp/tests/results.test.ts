import { afterEach, describe, expect, it } from "vitest";

import { FakeApi, makeScenes, makeTranscript, srtFor, vttFor, type Wire } from "./fake-api.js";
import { connect, type Harness } from "./harness.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function completedJob(fake: FakeApi, segments = 40, scenes = 25): Wire {
  const job = fake.addJob();
  fake.complete(job.jobId, segments * 5);
  fake.transcripts.set(job.jobId, makeTranscript(job.jobId, segments));
  fake.captions.set(job.jobId, { srt: srtFor(segments), vtt: vttFor(segments) });
  fake.scenes.set(job.jobId, makeScenes(scenes));
  return job;
}

describe("get_transcript", () => {
  it("defaults to compact text lines", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 3);
    h = await connect({ fake });
    const res = await h.call("get_transcript", { jobId: job.jobId });
    expect(res.data).toMatchObject({
      jobId: job.jobId,
      format: "text",
      track: null,
      language: "en",
      speakers: ["Speaker 1", "Speaker 2"],
      items: 3,
      totalItems: 3,
      fromSeconds: 0,
      toSeconds: 14.5,
      nextCursor: null,
      truncated: false,
    });
    expect(res.data.content).toBe(
      [
        "[00:00.0] Speaker 1: Segment 0 talks about topic number 0 in some detail.",
        "[00:05.0] Speaker 2: Segment 1 talks about topic number 1 in some detail.",
        "[00:10.0] Speaker 1: Segment 2 talks about topic number 2 in some detail.",
      ].join("\n"),
    );
    // The text block carries the page too, for clients without structured output.
    expect(res.text).toMatch(
      /^Transcript of job .*: 3 of 3 segments \(00:00\.0-00:14\.5\)\. End of transcript\.\n\n\[00:00\.0\]/,
    );
  });

  it("pages by maxChars with cursors that cover the transcript exactly once, fetching it once", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 200);
    h = await connect({ fake });
    const pages: string[] = [];
    let cursor: string | undefined;
    let calls = 0;
    do {
      const res = await h.call("get_transcript", { jobId: job.jobId, maxChars: 1000, ...(cursor ? { cursor } : {}) });
      expect(res.isError).toBeFalsy();
      expect(res.data.content.length).toBeLessThanOrEqual(1000);
      expect(res.data.truncated).toBe(res.data.nextCursor !== null);
      pages.push(res.data.content);
      cursor = res.data.nextCursor ?? undefined;
      calls++;
    } while (cursor && calls < 100);
    const lines = pages.join("\n").split("\n");
    expect(lines).toHaveLength(200);
    expect(lines[199]).toContain("Segment 199 ");
    expect(calls).toBeGreaterThan(10);
    expect(fake.count("GET", `/jobs/${job.jobId}/transcript`)).toBe(1);
  });

  it("restricts to a time range", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 100);
    h = await connect({ fake });
    const res = await h.call("get_transcript", { jobId: job.jobId, startSeconds: 62, endSeconds: 80 });
    // Segments [60,64.5], [65,69.5], [70,74.5], [75,79.5] overlap [62, 80).
    expect(res.data.totalItems).toBe(4);
    expect(res.data.content.split("\n").map((l: string) => l.slice(0, 9))).toEqual([
      "[01:00.0]",
      "[01:05.0]",
      "[01:10.0]",
      "[01:15.0]",
    ]);
    const bad = await h.call("get_transcript", { jobId: job.jobId, startSeconds: 80, endSeconds: 10 });
    expect(bad.text).toMatch(/^INVALID_RANGE/);
  });

  it("json format pages valid JSON arrays of segments", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 60);
    h = await connect({ fake });
    const first = await h.call("get_transcript", { jobId: job.jobId, format: "json", maxChars: 1000 });
    const segs = JSON.parse(first.data.content);
    expect(segs[0]).toEqual({
      startTime: 0,
      endTime: 4.5,
      speaker: "Speaker 1",
      text: "Segment 0 talks about topic number 0 in some detail.",
    });
    expect(first.data.nextCursor).toBe(`seg:${segs.length}`);
    const second = await h.call("get_transcript", { jobId: job.jobId, format: "json", cursor: first.data.nextCursor });
    expect(JSON.parse(second.data.content)[0].startTime).toBe(segs.length * 5);
  });

  it("srt and vtt are the server's files, paged by cue (vtt keeps its header on every page)", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 80);
    h = await connect({ fake });
    const srt = await h.call("get_transcript", { jobId: job.jobId, format: "srt", maxChars: 1000 });
    expect(srt.data.content.startsWith("1\n00:00:00,000 --> 00:00:04,500\nSpeaker 1: line 0")).toBe(true);
    expect(srt.data.nextCursor).toMatch(/^cue:\d+$/);
    expect(fake.requests.at(-1)?.query.format).toBe("srt");

    const vtt1 = await h.call("get_transcript", { jobId: job.jobId, format: "vtt", maxChars: 1000 });
    const vtt2 = await h.call("get_transcript", {
      jobId: job.jobId,
      format: "vtt",
      maxChars: 1000,
      cursor: vtt1.data.nextCursor,
    });
    expect(vtt1.data.content.startsWith("WEBVTT\n\n00:00.000 --> 00:04.500")).toBe(true);
    expect(vtt2.data.content.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt2.data.fromSeconds).toBe(vtt1.data.items * 5);
    const range = await h.call("get_transcript", {
      jobId: job.jobId,
      format: "srt",
      startSeconds: 100,
      endSeconds: 110,
    });
    expect(range.data.totalItems).toBe(2);
  });

  it("merges multi-track transcripts by time unless a track is requested", async () => {
    const fake = new FakeApi();
    const job = fake.addJob();
    fake.complete(job.jobId, 30);
    fake.transcripts.set(job.jobId, {
      jobId: job.jobId,
      language: "",
      speakers: [],
      text: "",
      segments: [],
      tracks: [
        {
          trackIndex: 0,
          trackName: "Boom",
          language: "en",
          speakers: ["Speaker 1"],
          text: "a c",
          segments: [
            { startTime: 0, endTime: 2, text: "a", speaker: "Speaker 1" },
            { startTime: 4, endTime: 6, text: "c", speaker: "Speaker 1" },
          ],
        },
        {
          trackIndex: 1,
          trackName: "Lav",
          language: "en",
          speakers: [],
          text: "b",
          segments: [{ startTime: 2, endTime: 4, text: "b", speaker: null }],
        },
      ],
    });
    h = await connect({ fake });
    const merged = await h.call("get_transcript", { jobId: job.jobId });
    expect(merged.data.content).toBe("[00:00.0] Boom / Speaker 1: a\n[00:02.0] Lav: b\n[00:04.0] Boom / Speaker 1: c");
    expect(merged.data.speakers).toEqual(["Boom / Speaker 1", "Lav"]);
    expect(merged.data.language).toBe("en");
    const json = await h.call("get_transcript", { jobId: job.jobId, format: "json" });
    expect(JSON.parse(json.data.content)[1]).toEqual({ startTime: 2, endTime: 4, speaker: "Lav", text: "b", track: 1 });

    const one = await h.call("get_transcript", { jobId: job.jobId, track: 1 });
    expect(one.data.track).toBe(1);
    expect(fake.requests.at(-1)?.query.track).toBe("1");
  });

  it("rejects foreign cursors", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 5);
    h = await connect({ fake });
    const junk = await h.call("get_transcript", { jobId: job.jobId, cursor: "t=12" });
    expect(junk.text).toMatch(/^INVALID_CURSOR: "t=12" is not a get_transcript cursor/);
    const other = await h.call("get_transcript", { jobId: job.jobId, format: "srt", cursor: "seg:3" });
    expect(other.text).toMatch(/^INVALID_CURSOR: .*for this format/);
  });

  it("maps RESULTS_NOT_READY and RESULTS_UNAVAILABLE", async () => {
    const fake = new FakeApi();
    const running = fake.addJob({ state: "processing", stages: { transcript: { status: "running" } } });
    const visionOnly = fake.addJob({ processingMode: "vision" });
    fake.complete(visionOnly.jobId);
    h = await connect({ fake });
    const notReady = await h.call("get_transcript", { jobId: running.jobId });
    expect(notReady.isError).toBe(true);
    expect(notReady.text).toMatch(
      /^RESULTS_NOT_READY: The transcript stage is running \(https:\/\/www\.framequery\.com\/docs\/errors#RESULTS_NOT_READY\)\. What to do: That stage is still running: call wait_for_job, then try again\. Retry after 15 s\./,
    );
    const never = await h.call("get_transcript", { jobId: visionOnly.jobId });
    expect(never.text).toMatch(
      /^RESULTS_UNAVAILABLE: The transcript output does not exist \(reason: processing_mode\)/,
    );
    expect(never.text).toContain("Do not retry");
  });

  it("says so when there is no speech", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 0);
    h = await connect({ fake });
    const res = await h.call("get_transcript", { jobId: job.jobId });
    expect(res.data).toMatchObject({ content: "", items: 0, totalItems: 0, nextCursor: null });
    expect(res.text).toContain("no segments (no speech)");
  });
});

describe("get_scenes", () => {
  it("pages 60 scenes by default with the default fields", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 5, 130);
    h = await connect({ fake });
    const first = await h.call("get_scenes", { jobId: job.jobId });
    expect(first.data.totalScenes).toBe(130);
    expect(first.data.scenes).toHaveLength(60);
    expect(first.data.scenes[0]).toEqual({
      index: 0,
      startTime: 0,
      endTime: 10,
      description: "Scene 0 description.",
      objects: ["object0", "table"],
      shotType: "wide",
    });
    expect(first.data.nextCursor).toBe("scene:60");
    expect(first.text.split("\n")[1]).toBe(
      "#0 [00:00.0-00:10.0] wide · Scene 0 description. · objects: object0, table",
    );
    const third = await h.call("get_scenes", { jobId: job.jobId, cursor: "scene:120" });
    expect(third.data.scenes.map((s: Wire) => s.index)).toEqual([120, 121, 122, 123, 124, 125, 126, 127, 128, 129]);
    expect(third.data.nextCursor).toBeNull();
    expect(fake.count("GET", `/jobs/${job.jobId}/scenes`)).toBe(1);
  });

  it("selects fields and a time range", async () => {
    const fake = new FakeApi();
    const job = completedJob(fake, 5, 30);
    h = await connect({ fake });
    const res = await h.call("get_scenes", {
      jobId: job.jobId,
      fields: ["colorPalette", "shotAngle"],
      startSeconds: 95,
      endSeconds: 120,
      limit: 2,
    });
    expect(res.data.totalScenes).toBe(3);
    expect(res.data.scenes).toEqual([
      { index: 9, startTime: 90, endTime: 100, colorPalette: ["#112233", "#445566"], shotAngle: "eye-level" },
      { index: 10, startTime: 100, endTime: 110, colorPalette: ["#112233", "#445566"], shotAngle: "eye-level" },
    ]);
    expect(res.data.nextCursor).toBe("scene:11");
  });
});

describe("get_job, list_jobs, get_balance, estimate_cost, cancel_job", () => {
  it("get_job summarises state, stages, error and cost without results", async () => {
    const fake = new FakeApi();
    const job = fake.addJob({
      state: "failed",
      durationSeconds: 600,
      error: { code: "VISION_FAILED", message: "Scene detection failed.", stage: "vision" },
      stages: {
        ingest: { status: "completed" },
        vision: { status: "failed" },
        transcript: { status: "completed" },
      },
      billing: { estimatedCents: 25, chargedCents: 6 },
      metadata: { project: "spring" },
    });
    h = await connect({ fake });
    const res = await h.call("get_job", { jobId: job.jobId });
    expect(res.data).toMatchObject({
      state: "failed",
      done: true,
      error: { code: "VISION_FAILED", message: "Scene detection failed.", stage: "vision" },
      estimatedCostCents: 25,
      chargedCents: 6,
      metadata: { project: "spring" },
      fileName: "existing.mp4",
    });
    expect(res.data.next).toBe(
      "Failed in vision (VISION_FAILED: Scene detection failed). Failed stages are not charged. Completed stages stay readable with get_transcript.",
    );
    expect(fake.requests[0]?.query.include).toBe("none");
  });

  it("list_jobs passes filters and cursors through", async () => {
    const fake = new FakeApi();
    for (let i = 0; i < 5; i++) fake.addJob({ state: i % 2 ? "completed" : "processing" });
    h = await connect({ fake });
    const page = await h.call("list_jobs", { limit: 2 });
    expect(page.data.jobs).toHaveLength(2);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.jobs[0]).toMatchObject({
      state: "processing",
      done: false,
      fileName: "existing.mp4",
      errorCode: null,
    });
    const next = await h.call("list_jobs", { limit: 2, cursor: page.data.nextCursor });
    expect(next.data.jobs[0].jobId).toBe(page.data.nextCursor);
    const done = await h.call("list_jobs", { state: "completed" });
    expect(done.data.jobs.map((j: Wire) => j.state)).toEqual(["completed", "completed"]);
    expect(fake.requests.at(-1)?.query).toMatchObject({ state: "completed", limit: "20" });
    expect(done.text).toMatch(/^2 jobs in state completed, newest first\./);
  });

  it("get_balance reports credits, usage and the session limits", async () => {
    h = await connect({ config: { maxSpendCents: 500, maxActiveJobs: 2, maxJobMinutes: 60 } });
    const res = await h.call("get_balance");
    expect(res.data).toEqual({
      available: true,
      availableCents: 4820,
      balanceCents: 5000,
      heldCents: 180,
      payAsYouGo: false,
      monthUsageHours: 12.4,
      tier: "standard",
      topUpUrl: "https://www.framequery.com/profile/api-keys",
      session: { estimatedSpendCents: 0, maxSpendCents: 500, activeJobs: 0, maxActiveJobs: 2, maxJobMinutes: 60 },
    });
    expect(res.text).toMatch(
      /^Available \$48\.20 \(balance \$50\.00, \$1\.80 held by running jobs\)\. This month: 12\.4 h processed\./,
    );
  });

  it("estimate_cost quotes the price and checks the session limits", async () => {
    h = await connect({ config: { maxSpendCents: 100, maxJobMinutes: 30 } });
    const small = await h.call("estimate_cost", { durationSeconds: 120 });
    expect(small.data).toMatchObject({
      cents: 5,
      usd: "0.05",
      billableSeconds: 120,
      mode: "all",
      tier: "standard",
      withinLimits: true,
    });
    expect(small.text).toBe(
      "$0.05 for 02:00.0 of footage (mode all, standard tier, 1 audio track, 120 billable seconds).",
    );
    expect(h.fake.requests[0]?.query).toMatchObject({
      durationSeconds: "120",
      mode: "all",
      tier: "standard",
      audioTracks: "1",
    });

    const big = await h.call("estimate_cost", { durationSeconds: 7200, tier: "raw", audioTracks: 2 });
    expect(big.data.withinLimits).toBe(false);
    expect(big.text).toContain("longer than FRAMEQUERY_MAX_JOB_MINUTES (30 min)");
    expect(big.text).toContain("over FRAMEQUERY_MAX_SPEND_CENTS ($1.00)");
  });

  it("cancel_job cancels, and a finished job maps to JOB_NOT_CANCELLABLE", async () => {
    const fake = new FakeApi();
    const running = fake.addJob({ state: "processing", stages: { ingest: { status: "completed" } } });
    const done = fake.addJob();
    fake.complete(done.jobId);
    h = await connect({ fake });
    const res = await h.call("cancel_job", { jobId: running.jobId });
    expect(res.data).toMatchObject({ state: "cancelled", done: true, chargedCents: 0 });
    expect(res.data.next).toBe("Cancelled. Only stages that completed before the cancel are charged.");
    const again = await h.call("cancel_job", { jobId: done.jobId });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(
      /^JOB_NOT_CANCELLABLE: Job is already completed \(https:\/\/www\.framequery\.com\/docs\/errors#JOB_NOT_CANCELLABLE\)\. What to do: Nothing to cancel/,
    );
  });
});
