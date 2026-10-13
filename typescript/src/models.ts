/**
 * Response models (DESIGN.md section 5).
 *
 * Every returned object *is* the wire JSON object plus normalised fields: unknown keys stay
 * readable, missing optional fields are `null`, maps are `{}` and lists are `[]`.
 */

type Raw = Record<string, unknown>;

export const KNOWN_STATES = [
  "queued",
  "awaiting_upload",
  "processing",
  "completed",
  "failed",
  "cancelled",
  "expired",
] as const;
export const TERMINAL_STATES = ["completed", "failed", "cancelled", "expired"] as const;

/** Job state. Unknown future values are kept as their raw string. */
export type JobState = (typeof KNOWN_STATES)[number] | (string & {});
/** Stage status: `pending|running|completed|failed|skipped`, or `""` when not reported. */
export type StageStatus = "pending" | "running" | "completed" | "failed" | "skipped" | "" | (string & {});
export type ProcessingMode = "all" | "transcript" | "vision" | (string & {});
export type FormatTier = "standard" | "raw" | (string & {});
export type TranscriptFormat = "json" | "srt" | "vtt" | "txt";

export interface JobError {
  code: string;
  message: string;
  stage: string | null;
  [key: string]: unknown;
}

export interface Stage {
  status: StageStatus;
  startedAt: string | null;
  completedAt: string | null;
  error: JobError | null;
  [key: string]: unknown;
}

export interface Stages {
  ingest: Stage;
  vision: Stage;
  transcript: Stage;
  [key: string]: unknown;
}

export interface JobFormat {
  tier: FormatTier;
  container: string | null;
  extension: string | null;
  [key: string]: unknown;
}

/** Amounts in US cents. Only completed stages are charged. */
export interface Billing {
  tier: FormatTier;
  currency: string;
  billableSeconds: number | null;
  estimatedCents: number | null;
  chargedCents: number | null;
  [key: string]: unknown;
}

/** Signed Google Cloud Storage targets (create responses only; valid 1 hour). */
export interface UploadTarget {
  url: string;
  method: string;
  /** Signed: send every header verbatim. */
  headers: Record<string, string>;
  resumableUrl: string | null;
  expiresInSeconds: number;
  maxUploadBytes: number;
  audioUploadUrl: string | null;
  audioTrackUploadUrls: { index: number; uploadUrl: string }[];
  audioUploadHeaders: Record<string, string>;
}

/** A processing job. Branch on `state`; `status` is the legacy pipeline string. */
export interface Job {
  jobId: string;
  state: JobState;
  status: string;
  processingMode: ProcessingMode;
  format: JobFormat;
  stages: Stages;
  error: JobError | null;
  metadata: Record<string, string>;
  links: Record<string, string>;
  originalFilename: string | null;
  source: string | null;
  durationSeconds: number | null;
  batchId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  billing: Billing | null;
  estimatedCompletionTimeSeconds: number | null;
  audioTrackCount: number | null;
  audioTracksCompleted: number | null;
  audioTrackNames: string[];
  clipCount: number | null;
  continuousShoot: boolean | null;
  upload: UploadTarget | null;
  requestId: string | null;
  /** `state` is completed, failed, cancelled or expired. */
  isTerminal: boolean;
  /** `state === "completed"`. */
  isComplete: boolean;
  [key: string]: unknown;
}

/** A batch item: the Job plus the clip `index` (a clip that failed to enqueue has `jobId ""`). */
export interface BatchJob extends Job {
  index: number;
}

export interface Batch {
  batchId: string;
  mode: string;
  jobs: BatchJob[];
  requestId: string | null;
  [key: string]: unknown;
}

/** A detected scene. Times are seconds. */
export interface Scene {
  index: number;
  startTime: number;
  endTime: number;
  description: string | null;
  objects: string[];
  colorPalette: string[];
  shotType: string | null;
  shotAngle: string | null;
  [key: string]: unknown;
}

