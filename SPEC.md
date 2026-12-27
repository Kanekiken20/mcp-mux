# `mcp-mux` — Technical Specification (v4)

## 1. Overview & Problem Solved

`mcp-mux` is a zero-runtime-dependency TypeScript (strict ESM, Node.js 20+, MIT-licensed) CLI and local multiplexing daemon that sits between MCP clients (Claude Code, Claude Desktop, Cursor, Windsurf) and upstream `stdio` MCP servers to solve three production pain points:

1. **Tool-schema context bloat:** Replaces 50–100+ upstream tool schemas dumped on every LLM turn with 3 compact meta-tools (`mcp_search`, `mcp_describe`, `mcp_call`) plus optional `pinnedTools`.
2. **Multi-session process explosion:** Multiplexes unlimited concurrent client shims (`mcp-mux serve`) over a single shared background daemon per `(user, config, cwd)` scope.
3. **Fragile `stdio` crashes:** Supervises upstream MCP servers with exponential backoff, circuit breaking, automatic MCP re-initialization, and OS-native process-tree cleanup without dropping connected clients.

## 2. Constraints, Stack & Packaging

- **Runtime & TypeScript:** Node.js `>=20.0.0`, `"type": "module"`, strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`).
- **Zero runtime dependencies:** `"dependencies": {}` in `package.json`. Use Node built-ins (`node:net`, `node:child_process`, `node:fs`, `node:crypto`, `node:os`, `node:path`, `node:test`, `node:assert/strict`) only. `devDependencies`: `typescript` and `@types/node` only. Commit `package-lock.json` so `npm ci` works deterministically in CI.
- **Packaging (`package.json`):**
  - `"license": "MIT"` (with root `LICENSE` file, Copyright (c) 2026 Ziyad Anwar).
  - `"bin": { "mcp-mux": "./dist/cli.js" }` (`src/cli.ts` starts with `#!/usr/bin/env node`).
  - `"files": ["dist", "LICENSE", "README.md"]`.
  - Dual tsconfigs: `tsconfig.json` compiles `src/` → `dist/` (`rootDir: "src"`, `outDir: "dist"`), `tsconfig.test.json` compiles `src/` + `test/` → `dist-test/` so `npm pack` only ships clean `dist/` artifacts.
  - Scripts:
    - `"build": "tsc -p tsconfig.json"`
    - `"build:test": "tsc -p tsconfig.test.json"`
    - `"prepack": "npm run build"`
    - `"test": "npm run build:test && node scripts/run-tests.mjs"` (cross-platform Node runner that recursively collects `*.test.js` under `dist-test/test` and spawns `process.execPath` with `['--test', ...files]`, guaranteeing `dash`/`cmd.exe` compatibility and never executing `helpers/mockMcpServer.js`).
- **Cross-platform:** Must build and pass 100% of unit & integration tests on `ubuntu-latest`, `windows-latest`, and `macos-latest`.

## 3. Configuration Schema & Resolution

Config lookup order for `serve` and `doctor` (and for `status`/`stop` when `--socket` / `MCP_MUX_SOCKET` is not explicitly provided — when `--socket` or `MCP_MUX_SOCKET` is given, `status` and `stop` skip config file resolution):
1. Explicit `--config <path>`
2. `./mcp-mux.json` (if present in `process.cwd()`)
3. User-private default:
   - POSIX: `$XDG_CONFIG_HOME/mcp-mux/config.json` (fallback `~/.config/mcp-mux/config.json`)
   - Windows: `%APPDATA%\mcp-mux\config.json`

Schema (`mcp-mux.json`):
```json
{
  "version": 1,
  "mode": "router",
  "idleTimeoutMs": 600000,
  "startupWaitMs": 3000,
  "initTimeoutMs": 15000,
  "callTimeoutMs": 120000,
  "maxMessageBytes": 16777216,
  "pinnedTools": ["github__create_issue"],
  "servers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_PERSONAL_ACCESS_TOKEN}" },
      "cwd": ".",
      "restart": {
        "initialBackoffMs": 500,
        "maxBackoffMs": 30000,
        "maxCrashesInWindow": 5,
        "crashWindowMs": 60000,
        "cooldownMs": 60000
      }
    }
  }
}
```
- **CWD semantics:** `servers[name].cwd` defaults to the client's `process.cwd()`. Relative `server.cwd` values resolve against the client's `process.cwd()`.
- **Environment expansion:** Upstream env is `{ ...process.env, ...expandedEnv }`. `${VAR_NAME}` placeholders expand from `process.env`; if unset, expand to `""` and surface a warning in `mcp-mux doctor` (and redacted daemon log).
- `mode`: `"router"` (default, 3 meta-tools + `pinnedTools`) or `"passthrough"` (all canonical tools exposed directly; CLI `--passthrough` overrides config).

