import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { NdjsonDecoder, type JsonObject } from '../protocol/ndjson.js';
import { collectToolPages } from '../protocol/mcp.js';
import { resolveServerCwd, expandServerEnv, type MuxConfig, type ServerConfig } from '../config/schema.js';
import { spawnServer } from '../platform/spawn.js';
import { terminateProcessTree } from '../platform/processTree.js';
import type { IndexedTool } from '../router/search.js';
import { createCanonicalName, type ToolRoute } from '../protocol/naming.js';
import { redact } from '../util/redact.js';

export type UpstreamState = 'STARTING' | 'READY' | 'BACKOFF' | 'OPEN' | 'HALF_OPEN' | 'STOPPED';

interface PendingRequest {
  resolve(value: JsonObject): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
  method: string;
}

export interface CallHandle {
  id: number;
  promise: Promise<JsonObject>;
  cancel(): void;
}

export class UpstreamSupervisor extends EventEmitter {
  readonly name: string;
  state: UpstreamState = 'STOPPED';
  restartCount = 0;
  tools: IndexedTool[] = [];
  private child: ChildProcess | undefined;
  private failedChild: ChildProcess | undefined;
  private decoder?: NdjsonDecoder;
  private sequence = 0;
  private pending = new Map<number, PendingRequest>();
  private crashes: number[] = [];
  private restartTimer?: NodeJS.Timeout;
  private closing = false;
  private backoff = 0;
  private lastError: string | undefined;

  constructor(
    name: string,
    private readonly server: ServerConfig,
    private readonly config: MuxConfig,
    private readonly logger: (level: string, message: string) => void,
    private readonly clientCwd = process.cwd()
  ) {
    super();
    this.name = name;
  }

  get status(): Record<string, unknown> {
    return { name: this.name, state: this.state, restartCount: this.restartCount, toolCount: this.tools.length, ...(this.lastError ? { error: this.lastError } : {}) };
  }

