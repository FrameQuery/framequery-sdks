/**
 * Per-process state: the jobs this server submitted (for the spend, duration and concurrency limits),
 * their background uploads, and small caches. Everything resets when the server restarts.
 */

import { createHash } from "node:crypto";

import type { Formats, FrameQuery, Job, Scene, Transcript } from "framequery";

import type { Config } from "./config.js";
import { DOCS, errorText, ToolError } from "./errors.js";
import type { LocalFile } from "./files.js";
import { minutes, usd } from "./format.js";
import type { UploadState } from "./summary.js";

export type Mode = "all" | "transcript" | "vision";

interface Tracked {
  jobId: string;
  key: string;
  job: Job;
  upload: UploadState | null;
  local: (LocalFile & { mode: Mode; metadata: Record<string, string> | undefined }) | null;
  /** Exact price once the duration is known (`GET /pricing/estimate`). */
  estimateCents: number | null;
  priced: boolean;
  guarded: boolean;
  notice: string | null;
  watcher: ReturnType<typeof setTimeout> | null;
}

export interface SessionOptions {
  client: FrameQuery;
  config: Config;
  /** First interval of the background guard poll; 0 disables it. */
  watchIntervalMs: number;
  log: (message: string) => void;
}

const WATCH_MAX_INTERVAL_MS = 30_000;
const WATCH_DEADLINE_MS = 2 * 60 * 60 * 1000;
const FORMATS_TTL_MS = 10 * 60 * 1000;
const RESULT_CACHE_SIZE = 8;

