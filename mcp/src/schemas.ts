/** Tool input and output schemas (inputs reject unknown properties). */

import * as z from "zod";

import { SCENE_FIELDS } from "./paging.js";

const jobId = z.guid().describe("Job id (UUID) from process_video or list_jobs.");
const mode = z.enum(["all", "transcript", "vision"]);
const JOB_STATES = ["queued", "awaiting_upload", "processing", "completed", "failed", "cancelled", "expired"] as const;

const MAX_METADATA_KEYS = 16;

export const processVideoInput = z.strictObject({
  source: z
    .string()
    .min(1)
    .describe(
      "https link to the media file, or a Google Drive or Dropbox share link of one file (FrameQuery fetches it), or the absolute path of a local file inside FRAMEQUERY_ALLOWED_DIRS (uploaded from this machine).",
    ),
  mode: mode
    .default("all")
    .describe(
      "all = scenes + transcript ($1.50 per footage-hour, standard formats); transcript = speech only; vision = scenes only. Single-stage modes cost less, camera RAW more: see estimate_cost.",
    ),
  metadata: z
    .record(z.string().min(1).max(40), z.string().max(512))
    .refine((m) => Object.keys(m).length <= MAX_METADATA_KEYS, {
      message: `metadata takes at most ${MAX_METADATA_KEYS} keys`,
    })
    .meta({ maxProperties: MAX_METADATA_KEYS })
    .optional()
    .describe("Up to 16 string key/values echoed on the job (keys 1-40 chars, values up to 512)."),
});

export const waitForJobInput = z.strictObject({
  jobId,
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(50)
    .describe("How long to wait at most (1-50 s); returns earlier when the job finishes."),
});

export const jobIdInput = z.strictObject({ jobId });

export const getTranscriptInput = z.strictObject({
  jobId,
  format: z
    .enum(["text", "json", "srt", "vtt"])
    .default("text")
    .describe(
      "text = compact '[mm:ss.s] Speaker: text' lines (cheapest); json = segment objects; srt / vtt = caption files.",
    ),
  startSeconds: z.number().min(0).optional().describe("Only segments that end after this time."),
  endSeconds: z.number().min(0).optional().describe("Only segments that start before this time."),
  maxChars: z
    .number()
    .int()
    .min(1000)
    .max(100_000)
    .default(24_000)
    .describe("Page size in characters (about 4 characters per token)."),
  cursor: z.string().optional().describe("nextCursor from the previous page (same format)."),
  track: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Audio track index of a multi-track job (srt/vtt need it); default: all tracks merged by time."),
});

export const getScenesInput = z.strictObject({
  jobId,
  startSeconds: z.number().min(0).optional().describe("Only scenes that end after this time."),
  endSeconds: z.number().min(0).optional().describe("Only scenes that start before this time."),
  limit: z.number().int().min(1).max(200).default(60).describe("Scenes per page."),
  cursor: z.string().optional().describe("nextCursor from the previous page."),
  fields: z
    .array(z.enum(SCENE_FIELDS))
    .default(["description", "objects", "shotType"])
    .describe("What each scene carries besides index and times."),
});

export const listJobsInput = z.strictObject({
  state: z.enum(JOB_STATES).optional().describe("Only jobs in this state."),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().optional().describe("nextCursor from the previous page."),
});

export const emptyInput = z.strictObject({});

export const estimateCostInput = z.strictObject({
  durationSeconds: z.number().positive().max(2_678_400).describe("Footage duration in seconds."),
  mode: mode.default("all"),
  tier: z.enum(["standard", "raw"]).default("standard").describe("raw = camera RAW (R3D, BRAW, ARRIRAW)."),
  audioTracks: z.number().int().min(1).max(16).default(1).describe("Transcribed audio tracks."),
});

// ---------------------------------------------------------------------------------------
// Outputs

const nullableString = z.string().nullable();
const nullableNumber = z.number().nullable();