export interface TranscriptSegment {
  startTime: number;
  endTime: number;
  text: string;
  /** An entry of `speakers`, or `null` when diarization did not attribute the segment. */
  speaker: string | null;
  [key: string]: unknown;
}

export interface TranscriptTrack {
  trackIndex: number;
  trackName: string | null;
  status: string | null;
  language: string | null;
  speakers: string[];
  text: string;
  segments: TranscriptSegment[];
  errorCode: string | null;
  [key: string]: unknown;
}

export interface Transcript {
  jobId: string;
  language: string;
  speakers: string[];
  text: string;
  segments: TranscriptSegment[];
  /** Multi-track jobs fetched without `track`. */
  tracks: TranscriptTrack[];
  trackIndex: number | null;
  trackName: string | null;
  requestId: string | null;
  [key: string]: unknown;
}

/** What `process()` resolves to. A stage that did not run gives `null`. */
export interface ProcessResult {
  job: Job;
  transcript: Transcript | null;
  scenes: Scene[] | null;
}

export interface ApiQuota {
  /** `false` when credits could not be read right now (other fields `null`). */
  available: boolean;
  balanceCents: number | null;
  heldCents: number | null;
  availableCents: number | null;
  payAsYouGo: boolean | null;
  monthUsageSeconds: number | null;
  tier: string | null;
  volumeThresholdSeconds: number | null;
  [key: string]: unknown;
}

export interface Quota {
  api: ApiQuota;
  requestId: string | null;
  [key: string]: unknown;
}

/** US cents per footage-hour, per stage. */
export interface PricingTier {
  visionCentsPerHour: number;
  transcriptCentsPerHour: number;
  volumeVisionCentsPerHour: number;
  volumeTranscriptCentsPerHour: number;
  allCentsPerHour: number;
  volumeAllCentsPerHour: number;
  [key: string]: unknown;
}

/** `raw` is the camera-RAW price tier. */
export interface Pricing {
  currency: string;
  unit: string;
  standard: PricingTier;
  raw: PricingTier;
  volumeThresholdSeconds: number;
  minBillableSeconds: number;
  rounding: string | null;
  requestId: string | null;
  [key: string]: unknown;
}

export interface PriceEstimate {
  cents: number;
  usd: number;
  currency: string;
  billableSeconds: number;
  durationSeconds: number | null;
  tier: string;
  mode: string;
  audioTracks: number;
  priorUsageSeconds: number;
  requestId: string | null;
  [key: string]: unknown;
}

export interface Formats {
  standard: string[];
  audioOnly: string[];
  raw: { r3d: boolean; braw: boolean; arri: boolean; [key: string]: unknown };
  rawExtensions: Record<string, string>;
  blocked: string[];
  unknownExtensions: string | null;
  limits: {
    standardMaxBytes: number | null;
    rawMaxBytes: number | null;
    maxDurationSec: number | null;
    uploadUrlExpirySeconds: number | null;
    [key: string]: unknown;
  };
  requestId: string | null;
  [key: string]: unknown;
}

/** A verified webhook. `id` is the `webhook-id` header: dedupe on it. */
export interface WebhookEvent {
  id: string;
  type: "job.completed" | "job.failed" | "job.cancelled" | "webhook.test" | (string & {});
  timestamp: string;
  data: Job;
  links: Record<string, string>;
  [key: string]: unknown;
}

export interface WebhookDelivery {
  id: string;
  jobId: string;
  eventType: string;
  urlHost: string | null;
  status: string;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  disabled: boolean;
  deliveredAt: string | null;
  createdAt: string | null;
  [key: string]: unknown;
}

