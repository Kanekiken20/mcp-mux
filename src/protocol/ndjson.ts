import { EventEmitter } from 'node:events';

export type JsonObject = Record<string, unknown>;
export type FrameErrorKind = 'oversize' | 'parse' | 'invalid';

export class NdjsonDecoder extends EventEmitter {
  private parts: Buffer[] = [];
  private bufferedBytes = 0;
  private discarding = false;
  private ended = false;

  constructor(readonly maxMessageBytes = 16 * 1024 * 1024, readonly skipNoise = false) {
    super();
    if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) {
      throw new RangeError('maxMessageBytes must be a positive safe integer');
    }
  }

  push(chunk: Buffer | string): void {
    if (this.ended) return;
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let i = 0; i < input.length; i++) {
      if (input[i] !== 0x0a) continue;
      this.append(input.subarray(start, i));
      this.finishLine();
      start = i + 1;
    }
    if (start < input.length) this.append(input.subarray(start));
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.discarding) this.emit('frameError', { kind: 'oversize' satisfies FrameErrorKind });
    else if (this.bufferedBytes > 0) this.finishLine();
    this.clearLine();
    this.emit('end');
  }

  private append(part: Buffer): void {
    if (this.discarding || part.length === 0) return;
    this.bufferedBytes += part.length;
    if (this.bufferedBytes > this.maxMessageBytes) {
      this.discarding = true;
      this.parts = [];
      return;
    }
    this.parts.push(part);
  }

  private finishLine(): void {
    if (this.discarding) {
      this.emit('frameError', { kind: 'oversize' satisfies FrameErrorKind });
      this.clearLine();
      return;
    }
    let line = Buffer.concat(this.parts, this.bufferedBytes);
    this.clearLine();
    if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
    if (line.length === 0) return;
    try {
      const value: unknown = JSON.parse(line.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        this.emit('frameError', { kind: 'invalid' satisfies FrameErrorKind });
      } else {
        this.emit('message', value as JsonObject);
      }
    } catch {
      const text = line.toString('utf8');
      if (this.skipNoise) this.emit('noise', text);
      else this.emit('frameError', { kind: 'parse' satisfies FrameErrorKind });
    }
  }

  private clearLine(): void {
    this.parts = [];
    this.bufferedBytes = 0;
    this.discarding = false;
  }
}

export function rpcError(id: unknown, code: number, message: string): JsonObject {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

export function parseClientFrame(line: string): JsonObject | JsonObject[] {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw Object.assign(new Error('Parse error'), { code: -32700 });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Invalid Request'), { code: -32600 });
  }
  return value as JsonObject;
}