/** Idempotency key: the same source and options map to the same job for 24 h (no double billing on retries). */
export function idempotencyKey(parts: unknown[]): string {
  return `fq-mcp-${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

/** Metadata with sorted keys, so the key does not depend on argument order. */
export function canonicalMetadata(m: Record<string, string> | undefined): [string, string][] {
  return Object.entries(m ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export class Session {
  private readonly tracked = new Map<string, Tracked>();
  private readonly byKey = new Map<string, string>();
  private readonly results = new Map<string, Transcript | string | Scene[]>();
  private formats: { value: Formats; at: number } | null = null;
  private closed = false;

  constructor(private readonly opts: SessionOptions) {}

  private get client(): FrameQuery {
    return this.opts.client;
  }

  private get config(): Config {
    return this.opts.config;
  }

  get(jobId: string): Tracked | undefined {
    return this.tracked.get(jobId);
  }

  getByKey(key: string): Tracked | undefined {
    const id = this.byKey.get(key);
    return id ? this.tracked.get(id) : undefined;
  }

  /** Best-known cost of a tracked job: the charge once terminal, else the estimate (or the current hold). */
  cost(t: Tracked): number {
    if (t.job.isTerminal) return t.job.billing?.chargedCents ?? 0;
    return Math.max(t.estimateCents ?? 0, t.job.billing?.estimatedCents ?? 0);
  }

  spentCents(exceptJobId?: string): number {
    let sum = 0;
    for (const t of this.tracked.values()) if (t.jobId !== exceptJobId) sum += this.cost(t);
    return sum;
  }

  /** Unfinished jobs of this process (a job whose upload failed will only expire, so it does not count). */
  activeCount(): number {
    let n = 0;
    for (const t of this.tracked.values()) if (!t.job.isTerminal && t.upload?.state !== "failed") n++;
    return n;
  }

  /** Re-reads every unfinished tracked job, so finished ones free their slot. */
  async refreshActive(): Promise<number> {
    const pending = [...this.tracked.values()].filter((t) => !t.job.isTerminal && t.upload?.state !== "failed");
    await Promise.all(
      pending.map(async (t) => {
        try {
          await this.observe(await this.client.jobs.get(t.jobId));
        } catch {
          // keep the last known state
        }
      }),
    );
    return this.activeCount();
  }

  /** Throws when a new job would break FRAMEQUERY_MAX_SPEND_CENTS or FRAMEQUERY_MAX_ACTIVE_JOBS. */
  async checkLimits(): Promise<void> {
    const { maxSpendCents, maxActiveJobs } = this.config;
    const spent = this.spentCents();
    if (spent >= maxSpendCents) {
      throw new ToolError(
        "SPEND_LIMIT_REACHED",
        `Jobs submitted by this server are estimated at ${usd(spent)}, which reaches its FRAMEQUERY_MAX_SPEND_CENTS limit of ${usd(maxSpendCents)}`,
        "Ask the user before spending more: they can raise FRAMEQUERY_MAX_SPEND_CENTS in this MCP server's env and restart the client (the total resets on restart).",
        DOCS.limits,
      );
    }
    const active = await this.refreshActive();
    if (active >= maxActiveJobs) {
      throw new ToolError(
        "ACTIVE_JOB_LIMIT_REACHED",
        `${active} job${active === 1 ? "" : "s"} submitted by this server ${active === 1 ? "is" : "are"} still running (FRAMEQUERY_MAX_ACTIVE_JOBS is ${maxActiveJobs})`,
        "Wait for one to finish (wait_for_job) or cancel one (cancel_job), then submit again; or raise FRAMEQUERY_MAX_ACTIVE_JOBS.",
        DOCS.limits,
      );
    }
  }

  /** `sourceKey` finds the job again (getByKey); it differs from `key` when an earlier upload expired. */
  track(job: Job, key: string, local: Tracked["local"] = null, sourceKey = key): Tracked {
    const existing = this.tracked.get(job.jobId);
    if (existing) {
      existing.job = job;
      this.byKey.set(sourceKey, job.jobId);
      return existing;
    }
    const t: Tracked = {
      jobId: job.jobId,
      key,
      job,
      upload: null,
      local,
      estimateCents: null,
      priced: false,
      guarded: false,
      notice: null,
      watcher: null,
    };
    this.tracked.set(job.jobId, t);
    this.byKey.set(sourceKey, job.jobId);
    return t;
  }

  /**
   * Records a fresh view of a job. For jobs this process submitted, prices it once the duration is
   * known and cancels it when it breaks FRAMEQUERY_MAX_JOB_MINUTES or FRAMEQUERY_MAX_SPEND_CENTS.
   */
  async observe(job: Job): Promise<Tracked | undefined> {
    const t = this.tracked.get(job.jobId);
    if (!t) return undefined;
    // A cancel issued by the guard is newer than a poll that started before it.
    if (!(t.job.isTerminal && !job.isTerminal)) t.job = job;
    const duration = t.job.durationSeconds;
    if (duration === null) return t;
    if (!t.priced) {
      t.priced = true;
      try {
        const est = await this.client.pricing.estimate(duration, {
          processingMode: t.job.processingMode || undefined,
          tier: t.job.format.tier || undefined,
          audioTracks: t.job.audioTrackCount && t.job.audioTrackCount > 1 ? t.job.audioTrackCount : undefined,
        });
        t.estimateCents = est.cents;
      } catch {
        t.estimateCents = t.job.billing?.estimatedCents ?? null;
      }
    }
    if (!t.guarded) {
      t.guarded = true;
      if (!t.job.isTerminal) await this.guard(t, duration);
    }
    return t;
  }

  private async guard(t: Tracked, duration: number): Promise<void> {
    const { maxJobMinutes, maxSpendCents } = this.config;
    let reason: string | null = null;
    if (duration > maxJobMinutes * 60) {
      reason = `its ${minutes(duration)} of footage exceed FRAMEQUERY_MAX_JOB_MINUTES (${maxJobMinutes} min)`;
    } else {
      const total = this.spentCents(t.jobId) + this.cost(t);
      if (total > maxSpendCents) {
        reason = `its estimated ${usd(this.cost(t))} would take this server's total to ${usd(total)}, over FRAMEQUERY_MAX_SPEND_CENTS (${usd(maxSpendCents)})`;
      }
    }
    if (!reason) return;
    const charged = ["vision", "transcript"].some((s) => t.job.stages[s as "vision"].status === "completed");
    try {
      t.job = await this.client.jobs.cancel(t.jobId);
      t.notice = `Cancelled by this MCP server: ${reason}. ${
        charged ? "Stages that had already completed stay charged." : "No stage had completed, so nothing is charged."
      } Ask the user before raising the limit and resubmitting.`;
    } catch (e) {
      t.notice = `This MCP server tried to cancel the job because ${reason}, but the cancel failed: ${errorText(e)}`;
    }
    this.opts.log(`job ${t.jobId}: ${t.notice}`);
  }

  /** Uploads the file of a tracked local job in the background (replaying the create with the same key). */
  startUpload(t: Tracked): void {
    const local = t.local;
    if (!local || t.upload?.state === "uploading") return;
    const upload: UploadState = {
      state: "uploading",
      fileName: local.fileName,
      bytesSent: 0,
      totalBytes: local.size,
      error: null,
    };
    t.upload = upload;
    this.client.jobs
      .create(local.path, {
        fileName: local.fileName,
        processingMode: local.mode,
        metadata: local.metadata,
        idempotencyKey: t.key,
        onUploadProgress: (sent, total) => {
          upload.bytesSent = sent;
          if (total !== null) upload.totalBytes = total;
        },
      })
      .then(
        () => {
          upload.state = "completed";
          upload.bytesSent = upload.totalBytes;
        },
        (e: unknown) => {
          upload.state = "failed";
          upload.error = errorText(e);
          this.opts.log(`upload of ${local.fileName} (job ${t.jobId}) failed: ${upload.error}`);
        },
      );
  }

  /** Polls a new job in the background until its duration is known, so the limits apply even if nobody asks. */
  watch(t: Tracked): void {
    const first = this.opts.watchIntervalMs;
    if (!first || t.watcher) return;
    const deadline = Date.now() + WATCH_DEADLINE_MS;
    let delay = first;
    const schedule = () => {
      t.watcher = setTimeout(tick, delay);
      t.watcher.unref?.();
      delay = Math.min(delay * 1.5, Math.max(first, WATCH_MAX_INTERVAL_MS));
    };
    const tick = async () => {
      t.watcher = null;
      if (this.closed) return;
      if (t.upload?.state !== "uploading") {
        try {
          await this.observe(await this.client.jobs.get(t.jobId));
        } catch {
          // try again next tick
        }
      }
      if (this.closed || t.guarded || t.job.isTerminal || t.upload?.state === "failed" || Date.now() > deadline) {
        return;
      }
      schedule();
    };
    schedule();
  }

  /** `GET /formats`, cached; `null` when it cannot be read (the API still enforces it). */
  async getFormats(): Promise<Formats | null> {
    if (this.formats && Date.now() - this.formats.at < FORMATS_TTL_MS) return this.formats.value;
    try {
      const value = await this.client.formats.list();
      this.formats = { value, at: Date.now() };
      return value;
    } catch {
      return null;
    }
  }

  /** Completed results never change: keep the last few so paging does not refetch them. */
  async cached<T extends Transcript | string | Scene[]>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.results.get(key);
    if (hit !== undefined) {
      this.results.delete(key);
      this.results.set(key, hit);
      return hit as T;
    }
    const value = await load();
    this.results.set(key, value);
    while (this.results.size > RESULT_CACHE_SIZE) {
      const oldest = this.results.keys().next().value as string;
      this.results.delete(oldest);
    }
    return value;
  }

  close(): void {
    this.closed = true;
    for (const t of this.tracked.values()) {
      if (t.watcher) clearTimeout(t.watcher);
      t.watcher = null;
    }
  }
}
