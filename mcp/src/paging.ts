/**
 * Paging of results the API returns whole (`/transcript`, `/scenes`): by item, within a character
 * budget (transcripts) or a count (scenes), optionally restricted to a time range. Cursors are
 * `seg:<n>` (text/json transcripts), `cue:<n>` (srt/vtt) and `scene:<n>`: the index of the next item.
 */

import type { Scene, Transcript } from "framequery";

import { ToolError } from "./errors.js";
import { clock } from "./format.js";

export interface TimeRange {
  startSeconds?: number | undefined;
  endSeconds?: number | undefined;
}

interface Timed {
  start: number;
  end: number;
}

/** Overlaps `[startSeconds, endSeconds)`. */
export function inRange(item: Timed, range: TimeRange): boolean {
  const { startSeconds: a, endSeconds: b } = range;
  if (a !== undefined && !(item.end > a || item.start >= a)) return false;
  if (b !== undefined && !(item.start < b)) return false;
  return true;
}

export type CursorKind = "seg" | "cue" | "scene";

export function parseCursor(cursor: string | undefined, kind: CursorKind, tool: string): number {
  if (cursor === undefined || cursor === "") return 0;
  const m = /^(seg|cue|scene):(\d+)$/.exec(cursor.trim());
  if (!m || m[1] !== kind) {
    throw new ToolError(
      "INVALID_CURSOR",
      `"${cursor}" is not a ${tool} cursor${m ? " for this format" : ""}`,
      `Pass the nextCursor of the previous ${tool} call unchanged (same format), or omit cursor to start at the beginning.`,
    );
  }
  return Number(m[2]);
}

export interface Unit extends Timed {
  text: string;
}

export interface Page<T> {
  items: T[];
  /** Index of the first item of the next page, or `null`. */
  next: number | null;
}

function cutText<U extends Unit>(u: U, room: number): U {
  return { ...u, text: `${u.text.slice(0, Math.max(1, room - 1))}…` };
}

/**
 * Items from `from` in `range`, while the joined text (plus `overhead`) fits `maxChars`. A single
 * item larger than the whole budget is shortened with `cut` rather than returning an empty page.
 */
export function pageByChars<U extends Unit>(
  units: U[],
  from: number,
  range: TimeRange,
  maxChars: number,
  sep: string,
  overhead = 0,
  cut: (u: U, room: number) => U = cutText,
): Page<U> {
  const items: U[] = [];
  let used = overhead;
  let i = from;
  for (; i < units.length; i++) {
    const u = units[i] as U;
    if (!inRange(u, range)) continue;
    const cost = u.text.length + (items.length ? sep.length : 0);
    if (used + cost > maxChars) {
      if (items.length === 0) {
        items.push(cut(u, maxChars - used));
        i++;
      }
      break;
    }
    items.push(u);
    used += cost;
  }
  return { items, next: nextInRange(units, i, range) };
}

/** Up to `limit` items from `from` in `range`. */
export function pageByCount<T extends Timed>(items: T[], from: number, range: TimeRange, limit: number): Page<T> {
  const out: T[] = [];
  let i = from;
  for (; i < items.length && out.length < limit; i++) {
    const item = items[i] as T;
    if (inRange(item, range)) out.push(item);
  }
  return { items: out, next: nextInRange(items, i, range) };
}

function nextInRange(items: Timed[], from: number, range: TimeRange): number | null {
  for (let i = from; i < items.length; i++) if (inRange(items[i] as Timed, range)) return i;
  return null;
}

// ---------------------------------------------------------------------------------------
// Transcripts

export interface Line extends Timed {
  speaker: string | null;
  text: string;
  track: number | null;
}

