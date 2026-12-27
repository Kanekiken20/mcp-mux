import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { terminateProcessTree } from '../src/platform/processTree.js';

test('POSIX teardown tolerates EPERM for an already-exited process group', async (t) => {
  if (process.platform === 'win32') return;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch { /* The process may already have exited. */ }
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const childPid = child.pid;
  assert.ok(childPid);
  const originalKill = process.kill;
  let groupSignalAttempted = false;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === -childPid) {
      groupSignalAttempted = true;
      const error = new Error('operation not permitted') as NodeJS.ErrnoException;
      error.code = 'EPERM';
      throw error;
    }
    return originalKill(pid, signal);
  }) as typeof process.kill;
  try {
    await assert.doesNotReject(terminateProcessTree(child as ChildProcess, 10));
    assert.equal(groupSignalAttempted, true);
  } finally {
    process.kill = originalKill;
  }
});
