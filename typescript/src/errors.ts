/** Error hierarchy (DESIGN.md section 6). */

import type { Job } from "./models.js";

export const ERROR_DOCS_URL = "https://framequery.com/docs/errors#";

/** Base class of every error the SDK throws. */
export class FrameQueryError extends Error {
  override name: string = "FrameQueryError";
}

export interface APIErrorInit {
  status?: number | null;
  code?: string | null;
  docUrl?: string | null;
  param?: string | null;
  requestId?: string | null;
  retryAfter?: number | null;
  body?: Record<string, unknown> | null;
  headers?: Record<string, string>;
}

/** A failed API call. Also the fallback for unknown codes and statuses. */
export class APIError extends FrameQueryError {
  override name: string = "APIError";
  /** HTTP status; `null` for connection errors. */
  readonly status: number | null;
  /** Stable error code (e.g. `RATE_LIMITED`); `null` when the response had none. */
  readonly code: string | null;
  readonly docUrl: string | null;
  /** Request field that is wrong (JSON path), when one is. */
  readonly param: string | null;
  readonly requestId: string | null;
  /** `Retry-After` in seconds. */
  readonly retryAfter: number | null;
  /** Decoded JSON error body. */
  readonly body: Record<string, unknown> | null;
  readonly headers: Record<string, string>;

  constructor(message: string, init: APIErrorInit = {}) {
    super(message);
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.docUrl = init.docUrl ?? null;
    this.param = init.param ?? null;
    this.requestId = init.requestId ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.body = init.body ?? null;
    this.headers = init.headers ?? {};
  }
}

/** 400 / 413 / 415 / 422: fix the request (`param` names the field). */
export class InvalidRequestError extends APIError {
  override name = "InvalidRequestError";
}
/** 401, or no API key configured (thrown locally before any network I/O). */
export class AuthenticationError extends APIError {
  override name = "AuthenticationError";
}
/** 402: buy API credits or use a pay-as-you-go plan. */
export class InsufficientCreditsError extends APIError {
  override name = "InsufficientCreditsError";
}
/** 403: account suspended. */
export class PermissionDeniedError extends APIError {
  override name = "PermissionDeniedError";
}
/** 404 `NOT_FOUND`. */
export class NotFoundError extends APIError {
  override name = "NotFoundError";
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** 404 `RESULTS_UNAVAILABLE`: the stage's output will never exist. Stop polling. */
export class ResultsUnavailableError extends APIError {
  override name = "ResultsUnavailableError";
  readonly reason: string | null;
  readonly state: string | null;
  readonly stage: string | null;
  readonly stageStatus: string | null;
  readonly errorCode: string | null;
  readonly trackIndex: number | null;

  constructor(message: string, init: APIErrorInit = {}) {
    super(message, init);
    const b = init.body ?? {};
    this.reason = strOrNull(b.reason);
    this.state = strOrNull(b.state);
    this.stage = strOrNull(b.stage);
    this.stageStatus = strOrNull(b.stageStatus);
    this.errorCode = strOrNull(b.errorCode);
    this.trackIndex = Number.isInteger(b.trackIndex) ? (b.trackIndex as number) : null;
  }
}

/** 409: `JOB_NOT_CANCELLABLE` or `IDEMPOTENCY_IN_PROGRESS`. */
export class ConflictError extends APIError {
  override name = "ConflictError";
}

/** 409 `RESULTS_NOT_READY`: the stage may still complete. Retry after `retryAfter`. */
export class ResultsNotReadyError extends APIError {
  override name = "ResultsNotReadyError";
  readonly state: string | null;
  readonly stage: string | null;
  readonly stageStatus: string | null;

  constructor(message: string, init: APIErrorInit = {}) {
    super(message, init);
    const b = init.body ?? {};
    this.state = strOrNull(b.state);
    this.stage = strOrNull(b.stage);
    this.stageStatus = strOrNull(b.stageStatus);
  }
}

/** 429: `RATE_LIMITED`, `TOO_MANY_ACTIVE_JOBS` or `THROTTLED` (see `retryAfter`). */
export class RateLimitError extends APIError {
  override name = "RateLimitError";
}
/** 5xx. */
export class InternalServerError extends APIError {
  override name = "InternalServerError";
}
/** No HTTP response: DNS, TCP, TLS or a reset connection. */
export class APIConnectionError extends APIError {
  override name = "APIConnectionError";
  constructor(message = "Connection error.", init: APIErrorInit = {}) {
    super(message, init);
  }
}
/** The request timed out. */
export class APITimeoutError extends APIConnectionError {
  override name = "APITimeoutError";
  constructor(message = "Request timed out.", init: APIErrorInit = {}) {
    super(message, init);
  }
}

/** `process()`: the job ended `failed` or `expired`. Completed stages stay readable. */
export class JobFailedError extends FrameQueryError {
  override name = "JobFailedError";
  readonly job: Job;
  readonly code: string | null;
  readonly stage: string | null;