  async start(): Promise<void> {
    if (this.closing) return;
    this.state = 'STARTING';
    this.emit('state', this.state);
    this.child = undefined;
    this.failedChild = undefined;
    const expanded = expandServerEnv(this.server.env);
    if (expanded.missing.length) this.logger('warn', `${this.name}: unset environment variables: ${expanded.missing.join(', ')}`);
    let child: ChildProcess;
    try {
      child = spawnServer({
        command: this.server.command,
        args: this.server.args,
        cwd: resolveServerCwd(this.server, this.clientCwd),
        env: expanded.env
      });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.child = child;
    this.failedChild = undefined;
    const decoder = new NdjsonDecoder(this.config.maxMessageBytes, true);
    this.decoder = decoder;
    child.stdout?.on('data', (chunk: Buffer) => decoder.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = redact(chunk.toString('utf8').trim());
      if (text) this.logger('upstream', `${this.name}: ${text}`);
    });
    decoder.on('noise', (line: string) => this.logger('warn', `${this.name}: skipped non-JSON stdout line: ${redact(line)}`));
    decoder.on('frameError', (error: { kind: string }) => {
      this.logger('error', `${this.name}: upstream protocol ${error.kind} error`);
      this.fail(new Error(`Upstream ${error.kind} frame`));
      void terminateProcessTree(child);
    });
    decoder.on('message', (message: JsonObject) => this.onMessage(message));
    child.once('error', (error) => this.fail(error));
    child.once('exit', (code, signal) => {
      decoder.end();
      if (!this.closing) this.fail(new Error(`Upstream exited (${code ?? signal ?? 'unknown'})`));
    });

    try {
      await this.withInitTimeout(async () => {
        await this.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'mcp-mux', version: '1.0.0' }
        });
        this.notify('notifications/initialized', {});
        const rawTools = await collectToolPages(async (cursor) => {
          const params = cursor ? { cursor } : {};
          const response = await this.request('tools/list', params);
          const result = response.result as { tools?: unknown[]; nextCursor?: string } | undefined;
          return { tools: result?.tools ?? [], ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}) };
        });
        const used = new Set<string>();
        this.tools = rawTools.flatMap((raw) => {
          if (!raw || typeof raw !== 'object' || typeof (raw as { name?: unknown }).name !== 'string') return [];
          const tool = raw as { name: string; description?: string; inputSchema?: unknown };
          const canonicalName = createCanonicalName(this.name, tool.name, used);
          const route: ToolRoute = { server: this.name, upstreamTool: tool.name };
          return [{ ...tool, canonicalName, server: this.name, route }];
        });
      });
      if (this.closing) return;
      this.state = 'READY';
      this.lastError = undefined;
      this.backoff = 0;
      this.emit('ready', this.tools);
      this.emit('state', this.state);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      if (child.exitCode === null) void terminateProcessTree(child);
    }
  }

  call(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = this.config.callTimeoutMs,
    progressToken?: unknown,
    requestId?: number
  ): CallHandle {
    const id = requestId ?? ++this.sequence;
    this.sequence = Math.max(this.sequence, id);
    const params: Record<string, unknown> = { name: toolName, arguments: args };
    if (progressToken !== undefined) params._meta = { progressToken };
    const promise = this.request('tools/call', params, timeoutMs, id);
    return { id, promise, cancel: () => this.cancel(id) };
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  cancel(id: number): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.notify('notifications/cancelled', { requestId: id, reason: 'Client cancelled request' });
    pending.reject(new Error('Request cancelled'));
    this.pending.delete(id);
  }

  async stop(): Promise<void> {
    this.closing = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.state = 'STOPPED';
    this.emit('state', this.state);
    for (const [id] of this.pending) this.rejectPending(id, new Error('Daemon stopping'));
    if (this.child) await terminateProcessTree(this.child);
  }

  async refreshTools(): Promise<void> {
    if (this.state !== 'READY') return;
    try {
      const rawTools = await collectToolPages(async (cursor) => {
        const response = await this.request('tools/list', cursor ? { cursor } : {});
        const result = response.result as { tools?: unknown[]; nextCursor?: string } | undefined;
        return { tools: result?.tools ?? [], ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}) };
      });
      const used = new Set<string>();
      this.tools = rawTools.flatMap((raw) => {
        if (!raw || typeof raw !== 'object' || typeof (raw as { name?: unknown }).name !== 'string') return [];
        const tool = raw as { name: string; description?: string; inputSchema?: unknown };
        const canonicalName = createCanonicalName(this.name, tool.name, used);
        return [{ ...tool, canonicalName, server: this.name, route: { server: this.name, upstreamTool: tool.name } }];
      });
      this.emit('ready', this.tools);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      if (this.child) void terminateProcessTree(this.child);
    }
  }

  resetCircuit(): void {
    this.crashes = [];
    this.backoff = 0;
    if (this.state === 'OPEN') {
      this.state = 'HALF_OPEN';
      this.emit('state', this.state);
      void this.start();
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 0, explicitId?: number): Promise<JsonObject> {
    if (!this.child?.stdin?.writable) return Promise.reject(new Error(`Upstream "${this.name}" is not running`));
    const id = explicitId ?? ++this.sequence;
    const message: JsonObject = { jsonrpc: '2.0', id, method, params };
    return new Promise<JsonObject>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, method };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.rejectPending(id, new Error(`Upstream request timed out: ${method}`));
          this.notify('notifications/cancelled', { requestId: id, reason: 'Request timed out' });
        }, timeoutMs);
        pending.timer.unref();
      }
      this.pending.set(id, pending);
      this.child!.stdin!.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) this.rejectPending(id, error);
      });
    });
  }

  private onMessage(message: JsonObject): void {
    const id = message.id;
    if ((typeof id === 'number' || typeof id === 'string') && this.pending.has(id as number)) {
      const pending = this.pending.get(id as number)!;
      if (pending.timer) clearTimeout(pending.timer);
      this.pending.delete(id as number);
      if (message.error) pending.reject(new Error(String((message.error as { message?: unknown }).message ?? 'Upstream error')));
      else pending.resolve(message);
      return;
    }
    if (typeof message.method === 'string' && id !== undefined && id !== null) {
      if (message.method === 'ping') {
        this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`);
      } else {
        this.child?.stdin?.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method Not Found' }
        })}\n`);
      }
      return;
    }
    this.emit('notification', message);
    if (message.method === 'notifications/tools/list_changed') {
      this.emit('toolsChanged');
    }
  }

  private rejectPending(id: number, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pending.delete(id);
    pending.reject(error);
  }

  private fail(error: Error): void {
    if (this.closing || this.state === 'STOPPED' && !this.child) return;
    if (this.child && this.failedChild === this.child) return;
    if (this.child) this.failedChild = this.child;
    this.lastError = redact(error.message);
    this.logger('error', `${this.name}: ${this.lastError}`);
    for (const [id] of this.pending) this.rejectPending(id, new Error(`Upstream "${this.name}" failed: ${this.lastError}`));
    this.tools = [];
    this.emit('failed', error);
    this.recordCrash();
  }

  private recordCrash(): void {
    const now = Date.now();
    this.crashes = this.crashes.filter((time) => now - time <= this.server.restart.crashWindowMs);
    this.crashes.push(now);
    if (this.crashes.length >= this.server.restart.maxCrashesInWindow) {
      this.state = 'OPEN';
      this.logger('error', `${this.name}: circuit OPEN`);
      this.emit('state', this.state);
      this.restartTimer = setTimeout(() => {
        this.state = 'HALF_OPEN';
        this.emit('state', this.state);
        void this.start();
      }, this.server.restart.cooldownMs);
      this.restartTimer.unref();
      return;
    }
    this.state = 'BACKOFF';
    this.emit('state', this.state);
    this.restartCount++;
    this.backoff = Math.min(this.server.restart.maxBackoffMs, this.backoff ? this.backoff * 2 : this.server.restart.initialBackoffMs);
    const jittered = Math.max(0, Math.round(this.backoff * (0.8 + Math.random() * 0.4)));
    this.restartTimer = setTimeout(() => void this.start(), jittered);
    this.restartTimer.unref();
  }

  private withInitTimeout<T>(operation: () => Promise<T>): Promise<T> {
    const timeoutMs = this.config.initTimeoutMs;
    if (timeoutMs === 0) return operation();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Upstream initialization timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref();
      operation().then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error: unknown) => { clearTimeout(timer); reject(error); }
      );
    });
  }
}
