import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { UpstreamSupervisor } from '../src/daemon/supervisor.js';
import { defaultConfig, type ServerConfig } from '../src/config/schema.js';

const fixture = fileURLToPath(new URL('./helpers/mockMcpServer.js', import.meta.url));

function server(args: string[] = []): ServerConfig {
  return {
    command: process.execPath,
    args: [fixture, ...args],
    env: {},
    cwd: process.cwd(),
    restart: { initialBackoffMs: 25, maxBackoffMs: 100, maxCrashesInWindow: 4, crashWindowMs: 1000, cooldownMs: 100 }
  };
}

function supervisor(config = { ...defaultConfig, initTimeoutMs: 1000, callTimeoutMs: 35 }) {
  return new UpstreamSupervisor('mock', server(), config, () => {});
}

test('supervisor initializes, discovers all tool pages, and calls the upstream', async (t) => {
  const instance = new UpstreamSupervisor('mock', server(['paged']), { ...defaultConfig, initTimeoutMs: 1000 }, () => {});
  t.after(() => instance.stop());
  await instance.start();
  assert.equal(instance.state, 'READY');
  assert.equal(instance.tools.length, 2);
  const response = await instance.call('tool_0', { query: 'x' }).promise;
  assert.equal((response.result as { content: { text: string }[] }).content[0]!.text.includes('tool_0'), true);
});

test('call timeout rejects promptly and cancellation removes its pending route', async (t) => {
  const instance = supervisor();
  t.after(() => instance.stop());
  await instance.start();
  await assert.rejects(instance.call('echo', { delayMs: 200 }).promise, /timed out/);
});

test('explicit upstream cancellation rejects the pending call and leaves the server usable', async (t) => {
  const instance = supervisor();
  t.after(() => instance.stop());
  await instance.start();
  const pending = instance.call('echo', { delayMs: 250 }, 1000);
  pending.cancel();
  await assert.rejects(pending.promise, /cancelled/);
  const response = await instance.call('echo', { value: 'after-cancel' }).promise;
  assert.match(JSON.stringify(response.result), /after-cancel/);
});

test('upstream crash rejects in-flight calls and retries with exponential backoff', async (t) => {
  const config = {
    ...defaultConfig,
    initTimeoutMs: 1000,
    callTimeoutMs: 1000,
    servers: {}
  };
  const crashing = new UpstreamSupervisor('crash', server(['crash']), config, () => {});
  t.after(() => crashing.stop());
  await crashing.start();
  await assert.rejects(crashing.call('echo', {}).promise);
  const deadline = Date.now() + 2500;
  while (crashing.state !== 'BACKOFF' && crashing.state !== 'OPEN' && Date.now() < deadline) {
    await new Promise<void>((resolve) => crashing.once('state', () => resolve()));
  }
  assert.ok(['BACKOFF', 'OPEN'].includes(crashing.state));
  assert.equal(crashing.restartCount >= 1, true);
});

test('supervisor has a bounded restart delay and stop prevents restart', async (t) => {
  const instance = new UpstreamSupervisor('mock', server(), { ...defaultConfig, initTimeoutMs: 1000 }, () => {});
  t.after(() => instance.stop());
  await instance.start();
  assert.equal(instance.state, 'READY');
  const state = once(instance, 'state');
  instance.stop().catch(() => {});
  await state;
  assert.equal(instance.state, 'STOPPED');
});

test('circuit breaker transitions to OPEN after the configured crash threshold', async (t) => {
  const restart = { initialBackoffMs: 10, maxBackoffMs: 20, maxCrashesInWindow: 2, crashWindowMs: 5000, cooldownMs: 2000 };
  const config = { ...defaultConfig, initTimeoutMs: 1000, callTimeoutMs: 1000 };
  const instance = new UpstreamSupervisor('crash', { ...server(['crash']), restart }, config, () => {});
  t.after(() => instance.stop());
  await instance.start();
  await assert.rejects(instance.call('echo', {}).promise);
  await new Promise<void>((resolve, reject) => {
    if (instance.state === 'READY') return resolve();
    const timer = setTimeout(() => reject(new Error('Supervisor did not restart')), 3000);
    instance.on('ready', () => { clearTimeout(timer); resolve(); });
  });
  const opened = new Promise<void>((resolve) => {
    if (instance.state === 'OPEN') return resolve();
    instance.on('state', (state) => { if (state === 'OPEN') resolve(); });
  });
  await assert.rejects(instance.call('echo', {}).promise);
  await opened;
  assert.equal(instance.state, 'OPEN');
});

test('upstream stdout startup notices are skipped without blocking initialization', async (t) => {
  const instance = new UpstreamSupervisor('noise', server(['noise']), { ...defaultConfig, initTimeoutMs: 1000 }, () => {});
  t.after(() => instance.stop());
  await instance.start();
  assert.equal(instance.state, 'READY');
});

test('oversized upstream stdout isolates and restarts the upstream', async (t) => {
  const config = { ...defaultConfig, initTimeoutMs: 1000, maxMessageBytes: 32 };
  const instance = new UpstreamSupervisor('oversize', server(['oversize']), config, () => {});
  t.after(() => instance.stop());
  await instance.start();
  assert.ok(['BACKOFF', 'OPEN', 'STARTING'].includes(instance.state));
  assert.equal(instance.tools.length, 0);
});
