import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { FakeApi } from "./fake-api.js";
import { connect, type Harness, tempDir, until } from "./harness.js";

let h: Harness | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await h?.close();
  h = undefined;
  for (const c of cleanups.splice(0)) c();
});

function dir(): string {
  const t = tempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

function video(folder: string, name = "clip.mp4", size = 4096): string {
  const p = join(folder, name);
  writeFileSync(p, Buffer.from(Array.from({ length: size }, (_, i) => i % 251)));
  return p;
}

describe("process_video: URLs", () => {
  it("submits and returns the job at once, with a next hint", async () => {
    h = await connect();
    const res = await h.call("process_video", { source: "https://example.com/keynote.mp4", mode: "transcript" });
    expect(res.isError).toBeFalsy();
    expect(res.data).toMatchObject({
      state: "queued",
      done: false,
      processingMode: "transcript",
      fileName: "keynote.mp4",
      upload: null,
      notice: null,
    });
    expect(res.data.next).toContain("wait_for_job");
    expect(res.text).toMatch(/^Submitted\. Job [0-9a-f-]{36}: queued/);
    // One create, nothing waited on.
    expect(h.fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /jobs/from-url"]);
    expect(h.slept()).toBe(0);
    const create = h.fake.requests[0];
    expect(create?.json).toMatchObject({ url: "https://example.com/keynote.mp4", processingMode: "transcript" });
    expect(create?.headers["idempotency-key"]).toMatch(/^fq-mcp-[0-9a-f]{64}$/);
  });

  it("a retried call returns the same job without creating another (also across restarts)", async () => {
    const fake = new FakeApi();
    h = await connect({ fake });
    const args = { source: "https://example.com/a.mp4", metadata: { b: "2", a: "1" } };
    const first = await h.call("process_video", args);
    const again = await h.call("process_video", { ...args, metadata: { a: "1", b: "2" } });
    expect(again.data.jobId).toBe(first.data.jobId);
    expect(again.text).toMatch(/^Already submitted/);
    expect(fake.count("POST", "/jobs/from-url")).toBe(1);
    const key = fake.requests[0]?.headers["idempotency-key"];
    await h.close();

    // A new server process derives the same key, so the API replays the original job.
    h = await connect({ fake });
    const replay = await h.call("process_video", args);
    expect(replay.data.jobId).toBe(first.data.jobId);
    expect(fake.requests.filter((r) => r.path === "/jobs/from-url").map((r) => r.headers["idempotency-key"])).toEqual([
      key,
      key,
    ]);
    expect(fake.jobs.size).toBe(1);

    // Another mode is another job.
    const vision = await h.call("process_video", { ...args, mode: "vision" });
    expect(vision.data.jobId).not.toBe(first.data.jobId);
  });

  it("refuses non-http schemes and relative paths", async () => {
    h = await connect();
    const s3 = await h.call("process_video", { source: "s3://bucket/key.mp4" });
    expect(s3.isError).toBe(true);
    expect(s3.text).toMatch(/^SOURCE_INVALID: Unsupported source/);
    const rel = await h.call("process_video", { source: "videos/clip.mp4" });
    expect(rel.text).toMatch(/^SOURCE_INVALID: .* neither an https URL nor an absolute file path/);
    expect(h.fake.requests).toHaveLength(0);
  });
});

describe("process_video: local files", () => {
  it("creates the job, returns at once and uploads in the background with the signed headers only", async () => {
    const folder = dir();
    const file = video(folder, "interview.mp4", 5000);
    h = await connect({ config: { allowedDirs: [folder] } });
    const res = await h.call("process_video", { source: file, metadata: { project: "spring" } });
    expect(res.isError).toBeFalsy();
    expect(res.data).toMatchObject({ state: "awaiting_upload", done: false, fileName: "interview.mp4" });
    expect(res.data.upload).toMatchObject({ state: "uploading", totalBytes: 5000 });
    expect(res.data.next).toContain("Uploading interview.mp4");

    await until(() => h?.fake.uploads.size === 1);
    const jobId = res.data.jobId as string;
    expect(
      Buffer.from(h.fake.uploads.get(jobId) as Uint8Array).equals(
        Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251)),
      ),
    ).toBe(true);

    // The create was replayed with the same key and body before the upload (one job).
    const creates = h.fake.requests.filter((r) => r.method === "POST" && r.path === "/jobs");
    expect(creates).toHaveLength(2);
    expect(creates[0]?.json).toEqual(creates[1]?.json);
    expect(creates[0]?.json).toMatchObject({
      fileName: "interview.mp4",
      fileSizeBytes: 5000,
      processingMode: "all",
      metadata: { project: "spring" },
    });
    expect(h.fake.jobs.size).toBe(1);
    const put = h.fake.requests.find((r) => r.method === "PUT");
    expect(put?.headers.authorization).toBeUndefined();
    expect(put?.headers["x-goog-if-generation-match"]).toBe("0");
    expect(put?.headers["content-type"]).toBe("application/octet-stream");

    const after = await h.call("get_job", { jobId });
    expect(after.data).toMatchObject({ state: "processing", upload: { state: "completed", bytesSent: 5000 } });
  });

  it("a failed upload is reported and retried by calling process_video again", async () => {
    const folder = dir();
    const file = video(folder);
    const fake = new FakeApi();
    fake.uploadFailures = 1;
    h = await connect({ fake, config: { allowedDirs: [folder] } });
    const res = await h.call("process_video", { source: file });
    const jobId = res.data.jobId as string;
    await until(() => h?.mcp.session.get(jobId)?.upload?.state === "failed");

    const failed = await h.call("get_job", { jobId });
    expect(failed.data.upload).toMatchObject({ state: "failed" });
    expect(failed.data.upload.error).toContain("UPLOAD_FAILED");
    expect(failed.data.next).toContain("Call process_video again with the same file");

    const retry = await h.call("process_video", { source: file });
    expect(retry.data.jobId).toBe(jobId);
    expect(retry.text).toMatch(/^Retrying the upload/);
    await until(() => fake.uploads.size === 1);
    expect(fake.jobs.size).toBe(1);
  });

  it("submits the file again when the failed upload's URLs have expired", async () => {
    const folder = dir();
    const file = video(folder);
    const fake = new FakeApi();
    fake.uploadFailures = 1;
    h = await connect({ fake, config: { allowedDirs: [folder] } });
    const dead = (await h.call("process_video", { source: file })).data.jobId as string;
    await until(() => h?.mcp.session.get(dead)?.upload?.state === "failed");
    fake.expireUploads();

    const res = await h.call("process_video", { source: file });
    const jobId = res.data.jobId as string;
    expect(res.text).toMatch(/^Submitted/);
    expect(jobId).not.toBe(dead);
    await until(() => fake.uploads.size === 1);

    const again = await h.call("process_video", { source: file });
    expect(again.text).toMatch(/^Already submitted/);
    expect(again.data.jobId).toBe(jobId);
    expect(fake.jobs.size).toBe(2);
  });

  it("finds the finished job of an earlier process after its upload URLs expired", async () => {
    const folder = dir();
    const file = video(folder);
    const fake = new FakeApi();
    h = await connect({ fake, config: { allowedDirs: [folder] } });
    const jobId = (await h.call("process_video", { source: file })).data.jobId as string;
    await until(() => fake.uploads.size === 1);
    await h.close();
    fake.expireUploads();

    h = await connect({ fake, config: { allowedDirs: [folder] } });
    const res = await h.call("process_video", { source: file });
    expect(res.text).toMatch(/^Already submitted/);
    expect(res.data.jobId).toBe(jobId);
    expect(fake.jobs.size).toBe(1);
  });

  it("accepts file: URLs", async () => {
    const folder = dir();
    const file = video(folder);
    h = await connect({ config: { allowedDirs: [folder] } });
    const res = await h.call("process_video", { source: pathToFileURL(file).href });
    expect(res.isError).toBeFalsy();
    expect(res.data.fileName).toBe("clip.mp4");
  });
});

