import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

export interface RestartConfig {
  initialBackoffMs: number;
  maxBackoffMs: number;
  maxCrashesInWindow: number;
  crashWindowMs: number;
  cooldownMs: number;
}

export interface ServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  restart: RestartConfig;
}

export interface MuxConfig {
  version: 1;
  mode: 'router' | 'passthrough';
  idleTimeoutMs: number;
  startupWaitMs: number;
  initTimeoutMs: number;
  callTimeoutMs: number;
  maxMessageBytes: number;
  pinnedTools: string[];
  servers: Record<string, ServerConfig>;
}

export const defaultRestart: RestartConfig = {
  initialBackoffMs: 500,
  maxBackoffMs: 30000,
  maxCrashesInWindow: 5,
  crashWindowMs: 60000,
  cooldownMs: 60000
};

export const defaultConfig: MuxConfig = {
  version: 1,
  mode: 'router',
  idleTimeoutMs: 600000,
  startupWaitMs: 3000,
  initTimeoutMs: 15000,
  callTimeoutMs: 120000,
  maxMessageBytes: 16777216,
  pinnedTools: [],
  servers: {}
};

function object(value: unknown, at: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${at} must be an object`);
  return value as Record<string, unknown>;
}

function number(value: unknown, fallback: number, at: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${at} must be a non-negative integer`);
  return value as number;
}

export function validateConfig(input: unknown): MuxConfig {
  const raw = object(input, 'config');
  if (raw.version !== undefined && raw.version !== 1) throw new Error('config.version must be 1');
  const mode = raw.mode ?? 'router';
  if (mode !== 'router' && mode !== 'passthrough') throw new Error('config.mode must be router or passthrough');
  const rawServers = raw.servers === undefined ? {} : object(raw.servers, 'config.servers');
  const servers: Record<string, ServerConfig> = {};
  for (const [name, value] of Object.entries(rawServers)) {
    const server = object(value, `servers.${name}`);
    if (typeof server.command !== 'string' || !server.command) throw new Error(`servers.${name}.command must be a non-empty string`);
    const args = server.args ?? [];
    const env = server.env ?? {};
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error(`servers.${name}.args must be strings`);
    const rawEnv = object(env, `servers.${name}.env`);
    if (Object.values(rawEnv).some((entry) => typeof entry !== 'string')) throw new Error(`servers.${name}.env values must be strings`);
    const restartRaw = server.restart === undefined ? {} : object(server.restart, `servers.${name}.restart`);
    servers[name] = {
      command: server.command,
      args: args as string[],
      env: rawEnv as Record<string, string>,
      ...(typeof server.cwd === 'string' ? { cwd: server.cwd } : {}),
      restart: {
        initialBackoffMs: number(restartRaw.initialBackoffMs, defaultRestart.initialBackoffMs, `servers.${name}.restart.initialBackoffMs`),
        maxBackoffMs: number(restartRaw.maxBackoffMs, defaultRestart.maxBackoffMs, `servers.${name}.restart.maxBackoffMs`),
        maxCrashesInWindow: number(restartRaw.maxCrashesInWindow, defaultRestart.maxCrashesInWindow, `servers.${name}.restart.maxCrashesInWindow`),
        crashWindowMs: number(restartRaw.crashWindowMs, defaultRestart.crashWindowMs, `servers.${name}.restart.crashWindowMs`),
        cooldownMs: number(restartRaw.cooldownMs, defaultRestart.cooldownMs, `servers.${name}.restart.cooldownMs`)
      }
    };
  }
  const pinned = raw.pinnedTools ?? [];
  if (!Array.isArray(pinned) || pinned.some((tool) => typeof tool !== 'string')) throw new Error('config.pinnedTools must be strings');
  const maxMessageBytes = number(raw.maxMessageBytes, defaultConfig.maxMessageBytes, 'config.maxMessageBytes');
  if (maxMessageBytes === 0) throw new Error('config.maxMessageBytes must be greater than zero');
  return {
    version: 1,
    mode,
    idleTimeoutMs: number(raw.idleTimeoutMs, defaultConfig.idleTimeoutMs, 'config.idleTimeoutMs'),
    startupWaitMs: number(raw.startupWaitMs, defaultConfig.startupWaitMs, 'config.startupWaitMs'),
    initTimeoutMs: number(raw.initTimeoutMs, defaultConfig.initTimeoutMs, 'config.initTimeoutMs'),
    callTimeoutMs: number(raw.callTimeoutMs, defaultConfig.callTimeoutMs, 'config.callTimeoutMs'),
    maxMessageBytes,
    pinnedTools: pinned as string[],
    servers
  };
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (platform === 'win32') return resolve(env.APPDATA || resolve(homedir(), 'AppData', 'Roaming'), 'mcp-mux', 'config.json');
  return resolve(env.XDG_CONFIG_HOME || resolve(homedir(), '.config'), 'mcp-mux', 'config.json');
}

export async function loadConfig(explicitPath?: string, cwd = process.cwd()): Promise<{ config: MuxConfig; path: string }> {
  const { existsSync } = await import('node:fs');
  const candidate = explicitPath ? resolve(cwd, explicitPath) : resolve(cwd, 'mcp-mux.json');
  const path = explicitPath || existsSync(candidate) ? candidate : defaultConfigPath();
  let raw: unknown = {};
  try {
    const text = await readFile(path, 'utf8');
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (existsSync(path) || explicitPath) throw error;
  }
  return { config: validateConfig(raw), path: resolve(path) };
}

export function resolveServerCwd(server: ServerConfig, clientCwd = process.cwd()): string {
  const cwd = server.cwd ?? clientCwd;
  return isAbsolute(cwd) ? cwd : resolve(clientCwd, cwd);
}

export function expandServerEnv(env: Record<string, string>, source: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; missing: string[] } {
  const missing: string[] = [];
  const expanded: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    expanded[key] = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => {
      const replacement = source[variable];
      if (replacement === undefined) {
        missing.push(variable);
        return '';
      }
      return replacement;
    });
  }
  return { env: { ...source, ...expanded }, missing: [...new Set(missing)] };
}
