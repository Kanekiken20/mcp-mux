import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { NdjsonDecoder, rpcError, type JsonObject } from '../protocol/ndjson.js';
import { loadConfig } from '../config/schema.js';
import { getIpcPaths } from '../platform/ipcPath.js';
import { redact } from '../util/redact.js';

interface ServeOptions {
  config?: string;
  socket?: string;
  passthrough?: boolean;
}

function writeStdout(line: string): void {
  try { process.stdout.write(`${line}\n`); } catch { /* EPIPE is handled by the stream error listener. */ }
}

async function openSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function connectAuthenticated(path: string, tokenFile: string, configPath: string, socketPath: string, cwd: string, mode: 'router' | 'passthrough'): Promise<Socket> {
  const deadline = Date.now() + 5000;
  let spawned = false;
  let lastError: unknown;
  while (Date.now() < deadline) {
    let token = '';
    try {
      if (existsSync(tokenFile)) token = readFileSync(tokenFile, 'utf8');
      if (token) {
        const socket = await openSocket(path);
        const decoder = new NdjsonDecoder();
        const ack = await new Promise<boolean>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Daemon hello_ack timed out')), 700);
          timer.unref();
          decoder.on('message', (message: JsonObject) => {
            if (message.kind !== 'hello_ack') return;
            clearTimeout(timer);
            resolve(message.ok === true);
          });
          socket.on('data', (chunk) => decoder.push(chunk));
          socket.once('error', (error) => { clearTimeout(timer); reject(error); });
          socket.write(`${JSON.stringify({ kind: 'hello', token, clientId: randomBytes(12).toString('hex'), role: 'shim', mode })}\n`);
        });
        if (ack) return socket;
        socket.destroy();
      }
    } catch (error) {
      lastError = error;
    }
    if (!spawned) {
      if (process.platform !== 'win32' && (errorCode(lastError) === 'ECONNREFUSED')) {
        try { unlinkSync(socketPath); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') lastError = error;
        }
      }

      function errorCode(error: unknown): string | undefined {
        return error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined;
      }
      const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
      const logFile = resolve(dirname(tokenFile), `${socketPath.split(/[\\/]/).pop()?.replace(/\.sock$/, '') ?? 'daemon'}.log`);
      const args = [cli, 'daemon', '--config', configPath, '--socket', socketPath, '--log-file', logFile];
      const child = spawn(process.execPath, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
      child.unref();
      spawned = true;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(30, deadline - Date.now())) * (0.8 + Math.random() * 0.4)));
  }
  throw new Error(`Unable to connect to mcp-mux daemon: ${lastError instanceof Error ? lastError.message : 'startup timed out'}`);
}

export async function serve(options: ServeOptions): Promise<void> {
  const loaded = await loadConfig(options.config);
  const configContent = existsSync(loaded.path) ? readFileSync(loaded.path, 'utf8') : '{}';
  const paths = getIpcPaths(loaded.path, configContent, process.cwd(), options.socket ?? process.env.MCP_MUX_SOCKET);
  const socket = await connectAuthenticated(paths.socket, paths.tokenFile, loaded.path, paths.socket, process.cwd(), options.passthrough || loaded.config.mode === 'passthrough' ? 'passthrough' : 'router');
  const decoder = new NdjsonDecoder(loaded.config.maxMessageBytes);
  let shuttingDown = false;
  const close = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    socket.end();
  };
  process.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') process.stderr.write(`${redact(error.message)}\n`);
  });
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') close();
    else process.stderr.write(`${redact(error.message)}\n`);
  });
  decoder.on('message', (message: JsonObject) => {
    if (message.kind === 'rpc' && message.payload && typeof message.payload === 'object') writeStdout(JSON.stringify(message.payload));
  });
  decoder.on('frameError', (error: { kind: string }) => {
    socket.write(`${JSON.stringify({ kind: 'rpc', payload: rpcError(null, error.kind === 'parse' ? -32700 : -32600, error.kind === 'parse' ? 'Parse error' : 'Invalid Request') })}\n`);
  });
  socket.on('data', (chunk) => decoder.push(chunk));
  socket.once('close', () => { decoder.end(); process.stdin.pause(); });
  socket.once('error', (error) => {
    if (!shuttingDown) process.stderr.write(`mcp-mux daemon connection: ${redact(error.message)}\n`);
  });

  const input = new NdjsonDecoder(loaded.config.maxMessageBytes);
  input.on('message', (payload: JsonObject) => {
    if (payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      if (payload.id !== undefined && payload.id !== null) {
        socket.write(`${JSON.stringify({ kind: 'rpc', payload: rpcError(payload.id, -32600, 'Invalid Request') })}\n`);
      }
      return;
    }
    socket.write(`${JSON.stringify({ kind: 'rpc', payload })}\n`);
  });
  input.on('frameError', (error: { kind: string }) => {
    socket.write(`${JSON.stringify({ kind: 'rpc', payload: rpcError(null, error.kind === 'parse' ? -32700 : -32600, error.kind === 'parse' ? 'Parse error' : 'Invalid Request') })}\n`);
  });
  process.stdin.on('data', (chunk: Buffer) => input.push(chunk));
  process.stdin.once('end', () => { input.end(); close(); });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await new Promise<void>((resolve) => socket.once('close', resolve));
}