export interface WebhookTestResult {
  delivered: boolean;
  /** Receiver status; 0 when there was no response. */
  statusCode: number;
  latencyMs: number | null;
  error: string | null;
  requestId: string | null;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------------------
// Lenient readers: a wrong type is treated as absent.

const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (d: Raw, k: string, dflt = ""): string => (typeof d[k] === "string" ? (d[k] as string) : dflt);
const optStr = (d: Raw, k: string): string | null => (typeof d[k] === "string" ? (d[k] as string) : null);
const optNum = (d: Raw, k: string): number | null =>
  typeof d[k] === "number" && Number.isFinite(d[k]) ? (d[k] as number) : null;
const num = (d: Raw, k: string, dflt = 0): number => optNum(d, k) ?? dflt;
const optBool = (d: Raw, k: string): boolean | null => (typeof d[k] === "boolean" ? (d[k] as boolean) : null);
const bool = (d: Raw, k: string): boolean => optBool(d, k) ?? false;
const obj = (d: Raw, k: string): Raw => (isObj(d[k]) ? (d[k] as Raw) : {});
const optObj = (d: Raw, k: string): Raw | null => (isObj(d[k]) ? (d[k] as Raw) : null);
const strList = (d: Raw, k: string): string[] =>
  Array.isArray(d[k]) ? (d[k] as unknown[]).filter((x): x is string => typeof x === "string") : [];
const objList = (d: Raw, k: string): Raw[] => (Array.isArray(d[k]) ? (d[k] as unknown[]).filter(isObj) : []);
const strMap = (d: Raw, k: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj(d, k))) if (typeof value === "string") out[key] = value;
  return out;
};

const LEGACY_STATES: Record<string, string> = { uploading: "awaiting_upload" };
const TERMINAL = new Set<string>(TERMINAL_STATES);

export function parseJobError(d: Raw): JobError {
  return { ...d, code: str(d, "code"), message: str(d, "message"), stage: optStr(d, "stage") };
}

function parseStage(d: Raw): Stage {
  const err = optObj(d, "error");
  return {
    ...d,
    status: str(d, "status"),
    startedAt: optStr(d, "startedAt"),
    completedAt: optStr(d, "completedAt"),
    error: err ? parseJobError(err) : null,
  };
}

function parseUploadTarget(d: Raw): UploadTarget {
  return {
    url: str(d, "uploadUrl"),
    method: str(d, "uploadMethod", "PUT"),
    headers: strMap(d, "uploadHeaders"),
    resumableUrl: optStr(d, "resumableUploadUrl"),
    expiresInSeconds: num(d, "expiresInSeconds"),
    maxUploadBytes: num(d, "maxUploadBytes"),
    audioUploadUrl: optStr(d, "audioUploadUrl"),
    audioTrackUploadUrls: objList(d, "audioTrackUploadUrls").map((x) => ({
      index: num(x, "index"),
      uploadUrl: str(x, "uploadUrl"),
    })),
    audioUploadHeaders: strMap(d, "audioUploadHeaders"),
  };
}

export function parseJob(d: Raw, requestId: string | null = null): Job {
  const rawState = str(d, "state");
  const state = LEGACY_STATES[rawState] ?? rawState;
  const stages = obj(d, "stages");
  const format = obj(d, "format");
  const err = optObj(d, "error");
  const billing = optObj(d, "billing");
  return {
    ...d,
    jobId: str(d, "jobId"),
    state,
    status: str(d, "status"),
    processingMode: str(d, "processingMode"),
    format: {
      ...format,
      tier: str(format, "tier"),
      container: optStr(format, "container"),
      extension: optStr(format, "extension"),
    },
    stages: {
      ...stages,
      ingest: parseStage(obj(stages, "ingest")),
      vision: parseStage(obj(stages, "vision")),
      transcript: parseStage(obj(stages, "transcript")),
    },
    error: err ? parseJobError(err) : null,
    metadata: strMap(d, "metadata"),
    links: strMap(d, "links"),
    originalFilename: optStr(d, "originalFilename"),
    source: optStr(d, "source"),
    durationSeconds: optNum(d, "durationSeconds"),
    batchId: optStr(d, "batchId"),
    createdAt: optStr(d, "createdAt"),
    updatedAt: optStr(d, "updatedAt"),
    completedAt: optStr(d, "completedAt"),
    billing: billing
      ? {
          ...billing,
          tier: str(billing, "tier"),
          currency: str(billing, "currency"),
          billableSeconds: optNum(billing, "billableSeconds"),
          estimatedCents: optNum(billing, "estimatedCents"),
          chargedCents: optNum(billing, "chargedCents"),
        }
      : null,
    estimatedCompletionTimeSeconds: optNum(d, "estimatedCompletionTimeSeconds"),
    audioTrackCount: optNum(d, "audioTrackCount"),
    audioTracksCompleted: optNum(d, "audioTracksCompleted"),
    audioTrackNames: strList(d, "audioTrackNames"),
    clipCount: optNum(d, "clipCount"),
    continuousShoot: optBool(d, "continuousShoot"),
    upload: typeof d.uploadUrl === "string" ? parseUploadTarget(d) : null,
    requestId,
    isTerminal: TERMINAL.has(state),
    isComplete: state === "completed",
  };
}

