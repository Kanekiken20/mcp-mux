import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { NdjsonDecoder, rpcError, type JsonObject } from '../protocol/ndjson.js';
import { initializeResult, isRequest } from '../protocol/mcp.js';
import { META_TOOLS, handleMetaTool } from '../router/metaTools.js';
import type { IndexedTool } from '../router/search.js';
import type { ToolRoute } from '../protocol/naming.js';
import { UpstreamSupervisor, type CallHandle } from './supervisor.js';
import type { IpcPaths } from '../platform/ipcPath.js';
import type { MuxConfig } from '../config/schema.js';
import { redact } from '../util/redact.js';

interface Client {
  socket: Socket;
  id: string;
  role: 'shim' | 'control';
  mode: 'router' | 'passthrough';
  initialized: boolean;
  decoder: NdjsonDecoder;
  calls: Map<string, CallHandle>;
  progressTokens: Map<string, { token: unknown; requestKey: string }>;
}

export interface DaemonOptions {
  config: MuxConfig;
  configPath: string;
  configContent: string;
  paths: IpcPaths;
  cwd?: string;
  logFile?: string;
}

function writeFrame(socket: Socket, frame: JsonObject): void {
  if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(frame)}\n`);
}

function safeLogPath(path: string): string {
  return resolve(path);
}

function createLogger(logFile?: string): (level: string, message: string) => void {
  const maxBytes = 2 * 1024 * 1024;
  return (level, message) => {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${redact(message)}\n`;
    if (!logFile) {
      process.stderr.write(line);
      return;
    }
    const path = safeLogPath(logFile);
    try {
      const { mkdirSync, statSync, appendFileSync } = requireFs();
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > maxBytes) {
        try { renameSync(path, `${path}.1`); } catch { unlinkSync(path); }
      }
      appendFileSync(path, line, { mode: process.platform === 'win32' ? undefined : 0o600 });
      if (process.platform !== 'win32') chmodSync(path, 0o600);
    } catch (error) {
      process.stderr.write(`mcp-mux: unable to write log file: ${redact(String(error))}\n`);
    }
  };
}

import * as fs from 'node:fs';
function requireFs(): typeof fs { return fs; }

export class MuxDaemon {
  private readonly logger: (level: string, message: string) => void;
  private readonly supervisors: Map<string, UpstreamSupervisor>;
  private readonly canonicalRoutes = new Map<string, ToolRoute>();
  private readonly clients = new Set<Client>();
  private readonly server: Server;
  private readonly token = randomBytes(32).toString('hex');
  private stopping = false;
  private idleTimer?: NodeJS.Timeout;
  private readonly startedAt = Date.now();
  private callSequence = 0;

  constructor(private readonly options: DaemonOptions) {
    this.logger = createLogger(options.logFile);
    this.supervisors = new Map(Object.entries(options.config.servers).map(([name, server]) => [
      name,
      new UpstreamSupervisor(name, server, options.config, this.logger, options.cwd)
    ]));
    this.server = createServer((socket) => this.onConnection(socket));
    for (const supervisor of this.supervisors.values()) {
      supervisor.on('ready', () => this.broadcastToolsChanged());
      supervisor.on('failed', () => this.broadcastToolsChanged());
      supervisor.on('toolsChanged', () => void supervisor.refreshTools());
      supervisor.on('notification', (message: JsonObject) => this.onUpstreamNotification(supervisor.name, message));
    }
  }

