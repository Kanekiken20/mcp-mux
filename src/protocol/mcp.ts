import type { JsonObject } from './ndjson.js';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26'] as const;

export function initializeResult(params: unknown): JsonObject {
  const requested = params && typeof params === 'object'
    ? (params as { protocolVersion?: unknown }).protocolVersion
    : undefined;
  const version = typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested as typeof SUPPORTED_PROTOCOL_VERSIONS[number])
    ? requested
    : '2025-03-26';
  return {
    protocolVersion: version,
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: 'mcp-mux', version: '1.0.0' }
  };
}

export function isRequest(message: JsonObject): boolean {
  return message.id !== undefined && message.id !== null;
}

export function isRpcMessage(value: unknown): value is JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.jsonrpc === '2.0' && typeof record.method === 'string';
}

export async function collectToolPages<T>(
  request: (cursor?: string) => Promise<{ tools?: T[]; nextCursor?: string }>,
  maxPages = 100
): Promise<T[]> {
  const tools: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await request(cursor);
    tools.push(...(result.tools ?? []));
    if (!result.nextCursor) return tools;
    cursor = result.nextCursor;
  }
  throw new Error(`tools/list exceeded the ${maxPages}-page safety bound`);
}
