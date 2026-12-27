import { existsSync } from 'node:fs';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { delimiter, dirname, extname, join, resolve } from 'node:path';
import { findExecutable } from './ipcPath.js';

export interface SpawnServerOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function quoteCmdArgument(value: string): string {
  const escapedTrailingBackslashes = value.replace(/(\\+)$/, '$1$1');
  return `"${escapedTrailingBackslashes}"`;
}

function assertSafeCmdCharacters(value: string): void {
  if (/["&|<>^%!\r\n\0]/.test(value)) throw new Error('Unsafe character in Windows command shim argument');
}

function npmCliFor(executable: string): { script: string; kind: 'npx' | 'npm' } | undefined {
  const basename = executable.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const kind = basename.startsWith('npx') ? 'npx' : basename.startsWith('npm') ? 'npm' : undefined;
  if (!kind) return undefined;
  const directory = dirname(executable);
  const candidates = [
    join(directory, 'node_modules', 'npm', 'bin'),
    join(dirname(directory), 'npm', 'bin'),
    join(dirname(dirname(executable)), 'node_modules', 'npm', 'bin')
  ];
  for (const candidate of candidates) {
    const script = join(candidate, kind === 'npx' ? 'npx-cli.js' : 'npm-cli.js');
    if (existsSync(script)) return { script, kind };
  }
  return undefined;
}

function resolveWindows(options: SpawnServerOptions): { command: string; args: string[]; extra: SpawnOptions } {
  const executable = findExecutable(options.command, options.env, 'win32');
  if (!executable) throw new Error(`Unable to resolve executable "${options.command}" on Windows`);
  const npmCli = npmCliFor(executable);
  if (npmCli) return { command: process.execPath, args: [npmCli.script, ...options.args], extra: {} };
  if (extname(executable).toLowerCase() === '.exe') return { command: executable, args: options.args, extra: {} };
  if (!['.cmd', '.bat'].includes(extname(executable).toLowerCase())) {
    return { command: executable, args: options.args, extra: {} };
  }
  assertSafeCmdCharacters(options.command);
  for (const arg of options.args) assertSafeCmdCharacters(arg);
  const comspec = options.env.ComSpec || join(options.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const commandLine = '"' + [quoteCmdArgument(executable), ...options.args.map(quoteCmdArgument)].join(' ') + '"';
  return {
    command: comspec,
    args: ['/d', '/s', '/c', commandLine],
    extra: { windowsVerbatimArguments: true }
  };
}

export function spawnServer(options: SpawnServerOptions): ChildProcess {
  const windows = process.platform === 'win32';
  if (windows) {
    const resolved = resolveWindows(options);
    return spawn(resolved.command, resolved.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      ...resolved.extra
    });
  }
  const executable = findExecutable(options.command, options.env) ?? options.command;
  return spawn(executable, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    shell: false
  });
}

export function resolveExecutableForTest(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return findExecutable(command, env);
}
