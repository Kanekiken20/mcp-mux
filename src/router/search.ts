import type { ToolRoute } from '../protocol/naming.js';

export interface ToolDescription {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface IndexedTool extends ToolDescription {
  canonicalName: string;
  server: string;
  route: ToolRoute;
  degraded?: boolean;
}

function words(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
}

function parameterNames(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
  return Object.keys(properties);
}

export function compactSignature(tool: IndexedTool): string {
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
  const properties = schema?.properties ?? {};
  const required = new Set(schema?.required ?? []);
  const parameters = Object.keys(properties).map((name) => `${name}${required.has(name) ? '*' : ''}`);
  const description = tool.description ? ` — ${tool.description.replace(/\s+/g, ' ').trim()}` : '';
  return `${tool.canonicalName}(${parameters.join(', ')})${description}`;
}

export function searchTools(
  tools: IndexedTool[],
  query = '',
  limit = 10,
  server?: string,
  degradedServers: string[] = []
): string {
  const boundedLimit = Math.min(50, Math.max(1, Math.trunc(limit) || 10));
  const terms = words(query);
  const candidates = tools.filter((tool) => !server || tool.server === server).map((tool) => {
    const nameWords = words(tool.canonicalName);
    const descriptionWords = words(tool.description ?? '');
    const parameterWords = parameterNames(tool.inputSchema).flatMap(words);
    let score = 0;
    for (const term of terms) {
      if (nameWords.includes(term)) score += 5;
      else if (nameWords.some((word) => word.includes(term))) score += 3;
      if (descriptionWords.includes(term)) score += 2;
      else if (descriptionWords.some((word) => word.includes(term))) score += 1;
      if (parameterWords.includes(term)) score += 2;
    }
    return { tool, score };
  }).filter((entry) => terms.length === 0 || entry.score > 0);
  candidates.sort((a, b) => b.score - a.score || a.tool.canonicalName.localeCompare(b.tool.canonicalName));
  const output = candidates.slice(0, boundedLimit).map(({ tool }) => compactSignature(tool));
  const unavailable = [...new Set(degradedServers)].sort();
  if (unavailable.length) output.push(`Warning: unavailable or degraded servers: ${unavailable.join(', ')}`);
  return output.length ? output.join('\n') : 'No matching tools found.';
}