## 4. Wire Framing, IPC Security & Daemon Lifecycle

### 4.1 Wire Framing (Both MCP Stdio and Daemon IPC)
- **Strict NDJSON:** `\n`-terminated UTF-8 JSON objects on output; `\r?\n`-tolerant streaming decoder on input (no LSP `Content-Length` headers).
- **Hard frame limit:** `maxMessageBytes` (default `16 MiB`), enforced **streamingly**: `NdjsonDecoder` tracks buffered bytes per line incrementally on each incoming chunk and transitions immediately to a discard-until-`\n` state upon exceeding `maxMessageBytes`, emitting a single oversize error once `\n` arrives (or on EOF). An oversized incoming line from an upstream logs a redacted error and isolates/restarts that upstream without crashing the daemon; an oversized client line returns JSON-RPC `-32600 Invalid Request`.
- **Malformed client frames:** Return JSON-RPC `-32700 Parse error` on invalid JSON and `-32600 Invalid Request` on non-object or batch array frames.
- **Upstream stdout noise tolerance:** If an upstream writes a non-JSON line to `stdout` (e.g., `npx` startup notice), log a redacted warning and skip the line instead of crashing the stream.

### 4.2 Daemon Scope Key, Run Directory & Auth Token
- **Safe username lookup:** Try `os.userInfo().username`; on `ERR_SYSTEM_ERROR` (UID-less containers), fall back to `process.env.USER || process.env.USERNAME || String(process.getuid?.() ?? 'unknown')`.
- **Resolved CWD signature:** Canonical `fs.realpathSync(process.cwd())` (fallback `path.resolve(process.cwd())`, lowercased on Windows).
- **Scope hash:** First **16 hex chars** of `SHA256(safeUsername + "\0" + canonicalConfigPath + "\0" + configContentHash + "\0" + resolvedCwdSignature)` (stays well under macOS's 104-byte `sun_path` limit).
- **Run directory & endpoints:**
  - POSIX run dir: `$XDG_RUNTIME_DIR/mcp-mux` (fallback `~/.mcp-mux/run`), created with mode `0700`.
  - Windows run dir: `%LOCALAPPDATA%\mcp-mux\run`.
  - Default IPC endpoint (overridable via `--socket <path>` or `MCP_MUX_SOCKET` on `serve`, `daemon`, `status`, and `stop`):
    - POSIX: `<runDir>/<hash>.sock` (`chmod 0600` strictly guarded by `process.platform !== 'win32'`).
    - Windows: `\\.\pipe\mcp-mux-<hash>`.
  - Normalize every IPC path before computing its token filename (`path.resolve(sock)` on POSIX; lowercase `\\.\pipe\...` on Windows), and use `tokenFile = path.join(runDir, SHA256(normalizedIpcPath).slice(0, 16) + '.token')` unconditionally for both default and custom `--socket` endpoints.
- **Per-daemon auth token with strict bind-first ordering:**
  1. Generate a 32-byte cryptographically random hex token **in memory**.
  2. Call `server.listen(ipcPath)` **first** (with incoming connections buffered/paused until step 4 completes).
  3. If `server.listen()` emits `EADDRINUSE` or `EACCES` (Windows pipe contention), probe the existing listener and exit `0` **without writing or deleting `.token`**.
  4. Only the winning daemon atomically writes `tokenFile` (write temp file in `<runDir>` mode `0600` + `fs.renameSync`), then begins accepting `hello` frames.
  5. Every IPC client must send `{ "kind": "hello", "token": "<hex>", ... }` first; daemon verifies with `crypto.timingSafeEqual` and immediately closes unauthorized connections.
  6. On shutdown, daemon only unlinks `tokenFile` if its current on-disk contents still equal this daemon's in-memory token.

### 4.3 Atomic Daemon Bootstrap, Logging & Shutdown
- When `serve` connects and receives `ENOENT`, `ECONNREFUSED`, or transient `hello_ack` mismatch during bootstrap:
  1. On POSIX, probe stale socket via connect before unlinking.
  2. Spawn detached daemon (`detached: true`, `stdio: 'ignore'`, `windowsHide: true`, `unref()`) resolving the CLI entrypoint via `fileURLToPath(new URL('../cli.js', import.meta.url))` and passing exact resolved `--config`, `--socket`, `--log-file <runDir>/<hash>.log`, and `cwd`.
  3. Retry connect **and re-read `tokenFile` from disk** with jittered backoff up to `5000ms`.
- **Daemon logs:** When `--log-file <path>` is passed (default for detached spawns), daemon writes redacted logs to that size-capped file (max 2 MiB rotating `.log.1`, mode `0600` on POSIX); otherwise foreground `daemon` writes redacted logs to `stderr`.
- **Clean teardown:**
  - Idle shutdown: when connected shims drop to `0`, start `idleTimeoutMs` timer (default `600000`, `0` disables), stop all upstream process trees, close IPC, unlink POSIX socket + own token file, and exit.
  - Signal handling: daemon handles `SIGINT` and `SIGTERM` with ordered teardown.
  - Shim handling: `serve` exits cleanly on `stdin` EOF and ignores `stdout` `EPIPE` without unhandled crashes.
  - Per-client disconnect cleanup: on shim socket close, daemon removes all routing entries for that client and sends `notifications/cancelled` for its in-flight upstream requests.

### 4.4 IPC Envelope Protocol
NDJSON objects on the local IPC socket:
- `{ "kind": "hello", "token": "...", "clientId": "...", "role": "shim" | "control", "mode": "router" | "passthrough" }`
- `{ "kind": "hello_ack", "ok": boolean, "error"?: "..." }`
- `{ "kind": "rpc", "payload": <JSON-RPC 2.0 object> }`
- `{ "kind": "control", "id": "...", "action": "status" | "stop" | "reset-circuit", "server"?: "..." }`
- `{ "kind": "control_result", "id": "...", "ok": boolean, "data"?: ..., "error"?: "..." }`

## 5. MCP Protocol Contract (v1 — Tools Capability)

- **Negotiation & client lifecycle:**
  - Supports MCP `protocolVersion` `2024-11-05` and `2025-03-26` (echoes client's supported version, fallback `2025-03-26`; accepts either version in upstream `InitializeResult`).
  - Advertises `{ tools: { listChanged: true } }` only (resources, prompts, sampling, and HTTP/SSE transports explicitly deferred to v2).
  - Absorbs client `initialize` and `notifications/initialized` locally (never forwards to upstreams) and answers client-initiated `ping` with `{}`.
  - Track per-shim `mcpInitialized: boolean`; ONLY broadcast `notifications/tools/list_changed` to shims where `mcpInitialized === true`.
- **Startup readiness wait:** On a client's first `tools/list`, wait up to `startupWaitMs` (default `3000ms`) for initial upstream discovery to finish (returning immediately once all upstreams finish or fail); slower servers emit `notifications/tools/list_changed` when ready.
- **Canonical tool naming & routing:**
  - Canonical name: `<server>__<tool>` sanitized to `^[a-zA-Z0-9_-]{1,64}$` with deterministic collision suffixing (`_<4-hex-hash>`).
  - Routing uses an explicit `Map<canonicalName, { server: string; upstreamTool: string }>` (never `name.split('__')`).
  - Supports direct `tools/call` for both `pinnedTools` (in `router` mode) and all canonical tools (in `passthrough` mode).
- **Paginated discovery:** Upstream `tools/list` follows `nextCursor` up to a safety bound of `100` pages.
- **JSON-RPC invariants, timeouts & crash safety:**
  - Check JSON-RPC ID presence strictly via `msg.id !== undefined && msg.id !== null` (supporting falsy IDs `0` and `""`).
  - Remap client request `id` → daemon-unique integer ID; remap `notifications/cancelled` (`requestId`) and `_meta.progressToken` / `notifications/progress` per client.
  - Answer upstream `ping` immediately (`{}`); return JSON-RPC `-32601 Method Not Found` for unsupported server-initiated requests.
  - **Call timeout (`callTimeoutMs`, default `120000`, `0` disables):** If an upstream `tools/call` exceeds `callTimeoutMs`, reject the client call (`isError: true` for `mcp_call` / JSON-RPC `-32000` error for direct call), send `notifications/cancelled` with the remapped upstream ID, and purge both request and `progressToken` map entries.
  - **In-flight upstream crash/timeout handling:** When an upstream exits, restarts, or exceeds `initTimeoutMs` (`15000ms`), immediately reject all pending in-flight requests for that upstream and purge their routing/progress entries so clients never hang.

## 6. Lazy 3-Tool Router

All meta-tool calls return valid MCP `CallToolResult` (`{ content: [{ type: "text", text: string }], isError?: boolean }`). Exposed in `router` mode alongside any configured `pinnedTools`:

1. `mcp_search`:
   - `inputSchema`: `{ type: "object", properties: { query: { type: "string" }, server: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } } }`
   - BM25 / weighted keyword search over cached canonical names, descriptions, and parameter names. Empty/omitted `query` returns top `limit` tools (default `10`, max `50`).
   - Returns compact signatures (`github__get_issue(owner*, repo*, issue_number*) — Fetch a GitHub issue`) and appends a concise warning line listing any degraded/circuit-open servers so LLMs know when an upstream is currently unavailable.
2. `mcp_describe`:
   - `inputSchema`: strictly `{ type: "object", properties: { tools: { type: "array", items: { type: "string" } } }, required: ["tools"] }` (no union schema in JSON Schema so strict LLM validators in Cursor/Windsurf/OpenAI/Gemini accept it; handler defensively accepts `string | string[]` at runtime).
   - Returns structured JSON `{ found: [...], notFound: [...] }` so one unknown tool never fails the batch.
3. `mcp_call`:
   - `inputSchema`: `{ type: "object", properties: { tool: { type: "string" }, arguments: { type: "object" } }, required: ["tool"] }`
   - Routes execution via canonical map and returns `CallToolResult`. Returns `{ content: [{ type: "text", text: "..." }], isError: true }` if tool is unknown, upstream circuit is `OPEN`, or call times out.

## 7. Cross-Platform Process Management & Security

- **Windows executable resolution (`src/platform/spawn.ts`):**
  - Never use `shell: true` and never spawn bare `'cmd.exe'`.
  - On Windows, resolve `command` via `PATH`/`PATHEXT`. If it resolves to `npx` / `npx.cmd` or `npm` / `npm.cmd`, check sibling `node_modules/npm/bin/npx-cli.js` / `npm-cli.js` with `fs.existsSync()`; if present, spawn `process.execPath` directly with `[cliScript, ...args]`.
  - If `command` resolves to a native `.exe`, spawn it directly with `shell: false`.
  - For any `.cmd`/`.bat` shim fallback on Windows, reject any `command` or `arg` containing `["&|<>^%!\r\n\0]`, wrap `cmdPath` and each arg individually in `"..."` after doubling any trailing backslashes before the closing quote (`quotedCmd`, `quotedArgs`), resolve `ComSpec` (`process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')`), and spawn with `['/d', '/s', '/c', '"' + [quotedCmd, ...quotedArgs].join(' ') + '"']` and `windowsVerbatimArguments: true`.
- **Process-tree teardown (`src/platform/processTree.ts`):**
  - POSIX: spawn with `detached: true`; teardown sends `SIGTERM` to `-child.pid`, escalating to `SIGKILL` after `2000ms`.
  - Windows: spawn with `windowsHide: true`; teardown runs `taskkill /PID <pid> /T /F` (fallback `child.kill()`).
- **Supervisor & Circuit Breaker (`src/daemon/supervisor.ts`):**
  - Exponential backoff: `initialBackoffMs` (`500ms`) doubling to `maxBackoffMs` (`30000ms`) with ±20% jitter.
  - Circuit breaker: `maxCrashesInWindow` (`5`) crashes within `crashWindowMs` (`60000ms`) transitions server to `OPEN` for `cooldownMs` (`60000ms`), then `HALF_OPEN` on next call/probe.
  - On restart, automatically re-runs MCP `initialize` + `notifications/initialized` + paginated `tools/list` (bounded by `initTimeoutMs`) before marking `READY`.
- **Log Redaction (`src/util/redact.ts`):**
  - Export `SENSITIVE_ENV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE|PRIVATE)/i`.
  - Redacts resolved env values ONLY for keys matching `SENSITIVE_ENV_KEY_RE` whose value length is `>= 6`.
  - Also scrubs credential regexes (`Bearer\s+\S+`, `://[^:\s]+:[^@\s]+@`, `--(?:token|key|secret|password)[=\s]+\S+`, `sk-[A-Za-z0-9_-]+`, `gh[pousr]_[A-Za-z0-9_]+`, `xox[baprs]-[A-Za-z0-9-]+`).
  - Never logs `mcp_call` argument values unless explicit `--unsafe-log-payloads` flag is passed.

## 8. CLI Commands

- `mcp-mux serve [--config <path>] [--socket <path>] [--passthrough]` — Thin stdio MCP shim connecting to / auto-spawning the scoped daemon.
- `mcp-mux daemon --config <path> [--socket <path>] [--log-file <path>]` — Run daemon directly.
- `mcp-mux init [--from <path>] [--out <path>] [--write]` — Dry-run prints generated config to stdout unless `--write` is passed. When `--from` is omitted, probes default client paths:
  - Claude Desktop (`%APPDATA%\Claude\claude_desktop_config.json` on Windows, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `~/.config/Claude/claude_desktop_config.json` on Linux)
  - Claude Code (`~/.claude.json` and `./.mcp.json`)
  - Cursor (`~/.cursor/mcp.json` and `./.cursor/mcp.json`)
  - Skips existing `mcp-mux` entries (idempotent), skips HTTP/SSE `url`-only entries with a warning, defaults `--write` to user-private `0600` config path, and refuses to write `./mcp-mux.json` (repo-local) if any env key matching `SENSITIVE_ENV_KEY_RE` contains a non-empty literal value that isn't a `${VAR}` placeholder.
- `mcp-mux doctor [--config <path>] [--json]` — Probes configured upstreams, reports health, unset `${VAR}` warnings, tool counts, raw schema byte/token estimate (`chars/4`) vs. 3-tool router overhead, and percentage token reduction. Guarantees `finally`-block teardown of all probed upstream process trees even on timeout/error.
- `mcp-mux status [--config <path>] [--socket <path>] [--json]` — Queries daemon control plane for uptime, connected shims, upstream states, restart counts, and tool counts.
- `mcp-mux stop [--config <path>] [--socket <path>]` — Cleanly stops the scoped daemon and tears down all upstream process trees.

## 9. Module Layout, Testing & CI

```text
scripts/
  run-tests.mjs
src/
  cli.ts
  config/schema.ts
  config/discover.ts
  protocol/ndjson.ts
  protocol/mcp.ts
  protocol/naming.ts
  router/search.ts
  router/metaTools.ts
  platform/spawn.ts
  platform/processTree.ts
  platform/ipcPath.ts
  daemon/supervisor.ts
  daemon/daemon.ts
  shim/serve.ts
  util/redact.ts
test/
  helpers/mockMcpServer.ts
  ndjson.test.ts
  naming.test.ts
  redact.test.ts
  search.test.ts
  supervisor.test.ts
  multiplex.integration.test.ts
  cli.integration.test.ts
```

- All integration tests spawn compiled `dist-test/test/helpers/mockMcpServer.js` via `process.execPath`, using event-driven polling helpers (never brittle fixed sleeps) and unique per-test temp sockets/pipes passed via `--socket`.
- Must test: NDJSON framing, stdout noise skipping, malformed JSON `-32700` & oversized-frame isolation; canonical naming sanitization, `__` preservation & collision suffixing; BM25 search, empty-query listing, compact signatures, degraded-server warnings & batch `mcp_describe` `{ found, notFound }`; secret redaction; IPC auth-token verification & unauthorized rejection; upstream crash + in-flight error rejection + `callTimeoutMs` timeout cancellation + exponential backoff + auto re-initialize + circuit breaker `OPEN`; falsy JSON-RPC ID `0` + multi-client concurrent `mcp_call` ID remapping; `mcpInitialized` gating before `list_changed`; client disconnect cancellation propagation; `doctor` token-savings & clean teardown; and `stop` with zero orphan processes.
- **GitHub Actions CI (`.github/workflows/ci.yml`):**
  - `test` job: matrix `ubuntu-latest`, `windows-latest`, `macos-latest` on Node 20 & 22 running `npm ci`, `npm run build`, `npm test`, and `npm pack --dry-run`.
  - Tag-gated `release` job (`needs: test`, `if: startsWith(github.ref, 'refs/tags/v')`, `permissions: contents: write`) running `npm pack`, generating `SHA256SUMS.txt`, and publishing a GitHub Release containing the `.tgz` tarball and `SHA256SUMS.txt`.
