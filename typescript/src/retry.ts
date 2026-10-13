/** Retry and polling policy (DESIGN.md sections 7 and 8). Times are milliseconds. */

import { APIConnectionError, type APIError } from "./errors.js";

export const DEFAULT_MAX_RETRIES = 3;
export const INITIAL_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 8000;
export const BACKOFF_JITTER = 0.25;
export const MAX_RETRY_AFTER_SECONDS = 60;

export const POLL_INITIAL_MS = 2000;
export const POLL_GROWTH = 1.5;
export const POLL_MIN_MS = 2000;
export const POLL_MAX_MS = 30000;

/** Jittered exponential backoff before retry `attempt` (1-based). */
export function backoffDelay(attempt: number): number {
  const base = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** (attempt - 1));
  return base * (1 - BACKOFF_JITTER * Math.random());
}

/**
 * Milliseconds to wait before retrying after `error` on attempt `attempt` (1-based), or `null`
 * to throw it now. `retrySafe` = GET, or a POST carrying an idempotency key.
 */
export function retryDelay(
  error: APIError,
  attempt: number,
  maxRetries: number,
  retrySafe: boolean,
  hasIdempotencyKey: boolean,
): number | null {
  if (attempt > maxRetries) return null;
  const status = error.status;
  let retryable: boolean;
  if (error instanceof APIConnectionError) retryable = retrySafe;
  else if (status === 429 || status === 503) retryable = true;
  else if (status === 409 && error.code === "IDEMPOTENCY_IN_PROGRESS") retryable = hasIdempotencyKey;
  else if (status === 408 || status === 500 || status === 502 || status === 504) retryable = retrySafe;
  else retryable = false;
  if (!retryable) return null;
  if (error.retryAfter !== null) {
    if (error.retryAfter > MAX_RETRY_AFTER_SECONDS) return null;
    return error.retryAfter * 1000;
  }
  return backoffDelay(attempt);
}

/** Interval before the next poll (before clamping to the deadline). */
export function nextPollInterval(
  etaSeconds: number | null,
  pollInterval: number | undefined,
  sleepsSoFar: number,
): number {
  if (pollInterval !== undefined) return Math.max(0, pollInterval);
  if (etaSeconds !== null && etaSeconds > 0) {
    return Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, (etaSeconds * 1000) / 3));
  }
  return Math.min(POLL_MAX_MS, POLL_INITIAL_MS * POLL_GROWTH ** sleepsSoFar);
}
