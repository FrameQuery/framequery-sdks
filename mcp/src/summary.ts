/** The `JobSummary` every job-returning tool answers with, including the one-sentence `next` hint. */

import type { Job } from "framequery";

import { bytes, clock, minutes, usd } from "./format.js";

export interface UploadState {
  state: "uploading" | "completed" | "failed";
  fileName: string;
  bytesSent: number;
  totalBytes: number;
  error: string | null;
}

export interface JobSummary {
  jobId: string;
  state: string;
  done: boolean;
  processingMode: string;
  stages: { ingest: string; vision: string; transcript: string };
  fileName: string | null;
  durationSeconds: number | null;
  estimatedCostCents: number | null;
  chargedCents: number | null;
  estimatedCompletionAt: string | null;
  error: { code: string; message: string; stage: string | null } | null;
  upload: { state: UploadState["state"]; bytesSent: number; totalBytes: number; error: string | null } | null;
  metadata: Record<string, string>;
  createdAt: string | null;
  notice: string | null;
  next: string;
}

export interface SummaryExtras {
  upload?: UploadState | null;
  estimatedCostCents?: number | null;
  notice?: string | null;
  now?: number;
}

const STAGES = ["ingest", "vision", "transcript"] as const;

export function stageStatus(job: Job, stage: (typeof STAGES)[number]): string {
  return job.stages[stage].status || "unknown";
}

/** Stages the job's mode asks for (ingest always). */
export function requiredStages(job: Job): (typeof STAGES)[number][] {
  const mode = job.processingMode;
  const out: (typeof STAGES)[number][] = ["ingest"];
  if (mode !== "transcript") out.push("vision");
  if (mode !== "vision") out.push("transcript");
  return out;
}

function pct(u: UploadState): string {
  return u.totalBytes > 0 ? `${Math.floor((100 * u.bytesSent) / u.totalBytes)}%` : "0%";
}

function readable(job: Job): string[] {
  const out: string[] = [];
  if (job.stages.transcript.status === "completed") out.push("get_transcript");
  if (job.stages.vision.status === "completed") out.push("get_scenes");
  return out;
}

/** One sentence (two at most) telling the model what to do next. */
export function nextHint(job: Job, upload: UploadState | null = null): string {
  const ready = readable(job);
  switch (job.state) {
    case "awaiting_upload":
      if (upload?.state === "uploading") {
        return `Uploading ${upload.fileName}: ${pct(upload)} of ${bytes(upload.totalBytes)} sent. Keep this MCP server running and call wait_for_job to follow the upload and processing.`;
      }
      if (upload?.state === "failed") {
        return `The upload of ${upload.fileName} failed (${upload.error ?? "unknown error"}). Call process_video again with the same file: it reuses this job and retries the upload.`;
      }
      if (upload?.state === "completed") return "Upload finished; processing starts in a moment. Call wait_for_job.";
      return "Waiting for the file to be uploaded by the client that created this job; jobs not uploaded within 1 hour expire at no charge.";
    case "queued":
      return "Queued: FrameQuery is fetching the media. Call wait_for_job (each call waits up to 50 s).";
    case "processing": {
      const stages = requiredStages(job)
        .map((s) => `${s} ${stageStatus(job, s)}`)
        .join(", ");
      const eta =
        job.estimatedCompletionTimeSeconds && job.estimatedCompletionTimeSeconds > 0
          ? ` About ${minutes(job.estimatedCompletionTimeSeconds)} left.`
          : "";
      const early = ready.length ? ` Already readable: ${ready.join(", ")}.` : "";
      return `Still processing (${stages}). Call wait_for_job again.${eta}${early}`;
    }
    case "completed": {
      const skipped = requiredStages(job)
        .filter((s) => s !== "ingest" && job.stages[s].status !== "completed")
        .map((s) => `${s} ${stageStatus(job, s)}`);
      const results = ready.length ? `Read the results with ${ready.join(" and ")}.` : "No results were produced.";
      return `Done. ${results}${skipped.length ? ` (Not produced: ${skipped.join(", ")}.)` : ""}`;
    }
    case "failed": {
      const e = job.error;
      const what = e ? `${e.code}${e.message ? `: ${e.message.replace(/\.$/, "")}` : ""}` : "no error reported";
      const partial = ready.length ? ` Completed stages stay readable with ${ready.join(" and ")}.` : "";
      return `Failed${e?.stage ? ` in ${e.stage}` : ""} (${what}). Failed stages are not charged.${partial}`;
    }
    case "cancelled":
      return `Cancelled. Only stages that completed before the cancel are charged${ready.length ? `; read them with ${ready.join(" and ")}` : ""}.`;
    case "expired":
      return "Expired: the file was not uploaded within 1 hour. Nothing was charged; call process_video again to resubmit.";
    default:
      return `Unrecognised state "${job.state}". Call get_job again later.`;
  }
}

export function summarize(job: Job, extras: SummaryExtras = {}): JobSummary {
  const upload = extras.upload ?? null;
  const now = extras.now ?? Date.now();
  const eta = job.estimatedCompletionTimeSeconds;
  return {
    jobId: job.jobId,
    state: job.state || "unknown",
    done: job.isTerminal,
    processingMode: job.processingMode || "all",
    stages: {
      ingest: stageStatus(job, "ingest"),
      vision: stageStatus(job, "vision"),
      transcript: stageStatus(job, "transcript"),
    },
    fileName: job.originalFilename,
    durationSeconds: job.durationSeconds,
    estimatedCostCents: extras.estimatedCostCents ?? job.billing?.estimatedCents ?? null,
    chargedCents: job.billing?.chargedCents ?? null,
    estimatedCompletionAt: !job.isTerminal && eta && eta > 0 ? new Date(now + eta * 1000).toISOString() : null,
    error: job.error ? { code: job.error.code, message: job.error.message, stage: job.error.stage } : null,
    upload: upload
      ? { state: upload.state, bytesSent: upload.bytesSent, totalBytes: upload.totalBytes, error: upload.error }
      : null,
    metadata: job.metadata,
    createdAt: job.createdAt,
    notice: extras.notice ?? null,
    next: nextHint(job, upload),
  };
}

/** `Job 3f2…: processing (ingest completed, vision running, transcript pending), 30:47 of footage, est. $0.77.` */
export function summaryLine(s: JobSummary): string {
  const stages =
    s.state === "processing"
      ? ` (ingest ${s.stages.ingest}, vision ${s.stages.vision}, transcript ${s.stages.transcript})`
      : "";
  const facts: string[] = [];
  if (s.fileName) facts.push(s.fileName);
  if (s.durationSeconds !== null) facts.push(`${clock(s.durationSeconds)} of footage`);
  if (s.chargedCents !== null && s.done) facts.push(`charged ${usd(s.chargedCents)}`);
  else if (s.estimatedCostCents !== null) facts.push(`est. ${usd(s.estimatedCostCents)}`);
  const head = `Job ${s.jobId}: ${s.state}${stages}${facts.length ? `, ${facts.join(", ")}` : ""}.`;
  return [head, s.notice, s.next].filter(Boolean).join(" ");
}
