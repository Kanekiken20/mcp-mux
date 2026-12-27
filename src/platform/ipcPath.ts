import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export interface IpcPaths {
  runDir: string;
  socket: string;
  tokenFile: string;
  scopeHash: string;
}

export function safeUsername(): string {
  try {
    return userInfo().username;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_SYSTEM_ERROR') throw error;
    return process.env.USER || process.env.USERNAME || String(process.getuid?.() ?? 'unknown');
  }
}

export function normalizedIpcPath(socket: string, os = process.platform): string {
  return os === 'win32' ? socket.toLowerCase() : resolve(socket);
}

export function tokenPath(runDir: string, socket: string, os = process.platform): string {
  const normalized = normalizedIpcPath(socket, os);
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return join(runDir, `${hash}.token`);
}

export function getRunDir(env = process.env, os = process.platform): string {
  if (os === 'win32') return resolve(env.LOCALAPPDATA || resolve(env.USERPROFILE || '.', 'AppData', 'Local'), 'mcp-mux', 'run');
  return resolve(env.XDG_RUNTIME_DIR || resolve(env.HOME || '.', '.mcp-mux', 'run'));
}

export function getIpcPaths(configPath: string, configContent: string, cwd = process.cwd(), socketOverride?: string): IpcPaths {
  const os = process.platform;
  const runDir = getRunDir();
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (os !== 'win32') chmodSync(runDir, 0o700);
  let cwdSignature: string;
  try { cwdSignature = realpathSync(cwd); } catch { cwdSignature = resolve(cwd); }
  if (os === 'win32') cwdSignature = cwdSignature.toLowerCase();
  const hash = createHash('sha256')
    .update(`${safeUsername()}\0${resolve(configPath)}\0${createHash('sha256').update(configContent).digest('hex')}\0${cwdSignature}`)
    .digest('hex').slice(0, 16);
  const socket = socketOverride
    ? (os === 'win32' ? socketOverride : resolve(socketOverride))
    : os === 'win32' ? `\\\\.\\pipe\\mcp-mux-${hash}` : join(runDir, `${hash}.sock`);
  if (os !== 'win32' && isAbsolute(socket) && !socket.startsWith(runDir) && socketOverride === undefined) {
    throw new Error('Invalid default IPC socket path');
  }
  return { runDir, socket, tokenFile: tokenPath(runDir, socket, os), scopeHash: hash };
}

export function resolveRunDirTokenName(socket: string): string {
  return createHash('sha256').update(normalizedIpcPath(socket)).digest('hex').slice(0, 16);
}

export function findExecutable(command: string, env = process.env, os = process.platform): string | undefined {
  const searchPath = env.PATH ?? env.Path ?? '';
  const extensions = os === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  const candidates = isAbsolute(command) || command.includes('/') || command.includes('\\')
    ? [command]
    : searchPath.split(os === 'win32' ? ';' : delimiter).map((directory) => join(directory, command));
  for (const candidate of candidates) {
    for (const extension of extensions) {
      const full = extension && !candidate.toLowerCase().endsWith(extension.toLowerCase()) ? candidate + extension : candidate;
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}
