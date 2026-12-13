# @framequery/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for the
[FrameQuery API](https://framequery.com). It lets Claude Desktop, Claude Code, Cursor and other MCP
clients process video and audio: timestamped scenes (captions, objects, shot types) and
speaker-labelled transcripts, from a public URL or a local file.

It runs locally over stdio (`npx -y @framequery/mcp`), is built on the
[`framequery`](../typescript) TypeScript SDK, and needs Node.js 20 or newer and a FrameQuery API key
(from [framequery.com/profile/api-keys](https://www.framequery.com/profile/api-keys), once the account has
API credits). API credits are separate from the FrameQuery desktop app: its plans don't include the API.

```text
You:    Summarise https://example.com/keynote.mp4 and list the product demos with timestamps.
Claude: process_video → wait_for_job (until done) → get_transcript + get_scenes → answer
```

## Install

### Claude Desktop

Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows:
`%APPDATA%\Claude\`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "framequery": {
      "command": "npx",
      "args": ["-y", "@framequery/mcp"],
      "env": {
        "FRAMEQUERY_API_KEY": "YOUR_API_KEY",
        "FRAMEQUERY_ALLOWED_DIRS": "/Users/you/Movies"
      }
    }
  }
}
```

On Windows (native, not WSL) wrap `npx` in `cmd` and separate directories with `;`:

```json
{
  "mcpServers": {
    "framequery": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@framequery/mcp"],
      "env": {
        "FRAMEQUERY_API_KEY": "YOUR_API_KEY",
        "FRAMEQUERY_ALLOWED_DIRS": "C:\\Users\\you\\Videos;D:\\Footage"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add framequery -- npx -y @framequery/mcp
```

The server needs `FRAMEQUERY_API_KEY`; pass it with `--env` (keep an option such as `--transport`
between `--env` and the server name):

```bash
claude mcp add --env FRAMEQUERY_API_KEY=YOUR_API_KEY --transport stdio --scope user framequery -- npx -y @framequery/mcp
```

For a project-shared `.mcp.json`, keep the key in each developer's environment:

```json
{
  "mcpServers": {
    "framequery": {
      "command": "npx",
      "args": ["-y", "@framequery/mcp"],
      "env": { "FRAMEQUERY_API_KEY": "${FRAMEQUERY_API_KEY}" }
    }
  }
}
```

### Cursor

Add the same `mcpServers` object as for Claude Desktop to `~/.cursor/mcp.json` (all projects) or
`.cursor/mcp.json` (one project).

## Configuration

Everything is configured through environment variables in the client's server entry.

| Variable | Default | Meaning |
|---|---|---|
| `FRAMEQUERY_API_KEY` | none | API key. Required by every tool except `estimate_cost`. Without it the server still starts and each keyed tool answers `API_KEY_MISSING` with a link to get a key. Never logged. |
| `FRAMEQUERY_BASE_URL` | `https://api.framequery.com/v1/api` | API base URL (staging or a proxy). |
| `FRAMEQUERY_ALLOWED_DIRS` | the client's roots, else the working directory | Directories local files may be uploaded from, separated by `:` (`;` on Windows). See [Local files](#local-files). |
| `FRAMEQUERY_MAX_SPEND_CENTS` | `2000` ($20) | Cap on the estimated cost of all jobs this server process submits. See [Limits](#limits). |
| `FRAMEQUERY_MAX_JOB_MINUTES` | `180` | Footage longer than this is cancelled as soon as its duration is known. |
| `FRAMEQUERY_MAX_ACTIVE_JOBS` | `3` | Unfinished jobs this server process may have at once. |
| `FRAMEQUERY_READ_ONLY` | `false` | `true` hides `process_video` and `cancel_job`: browse jobs and results without spending. |
| `FRAMEQUERY_LOG` | off | SDK request logging (`debug`, `info`, `warn`), written to stderr. |

An invalid value (for example `FRAMEQUERY_MAX_SPEND_CENTS=lots`) does not crash the server: every
tool answers `CONFIG_INVALID` naming the variable until it is fixed. An invalid
`FRAMEQUERY_READ_ONLY` counts as `true`. Logs go to stderr only (stdout carries the protocol).

## Tools

| Tool | What it does | Billable | Annotations |
|---|---|---|---|
| `process_video` | Submit a URL or a local file; returns the job at once | **yes** | `openWorldHint`, `idempotentHint` |
| `wait_for_job` | Wait up to 50 s for a job, with progress notifications | no | `readOnlyHint` |
| `get_job` | State, per-stage status, error, duration and cost | no | `readOnlyHint` |
| `get_transcript` | Transcript page: compact text by default; JSON, SRT or VTT on request | no | `readOnlyHint` |
| `get_scenes` | Scene page with selectable fields | no | `readOnlyHint` |
| `list_jobs` | Recent jobs, newest first | no | `readOnlyHint` |
| `get_balance` | Credits, holds, month usage and this server's limits | no | `readOnlyHint` |
| `estimate_cost` | Exact price for a duration (no API key needed) | no | `readOnlyHint` |
| `cancel_job` | Cancel a job (completed stages stay charged) | no | `destructiveHint` |

Every tool declares an `outputSchema` and returns `structuredContent` plus a text block. The text
block is a one-line summary, except for `get_transcript` and `get_scenes`, where it also carries the
page itself so clients that ignore structured output still see the results. Job-returning tools
include a `next` field: one sentence telling the model what to do next.

### `process_video`

| Argument | Type | Default | |
|---|---|---|---|
| `source` | string | required | `https` URL of the media file or a Google Drive or Dropbox share link (FrameQuery fetches it), or an absolute local path / `file:` URL inside the allowed directories |
| `mode` | `all` \| `transcript` \| `vision` | `all` | `all` = scenes + transcript, $1.50 per footage-hour on standard formats; single-stage modes cost less, camera RAW more |
| `metadata` | object | none | Up to 16 string values echoed on the job (keys 1–40 characters, values ≤ 512) |

```json
{ "source": "https://example.com/keynote.mp4", "mode": "all", "metadata": { "project": "launch" } }
```

```json
{
  "jobId": "4b9f0c1e-2d4a-4c6b-9a51-0f3e8d7c6b5a",
  "state": "queued",
  "done": false,
  "processingMode": "all",
  "stages": { "ingest": "pending", "vision": "pending", "transcript": "pending" },
  "fileName": "keynote.mp4",
  "durationSeconds": null,
  "estimatedCostCents": 13,
  "chargedCents": null,
  "estimatedCompletionAt": null,
  "error": null,
  "upload": null,
  "metadata": { "project": "launch" },
  "createdAt": "2026-10-13T12:00:00Z",
  "notice": null,
  "next": "Queued: FrameQuery is fetching the media. Call wait_for_job (each call waits up to 50 s)."
}
```

It never waits for processing. A local file is uploaded **in the background** (streamed, resumable
above 32 MiB) while the tool returns at once with `state: "awaiting_upload"` and an `upload`
progress object; keep the client open until the upload finishes. Calling it again with the same
source and options returns the same job instead of creating (and billing) a second one; if the
background upload failed, that call retries it.

### `wait_for_job`

`{ "jobId": "…", "timeoutSeconds": 50 }` (1–50, default 50). Polls the job (backing off, and never
past the deadline) and returns the same job summary as `process_video` as soon as the job is
terminal. If it is still running at the deadline it returns it with `done: false` and a `next`
hint to call again, so a call never outlives the client's request timeout. When the client sends a
`progressToken`, the server emits `notifications/progress`: `total` is the number of stages the
mode runs (ingest + vision and/or transcript), `progress` counts completed stages (a running stage
counts one half; an upload fills the first half step), and `message` reads like `"vision running"`.

### `get_job`

`{ "jobId": "…" }`. The job summary only; results are never embedded (use the two tools below).

### `get_transcript`

| Argument | Default | |
|---|---|---|
| `jobId` | required | |
| `format` | `text` | `text`: `[mm:ss.s] Speaker: text` lines; `json`: an array of `{startTime, endTime, speaker, text}`; `srt` / `vtt`: the caption files the API renders |
| `maxChars` | `24000` | Page size in characters, 1,000–100,000 (≈ 6k tokens by default; a one-hour transcript is about three pages) |
| `cursor` | none | `nextCursor` of the previous page (same format) |
| `startSeconds`, `endSeconds` | none | Only segments overlapping that time range |
| `track` | none | One audio track of a multi-track job. Without it the tracks are merged by time and each line is labelled `Track name / Speaker N`; `srt`/`vtt` need it on multi-track jobs |

```json
{ "jobId": "…", "maxChars": 24000 }
```

```json
{
  "jobId": "…", "format": "text", "track": null, "language": "en",
  "speakers": ["Speaker 1", "Speaker 2"],
  "content": "[00:12.4] Speaker 1: Welcome everyone to today's product reveal.\n[00:19.2] Speaker 1: …",
  "items": 212, "totalItems": 640, "fromSeconds": 12.4, "toSeconds": 1203.9,
  "nextCursor": "seg:212", "truncated": true
}
```

### `get_scenes`

| Argument | Default | |
|---|---|---|
| `jobId` | required | |
| `limit` | `60` | Scenes per page, 1–200 |
| `cursor` | none | `nextCursor` of the previous page |
| `startSeconds`, `endSeconds` | none | Only scenes overlapping that time range |
| `fields` | `["description", "objects", "shotType"]` | Any of `description`, `objects`, `colorPalette`, `shotType`, `shotAngle` (index and times are always included) |

```json
{ "jobId": "…", "startSeconds": 600, "endSeconds": 900, "fields": ["description", "shotType"] }
```

```json
{
  "jobId": "…", "totalScenes": 31,
  "scenes": [{ "index": 58, "startTime": 598.2, "endTime": 611.0, "description": "A presenter holds up a phone on stage.", "shotType": "medium" }],
  "nextCursor": null
}
```

### `list_jobs`

`{ "state": "completed", "limit": 20, "cursor": "…" }` (all optional; `state` is one of `queued`,
`awaiting_upload`, `processing`, `completed`, `failed`, `cancelled`, `expired`; `limit` 1–50) →
`{ jobs: [{ jobId, state, done, fileName, processingMode, durationSeconds, createdAt, errorCode, metadata }], hasMore, nextCursor }`.

### `get_balance`

`{}` →

```json
{
  "available": true, "availableCents": 4820, "balanceCents": 5000, "heldCents": 180,
  "payAsYouGo": false, "monthUsageHours": 12.4, "tier": "standard",
  "topUpUrl": "https://www.framequery.com/profile/api-keys",
  "session": { "estimatedSpendCents": 150, "maxSpendCents": 2000, "activeJobs": 1, "maxActiveJobs": 3, "maxJobMinutes": 180 }
}
```

### `estimate_cost`

`{ "durationSeconds": 2700, "mode": "all", "tier": "standard", "audioTracks": 1 }` →
`{ cents: 113, usd: "1.13", currency, durationSeconds, billableSeconds, mode, tier, audioTracks, withinLimits, session }`.
The price comes from the API's billing code (per second, 30 s minimum). `withinLimits` says whether
this server's spend and duration limits would accept such a job now. No API key needed.

### `cancel_job`

`{ "jobId": "…" }` → the job summary. Allowed while a job is awaiting upload, queued or processing;
stages that already completed stay charged and readable, nothing else is charged.

## Local files

`process_video` uploads a local file only if its real path (symlinks resolved) is inside an allowed
directory:

1. `FRAMEQUERY_ALLOWED_DIRS`, when set;
2. otherwise the client's [roots](https://modelcontextprotocol.io/specification/2025-11-25/client/roots),
   when the client provides them (refreshed when they change);
3. otherwise the server's working directory, unless that is a filesystem root (`/`, `C:\`), which
   is never used as a default: set `FRAMEQUERY_ALLOWED_DIRS` instead.

Paths must be absolute (`~` is expanded). `..` escapes and symlinks pointing outside are refused,
and a missing file outside the allowlist gets the same `PATH_NOT_ALLOWED` answer as an existing one.
Before creating a job the extension and size are checked against the API's `GET /formats` (blocked
types, camera RAW formats not enabled, size caps). The file is streamed straight to cloud storage
from this machine; it is never read into memory and never passes through the model. URLs are fetched
by FrameQuery's servers (which refuse private and local addresses); this server never downloads
media itself.

## Limits

These guard against a model spending more than you meant. They count the jobs this server process
submitted and reset when it restarts (the client restarts it when you restart the client).

* **Spend** (`FRAMEQUERY_MAX_SPEND_CENTS`, default $20): new jobs are refused with
  `SPEND_LIMIT_REACHED` once the estimated cost of the session's jobs reaches the cap. The duration
  of a file is only known once FrameQuery has probed it, so as soon as it is known the job is priced
  exactly (`GET /pricing/estimate`); if it would take the total past the cap, the job is cancelled
  (normally before any billable stage completes) and the job's `notice` says why. Finished jobs
  count with their actual charge, so a cancelled or failed job frees its budget.
* **Duration** (`FRAMEQUERY_MAX_JOB_MINUTES`, default 180): footage longer than this is cancelled as
  soon as its duration is known (normally before any billable stage completes, so it costs nothing).
* **Concurrency** (`FRAMEQUERY_MAX_ACTIVE_JOBS`, default 3): `ACTIVE_JOB_LIMIT_REACHED` while that
  many of the session's jobs are unfinished.
* The server checks new jobs in the background until their duration is known, so these limits apply
  even when the model never asks about the job again.
* **Retries never double-bill**: every create carries an idempotency key derived from the source
  (URL, or real path + size + modification time), the mode and the metadata, so a repeated call
  within 24 hours returns the original job.
* **Request time**: no tool blocks on processing; `wait_for_job` returns within its `timeoutSeconds`
  (≤ 50 s), under the 60 s default request timeout of MCP clients.
* **Token budget**: defaults keep results under about 8k tokens (24,000-character transcript pages,
  60 scenes with three fields), below Claude Code's 10k-token warning.

## Errors

Failures come back as tool results with `isError: true` and one line of text:

```text
<CODE>: <message> (<docUrl>). What to do: <hint>
```

for example `INSUFFICIENT_CREDITS: Insufficient credits (https://www.framequery.com/docs/errors#INSUFFICIENT_CREDITS). What to do: Top up API credits at https://www.framequery.com/profile/api-keys, then call the tool again. Hours from a FrameQuery desktop app plan don't count for the API.`
API errors keep the API's stable code (`NOT_FOUND`, `RESULTS_NOT_READY`, `RATE_LIMITED`, …, with
`Retry after N s` when the API sent `Retry-After`). Codes from this server:

| Code | Meaning |
|---|---|
| `API_KEY_MISSING` | `FRAMEQUERY_API_KEY` is not set |
| `CONFIG_INVALID` | An environment variable has an invalid value |
| `SOURCE_INVALID` | Not an https URL or an absolute path to a regular file |
| `PATH_NOT_ALLOWED` | The file is outside the allowed directories (or local uploads are disabled) |
| `FILE_NOT_FOUND` / `FILE_UNREADABLE` | The file does not exist or cannot be read |
| `SPEND_LIMIT_REACHED` | `FRAMEQUERY_MAX_SPEND_CENTS` reached |
| `ACTIVE_JOB_LIMIT_REACHED` | `FRAMEQUERY_MAX_ACTIVE_JOBS` reached |
| `UPLOAD_FAILED` | The background upload failed (call `process_video` again to retry) |
| `INVALID_CURSOR` / `INVALID_RANGE` | A cursor from another tool or format; an empty time range |
| `CONNECTION_ERROR` / `TIMEOUT` | The API could not be reached |

## Development

The repository root has a private `package.json` that makes `mcp/` an npm workspace and links the
local SDK as a `file:typescript` dev dependency, so `framequery` resolves to
[`../typescript`](../typescript) during development while the published `package.json` still
declares `"framequery": "^0.2.0"`. `typescript/` is not a workspace member: it keeps its own
lockfile and CI.

```bash
(cd typescript && npm ci && npm run build)   # the SDK, consumed from its dist/
npm ci                                       # at the repo root: links framequery, installs mcp/
npm run typecheck -w @framequery/mcp
npm run lint -w @framequery/mcp
npm test -w @framequery/mcp
npm run build -w @framequery/mcp             # dist/cli.js is the bin
```

Rebuild the SDK after changing it. Tests drive the server through the MCP SDK's in-memory transport
against a fake FrameQuery API injected through the `framequery` client's `fetch` option. To try the
built server in a client, point the client at `node /path/to/mcp/dist/cli.js` instead of `npx`.

## License

MIT
