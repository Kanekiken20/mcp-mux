import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./helpers/mockMcpServer.js', import.meta.url));

test('init dry-run discovers stdio servers and skips HTTP entries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-mux-init-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  const source = join(directory, 'client.json');
  await writeFile(source, JSON.stringify({ mcpServers: {
    alpha: { command: 'node', args: ['server.js'] },
    remote: { url: 'https://example.test/mcp' },
    'mcp-mux': { command: 'ignored' }
  } }));
  const result = spawnSync(process.execPath, [cli, 'init', '--from', source], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout) as { servers: Record<string, unknown> };
  assert.deepEqual(Object.keys(config.servers), ['alpha']);
  assert.match(result.stderr, /Skipped HTTP\/SSE/);
});

test('repo-local config refuses a literal sensitive value', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-mux-secret-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  const output = join(directory, 'mcp-mux.json');
  const cliSource = JSON.stringify({ mcpServers: { git: { command: 'git', env: { API_TOKEN: 'literal-secret-value' } } } });
  const content = join(directory, 'generated.json');
  await writeFile(content, cliSource);
  const result = spawnSync(process.execPath, [cli, 'init', '--from', content, '--out', output, '--write'], { cwd: directory, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to write literal secret/);
  await assert.rejects(readFile(output));
});

test('repo-local config refusal canonicalizes symlinked output parents', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Creating directory symlinks may require elevated Windows privileges');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'mcp-mux-secret-symlink-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  const alias = join(directory, 'alias');
  const source = join(directory, 'generated.json');
  await symlink(directory, alias, 'dir');
  await writeFile(source, JSON.stringify({
    mcpServers: { git: { command: 'git', env: { API_TOKEN: 'literal-secret-value' } } }
  }));
  const result = spawnSync(process.execPath, [cli, 'init', '--from', source, '--out', join(alias, 'mcp-mux.json'), '--write'], {
    cwd: directory,
    encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to write literal secret/);
  await assert.rejects(readFile(join(directory, 'mcp-mux.json')));
});

test('doctor returns a JSON token-savings report and tears down probes', async () => {
  const result = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { tokenReductionPercent: number; toolCount: number; healthy: boolean };
  assert.equal(report.healthy, true);
  assert.equal(report.toolCount, 0);
  assert.equal(report.tokenReductionPercent, 0);
});

test('doctor probes a configured server, reports schemas, and leaves no upstream process', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-mux-doctor-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  const pidFile = join(directory, 'upstream.pid');
  const config = join(directory, 'config.json');
  await writeFile(config, JSON.stringify({
    version: 1,
    servers: {
      mock: {
        command: process.execPath,
        args: [fixture],
        cwd: directory,
        env: { MOCK_PID_FILE: pidFile, API_TOKEN: '${MISSING_DOCTOR_TOKEN}' }
      }
    }
  }));
  const result = spawnSync(process.execPath, [cli, 'doctor', '--config', config, '--json'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { toolCount: number; rawSchemaBytes: number; warnings: string[] };
  assert.equal(report.toolCount, 1);
  assert.ok(report.rawSchemaBytes > 0);
  assert.ok(report.warnings.some((warning) => warning.includes('MISSING_DOCTOR_TOKEN')));
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
});