export const jobSummaryOutput = z.object({
  jobId: z.string(),
  state: z.string().describe("queued | awaiting_upload | processing | completed | failed | cancelled | expired"),
  done: z.boolean().describe("true once the state is terminal (completed, failed, cancelled, expired)."),
  processingMode: z.string(),
  stages: z.object({ ingest: z.string(), vision: z.string(), transcript: z.string() }),
  fileName: nullableString,
  durationSeconds: nullableNumber,
  estimatedCostCents: nullableNumber,
  chargedCents: nullableNumber,
  estimatedCompletionAt: nullableString,
  error: z.object({ code: z.string(), message: z.string(), stage: nullableString }).nullable(),
  upload: z
    .object({
      state: z.enum(["uploading", "completed", "failed"]),
      bytesSent: z.number(),
      totalBytes: z.number(),
      error: nullableString,
    })
    .nullable()
    .describe("Background upload of a local file by this server."),
  metadata: z.record(z.string(), z.string()),
  createdAt: nullableString,
  notice: nullableString.describe("Something this server did to the job (e.g. cancelled it at a limit)."),
  next: z.string().describe("What to do next."),
});

export const transcriptPageOutput = z.object({
  jobId: z.string(),
  format: z.enum(["text", "json", "srt", "vtt"]),
  track: nullableNumber,
  language: z.string(),
  speakers: z.array(z.string()),
  content: z.string(),
  items: z.number().describe("Segments (or cues) on this page."),
  totalItems: z.number().describe("Segments (or cues) in the requested range."),
  fromSeconds: nullableNumber,
  toSeconds: nullableNumber,
  nextCursor: nullableString,
  truncated: z.boolean().describe("true when more pages follow."),
});

export const scenesPageOutput = z.object({
  jobId: z.string(),
  totalScenes: z.number().describe("Scenes in the requested range."),
  scenes: z.array(
    z.object({
      index: z.number(),
      startTime: z.number(),
      endTime: z.number(),
      description: nullableString.optional(),
      objects: z.array(z.string()).optional(),
      colorPalette: z.array(z.string()).optional(),
      shotType: nullableString.optional(),
      shotAngle: nullableString.optional(),
    }),
  ),
  nextCursor: nullableString,
});

export const jobListOutput = z.object({
  jobs: z.array(
    z.object({
      jobId: z.string(),
      state: z.string(),
      done: z.boolean(),
      fileName: nullableString,
      processingMode: z.string(),
      durationSeconds: nullableNumber,
      createdAt: nullableString,
      errorCode: nullableString,
      metadata: z.record(z.string(), z.string()),
    }),
  ),
  hasMore: z.boolean(),
  nextCursor: nullableString,
});

const sessionLimits = z.object({
  estimatedSpendCents: z.number().describe("Estimated cost of the jobs this server submitted since it started."),
  maxSpendCents: z.number(),
  activeJobs: z.number(),
  maxActiveJobs: z.number(),
  maxJobMinutes: z.number(),
});

export const balanceOutput = z.object({
  available: z.boolean().describe("false when credits could not be read right now."),
  availableCents: nullableNumber,
  balanceCents: nullableNumber,
  heldCents: nullableNumber,
  payAsYouGo: z.boolean().nullable(),
  monthUsageHours: nullableNumber,
  tier: nullableString,
  topUpUrl: z.string(),
  session: sessionLimits,
});

export const estimateOutput = z.object({
  cents: z.number(),
  usd: z.string(),
  currency: z.string(),
  durationSeconds: z.number(),
  billableSeconds: z.number(),
  mode: z.string(),
  tier: z.string(),
  audioTracks: z.number(),
  withinLimits: z
    .boolean()
    .describe("Whether this server's FRAMEQUERY_MAX_SPEND_CENTS and FRAMEQUERY_MAX_JOB_MINUTES allow such a job now."),
  session: sessionLimits,
});
