/** Runtime detection without importing anything: Node, Deno, Bun, edge runtimes, browsers. */

import { VERSION } from "./version.js";

interface ProcessLike {
  env?: Record<string, string | undefined>;
  versions?: Record<string, string | undefined>;
  version?: string;
  platform?: string;
}

interface DenoLike {
  env?: { get(name: string): string | undefined };
  version?: { deno?: string };
  build?: { os?: string };
}

const g = globalThis as unknown as {
  process?: ProcessLike;
  Deno?: DenoLike;
  Bun?: { version?: string };
  window?: { document?: unknown };
  document?: unknown;
  navigator?: { userAgent?: string };
  importScripts?: unknown;
};

export function readEnv(name: string): string | undefined {
  try {
    const v = g.process?.env?.[name];
    if (v) return v;
  } catch {
    // ignore
  }
  try {
    const v = g.Deno?.env?.get(name);
    if (v) return v;
  } catch {
    // Deno without --allow-env
  }
  return undefined;
}

/** True in a browser page or a browser web worker (not Node, Deno, Bun or edge runtimes). */
export function isBrowser(): boolean {
  if (g.Deno !== undefined || g.Bun !== undefined || g.process?.versions?.node) return false;
  return (
    (typeof g.window !== "undefined" && typeof g.window?.document !== "undefined") ||
    typeof g.importScripts === "function"
  );
}

function runtimeDescription(): string {
  if (g.Bun?.version) return `bun ${g.Bun.version}; ${g.process?.platform ?? "unknown"}`;
  if (g.Deno?.version?.deno) return `deno ${g.Deno.version.deno}; ${g.Deno.build?.os ?? "unknown"}`;
  const node = g.process?.versions?.node;
  if (node) return `node ${node}; ${g.process?.platform ?? "unknown"}`;
  return `${g.navigator?.userAgent ? "edge" : "unknown"}; unknown`;
}

export const USER_AGENT = `framequery-typescript/${VERSION} (${runtimeDescription()})`;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** An AbortSignal that fires after `ms` (undefined where the runtime lacks `AbortSignal.timeout`). */
export function timeoutSignal(ms: number): AbortSignal | undefined {
  const timeout = (AbortSignal as { timeout?: (ms: number) => AbortSignal }).timeout;
  return typeof timeout === "function" ? timeout.call(AbortSignal, ms) : undefined;
}

/**
 * Import a Node built-in (`fs`, `url`, `crypto`) at runtime, only on the code paths that need it
 * (file-path uploads). The comments keep browser bundlers from trying to resolve it.
 */
export async function importNodeModule<T>(name: "fs" | "url" | "crypto"): Promise<T> {
  switch (name) {
    case "fs":
      return (await import(/* webpackIgnore: true */ /* @vite-ignore */ "node:fs")) as unknown as T;
    case "url":
      return (await import(/* webpackIgnore: true */ /* @vite-ignore */ "node:url")) as unknown as T;
    default:
      return (await import(/* webpackIgnore: true */ /* @vite-ignore */ "node:crypto")) as unknown as T;
  }
}

// ---------------------------------------------------------------------------------------
// Logging (DESIGN.md section 2.1)

export type LogLevel = "off" | "error" | "warn" | "info" | "debug";

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const LEVELS: Record<LogLevel, number> = { off: 0, error: 1, warn: 2, info: 3, debug: 4 };

export class Log {
  constructor(
    private readonly logger: Logger,
    private readonly level: LogLevel,
  ) {}

  static resolveLevel(level: LogLevel | undefined): LogLevel {
    if (level) return level;
    const env = readEnv("FRAMEQUERY_LOG")?.toLowerCase();
    if (env === "warning") return "warn";
    return env && env in LEVELS ? (env as LogLevel) : "off";
  }

  enabled(level: Exclude<LogLevel, "off">): boolean {
    return LEVELS[this.level] >= LEVELS[level];
  }

  debug(message: string): void {
    if (this.enabled("debug")) this.logger.debug(`[framequery] ${message}`);
  }
  info(message: string): void {
    if (this.enabled("info")) this.logger.info(`[framequery] ${message}`);
  }
  warn(message: string): void {
    if (this.enabled("warn")) this.logger.warn(`[framequery] ${message}`);
  }
}
