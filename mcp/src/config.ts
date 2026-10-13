/** Configuration from the environment (README "Configuration"). Never throws: problems are reported per tool call. */

import { delimiter } from "node:path";

export const DEFAULT_MAX_SPEND_CENTS = 2000;
export const DEFAULT_MAX_JOB_MINUTES = 180;
export const DEFAULT_MAX_ACTIVE_JOBS = 3;

export interface Config {
  /** `FRAMEQUERY_API_KEY`. Required by every tool except `estimate_cost`. */
  apiKey: string | undefined;
  /** `FRAMEQUERY_BASE_URL` (default: the SDK's production URL). */
  baseURL: string | undefined;
  /** `FRAMEQUERY_ALLOWED_DIRS`; `null` when unset (then the client's roots, else the working directory). */
  allowedDirs: string[] | null;
  /** `FRAMEQUERY_MAX_SPEND_CENTS`: cap on the estimated cost of every job this process submits. */
  maxSpendCents: number;
  /** `FRAMEQUERY_MAX_JOB_MINUTES`: longer footage is cancelled as soon as its duration is known. */
  maxJobMinutes: number;
  /** `FRAMEQUERY_MAX_ACTIVE_JOBS`: unfinished jobs this process may have at once. */
  maxActiveJobs: number;
  /** `FRAMEQUERY_READ_ONLY`: hides `process_video` and `cancel_job`. */
  readOnly: boolean;
  /** Working directory (the last-resort upload allowlist). */
  cwd: string;
  /** Invalid values, one sentence each. Every tool call fails with them until they are fixed. */
  problems: string[];
}

type Env = Record<string, string | undefined>;

function value(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

function integer(env: Env, name: string, dflt: number, min: number, problems: string[]): number {
  const raw = value(env, name);
  if (raw === undefined) return dflt;
  if (!/^\d+$/.test(raw) || Number(raw) < min) {
    problems.push(`${name} must be a whole number ≥ ${min} (got "${raw}").`);
    return dflt;
  }
  return Number(raw);
}

const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["0", "false", "no", "off"]);

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): Config {
  const problems: string[] = [];
  const dirs = value(env, "FRAMEQUERY_ALLOWED_DIRS");
  let readOnly = false;
  const ro = value(env, "FRAMEQUERY_READ_ONLY")?.toLowerCase();
  if (ro !== undefined) {
    if (TRUE.has(ro)) readOnly = true;
    else if (!FALSE.has(ro)) {
      readOnly = true; // fail safe
      problems.push(`FRAMEQUERY_READ_ONLY must be true or false (got "${ro}").`);
    }
  }
  return {
    apiKey: value(env, "FRAMEQUERY_API_KEY"),
    baseURL: value(env, "FRAMEQUERY_BASE_URL"),
    allowedDirs: dirs
      ? dirs
          .split(delimiter)
          .map((d) => d.trim())
          .filter(Boolean)
      : null,
    maxSpendCents: integer(env, "FRAMEQUERY_MAX_SPEND_CENTS", DEFAULT_MAX_SPEND_CENTS, 0, problems),
    maxJobMinutes: integer(env, "FRAMEQUERY_MAX_JOB_MINUTES", DEFAULT_MAX_JOB_MINUTES, 1, problems),
    maxActiveJobs: integer(env, "FRAMEQUERY_MAX_ACTIVE_JOBS", DEFAULT_MAX_ACTIVE_JOBS, 1, problems),
    readOnly,
    cwd,
    problems,
  };
}