  constructor(job: Job) {
    const err = job.error;
    const code = err?.code ?? (job.state === "expired" ? "EXPIRED" : null);
    super(`Job ${job.jobId} ${job.state}${code ? ` (${code})` : ""}${err?.message ? `: ${err.message}` : ""}`);
    this.job = job;
    this.code = code;
    this.stage = err?.stage ?? null;
  }
}

/** `process()`: the job was cancelled. */
export class JobCancelledError extends FrameQueryError {
  override name = "JobCancelledError";
  readonly job: Job;
  constructor(job: Job) {
    super(`Job ${job.jobId} was cancelled`);
    this.job = job;
  }
}

/** `jobs.wait()` / `process()` reached its deadline. `job` is the last Job seen. */
export class WaitTimeoutError extends FrameQueryError {
  override name = "WaitTimeoutError";
  readonly job: Job;
  constructor(job: Job, timeoutMs?: number | null) {
    super(`Job ${job.jobId} still ${job.state || "unknown"}${timeoutMs != null ? ` after ${timeoutMs} ms` : ""}`);
    this.job = job;
  }
}

/** The direct upload to Google Cloud Storage failed. */
export class UploadError extends FrameQueryError {
  override name = "UploadError";
  /** Last HTTP status, or `null` when storage never answered. */
  readonly status: number | null;
  /** Byte offset storage had confirmed. */
  readonly offset: number;
  constructor(message: string, init: { status?: number | null; offset?: number } = {}) {
    super(message);
    this.status = init.status ?? null;
    this.offset = init.offset ?? 0;
  }
}

export type WebhookVerificationReason =
  | "missing_header"
  | "invalid_timestamp"
  | "timestamp_too_old"
  | "timestamp_too_new"
  | "invalid_secret"
  | "invalid_signature"
  | "invalid_payload";

/** A webhook failed verification; `reason` says why. */
export class WebhookVerificationError extends FrameQueryError {
  override name = "WebhookVerificationError";
  readonly reason: WebhookVerificationReason;
  constructor(message: string, reason: WebhookVerificationReason) {
    super(message);
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------------------
// Response -> error mapping (DESIGN.md section 6.3)

type APIErrorClass = new (message: string, init?: APIErrorInit) => APIError;

const CODE_CLASSES: Record<string, APIErrorClass> = {
  INVALID_REQUEST: InvalidRequestError,
  INVALID_URL: InvalidRequestError,
  URL_NOT_ALLOWED: InvalidRequestError,
  INVALID_CALLBACK_URL: InvalidRequestError,
  FILE_TOO_LARGE: InvalidRequestError,
  UNSUPPORTED_FORMAT: InvalidRequestError,
  IDEMPOTENCY_BODY_MISMATCH: InvalidRequestError,
  UNAUTHORIZED: AuthenticationError,
  INSUFFICIENT_CREDITS: InsufficientCreditsError,
  INSUFFICIENT_SCOPE: PermissionDeniedError,
  ACCOUNT_SUSPENDED: PermissionDeniedError,
  NOT_FOUND: NotFoundError,
  RESULTS_UNAVAILABLE: ResultsUnavailableError,
  JOB_NOT_CANCELLABLE: ConflictError,
  IDEMPOTENCY_IN_PROGRESS: ConflictError,
  RESULTS_NOT_READY: ResultsNotReadyError,
  RATE_LIMITED: RateLimitError,
  TOO_MANY_ACTIVE_JOBS: RateLimitError,
  THROTTLED: RateLimitError,
  INTERNAL_ERROR: InternalServerError,
  SERVICE_UNAVAILABLE: InternalServerError,
};

const STATUS_CLASSES: Record<number, APIErrorClass> = {
  400: InvalidRequestError,
  401: AuthenticationError,
  402: InsufficientCreditsError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  413: InvalidRequestError,
  415: InvalidRequestError,
  422: InvalidRequestError,
  429: RateLimitError,
};

export function errorClassFor(status: number, code: string | null): APIErrorClass {
  if (code !== null && Object.hasOwn(CODE_CLASSES, code)) {
    return CODE_CLASSES[code] as APIErrorClass;
  }
  const byStatus = STATUS_CLASSES[status];
  if (byStatus) return byStatus;
  return status >= 500 ? InternalServerError : APIError;
}

/** `Retry-After` in seconds: delta-seconds (fractions allowed) or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value == null) return null;
  const v = value.trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
  if (!/[a-z]/i.test(v)) return null; // HTTP dates always name the weekday/month
  const when = Date.parse(v);
  if (Number.isNaN(when)) return null;
  return Math.max(0, (when - now) / 1000);
}

export function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/** Build the typed error for a non-2xx response. */
export function makeAPIError(status: number, headers: Headers, text: string): APIError {
  let body: Record<string, unknown> | null = null;
  if (text.trim()) {
    try {
      const decoded: unknown = JSON.parse(text);
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
        body = decoded as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
  }
  let message: string;
  let code: string | null = null;
  let docUrl: string | null = null;
  let param: string | null = null;
  let requestId: string | null = null;
  if (body) {
    message = strOrNull(body.error) || `HTTP ${status}`;
    code = strOrNull(body.code);
    docUrl = strOrNull(body.docUrl);
    param = strOrNull(body.param);
    requestId = strOrNull(body.requestId);
  } else {
    const snippet = text.trim().slice(0, 200);
    message = snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
  }
  if (docUrl === null && code) docUrl = ERROR_DOCS_URL + code;
  if (requestId === null) requestId = headers.get("x-request-id") || null;
  const Cls = errorClassFor(status, code);
  return new Cls(message, {
    status,
    code,
    docUrl,
    param,
    requestId,
    retryAfter: parseRetryAfter(headers.get("retry-after")),
    body,
    headers: headersToRecord(headers),
  });
}