export function parseBatch(d: Raw, requestId: string | null): Batch {
  return {
    ...d,
    batchId: str(d, "batchId"),
    mode: str(d, "mode"),
    jobs: objList(d, "jobs").map((j) => ({ ...parseJob(j), index: num(j, "index") })),
    requestId,
  };
}

export function parseScene(d: Raw): Scene {
  return {
    ...d,
    index: num(d, "index"),
    startTime: optNum(d, "startTime") ?? num(d, "startTs"),
    endTime: optNum(d, "endTime") ?? num(d, "endTs"),
    description: optStr(d, "description"),
    objects: strList(d, "objects"),
    colorPalette: strList(d, "colorPalette"),
    shotType: optStr(d, "shotType"),
    shotAngle: optStr(d, "shotAngle"),
  };
}

export function parseSegment(d: Raw): TranscriptSegment {
  let speaker: string | null;
  if ("speaker" in d) {
    speaker = optStr(d, "speaker");
  } else {
    const tag = optNum(d, "speakerTag");
    speaker = tag !== null ? `Speaker ${tag}` : null;
  }
  return { ...d, startTime: num(d, "startTime"), endTime: num(d, "endTime"), text: str(d, "text"), speaker };
}

function segmentsAndText(d: Raw): [TranscriptSegment[], string] {
  const segments = objList(d, "segments").map(parseSegment);
  const text = optStr(d, "text") ?? segments.map((s) => s.text).join(" ");
  return [segments, text];
}

function parseTrack(d: Raw): TranscriptTrack {
  const [segments, text] = segmentsAndText(d);
  return {
    ...d,
    trackIndex: num(d, "trackIndex"),
    trackName: optStr(d, "trackName"),
    status: optStr(d, "status"),
    language: optStr(d, "language"),
    speakers: strList(d, "speakers"),
    text,
    segments,
    errorCode: optStr(d, "errorCode"),
  };
}

export function parseTranscript(d: Raw, requestId: string | null = null): Transcript {
  const [segments, text] = segmentsAndText(d);
  return {
    ...d,
    jobId: str(d, "jobId"),
    language: str(d, "language"),
    speakers: strList(d, "speakers"),
    text,
    segments,
    tracks: objList(d, "tracks").map(parseTrack),
    trackIndex: optNum(d, "trackIndex"),
    trackName: optStr(d, "trackName"),
    requestId,
  };
}

export function parseQuota(d: Raw, requestId: string | null): Quota {
  const a = obj(d, "api");
  return {
    ...d,
    api: {
      ...a,
      available: bool(a, "available"),
      balanceCents: optNum(a, "balanceCents"),
      heldCents: optNum(a, "heldCents"),
      availableCents: optNum(a, "availableCents"),
      payAsYouGo: optBool(a, "payAsYouGo"),
      monthUsageSeconds: optNum(a, "monthUsageSeconds"),
      tier: optStr(a, "tier"),
      volumeThresholdSeconds: optNum(a, "volumeThresholdSeconds"),
    },
    requestId,
  };
}

