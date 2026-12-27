import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { getIpcPaths } from '../src/platform/ipcPath.js';
import { randomUUID } from 'node:crypto';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(projectRoot, 'dist', 'cli.js');
const fixture = join(projectRoot, 'dist-test', 'test', 'helpers', 'mockMcpServer.js');

interface RunningClient {
  process: ChildProcess;
  notifications: Record<string, unknown>[];
  events: EventEmitter;
  request(id: string | number, method: string, params?: object): Promise<Record<string, unknown>>;
  waitNotification(method: string): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function waitFor<T>(promise: Promise<T>, timeoutMs = 6000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP response')), timeoutMs);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

function startClient(config: string, socket: string, cwd: string, passthrough = false): RunningClient {
  const child = spawn(process.execPath, [cli, 'serve', '--config', config, '--socket', socket, ...(passthrough ? ['--passthrough'] : [])], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const waiting = new Map<string, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
  const notifications: Record<string, unknown>[] = [];
  const events = new EventEmitter();
  const lines = createInterface({ input: child.stdout! });
  lines.on('line', (line) => {
    let message: Record<string, unknown>;
    try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    if (message.id === undefined || message.id === null) {
      if (typeof message.method === 'string') {
        notifications.push(message);
        events.emit(message.method, message);
      }
      return;
    }
    const key = `${typeof message.id}:${String(message.id)}`;
    const pending = waiting.get(key);
    if (pending) {
      waiting.delete(key);
      pending.resolve(message);
    }
  });
  child.stderr?.on('data', () => {});
  return {
    process: child,
    notifications,
    events,
    request(id, method, params = {}) {
      const key = `${typeof id}:${String(id)}`;
      const response = new Promise<Record<string, unknown>>((resolve, reject) => {
        waiting.set(key, { resolve, reject });
        child.once('error', reject);
        child.once('exit', (code) => {
          if (waiting.has(key)) {
            waiting.delete(key);
            reject(new Error(`mcp-mux serve exited (${code})${stderr ? `: ${stderr}` : ''}`));
          }
        });
      });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return waitFor(response);
    },
    async waitNotification(method) {
      const present = notifications.find((message) => message.method === method);
      if (present) return present;
      return waitFor(new Promise<Record<string, unknown>>((resolve) => events.once(method, resolve)));
    },
    async close() {
      const waitForExit = (timeoutMs: number): Promise<boolean> => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin?.end();
      if (await waitForExit(2000)) return;
      try { child.kill(); } catch { /* The client may have exited while cleanup was running. */ }
      await waitForExit(1000);
    }
  };
}

async function setup(t: { after(fn: () => void | Promise<void>): void }, scenario = 'normal', callTimeoutMs = 1000) {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-mux-test-'));
  const config = join(directory, 'config.json');
  const socket = process.platform === 'win32'
    ? `\\\\.\\pipe\\mcp-mux-test-${randomUUID()}`
    : join(directory, `daemon-${process.pid}-${randomUUID()}.sock`);
  const pidFile = join(directory, 'upstream.pid');
  const cancelFile = join(directory, 'cancelled.marker');
  const previousPidFile = process.env.MOCK_PID_FILE;
  const previousCancelFile = process.env.MOCK_CANCEL_FILE;
  process.env.MOCK_PID_FILE = pidFile;
  process.env.MOCK_CANCEL_FILE = cancelFile;
  await writeFile(config, JSON.stringify({
    version: 1,
    idleTimeoutMs: 0,
    startupWaitMs: 1000,
    initTimeoutMs: 1000,
    callTimeoutMs,
    maxMessageBytes: 8192,
    servers: { mock: { command: process.execPath, args: [fixture, scenario], cwd: directory } }
  }));
  const clients: RunningClient[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    spawnSync(process.execPath, [cli, 'stop', '--config', config, '--socket', socket], { cwd: directory, stdio: 'ignore' });
    if (previousPidFile === undefined) delete process.env.MOCK_PID_FILE;
    else process.env.MOCK_PID_FILE = previousPidFile;
    if (previousCancelFile === undefined) delete process.env.MOCK_CANCEL_FILE;
    else process.env.MOCK_CANCEL_FILE = previousCancelFile;
    await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  return {
    directory, config, socket, pidFile, cancelFile, clients,
    launch(passthrough = false) {
      const client = startClient(config, socket, directory, passthrough);
      clients.push(client);
      return client;
    }
  };
}

test('authenticated daemon multiplexes concurrent clients and honors falsy JSON-RPC IDs', async (t) => {
  const env = await setup(t);
  const first = env.launch();
  const second = env.launch();
  const initA = await first.request(0, 'initialize', { protocolVersion: '2024-11-05' });
  const initB = await second.request('', 'initialize');
  assert.equal((initA.result as { protocolVersion: string }).protocolVersion, '2024-11-05');
  assert.equal((initB.result as { capabilities: { tools: object } }).capabilities.tools !== undefined, true);
  const list = await first.request(1, 'tools/list');
  assert.deepEqual((list.result as { tools: { name: string }[] }).tools.map((tool) => tool.name), ['mcp_search', 'mcp_describe', 'mcp_call']);
  const calls = await Promise.all([
    first.request(0, 'tools/call', { name: 'mcp_call', arguments: { tool: 'mock__echo', arguments: { value: 'one' } } }),
    second.request('', 'tools/call', { name: 'mcp_call', arguments: { tool: 'mock__echo', arguments: { value: 'two' } } })
  ]);
  assert.equal((calls[0]!.result as { isError?: boolean }).isError, undefined);
  assert.match(JSON.stringify(calls[1]!.result), /two/);
});

test('router supports describe/search, ping, and unsupported-method errors', async (t) => {
  const env = await setup(t);
  const client = env.launch();
  await client.request(1, 'initialize');
  const descriptions = await client.request(2, 'tools/call', { name: 'mcp_describe', arguments: { tools: ['mock__echo', 'unknown'] } });
  const content = (descriptions.result as { content: { text: string }[] }).content[0]!.text;
  const details = JSON.parse(content) as { found: unknown[]; notFound: string[] };
  assert.equal(details.found.length, 1);
  assert.deepEqual(details.notFound, ['unknown']);
  const ping = await client.request(3, 'ping');
  assert.deepEqual(ping.result, {});
  const unsupported = await client.request(4, 'unknown/method');
  assert.equal((unsupported.error as { code: number }).code, -32601);
});

test('tools/list_changed is gated until notifications/initialized', async (t) => {
  const env = await setup(t, 'listchanged');
  const client = env.launch();
  await client.request(1, 'initialize');
  const result = await client.request(2, 'tools/call', { name: 'mcp_call', _meta: { progressToken: 'client-token' }, arguments: { tool: 'mock__echo', arguments: {} } });
  assert.equal((result.result as { isError?: boolean }).isError, undefined);
  const progress = await client.waitNotification('notifications/progress');
  assert.equal(((progress.params as { progressToken: string }).progressToken), 'client-token');
  assert.equal(client.notifications.some((message) => message.method === 'notifications/tools/list_changed'), false);
  client.process.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  await client.request(3, 'tools/call', { name: 'mcp_call', arguments: { tool: 'mock__echo', arguments: {} } });
  await client.waitNotification('notifications/tools/list_changed');
});

test('daemon rejects unauthorized IPC clients without exposing RPC responses', async (t) => {
  const env = await setup(t);
  const client = env.launch();
  await client.request(1, 'initialize');
  await client.request(2, 'tools/list');
  const configContent = await readFile(env.config, 'utf8');
  const paths = getIpcPaths(env.config, configContent, env.directory, env.socket);
  const token = await readFile(paths.tokenFile, 'utf8');
  const socket = connect(env.socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const rejected = new Promise<Buffer>((resolve, reject) => {
    socket.once('data', resolve);
    socket.once('error', reject);
  });
  socket.end(`${JSON.stringify({ kind: 'hello', token: `${token}wrong`, clientId: 'intruder', role: 'shim', mode: 'router' })}\n`);
  const frame = await waitFor(rejected, 2000);
  assert.match(frame.toString('utf8'), /"ok":false/);
  assert.equal(client.notifications.some((message) => message.method === 'initialize'), false);
});

test('progress tokens are remapped back to the originating shim', async (t) => {
  const env = await setup(t);
  const client = env.launch();
  await client.request(1, 'initialize');
  await client.request(2, 'tools/call', { name: 'mcp_call', _meta: { progressToken: 'my-progress' }, arguments: { tool: 'mock__echo', arguments: {} } });
  const progress = await client.waitNotification('notifications/progress');
  assert.equal((progress.params as { progressToken: string }).progressToken, 'my-progress');
});

test('call timeout returns JSON-RPC -32000 and the meta-tool returns isError', async (t) => {
  const env = await setup(t, 'normal', 60);
  const client = env.launch(true);
  await client.request(1, 'initialize');
  const direct = await client.request(2, 'tools/call', { name: 'mock__echo', arguments: { delayMs: 500 } });
  assert.equal((direct.error as { code: number }).code, -32000);
  const routed = await client.request(3, 'tools/call', {
    name: 'mcp_call',
    arguments: { tool: 'mock__echo', arguments: { delayMs: 500 } }
  });
  assert.equal((routed.result as { isError: boolean }).isError, true);
});

test('upstream crash rejects the pending request instead of hanging the shim', async (t) => {
  const env = await setup(t, 'crash');
  const client = env.launch(true);
  await client.request(1, 'initialize');
  const result = await client.request(2, 'tools/call', { name: 'mock__echo', arguments: {} });
  assert.equal((result.error as { code: number }).code, -32000);
});

test('daemon returns parse and invalid-request codes for malformed and oversize client frames', async (t) => {
  const env = await setup(t);
  const client = env.launch();
  await client.request(1, 'initialize');
  await client.request(2, 'tools/list');
  const configContent = await readFile(env.config, 'utf8');
  const paths = getIpcPaths(env.config, configContent, env.directory, env.socket);
  const token = await readFile(paths.tokenFile, 'utf8');
  const socket = connect(env.socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const frames: string[] = [];
  const received = new Promise<void>((resolve) => {
    socket.on('data', (chunk) => {
      frames.push(...chunk.toString('utf8').split('\n').filter(Boolean));
      if (frames.length >= 3) resolve();
    });
  });
  socket.write(`${JSON.stringify({ kind: 'hello', token, clientId: 'frame-test', role: 'control', mode: 'router' })}\n`);
  socket.write('{bad json\n');
  socket.write(`${'A'.repeat(8193)}\n`);
  await waitFor(received, 3000);
  const json = frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  assert.equal(json.some((frame) => frame.kind === 'hello_ack' && frame.ok === true), true);
  assert.equal(json.some((frame) => {
    const payload = frame.payload as { error?: { code?: number } } | undefined;
    return payload?.error?.code === -32700;
  }), true);
  assert.equal(json.some((frame) => {
    const payload = frame.payload as { error?: { code?: number } } | undefined;
    return payload?.error?.code === -32600;
  }), true);
  socket.destroy();
});

test('client disconnect propagates cancellation to the upstream process', async (t) => {
  const env = await setup(t, 'cancellable');
  const client = env.launch();
  await client.request(1, 'initialize');
  const call = client.request(2, 'tools/call', {
    name: 'mcp_call',
    arguments: { tool: 'mock__echo', arguments: { delayMs: 500 } }
  });
  client.process.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`);
  await waitFor(new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Cancellation marker was not written')), 2000);
    const poll = setInterval(async () => {
      try {
        await readFile(env.cancelFile);
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      } catch {
        // keep polling
      }
    }, 10);
  }), 2500);
  await call.catch(() => {});
});

test('stop tears down the upstream process and leaves no orphan', async (t) => {
  const env = await setup(t);
  const client = env.launch();
  await client.request(1, 'initialize');
  await client.request(2, 'tools/list');
  await waitFor(new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Upstream PID file was not created')), 3000);
    const poll = setInterval(async () => {
      try {
        await readFile(env.pidFile);
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      } catch {
        // keep polling
      }
    }, 10);
  }), 3500);
  const pid = Number(await readFile(env.pidFile, 'utf8'));
  spawnSync(process.execPath, [cli, 'stop', '--config', env.config, '--socket', env.socket], { cwd: env.directory, stdio: 'ignore', timeout: 5000 });
  await waitFor(new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Upstream process remained alive')), 4000);
    const poll = setInterval(() => {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          clearInterval(poll);
          clearTimeout(timer);
          resolve();
        }
      }
    }, 20);
  }), 4500);
});
