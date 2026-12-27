import { spawn, type ChildProcess } from 'node:child_process';

export async function terminateProcessTree(child: ChildProcess, graceMs = 2000): Promise<void> {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const fallback = (): void => {
        try { child.kill(); } catch { /* The process may have already exited. */ }
        resolve();
      };
      killer.once('error', fallback);
      killer.once('exit', fallback);
    });
    return;
  }
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-child.pid!, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH' || code === 'EPERM') {
        try { child.kill(signal); } catch { /* The child may be an exited or zombie process. */ }
      } else {
        try { child.kill(signal); } catch { /* Prefer a best-effort teardown over an unhandled kill error. */ }
      }
    }
  };
  signalGroup('SIGTERM');
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      signalGroup('SIGKILL');
      resolve();
    }, graceMs);
    timer.unref();
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
