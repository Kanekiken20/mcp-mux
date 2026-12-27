#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultGeneratedConfigPath, discoverServers, generateConfig, writeGeneratedConfig } from './config/discover.js';
import { defaultConfigPath, expandServerEnv, loadConfig } from './config/schema.js';
import { runDaemon, sendControl } from './daemon/daemon.js';
import { UpstreamSupervisor } from './daemon/supervisor.js';
import { getIpcPaths } from './platform/ipcPath.js';
import { serve } from './shim/serve.js';
import { redact } from './util/redact.js';
import type { MuxConfig } from './config/schema.js';

interface Arguments {
  command?: string;
  values: Map<string, string>;
  flags: Set<string>;
}

function parseArgs(argv: string[]): Arguments {
  const [command, ...rest] = argv;
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i]!;
    if (!item.startsWith('--')) throw new Error(`Unexpected argument: ${item}`);
    const [name, inline] = item.slice(2).split('=', 2);
    if (inline !== undefined) values.set(name!, inline);
    else if (['write', 'json', 'passthrough', 'unsafe-log-payloads'].includes(name!)) flags.add(name!);
    else {
      const next = rest[++i];
      if (!next || next.startsWith('--')) throw new Error(`Missing value for --${name}`);
      values.set(name!, next);
    }
  }
  return { ...(command ? { command } : {}), values, flags };
}

function configText(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '{}';
}

async function resolveControlScope(args: Arguments): Promise<{ socket: string; tokenFile: string; config?: MuxConfig }> {
  const explicitSocket = args.values.get('socket') ?? process.env.MCP_MUX_SOCKET;
  if (explicitSocket) {
    const configPath = defaultConfigPath();
    const paths = getIpcPaths(configPath, '{}', process.cwd(), explicitSocket);
    return { socket: paths.socket, tokenFile: paths.tokenFile };
  }
  const loaded = await loadConfig(args.values.get('config'));
  const paths = getIpcPaths(loaded.path, configText(loaded.path), process.cwd());
  return { socket: paths.socket, tokenFile: paths.tokenFile, config: loaded.config };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function initCommand(args: Arguments): Promise<void> {
  const from = args.values.get('from');
  const discovered = discoverServers(from ? { from } : {});
  const content = `${JSON.stringify(generateConfig(discovered.servers), null, 2)}\n`;
  for (const warning of discovered.warnings) process.stderr.write(`Warning: ${warning}\n`);
  if (!args.flags.has('write')) {
    process.stdout.write(content);
    return;
  }
  const output = args.values.get('out') ?? defaultGeneratedConfigPath();
  writeGeneratedConfig(content, output, true);
  process.stdout.write(`Wrote ${resolve(output)}\n`);
}

async function doctorCommand(args: Arguments): Promise<void> {
  const loaded = await loadConfig(args.values.get('config'));
  const warnings: string[] = [];
  for (const [name, server] of Object.entries(loaded.config.servers)) {
    const missing = expandServerEnv(server.env).missing;
    for (const variable of missing) warnings.push(`${name}: ${variable} is unset and will expand to an empty value`);
  }
  const supervisors = Object.entries(loaded.config.servers).map(([name, server]) => new UpstreamSupervisor(name, server, loaded.config, (level, message) => {
    if (level === 'error' || level === 'warn') warnings.push(message);
  }));
  const results = await Promise.all(supervisors.map(async (supervisor) => {
    try { await supervisor.start(); } catch (error) { warnings.push(`${supervisor.name}: ${redact(String(error))}`); }
    return supervisor;
  }));
  try {
    const tools = results.flatMap((server) => server.tools);
    const rawSchemas = tools.map((tool) => JSON.stringify({ name: tool.canonicalName, description: tool.description, inputSchema: tool.inputSchema })).join('');
    const pinnedSchemas = tools.filter((tool) => loaded.config.pinnedTools.includes(tool.canonicalName))
      .map((tool) => ({ name: tool.canonicalName, description: tool.description, inputSchema: tool.inputSchema }));
    const routerSchema = JSON.stringify([
      { name: 'mcp_search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'mcp_describe', inputSchema: { type: 'object', properties: { tools: { type: 'array', items: { type: 'string' } } } } },
      { name: 'mcp_call', inputSchema: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } } } },
      ...pinnedSchemas
    ]);
    const rawTokens = Math.ceil(Buffer.byteLength(rawSchemas) / 4);
    const routerTokens = Math.ceil(Buffer.byteLength(routerSchema) / 4);
    const reductionPercent = rawTokens === 0 ? 0 : Math.max(0, Math.round((1 - routerTokens / rawTokens) * 100));
    const report = {
      healthy: results.every((server) => server.state === 'READY'),
      upstreams: results.map((server) => server.status),
      toolCount: tools.length,
      rawSchemaBytes: Buffer.byteLength(rawSchemas),
      rawTokenEstimate: rawTokens,
      routerTokenEstimate: routerTokens,
      tokenReductionPercent: reductionPercent,
      warnings
    };
    if (args.flags.has('json')) printJson(report);
    else {
      process.stdout.write(`Upstreams: ${results.filter((server) => server.state === 'READY').length}/${results.length} healthy\n`);
      process.stdout.write(`Tools: ${tools.length}; estimated token reduction: ${reductionPercent}% (${rawTokens} → ${routerTokens})\n`);
      for (const warning of warnings) process.stdout.write(`Warning: ${warning}\n`);
    }
    if (!report.healthy) process.exitCode = 1;
  } finally {
    await Promise.all(results.map((server) => server.stop()));
  }
}

async function commandMain(args: Arguments): Promise<void> {
  switch (args.command) {
    case 'init':
      await initCommand(args);
      return;
    case 'serve':
      await serve({
        ...(args.values.get('config') ? { config: args.values.get('config')! } : {}),
        ...(args.values.get('socket') ? { socket: args.values.get('socket')! } : {}),
        passthrough: args.flags.has('passthrough')
      });
      return;
    case 'daemon': {
      const configPath = args.values.get('config');
      if (!configPath) throw new Error('daemon requires --config <path>');
      const loaded = await loadConfig(configPath);
      const text = configText(loaded.path);
      const paths = getIpcPaths(loaded.path, text, process.cwd(), args.values.get('socket'));
      await runDaemon({
        config: loaded.config,
        configPath: loaded.path,
        configContent: text,
        paths,
        cwd: process.cwd(),
        ...(args.values.get('log-file') ? { logFile: args.values.get('log-file')! } : {})
      });
      return;
    }
    case 'doctor':
      await doctorCommand(args);
      return;
    case 'status': {
      const scope = await resolveControlScope(args);
      const status = await sendControl(scope.socket, scope.tokenFile, 'status');
      if (args.flags.has('json')) printJson(status);
      else process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return;
    }
    case 'stop': {
      const scope = await resolveControlScope(args);
      await sendControl(scope.socket, scope.tokenFile, 'stop');
      process.stdout.write('Daemon stopped.\n');
      return;
    }
    default:
      throw new Error('Usage: mcp-mux <serve|daemon|init|doctor|status|stop> [options]');
  }
}

try {
  await commandMain(parseArgs(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`mcp-mux: ${redact(error instanceof Error ? error.message : String(error))}\n`);
  process.exitCode = 1;
}
