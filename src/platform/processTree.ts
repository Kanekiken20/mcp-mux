import { spawn, type ChildProcess } from 'node:child_process';

export async function terminateProcessTree(child: ChildProcess, graceMs = 2000): Promise<void> {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { child.kill(); resolve(); });
      killer.once('exit', () => { if (child.exitCode === null) child.kill(); resolve(); });
    });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
      resolve();
    }, graceMs);
    timer.unref();
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
