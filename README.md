# mcp-mux

[![CI](https://github.com/Kanekiken20/mcp-mux/actions/workflows/ci.yml/badge.svg)](https://github.com/Kanekiken20/mcp-mux/actions/workflows/ci.yml)

Zero-runtime-dependency local MCP multiplexer and lazy tool router for MCP clients and upstream `stdio` servers. It shares supervised upstreams through a per-user local daemon, exposing three compact router tools instead of every upstream schema.

```mermaid
flowchart LR
  C1[MCP client] --> S1[stdio shim]
  C2[MCP client] --> S2[stdio shim]
  S1 -->|authenticated NDJSON IPC| D[mcp-mux daemon]
  S2 -->|authenticated NDJSON IPC| D
  D --> R[search / describe / call router]
  R --> U1[supervised stdio server]
  R --> U2[supervised stdio server]
```

## Quick Start

Requires Node.js 20 or newer.

1. `npx mcp-mux init` discovers configured local MCP servers and prints a generated config. Use `--write` to save the private default config.
2. `npx mcp-mux doctor` probes upstream health and reports tool counts and estimated schema token reduction.
3. Add `mcp-mux serve` as a stdio MCP server in your client configuration. It starts or joins the shared daemon automatically.

Manage the daemon with `mcp-mux status` and `mcp-mux stop`. `mcp-mux serve --passthrough` exposes upstream tools directly instead of the router tools.

## Design Decisions & Tradeoffs

- Local NDJSON IPC is protected by a per-endpoint random token; no network service or runtime package dependency is required.
- Router mode trades automatic full-schema visibility for `mcp_search`, `mcp_describe`, and `mcp_call`, reducing repeated context while retaining access to discovered tools.
- Upstreams are independent processes with restart backoff and circuit breaking. A failing server is isolated, though its tools are temporarily unavailable during recovery.
- This version supports MCP `stdio` and local IPC. Resources, prompts, sampling, and HTTP/SSE upstream transports are intentionally deferred.

## License

MIT — see [`LICENSE`](LICENSE).
