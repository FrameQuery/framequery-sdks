# FrameQuery SDKs

Client libraries for the [FrameQuery API](https://framequery.com): scene detection, frame captions
and transcripts for any video or audio file. Upload a file (or pass a URL), wait, read typed results.

| Language | Package | Install | Version |
|---|---|---|---|
| [Python](./python) | `framequery` | `pip install framequery` | 0.2.0 |
| [TypeScript / JavaScript](./typescript) | `framequery` | `npm install framequery` | 0.2.0 |
| [Go](./go) | `github.com/framequery/framequery-go` | `go get github.com/framequery/framequery-go` | 0.2.0 |
| [Rust](./rust) | `framequery` | `cargo add framequery` | 0.2.0 |
| [Ruby](./ruby) | `framequery` | `gem install framequery` | 0.2.0 (CI-tested) |
| [MCP server](./mcp) | `@framequery/mcp` | `npx -y @framequery/mcp` | 0.1.0 |

Every SDK implements [DESIGN.md](./DESIGN.md): the same resources, method names, errors, retry,
polling and upload behaviour, in each language's idiom. Python and TypeScript are the reference
implementations; Go, Rust and Ruby are ports of them, and every package's test suite runs every case
of the shared [conformance fixtures](./conformance). The Ruby port is verified in CI (Ruby 3.1-3.4).

## Quickstart

```bash
export FRAMEQUERY_API_KEY=YOUR_API_KEY
```

### Python

```python
from framequery import FrameQuery

fq = FrameQuery()  # reads FRAMEQUERY_API_KEY
result = fq.process("interview.mp4")  # or an https:// URL: upload, wait, fetch results

print(result.transcript.text if result.transcript else "(no speech)")
for scene in result.scenes or []:
    print(f"{scene.start_time:.1f}s  {scene.description}")
```

### TypeScript

```ts
import FrameQuery from "framequery";

const fq = new FrameQuery(); // reads FRAMEQUERY_API_KEY
const result = await fq.process("./interview.mp4"); // or an https:// URL: upload, wait, fetch results

console.log(result.transcript?.text ?? "(no speech)");
for (const scene of result.scenes ?? []) {
  console.log(`${scene.startTime.toFixed(1)}s  ${scene.description}`);
}
```

### Go

```go
c := framequery.NewClient() // reads FRAMEQUERY_API_KEY
res, err := c.Process(ctx, "interview.mp4", nil) // or an https:// URL: upload, wait, fetch results
if err != nil {
	log.Fatal(err)
}
if res.Transcript != nil {
	fmt.Println(res.Transcript.Text)
}
for _, s := range res.Scenes {
	fmt.Printf("%.1fs  %s
", s.StartTime, s.Description)
}
```

### Rust

```rust
let client = framequery::Client::from_env()?; // reads FRAMEQUERY_API_KEY
let result = client.process("interview.mp4").await?; // or an https:// URL: upload, wait, fetch results

if let Some(t) = &result.transcript {
    println!("{}", t.text);
}
for scene in result.scenes.unwrap_or_default() {
    println!("{:.1}s  {}", scene.start_time, scene.description.unwrap_or_default());
}
```

### Ruby

```ruby
client = FrameQuery::Client.new # reads FRAMEQUERY_API_KEY
result = client.process("interview.mp4") # or an https:// URL: upload, wait, fetch results

puts result.transcript ? result.transcript.text : "(no speech)"
(result.scenes || []).each { |scene| puts format("%.1fs  %s", scene.start_time, scene.description) }
```

Every SDK also covers URL jobs, batches, resumable uploads straight to cloud storage, auto-paging
job lists, server-rendered SRT/VTT/TXT transcripts, price estimates (no key needed), credits, typed
errors with stable codes, automatic retries with idempotency keys, and Standard Webhooks
verification. See each package's README.

## MCP server (Claude Desktop, Claude Code, Cursor)

[`@framequery/mcp`](./mcp) is a Model Context Protocol server built on the TypeScript SDK. It gives
AI assistants nine tools (`process_video`, `wait_for_job`, `get_job`, `get_transcript`, `get_scenes`,
`list_jobs`, `get_balance`, `estimate_cost`, `cancel_job`) with paged results, an upload directory
allowlist and per-session spend, duration and concurrency limits.

```bash
claude mcp add --env FRAMEQUERY_API_KEY=YOUR_API_KEY --transport stdio framequery -- npx -y @framequery/mcp
```

See [mcp/README.md](./mcp/README.md) for Claude Desktop and Cursor configuration, the tool reference
and the limits.

## Specification and tests

* [DESIGN.md](./DESIGN.md): the normative cross-language design (naming, models, errors, retries,
  polling, uploads, pagination, webhooks), derived from the API's OpenAPI document
  (`GET https://api.framequery.com/v1/api/openapi.json`), which wins on any disagreement.
* [conformance/](./conformance): language-neutral JSON fixtures (errors, job states, pagination,
  polling, pricing, requests, retries, transcript parsing, uploads, webhooks). Every SDK's test
  suite runs every case of every file.

## License

MIT
