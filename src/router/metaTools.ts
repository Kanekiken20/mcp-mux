import type { IndexedTool } from './search.js';
import { searchTools } from './search.js';

export interface CallToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface MetaToolContext {
  tools: IndexedTool[];
  degradedServers: string[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
}

export const META_TOOLS = [
  {
    name: 'mcp_search',
    description: 'Search available upstream tools and return compact signatures.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        server: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 }
      }
    }
  },
  {
    name: 'mcp_describe',
    description: 'Return full schemas for canonical tools.',
    inputSchema: {
      type: 'object',
      properties: { tools: { type: 'array', items: { type: 'string' } } },
      required: ['tools']
    }
  },
  {
    name: 'mcp_call',
    description: 'Call a canonical upstream tool by name.',
    inputSchema: {
      type: 'object',
      properties: { tool: { type: 'string' }, arguments: { type: 'object' } },
      required: ['tool']
    }
  }
] as const;

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

export async function handleMetaTool(
  name: string,
  args: Record<string, unknown>,
  context: MetaToolContext
): Promise<CallToolResult> {
  if (name === 'mcp_search') {
    const query = typeof args.query === 'string' ? args.query : '';
    const server = typeof args.server === 'string' ? args.server : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : 10;
    return textResult(searchTools(context.tools, query, limit, server, context.degradedServers));
  }
  if (name === 'mcp_describe') {
    const requested = Array.isArray(args.tools) ? args.tools : typeof args.tools === 'string' ? [args.tools] : [];
    const byName = new Map(context.tools.map((tool) => [tool.canonicalName, tool]));
    const found: Array<{ name: string; description?: string; inputSchema?: unknown }> = [];
    const notFound: string[] = [];
    for (const item of requested) {
      if (typeof item !== 'string') continue;
      const tool = byName.get(item);
      if (tool) {
        found.push({
          name: tool.canonicalName,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {})
        });
      }
      else notFound.push(item);
    }
    return textResult(JSON.stringify({ found, notFound }));
  }
  if (name === 'mcp_call') {
    if (typeof args.tool !== 'string') return textResult('The "tool" argument is required.', true);
    const tool = context.tools.find((entry) => entry.canonicalName === args.tool);
    if (!tool) return textResult(`Unknown tool: ${args.tool}`, true);
    if (context.degradedServers.includes(tool.server)) return textResult(`Upstream "${tool.server}" is unavailable.`, true);
    const callArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
      ? args.arguments as Record<string, unknown>
      : {};
    return context.callTool(tool.canonicalName, callArgs);
  }
  return textResult(`Unknown meta-tool: ${name}`, true);
}

export function exposedMetaTools(): object[] {
  return META_TOOLS.map((tool) => ({ ...tool }));
}
