/** Local uploads: the directory allowlist (symlinks resolved, escapes rejected) and the `/formats` pre-check. */

import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Formats } from "framequery";

import { DOCS, ToolError } from "./errors.js";
import { bytes } from "./format.js";

export interface AllowedDirs {
  /** Real (symlink-resolved) absolute directories. */
  dirs: string[];
  /** Where they came from. */
  source: "FRAMEQUERY_ALLOWED_DIRS" | "client roots" | "working directory";
  /** As configured, for messages. */
  configured: string[];
}

export interface LocalFile {
  /** Real path of the file. */
  path: string;
  fileName: string;
  size: number;
  mtimeMs: number;
}

const ALLOWLIST_HINT =
  `Move the file into an allowed directory, or add its folder to FRAMEQUERY_ALLOWED_DIRS in this MCP server's env ` +
  `(separate several with "${delimiter}"), then restart the client.`;

export function isFilesystemRoot(dir: string): boolean {
  const abs = resolve(dir);
  return parse(abs).root === abs;
}

/** Real paths of the directories that exist (others are skipped). */
export async function realDirs(dirs: string[], base: string): Promise<string[]> {
  const out: string[] = [];
  for (const d of dirs) {
    try {
      const real = await realpath(resolve(base, expandHome(d)));
      if ((await stat(real)).isDirectory()) out.push(real);
    } catch {
      // missing or unreadable: not allowed
    }
  }
  return out;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return resolve(homedir(), p.slice(2));
  return p;
}

export function isInside(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  if (rel === "" || isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Resolves `source` (absolute path or file: URL) to a regular file inside the allowlist. */
export async function resolveLocalFile(source: string, allowed: AllowedDirs): Promise<LocalFile> {
  let p = source.trim();
  if (/^file:/i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch (e) {
      throw new ToolError(
        "SOURCE_INVALID",
        `"${source}" is not a valid file: URL (${(e as Error).message})`,
        "Pass an absolute local path or a public http(s) URL.",
        DOCS.localFiles,
      );
    }
  }
  p = expandHome(p);
  if (!isAbsolute(p)) {
    throw new ToolError(
      "SOURCE_INVALID",
      `"${source}" is neither an http(s) URL nor an absolute file path`,
      "Pass a public http(s) URL, or the absolute path of a local file.",
      DOCS.localFiles,
    );
  }
  if (allowed.dirs.length === 0) {
    const why =
      allowed.source === "working directory"
        ? `the server's working directory (${allowed.configured.join(", ")}) is the filesystem root, which is never used as a default`
        : `none of the configured directories exist (${allowed.configured.join(", ") || "none"})`;
    throw new ToolError(
      "PATH_NOT_ALLOWED",
      `Local uploads are disabled: ${why}`,
      `Set FRAMEQUERY_ALLOWED_DIRS in this MCP server's env to the folders it may upload from (separate several with "${delimiter}"), or pass a public http(s) URL instead.`,
      DOCS.localFiles,
    );
  }
  const outside = (target: string) =>
    new ToolError(
      "PATH_NOT_ALLOWED",
      `${p}${target !== p ? ` (really ${target})` : ""} is outside the directories this server may upload from (${allowed.source}: ${allowed.dirs.join(", ")})`,
      ALLOWLIST_HINT,
      DOCS.localFiles,
    );
  let real: string;
  try {
    real = await realpath(p);
  } catch (e) {
    // Paths outside the allowlist get the same answer whether or not they exist.
    const lexical = resolve(p);
    if (!allowed.dirs.some((d) => isInside(d, lexical))) throw outside(p);
    const code = (e as NodeJS.ErrnoException).code;
    throw new ToolError(
      code === "ENOENT" ? "FILE_NOT_FOUND" : "FILE_UNREADABLE",
      code === "ENOENT" ? `No such file: ${p}` : `Cannot read ${p} (${code ?? (e as Error).message})`,
      "Check the path (it must be absolute and exist on the machine running this MCP server).",
      DOCS.localFiles,
    );
  }
  if (!allowed.dirs.some((d) => isInside(d, real))) throw outside(real);
  const st = await stat(real);
  if (!st.isFile()) {
    throw new ToolError(
      "SOURCE_INVALID",
      `${p} is not a regular file`,
      "Pass the path of a video or audio file.",
      DOCS.localFiles,
    );
  }
  return { path: real, fileName: basename(p), size: st.size, mtimeMs: st.mtimeMs };
}

/** Refuses blocked extensions, disabled camera-RAW formats and oversize files before anything is created. */
export function checkFormat(file: LocalFile, formats: Formats): void {
  const ext = extname(file.fileName).slice(1).toLowerCase();
  const norm = (e: string) => e.replace(/^\./, "").toLowerCase();
  if (ext && formats.blocked.map(norm).includes(ext)) {
    throw new ToolError(
      "UNSUPPORTED_FORMAT",
      `.${ext} files are not accepted`,
      "Pass a video or audio file (any format FFmpeg can decode).",
      "https://www.framequery.com/docs/errors#UNSUPPORTED_FORMAT",
    );
  }
  const rawKind = Object.entries(formats.rawExtensions).find(([e]) => norm(e) === ext)?.[1];
  if (rawKind && formats.raw[rawKind] === false) {
    throw new ToolError(
      "UNSUPPORTED_FORMAT",
      `Camera RAW (${rawKind}) is not enabled for .${ext} files`,
      "Transcode the clip to a standard format (e.g. ProRes or H.264) and submit that.",
      "https://www.framequery.com/docs/errors#UNSUPPORTED_FORMAT",
    );
  }
  const limit = rawKind ? formats.limits.rawMaxBytes : formats.limits.standardMaxBytes;
  if (limit && file.size > limit) {
    throw new ToolError(
      "FILE_TOO_LARGE",
      `${file.fileName} is ${bytes(file.size)}, over the ${bytes(limit)} limit for ${rawKind ? "camera RAW" : "standard"} files`,
      "Trim or compress the file, or split it into parts.",
      "https://www.framequery.com/docs/errors#FILE_TOO_LARGE",
    );
  }
}
