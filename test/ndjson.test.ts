import test from 'node:test';
import assert from 'node:assert/strict';
import { NdjsonDecoder, parseClientFrame } from '../src/protocol/ndjson.js';

test('NDJSON decodes chunked CRLF messages and ignores empty lines', () => {
  const decoder = new NdjsonDecoder();
  const messages: unknown[] = [];
  decoder.on('message', (message) => messages.push(message));
  decoder.push('{"a":');
  decoder.push('1}\r\n\n{"b":2}\n');
  assert.deepEqual(messages, [{ a: 1 }, { b: 2 }]);
});

test('oversize streaming frame emits one error after newline and recovers', () => {
  const decoder = new NdjsonDecoder(5);
  const errors: unknown[] = [];
  const messages: unknown[] = [];
  decoder.on('frameError', (error) => errors.push(error));
  decoder.on('message', (message) => messages.push(message));
  decoder.push('123456');
  decoder.push('789\n{}\n');
  assert.equal(errors.length, 1);
  assert.deepEqual(messages, [{}]);
});

test('upstream stdout noise can be skipped and reported', () => {
  const decoder = new NdjsonDecoder(100, true);
  const noise: string[] = [];
  const messages: unknown[] = [];
  decoder.on('noise', (line) => noise.push(line));
  decoder.on('message', (message) => messages.push(message));
  decoder.push('npx notice\n{"jsonrpc":"2.0"}\n');
  assert.deepEqual(noise, ['npx notice']);
  assert.deepEqual(messages, [{ jsonrpc: '2.0' }]);
});

test('malformed JSON and invalid object shapes use the required codes', () => {
  assert.throws(() => parseClientFrame('{'), (error: unknown) => (error as { code: number }).code === -32700);
  assert.throws(() => parseClientFrame('[]'), (error: unknown) => (error as { code: number }).code === -32600);
  assert.throws(() => parseClientFrame('null'), (error: unknown) => (error as { code: number }).code === -32600);
});

test('EOF emits one error for a partial oversized frame', () => {
  const decoder = new NdjsonDecoder(2);
  let count = 0;
  decoder.on('frameError', () => count++);
  decoder.push('too long');
  decoder.end();
  assert.equal(count, 1);
});
