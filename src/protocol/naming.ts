import { createHash } from 'node:crypto';

export interface ToolRoute {
  server: string;
  upstreamTool: string;
}

export function sanitizeToolName(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return sanitized || '_';
}

export function createCanonicalName(server: string, tool: string, used: Set<string>): string {
  const base = sanitizeToolName(`${server}__${tool}`);
  let name = base;
  if (used.has(name)) {
    const suffix = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 4);
    name = `${base.slice(0, 59)}_${suffix}`;
    let counter = 0;
    while (used.has(name)) {
      const extra = createHash('sha256').update(`${server}\0${tool}\0${++counter}`).digest('hex').slice(0, 4);
      name = `${base.slice(0, 59)}_${extra}`;
    }
  }
  used.add(name);
  return name;
}
