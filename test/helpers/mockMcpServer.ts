import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

const scenario = process.argv[2] ?? 'normal';
if (process.env.MOCK_PID_FILE) writeFileSync(process.env.MOCK_PID_FILE, String(process.pid));
if (process.env.MOCK_CANCEL_FILE && scenario === 'cancellable') {
  // cancellation is observed below from notification lines
}
if (scenario === 'oversize') process.stdout.write(`${'A'.repeat(128)}\n`);
let initialized = false;

const tools = scenario === 'many' || scenario === 'paged'
  ? Array.from({ length: 6 }, (_, index) => ({
    name: `tool_${index}`,
    description: `Search issue and tool number ${index}`,
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, repo: { type: 'string' } }, required: ['query'] }
  }))
  : [{
    name: 'echo',
    description: 'Echo the supplied value',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }
  }];

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

if (scenario === 'noise') process.stdout.write('Starting mock MCP server...\n');

const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  let message: Record<string, unknown>;
  try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
  const method = message.method;
  if (method === 'notifications/cancelled') {
    if (process.env.MOCK_CANCEL_FILE) writeFileSync(process.env.MOCK_CANCEL_FILE, 'cancelled');
    return;
  }
  if (method === 'notifications/initialized') return;
  if (message.jsonrpc !== '2.0' || message.id === undefined || message.id === null) return;
  if (method === 'initialize') {
    initialized = true;
    write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'mock', version: '1' } } });
    return;
  }
  if (!initialized) {
    write({ jsonrpc: '2.0', id: message.id, error: { code: -32002, message: 'Not initialized' } });
    return;
  }
  if (method === 'tools/list') {
    const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
    if (scenario === 'paged') {
      write(cursor
        ? { jsonrpc: '2.0', id: message.id, result: { tools: [tools[1]], nextCursor: null } }
        : { jsonrpc: '2.0', id: message.id, result: { tools: [tools[0]], nextCursor: 'next' } });
      return;
    }
    write({ jsonrpc: '2.0', id: message.id, result: { tools } });
    return;
  }
  if (method === 'tools/call') {
    if (scenario === 'crash') process.exit(9);
    const params = message.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    const requestParams = message.params as { _meta?: { progressToken?: unknown } } | undefined;
    const progressToken = requestParams?._meta?.progressToken;
    if (progressToken !== undefined) {
      write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: 1, total: 1 } });
    }
    if (scenario === 'listchanged') {
      write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
    const args = params?.arguments ?? {};
    const respond = (): void => write({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ tool: params?.name, arguments: args }) }] }
    });
    if (typeof args.delayMs === 'number' && args.delayMs > 0) {
      setTimeout(respond, args.delayMs);
    } else respond();
    return;
  }
  if (method === 'ping') write({ jsonrpc: '2.0', id: message.id, result: {} });
  else write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method Not Found' } });
});