describe("process_video: directory allowlist", () => {
  it("refuses files outside FRAMEQUERY_ALLOWED_DIRS, '..' escapes and missing files alike", async () => {
    const allowed = dir();
    const outside = dir();
    const secret = video(outside, "secret.mp4");
    h = await connect({ config: { allowedDirs: [allowed] } });

    const res = await h.call("process_video", { source: secret });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(
      /^PATH_NOT_ALLOWED: .*secret\.mp4 is outside the directories this server may upload from \(FRAMEQUERY_ALLOWED_DIRS: /,
    );
    expect(res.text).toContain("#local-files");
    expect(res.text).toContain("FRAMEQUERY_ALLOWED_DIRS");

    const dotdot = await h.call("process_video", { source: join(allowed, "..", parse(outside).base, "secret.mp4") });
    expect(dotdot.text).toMatch(/^PATH_NOT_ALLOWED/);

    // A missing file outside the allowlist is not distinguishable from an existing one.
    const ghost = await h.call("process_video", { source: join(outside, "nope.mp4") });
    expect(ghost.text).toMatch(/^PATH_NOT_ALLOWED/);
    const missing = await h.call("process_video", { source: join(allowed, "nope.mp4") });
    expect(missing.text).toMatch(/^FILE_NOT_FOUND/);

    const folder = await h.call("process_video", { source: allowed });
    expect(folder.text).toMatch(/^PATH_NOT_ALLOWED|^SOURCE_INVALID/);
    expect(h.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("resolves symlinks: a link inside the allowlist that points outside is refused", async () => {
    const allowed = dir();
    const outside = dir();
    video(outside, "secret.mp4");
    const link = join(allowed, "linked");
    symlinkSync(outside, link, "junction");
    h = await connect({ config: { allowedDirs: [allowed] } });
    const res = await h.call("process_video", { source: join(link, "secret.mp4") });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^PATH_NOT_ALLOWED: .*\(really .*secret\.mp4\)/);
  });

  it("uses the client's roots when FRAMEQUERY_ALLOWED_DIRS is unset", async () => {
    const root = dir();
    const sub = join(root, "footage");
    mkdirSync(sub);
    const inside = video(sub, "a.mp4");
    const outside = video(dir(), "b.mp4");
    h = await connect({ roots: [root], config: { allowedDirs: null, cwd: dir() } });
    const ok = await h.call("process_video", { source: inside });
    expect(ok.isError).toBeFalsy();
    const no = await h.call("process_video", { source: outside });
    expect(no.text).toMatch(/^PATH_NOT_ALLOWED: .*\(client roots: /);
  });

  it("falls back to the working directory, but never to a filesystem root", async () => {
    const cwd = dir();
    const file = video(cwd);
    h = await connect({ config: { allowedDirs: null, cwd } });
    expect((await h.call("process_video", { source: file })).isError).toBeFalsy();
    await h.close();

    h = await connect({ config: { allowedDirs: null, cwd: parse(cwd).root } });
    const res = await h.call("process_video", { source: video(dir(), "x.mp4") });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(
      /^PATH_NOT_ALLOWED: Local uploads are disabled: the server's working directory .* is the filesystem root/,
    );
  });
});

describe("process_video: format pre-check", () => {
  it("refuses blocked extensions, disabled camera RAW and oversize files before creating anything", async () => {
    const folder = dir();
    h = await connect({ config: { allowedDirs: [folder] } });
    const exe = await h.call("process_video", { source: video(folder, "setup.exe") });
    expect(exe.text).toMatch(/^UNSUPPORTED_FORMAT: \.exe files are not accepted/);
    const braw = await h.call("process_video", { source: video(folder, "A001.braw") });
    expect(braw.text).toMatch(/^UNSUPPORTED_FORMAT: Camera RAW \(braw\) is not enabled/);
    const big = await h.call("process_video", { source: video(folder, "big.mov", 1_000_001) });
    expect(big.text).toMatch(/^FILE_TOO_LARGE: big\.mov is 1\.0 MB, over the 1\.0 MB limit for standard files/);
    expect(h.fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    // Unknown extensions are accepted (the worker probes them).
    expect((await h.call("process_video", { source: video(folder, "clip.weird") })).isError).toBeFalsy();
  });
});

describe("limits", () => {
  it("FRAMEQUERY_MAX_SPEND_CENTS: refuses new jobs once the session total reaches the cap", async () => {
    h = await connect({ config: { maxSpendCents: 0 } });
    const res = await h.call("process_video", { source: "https://example.com/a.mp4" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^SPEND_LIMIT_REACHED: .*FRAMEQUERY_MAX_SPEND_CENTS limit of \$0\.00/);
    expect(res.text).toContain("#limits");
    expect(h.fake.requests).toHaveLength(0);
  });

  it("cancels a job whose probed price would exceed the cap, before any stage completes", async () => {
    h = await connect({ config: { maxSpendCents: 100 } });
    const res = await h.call("process_video", { source: "https://example.com/hour.mp4" });
    const jobId = res.data.jobId as string;
    h.fake.update(jobId, { state: "processing", durationSeconds: 3600, stages: { ingest: { status: "completed" } } });

    const job = await h.call("get_job", { jobId });
    expect(job.data.state).toBe("cancelled");
    expect(job.data.estimatedCostCents).toBe(150);
    expect(job.data.notice).toMatch(
      /^Cancelled by this MCP server: its estimated \$1\.50 would take this server's total to \$1\.50, over FRAMEQUERY_MAX_SPEND_CENTS \(\$1\.00\)\. No stage had completed/,
    );
    expect(h.fake.count("POST", `/jobs/${jobId}/cancel`)).toBe(1);
    expect(h.logs.some((l) => l.includes("Cancelled by this MCP server"))).toBe(true);
    // Cancelled before anything was charged, so the budget is free again.
    const next = await h.call("process_video", { source: "https://example.com/short.mp4" });
    expect(next.isError).toBeFalsy();
  });

  it("counts every job of the session against the cap", async () => {
    h = await connect({ config: { maxSpendCents: 200 } });
    const a = await h.call("process_video", { source: "https://example.com/a.mp4" });
    h.fake.update(a.data.jobId, { state: "processing", durationSeconds: 3600 });
    expect((await h.call("get_job", { jobId: a.data.jobId })).data.state).toBe("processing");

    const b = await h.call("process_video", { source: "https://example.com/b.mp4" });
    h.fake.update(b.data.jobId, { state: "processing", durationSeconds: 3600 });
    const bJob = await h.call("get_job", { jobId: b.data.jobId });
    expect(bJob.data.state).toBe("cancelled");
    expect(bJob.data.notice).toContain("total to $3.00");

    const balance = await h.call("get_balance");
    expect(balance.data.session).toMatchObject({ estimatedSpendCents: 150, maxSpendCents: 200, activeJobs: 1 });
  });

  it("FRAMEQUERY_MAX_JOB_MINUTES: cancels over-long footage as soon as the duration is known", async () => {
    h = await connect({ config: { maxJobMinutes: 10 } });
    const res = await h.call("process_video", { source: "https://example.com/long.mp4" });
    const jobId = res.data.jobId as string;
    h.fake.pollScript.set(jobId, [
      { state: "processing" },
      { state: "processing", durationSeconds: 1200, stages: { ingest: { status: "completed" } } },
    ]);
    const waited = await h.call("wait_for_job", { jobId, timeoutSeconds: 50 });
    expect(waited.data).toMatchObject({ state: "cancelled", done: true });
    expect(waited.data.notice).toContain("its 20 min of footage exceed FRAMEQUERY_MAX_JOB_MINUTES (10 min)");
    expect(waited.text).toContain("Cancelled by this MCP server");
  });

  it("the background watcher applies the limits even if nobody asks about the job", async () => {
    h = await connect({ config: { maxJobMinutes: 10 }, watchIntervalMs: 5 });
    const res = await h.call("process_video", { source: "https://example.com/long.mp4" });
    const jobId = res.data.jobId as string;
    h.fake.update(jobId, { state: "processing", durationSeconds: 7200 });
    await until(() => h?.fake.jobs.get(jobId)?.state === "cancelled");
    expect(h.mcp.session.get(jobId)?.notice).toContain("FRAMEQUERY_MAX_JOB_MINUTES");
  });

  it("FRAMEQUERY_MAX_ACTIVE_JOBS: refuses while the session's jobs run, frees the slot when one finishes", async () => {
    h = await connect({ config: { maxActiveJobs: 1 } });
    const a = await h.call("process_video", { source: "https://example.com/a.mp4" });
    const blocked = await h.call("process_video", { source: "https://example.com/b.mp4" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toMatch(
      /^ACTIVE_JOB_LIMIT_REACHED: 1 job submitted by this server is still running \(FRAMEQUERY_MAX_ACTIVE_JOBS is 1\)/,
    );

    h.fake.complete(a.data.jobId, 60);
    const b = await h.call("process_video", { source: "https://example.com/b.mp4" });
    expect(b.isError).toBeFalsy();
    expect(h.fake.count("POST", "/jobs/from-url")).toBe(2);
  });
});