  async start(): Promise<boolean> {
    const bound = await this.bind();
    if (!bound) return false;
    this.writeToken();
    if (process.platform !== 'win32') {
      try { chmodSync(this.options.paths.socket, 0o600); } catch (error) {
        this.logger('warn', `Unable to chmod IPC socket: ${String(error)}`);
      }
    }
    this.logger('info', `daemon listening on ${this.options.paths.socket}`);
    const starts = [...this.supervisors.values()].map((server) => server.start());
    void Promise.allSettled(starts);
    this.armIdleTimer();
    process.once('SIGINT', this.signalHandler);
    process.once('SIGTERM', this.signalHandler);
    return true;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    process.removeListener('SIGINT', this.signalHandler);
    process.removeListener('SIGTERM', this.signalHandler);
    for (const client of this.clients) client.socket.destroy();
    await Promise.all([...this.supervisors.values()].map((server) => server.stop()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    if (process.platform !== 'win32') {
      try { unlinkSync(this.options.paths.socket); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.logger('warn', `Unable to remove socket: ${String(error)}`);
      }
    }
    try {
      if (existsSync(this.options.paths.tokenFile) && readFileSync(this.options.paths.tokenFile, 'utf8') === this.token) {
        unlinkSync(this.options.paths.tokenFile);
      }
    } catch (error) {
      this.logger('warn', `Unable to remove token: ${String(error)}`);
    }
    this.logger('info', 'daemon stopped');
  }

  private readonly signalHandler = (): void => { void this.stop(); };

  private bind(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onError = (error: NodeJS.ErrnoException): void => {
        if (settled) return;
        settled = true;
        this.server.removeListener('listening', onListening);
        if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
          void this.probeExistingListener().finally(() => {
            this.logger('info', `IPC endpoint already owned (${error.code}); yielding`);
            resolve(false);
          });
        } else reject(error);
      };
      const onListening = (): void => {
        if (settled) return;
        settled = true;
        this.server.removeListener('error', onError);
        resolve(true);
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.options.paths.socket);
    });
  }

  private probeExistingListener(): Promise<void> {
    return new Promise((resolve) => {
      const socket = connect(this.options.paths.socket);
      const timer = setTimeout(done, 300);
      timer.unref();
      socket.once('connect', done);
      socket.once('error', done);
      function done(): void {
        clearTimeout(timer);
        socket.destroy();
        resolve();
      }
    });
  }

  private writeToken(): void {
    const temp = resolve(this.options.paths.runDir, `${createHash('sha256').update(this.token).digest('hex').slice(0, 16)}.tmp`);
    writeFileSync(temp, this.token, { mode: process.platform === 'win32' ? undefined : 0o600 });
    if (process.platform !== 'win32') chmodSync(temp, 0o600);
    renameSync(temp, this.options.paths.tokenFile);
  }

  private onConnection(socket: Socket): void {
    socket.pause();
    const decoder = new NdjsonDecoder(this.options.config.maxMessageBytes);
    let client: Client | undefined;
    decoder.on('frameError', (error: { kind: string }) => {
      if (!client) {
        socket.destroy();
        return;
      }
      writeFrame(socket, {
        kind: 'rpc',
        payload: rpcError(null, error.kind === 'parse' ? -32700 : -32600, error.kind === 'parse' ? 'Parse error' : 'Invalid Request')
      });
    });
    decoder.on('message', (message: JsonObject) => {
      if (!client) {
        if (message.kind !== 'hello' || typeof message.token !== 'string') {
          socket.destroy();
          return;
        }
        const expected = Buffer.from(this.token);
        const supplied = Buffer.from(message.token);
        if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
          writeFrame(socket, { kind: 'hello_ack', ok: false, error: 'unauthorized' });
          socket.destroy();
          return;
        }
        if (message.role !== 'shim' && message.role !== 'control') {
          socket.destroy();
          return;
        }
        client = {
          socket,
          id: typeof message.clientId === 'string' ? message.clientId : `${Date.now()}-${Math.random()}`,
          role: message.role,
          mode: message.mode === 'passthrough' ? 'passthrough' : 'router',
          initialized: false,
          decoder,
          calls: new Map(),
          progressTokens: new Map()
        };
        this.clients.add(client);
        if (this.idleTimer) clearTimeout(this.idleTimer);
        writeFrame(socket, { kind: 'hello_ack', ok: true });
        socket.resume();
        return;
      }
      if (client.role === 'control') void this.onControl(client, message);
      else if (message.kind === 'rpc' && message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)) {
        void this.onRpc(client, message.payload as JsonObject);
      }
    });
    socket.on('data', (chunk) => decoder.push(chunk));
    socket.once('end', () => decoder.end());
    socket.once('close', () => {
      decoder.end();
      if (client) {
        this.cancelClientCalls(client);
        this.clients.delete(client);
        this.armIdleTimer();
      }
    });
    socket.once('error', () => socket.destroy());
    socket.resume();
  }

  private async onRpc(client: Client, message: JsonObject): Promise<void> {
    const id = message.id;
    const hasId = isRequest(message);
    const method = message.method;
    if (typeof method !== 'string' || message.jsonrpc !== '2.0') {
      if (hasId) writeFrame(client.socket, { kind: 'rpc', payload: rpcError(id, -32600, 'Invalid Request') });
      return;
    }
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params as Record<string, unknown>
      : {};
    if (method === 'initialize') {
      if (hasId) writeFrame(client.socket, { kind: 'rpc', payload: { jsonrpc: '2.0', id, result: initializeResult(params) } });
      return;
    }
    if (method === 'notifications/initialized') {
      client.initialized = true;
      return;
    }
    if (method === 'ping') {
      if (hasId) writeFrame(client.socket, { kind: 'rpc', payload: { jsonrpc: '2.0', id, result: {} } });
      return;
    }
    if (method === 'notifications/cancelled') {
      const key = this.clientCallKey(client, params.requestId);
      const call = client.calls.get(key);
      if (call) {
        call.cancel();
        client.calls.delete(key);
      }
      this.clearProgressRoutes(client, key);
      return;
    }
    if (method === 'tools/list') {
      await this.waitForStartup();
      if (!hasId) return;
      const tools = this.getExposedTools(client.mode);
      writeFrame(client.socket, { kind: 'rpc', payload: { jsonrpc: '2.0', id, result: { tools } } });
      return;
    }
    if (method === 'tools/call') {
      if (!hasId) return;
      const toolName = params.name;
      if (typeof toolName !== 'string') {
        writeFrame(client.socket, { kind: 'rpc', payload: rpcError(id, -32602, 'Invalid params') });
        return;
      }
      await this.callFromClient(client, id, toolName, params.arguments, params._meta);
      return;
    }
    if (method === 'notifications/progress') return;
    if (hasId) writeFrame(client.socket, { kind: 'rpc', payload: rpcError(id, -32601, 'Method Not Found') });
  }

  private async callFromClient(client: Client, clientId: unknown, name: string, rawArgs: unknown, rawMeta: unknown): Promise<void> {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
    const meta = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? rawMeta as Record<string, unknown> : {};
    const key = this.clientCallKey(client, clientId);
    const finishResult = (result: unknown): void => {
      writeFrame(client.socket, { kind: 'rpc', payload: { jsonrpc: '2.0', id: clientId, result } });
      client.calls.delete(key);
      this.clearProgressRoutes(client, key);
    };
    const finishError = (error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error);
      if (name === 'mcp_call') finishResult({ content: [{ type: 'text', text: redact(message) }], isError: true });
      else writeFrame(client.socket, { kind: 'rpc', payload: rpcError(clientId, /timed out/i.test(message) ? -32000 : -32000, redact(message)) });
      client.calls.delete(key);
      this.clearProgressRoutes(client, key);
    };
    if (name === 'mcp_search' || name === 'mcp_describe' || name === 'mcp_call') {
      const toolArgs = args;
      const metaName = name === 'mcp_call' ? 'mcp_call' : name;
      let result;
      try {
        result = await handleMetaTool(metaName, toolArgs, {
          tools: this.getIndexedTools(),
          degradedServers: this.degradedServers(),
          callTool: (canonicalName, callArgs) => {
            const handle = this.callCanonical(client, canonicalName, callArgs, meta, key);
            client.calls.set(key, handle);
            return handle.promise.then((response): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } => {
              const data = response.result;
              return data && typeof data === 'object'
                ? data as { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
                : { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
            }).finally(() => {
              client.calls.delete(key);
              this.clearProgressRoutes(client, key);
            });
          }
        });
      } catch (error) {
        finishResult({ content: [{ type: 'text', text: redact(error instanceof Error ? error.message : String(error)) }], isError: true });
        return;
      }
      if (name === 'mcp_call' && result.isError) {
        // Meta-tool failures are valid CallToolResults rather than JSON-RPC failures.
      }
      finishResult(result);
      return;
    }
    const found = this.getIndexedTools().find((tool) => tool.canonicalName === name);
    if (client.mode === 'router' && !this.options.config.pinnedTools.includes(name)) {
      writeFrame(client.socket, { kind: 'rpc', payload: rpcError(clientId, -32601, 'Method Not Found') });
      return;
    }
    if (!found) {
      writeFrame(client.socket, { kind: 'rpc', payload: rpcError(clientId, -32601, 'Method Not Found') });
      return;
    }
    if (this.degradedServers().includes(found.server)) {
      writeFrame(client.socket, { kind: 'rpc', payload: rpcError(clientId, -32000, `Upstream "${found.server}" is unavailable`) });
      return;
    }
    const handle = this.callCanonical(client, name, args, meta, key);
    client.calls.set(key, handle);
    try {
      const response = await handle.promise;
      finishResult(response.result ?? {});
    } catch (error) {
      finishError(error);
    }
  }

  private callCanonical(
    client: Client,
    canonicalName: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown>,
    requestKey: string
  ): CallHandle {
    this.getIndexedTools();
    const route = this.canonicalRoutes.get(canonicalName);
    const supervisor = route && this.supervisors.get(route.server);
    if (!route || !supervisor || supervisor.state === 'OPEN') {
      return { id: ++this.callSequence, promise: Promise.reject(new Error(`Tool unavailable: ${canonicalName}`)), cancel() {} };
    }
    const requestId = ++this.callSequence;
    const originalProgressToken = meta.progressToken;
    const remappedProgressToken = originalProgressToken === undefined
      ? undefined
      : `mcp-mux:${client.id}:${requestId}`;
    const handle = supervisor.call(
      route.upstreamTool,
      args,
      this.options.config.callTimeoutMs,
      remappedProgressToken,
      requestId
    );
    if (remappedProgressToken !== undefined) {
      client.progressTokens.set(remappedProgressToken, { token: originalProgressToken, requestKey });
    }
    return handle;
  }

  private onUpstreamNotification(_server: string, message: JsonObject): void {
    if (message.method !== 'notifications/progress' || !message.params || typeof message.params !== 'object') return;
    const params = message.params as Record<string, unknown>;
    const token = String(params.progressToken);
    for (const client of this.clients) {
      const route = client.progressTokens.get(token);
      if (route) {
        writeFrame(client.socket, {
          kind: 'rpc',
          payload: { jsonrpc: '2.0', method: 'notifications/progress', params: { ...params, progressToken: route.token } }
        });
      }
    }
  }

  private clearProgressRoutes(client: Client, requestKey: string): void {
    for (const [token, route] of client.progressTokens) {
      if (route.requestKey === requestKey) client.progressTokens.delete(token);
    }
  }

  private getIndexedTools(): IndexedTool[] {
    const tools = [...this.supervisors.values()].flatMap((server) => server.state === 'READY' ? server.tools : []);
    this.canonicalRoutes.clear();
    for (const tool of tools) this.canonicalRoutes.set(tool.canonicalName, tool.route);
    return tools;
  }

  private getExposedTools(mode: 'router' | 'passthrough'): object[] {
    const tools = this.getIndexedTools();
    if (mode === 'passthrough') return tools.map((tool) => ({ name: tool.canonicalName, description: tool.description, inputSchema: tool.inputSchema }));
    const pinned = new Set(this.options.config.pinnedTools);
    return [...META_TOOLS.map((tool) => ({ ...tool })), ...tools.filter((tool) => pinned.has(tool.canonicalName)).map((tool) => ({
      name: tool.canonicalName, description: tool.description, inputSchema: tool.inputSchema
    }))];
  }

  private degradedServers(): string[] {
    return [...this.supervisors.values()].filter((server) => server.state !== 'READY').map((server) => server.name);
  }

  private async waitForStartup(): Promise<void> {
    const waiting = [...this.supervisors.values()].filter((server) => server.state === 'STARTING');
    if (!waiting.length || this.options.config.startupWaitMs === 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, this.options.config.startupWaitMs);
      timer.unref();
      let remaining = waiting.length;
      const finished = (): void => {
        remaining--;
        if (remaining <= 0) done();
      };
      for (const server of waiting) {
        server.once('ready', finished);
        server.once('failed', finished);
      }
      function done(): void { clearTimeout(timer); resolve(); }
    });
  }

  private broadcastToolsChanged(): void {
    for (const client of this.clients) {
      if (client.role === 'shim' && client.initialized) {
        writeFrame(client.socket, { kind: 'rpc', payload: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } });
      }
    }
  }

  private async onControl(client: Client, message: JsonObject): Promise<void> {
    if (message.kind !== 'control' || typeof message.id !== 'string') return;
    const action = message.action;
    if (action === 'status') {
      writeFrame(client.socket, {
        kind: 'control_result', id: message.id, ok: true,
        data: {
          uptimeMs: Date.now() - this.startedAt,
          connectedShims: [...this.clients].filter((entry) => entry.role === 'shim').length,
          upstreams: [...this.supervisors.values()].map((server) => server.status),
          toolCount: this.getIndexedTools().length
        }
      });
      return;
    }
    if (action === 'reset-circuit') {
      const server = this.supervisors.get(String(message.server ?? ''));
      if (!server) writeFrame(client.socket, { kind: 'control_result', id: message.id, ok: false, error: 'Unknown server' });
      else {
        server.resetCircuit();
        writeFrame(client.socket, { kind: 'control_result', id: message.id, ok: true, data: server.status });
      }
      return;
    }
    if (action === 'stop') {
      writeFrame(client.socket, { kind: 'control_result', id: message.id, ok: true });
      setImmediate(() => void this.stop());
      return;
    }
    writeFrame(client.socket, { kind: 'control_result', id: message.id, ok: false, error: 'Unknown action' });
  }

  private cancelClientCalls(client: Client): void {
    for (const call of client.calls.values()) call.cancel();
    client.calls.clear();
    client.progressTokens.clear();
    client.progressTokens.clear();
  }

  private clientCallKey(client: Client, id: unknown): string {
    return `${client.id}:${typeof id}:${String(id)}`;
  }

  private armIdleTimer(): void {
    if (this.stopping) return;
    if ([...this.clients].some((client) => client.role === 'shim')) return;
    if (this.options.config.idleTimeoutMs === 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.stop(), this.options.config.idleTimeoutMs);
    this.idleTimer.unref();
  }
}

export async function runDaemon(options: DaemonOptions): Promise<boolean> {
  const daemon = new MuxDaemon(options);
  return daemon.start();
}

export async function sendControl(socketPath: string, tokenFile: string, action: string, server?: string): Promise<unknown> {
  const token = readFileSync(tokenFile, 'utf8');
  const socket = await connectSocket(socketPath);
  return new Promise((resolve, reject) => {
    const decoder = new NdjsonDecoder();
    const id = `${Date.now()}-${Math.random()}`;
    let authenticated = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Control request timed out'));
    }, 3000);
    timer.unref();
    decoder.on('message', (message: JsonObject) => {
      if (message.kind === 'hello_ack' && message.ok === true) {
        authenticated = true;
        writeFrame(socket, { kind: 'control', id, action, ...(server ? { server } : {}) });
      } else if (authenticated && message.kind === 'control_result' && message.id === id) {
        clearTimeout(timer);
        socket.end();
        if (message.ok) resolve(message.data ?? {});
        else reject(new Error(String(message.error ?? 'Control request failed')));
      }
    });
    socket.on('data', (chunk) => decoder.push(chunk));
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    writeFrame(socket, { kind: 'hello', token, clientId: id, role: 'control', mode: 'router' });
  });
}

export function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}
