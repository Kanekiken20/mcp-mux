import { existsSync, readFileSync, mkdirSync, writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, dirname, resolve, join } from 'node:path';
import { SENSITIVE_ENV_KEY_RE } from '../util/redact.js';

interface ClientEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

export function defaultClientConfigPaths(home = homedir(), os: NodeJS.Platform = platform(), cwd = process.cwd()): string[] {
  const paths: string[] = [];
  if (os === 'win32') paths.push(resolve(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json'));
  else if (os === 'darwin') paths.push(join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  else paths.push(join(home, '.config', 'Claude', 'claude_desktop_config.json'));
  paths.push(join(home, '.claude.json'), resolve(cwd, '.mcp.json'), join(home, '.cursor', 'mcp.json'), resolve(cwd, '.cursor', 'mcp.json'));
  return paths;
}

function entriesFromFile(file: string): Record<string, ClientEntry> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, ClientEntry> };
    return parsed.mcpServers ?? {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Unable to read client config ${file}: ${(error as Error).message}`);
  }
}

export function discoverServers(options: { from?: string; cwd?: string; home?: string; os?: NodeJS.Platform } = {}): { servers: Record<string, ClientEntry>; warnings: string[] } {
  const paths = options.from ? [resolve(options.cwd ?? process.cwd(), options.from)] : defaultClientConfigPaths(options.home, options.os, options.cwd);
  const servers: Record<string, ClientEntry> = {};
  const warnings: string[] = [];
  for (const file of paths) {
    if (!existsSync(file)) continue;
    for (const [name, entry] of Object.entries(entriesFromFile(file))) {
      if (name === 'mcp-mux' || name.startsWith('mcp-mux-')) continue;
      if (entry.url && !entry.command) {
        warnings.push(`Skipped HTTP/SSE server "${name}" from ${file}`);
        continue;
      }
      if (entry.command) servers[name] = entry;
    }
  }
  return { servers, warnings };
}

export function generateConfig(servers: Record<string, ClientEntry>): object {
  return { version: 1, mode: 'router', servers: Object.fromEntries(Object.entries(servers).map(([name, value]) => [name, {
    command: value.command,
    args: value.args ?? [],
    ...(value.env ? { env: value.env } : {})
  }])) };
}

export function writeGeneratedConfig(content: string, output: string, force = false, cwd = process.cwd()): void {
  const destination = resolve(cwd, output);
  const canonicalPath = (path: string): string => {
    let canonical: string;
    try {
      canonical = realpathSync(path);
    } catch {
      canonical = resolve(path);
    }
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  };
  const outputName = basename(destination);
  const isRepoLocalConfig = (process.platform === 'win32' ? outputName.toLowerCase() : outputName) === 'mcp-mux.json'
    && canonicalPath(dirname(destination)) === canonicalPath(cwd);
  if (isRepoLocalConfig) {
    const parsed = JSON.parse(content) as { servers?: Record<string, ClientEntry> };
    for (const [server, config] of Object.entries(parsed.servers ?? {})) {
      for (const [key, value] of Object.entries(config.env ?? {})) {
        if (SENSITIVE_ENV_KEY_RE.test(key) && value && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) {
          throw new Error(`Refusing to write literal secret ${key} for server "${server}" to repo-local ./mcp-mux.json`);
        }
      }
    }
  }
  if (existsSync(destination) && !force) throw new Error(`Refusing to overwrite ${destination} without --write`);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  writeFileSync(destination, content, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(destination, 0o600);
}

export function defaultGeneratedConfigPath(home = homedir(), os: NodeJS.Platform = platform()): string {
  return os === 'win32'
    ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'mcp-mux', 'config.json')
    : join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'mcp-mux', 'config.json');
}