function parsePricingTier(d: Raw): PricingTier {
  return {
    ...d,
    visionCentsPerHour: num(d, "visionCentsPerHour"),
    transcriptCentsPerHour: num(d, "transcriptCentsPerHour"),
    volumeVisionCentsPerHour: num(d, "volumeVisionCentsPerHour"),
    volumeTranscriptCentsPerHour: num(d, "volumeTranscriptCentsPerHour"),
    allCentsPerHour: num(d, "allCentsPerHour"),
    volumeAllCentsPerHour: num(d, "volumeAllCentsPerHour"),
  };
}

export function parsePricing(d: Raw, requestId: string | null): Pricing {
  return {
    ...d,
    currency: str(d, "currency"),
    unit: str(d, "unit"),
    standard: parsePricingTier(obj(d, "standard")),
    raw: parsePricingTier(obj(d, "raw")),
    volumeThresholdSeconds: num(d, "volumeThresholdSeconds"),
    minBillableSeconds: num(d, "minBillableSeconds"),
    rounding: optStr(d, "rounding"),
    requestId,
  };
}

export function parsePriceEstimate(d: Raw, requestId: string | null): PriceEstimate {
  return {
    ...d,
    cents: num(d, "cents"),
    usd: num(d, "usd"),
    currency: str(d, "currency"),
    billableSeconds: num(d, "billableSeconds"),
    durationSeconds: optNum(d, "durationSeconds"),
    tier: str(d, "tier"),
    mode: str(d, "mode"),
    audioTracks: num(d, "audioTracks"),
    priorUsageSeconds: num(d, "priorUsageSeconds"),
    requestId,
  };
}

export function parseFormats(d: Raw, requestId: string | null): Formats {
  const raw = obj(d, "raw");
  const limits = obj(d, "limits");
  return {
    ...d,
    standard: strList(d, "standard"),
    audioOnly: strList(d, "audioOnly"),
    raw: { ...raw, r3d: bool(raw, "r3d"), braw: bool(raw, "braw"), arri: bool(raw, "arri") },
    rawExtensions: strMap(d, "rawExtensions"),
    blocked: strList(d, "blocked"),
    unknownExtensions: optStr(d, "unknownExtensions"),
    limits: {
      ...limits,
      standardMaxBytes: optNum(limits, "standardMaxBytes"),
      rawMaxBytes: optNum(limits, "rawMaxBytes"),
      maxDurationSec: optNum(limits, "maxDurationSec"),
      uploadUrlExpirySeconds: optNum(limits, "uploadUrlExpirySeconds"),
    },
    requestId,
  };
}

export function parseWebhookEvent(d: Raw, id: string): WebhookEvent {
  return {
    ...d,
    id,
    type: str(d, "type"),
    timestamp: str(d, "timestamp"),
    data: parseJob(obj(d, "data")),
    links: strMap(d, "links"),
  };
}

export function parseWebhookDelivery(d: Raw): WebhookDelivery {
  return {
    ...d,
    id: str(d, "id"),
    jobId: str(d, "jobId"),
    eventType: str(d, "eventType"),
    urlHost: optStr(d, "urlHost"),
    status: str(d, "status"),
    attempts: num(d, "attempts"),
    lastStatus: optNum(d, "lastStatus"),
    lastError: optStr(d, "lastError"),
    disabled: bool(d, "disabled"),
    deliveredAt: optStr(d, "deliveredAt"),
    createdAt: optStr(d, "createdAt"),
  };
}

export function parseWebhookTestResult(d: Raw, requestId: string | null): WebhookTestResult {
  return {
    ...d,
    delivered: bool(d, "delivered"),
    statusCode: num(d, "statusCode"),
    latencyMs: optNum(d, "latencyMs"),
    error: optStr(d, "error"),
    requestId,
  };
}

export { isObj };
