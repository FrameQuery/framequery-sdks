/** Errors become `isError` tool results: "<CODE>: <message> (<docUrl>). What to do: <hint>". */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { APIConnectionError, APIError, APITimeoutError, ResultsUnavailableError, UploadError } from "framequery";

export const KEYS_URL = "https://www.framequery.com/profile/api-keys";
const README_URL = "https://github.com/framequery/framequery-sdks/tree/master/mcp";
export const DOCS = {
  configuration: `${README_URL}#configuration`,
  limits: `${README_URL}#limits`,
  localFiles: `${README_URL}#local-files`,
  tools: `${README_URL}#tools`,
} as const;

/** A failure detected by the MCP server itself (configuration, limits, arguments). */
export class ToolError extends Error {
  override name = "ToolError";
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string,
    readonly docUrl: string | null = null,
  ) {
    super(message);
  }
}

export function missingKeyError(): ToolError {
  return new ToolError(
    "API_KEY_MISSING",
    "FRAMEQUERY_API_KEY is not set.",
    `Get a key at ${KEYS_URL} and add FRAMEQUERY_API_KEY to the env of this MCP server, then restart the client.`,
    DOCS.configuration,
  );
}

/** What to do, per API error code (the DX review's error table, one line each). */
const HINTS: Record<string, string> = {
  INVALID_REQUEST: "Fix the argument and call the tool again.",
  INVALID_URL:
    "Pass a direct https link to the file, or a Google Drive or Dropbox share link. Pages such as YouTube cannot be processed: download the file and pass its local path.",
  URL_NOT_ALLOWED: "Use a publicly reachable URL: private, local and metadata addresses are refused.",
  INVALID_CALLBACK_URL: "Use a public HTTPS callback URL.",
  UNAUTHORIZED: `Check FRAMEQUERY_API_KEY in this MCP server's config (get or rotate the key at ${KEYS_URL}).`,
  INSUFFICIENT_SCOPE: "This key may not do that; contact FrameQuery support.",
  ACCOUNT_SUSPENDED: "The account is suspended or one of its payments is disputed; contact FrameQuery support.",
  INSUFFICIENT_CREDITS: `Top up API credits at ${KEYS_URL}, then call the tool again. Hours from a FrameQuery desktop app plan don't count for the API.`,
  NOT_FOUND: "Check the jobId (list_jobs shows recent jobs).",
  RESULTS_UNAVAILABLE: "Do not retry: this output will never exist. get_job shows which stages ran.",
  JOB_NOT_CANCELLABLE: "Nothing to cancel: the job has already finished.",
  IDEMPOTENCY_IN_PROGRESS: "The same submission is still being created; call the tool again in a few seconds.",
  RESULTS_NOT_READY: "That stage is still running: call wait_for_job, then try again.",
  FILE_TOO_LARGE: "The file is over the size limit for its format tier; trim or compress it.",
  UNSUPPORTED_FORMAT: "Use a video or audio file FFmpeg can decode (camera RAW only where enabled).",
  IDEMPOTENCY_BODY_MISMATCH: "This source was submitted with different options in the last 24 h; use the same options.",
  RATE_LIMITED: "Wait for the Retry-After period, then call the tool again.",
  TOO_MANY_ACTIVE_JOBS: "Wait for running jobs to finish (wait_for_job), then submit again.",
  THROTTLED:
    "New jobs are paused, often because many recent URLs could not be downloaded. Check them, wait for the Retry-After period, then try again.",
  INTERNAL_ERROR: "Retry later; quote the request id to FrameQuery support if it persists.",
  SERVICE_UNAVAILABLE: "Retry after the Retry-After period.",
};

interface Described {
  code: string;
  message: string;
  docUrl: string | null;
  hint: string;
  requestId: string | null;
}

function describe(err: unknown): Described {
  if (err instanceof ToolError) {
    return { code: err.code, message: err.message, docUrl: err.docUrl, hint: err.hint, requestId: null };
  }
  if (err instanceof APIError) {
    let code: string;
    if (err.code) code = err.code;
    else if (err instanceof APITimeoutError) code = "TIMEOUT";
    else if (err instanceof APIConnectionError) code = "CONNECTION_ERROR";
    else if (err.status === 401) code = "UNAUTHORIZED";
    else code = err.status ? `HTTP_${err.status}` : "API_ERROR";
    let hint = HINTS[code] ?? "Check the message; retry if the failure looks temporary.";
    if (code === "TIMEOUT" || code === "CONNECTION_ERROR") {
      hint = "The FrameQuery API could not be reached; check the network (and FRAMEQUERY_BASE_URL), then retry.";
    }
    let message = err.message.replace(/\.$/, "");
    if (err.param) message += ` (param: ${err.param})`;
    if (err instanceof ResultsUnavailableError && err.reason) message += ` (reason: ${err.reason})`;
    if (err.retryAfter !== null) hint += ` Retry after ${Math.ceil(err.retryAfter)} s.`;
    return { code, message, docUrl: err.docUrl, hint, requestId: err.requestId };
  }
  if (err instanceof UploadError) {
    return {
      code: "UPLOAD_FAILED",
      message: err.message,
      docUrl: DOCS.localFiles,
      hint: "Call process_video again with the same file: it reuses the job and retries the upload.",
      requestId: null,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: "MCP_INTERNAL_ERROR",
    message,
    docUrl: null,
    hint: "This is a bug in @framequery/mcp; please report it.",
    requestId: null,
  };
}

/** One line: `<CODE>: <message> (<docUrl>). What to do: <hint>`. */
export function errorText(err: unknown): string {
  const d = describe(err);
  const doc = d.docUrl ? ` (${d.docUrl})` : "";
  const req = d.requestId ? ` Request id: ${d.requestId}.` : "";
  return `${d.code}: ${d.message.replace(/\.$/, "")}${doc}. What to do: ${d.hint}${req}`;
}

export function errorCode(err: unknown): string {
  return describe(err).code;
}

/** The `isError` result (no `structuredContent`: clients validate it against the success schema). */
export function errorResult(err: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: errorText(err) }] };
}