/** The segments of a transcript; a multi-track transcript read without `track` merges its tracks by time. */
export function transcriptLines(t: Transcript): { lines: Line[]; speakers: string[]; language: string } {
  if (t.segments.length > 0 || t.tracks.length === 0) {
    return {
      lines: t.segments.map((s) => ({
        start: s.startTime,
        end: s.endTime,
        speaker: s.speaker,
        text: s.text,
        track: null,
      })),
      speakers: t.speakers,
      language: t.language,
    };
  }
  const lines: Line[] = [];
  const speakers: string[] = [];
  for (const tr of t.tracks) {
    const name = tr.trackName || `Track ${tr.trackIndex}`;
    if (tr.speakers.length === 0) speakers.push(name);
    for (const sp of tr.speakers) speakers.push(`${name} / ${sp}`);
    for (const s of tr.segments) {
      lines.push({
        start: s.startTime,
        end: s.endTime,
        speaker: s.speaker ? `${name} / ${s.speaker}` : name,
        text: s.text,
        track: tr.trackIndex,
      });
    }
  }
  lines.sort((a, b) => a.start - b.start); // stable: ties keep track order
  return { lines, speakers, language: t.language || t.tracks.find((tr) => tr.language)?.language || "" };
}

/** `[mm:ss.s] Speaker: text` */
export function compactLine(l: Line): string {
  return `[${clock(l.start)}] ${l.speaker ? `${l.speaker}: ` : ""}${l.text}`;
}

export function jsonLine(l: Line): string {
  const o: Record<string, unknown> = { startTime: l.start, endTime: l.end, speaker: l.speaker, text: l.text };
  if (l.track !== null) o.track = l.track;
  return JSON.stringify(o);
}

// ---------------------------------------------------------------------------------------
// SRT / WebVTT documents rendered by the server

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;

function toSeconds(stamp: string): number | null {
  const m = TIME.exec(stamp);
  if (!m) return null;
  const [, h, mm, ss, frac] = m;
  return Number(h ?? 0) * 3600 + Number(mm) * 60 + Number(ss) + Number((frac ?? "0").padEnd(3, "0")) / 1000;
}

/** Splits a caption file into its header (WebVTT) and cues. Blocks without a timing line are dropped. */
export function parseCaptions(doc: string): { header: string | null; cues: Unit[] } {
  const blocks = doc
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((b) => b.replace(/^\n+|\s+$/g, ""))
    .filter(Boolean);
  let header: string | null = null;
  const cues: Unit[] = [];
  for (const block of blocks) {
    if (header === null && cues.length === 0 && block.startsWith("WEBVTT")) {
      header = block;
      continue;
    }
    if (block.startsWith("STYLE") && header !== null && cues.length === 0) {
      header += `\n\n${block}`;
      continue;
    }
    const timing = block.split("\n").find((l) => l.includes("-->"));
    if (!timing) continue;
    const [left = "", right = ""] = timing.split("-->");
    const start = toSeconds(left);
    if (start === null) continue;
    cues.push({ start, end: toSeconds(right) ?? start, text: block });
  }
  return { header, cues };
}

// ---------------------------------------------------------------------------------------
// Scenes

export const SCENE_FIELDS = ["description", "objects", "colorPalette", "shotType", "shotAngle"] as const;
export type SceneField = (typeof SCENE_FIELDS)[number];

export interface SceneOut {
  index: number;
  startTime: number;
  endTime: number;
  description?: string | null;
  objects?: string[];
  colorPalette?: string[];
  shotType?: string | null;
  shotAngle?: string | null;
}

export function pickScene(s: Scene, fields: readonly SceneField[]): SceneOut {
  const out: SceneOut = { index: s.index, startTime: s.startTime, endTime: s.endTime };
  for (const f of fields) {
    if (f === "objects") out.objects = s.objects;
    else if (f === "colorPalette") out.colorPalette = s.colorPalette;
    else if (f === "description") out.description = s.description;
    else if (f === "shotType") out.shotType = s.shotType;
    else out.shotAngle = s.shotAngle;
  }
  return out;
}

/** `#12 [01:02.3-01:10.0] wide · A man crosses the street · objects: car, tree` */
export function sceneLine(s: SceneOut): string {
  const parts: string[] = [];
  if (s.shotType) parts.push(s.shotType);
  if (s.shotAngle) parts.push(s.shotAngle);
  if (s.description) parts.push(s.description);
  if (s.objects?.length) parts.push(`objects: ${s.objects.join(", ")}`);
  if (s.colorPalette?.length) parts.push(`palette: ${s.colorPalette.join(" ")}`);
  return `#${s.index} [${clock(s.startTime)}-${clock(s.endTime)}]${parts.length ? ` ${parts.join(" · ")}` : ""}`;
}
