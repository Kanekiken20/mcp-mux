import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanonicalName, sanitizeToolName } from '../src/protocol/naming.js';

test('canonical names sanitize unsupported characters while preserving separators', () => {
  assert.equal(createCanonicalName('my server', 'tool/name', new Set()), 'my_server__tool_name');
  assert.equal(sanitizeToolName('a'.repeat(70)).length, 64);
  assert.equal(createCanonicalName('s', '__x__', new Set()), 's____x__');
});

test('collisions get deterministic hashed suffixes without replacing the route separator', () => {
  const used = new Set<string>();
  const first = createCanonicalName('a?', 'tool', used);
  const second = createCanonicalName('a_', 'tool', used);
  assert.equal(first, 'a___tool');
  assert.match(second, /^a___tool_[0-9a-f]{4}$/);
  assert.equal(createCanonicalName('a_', 'tool', new Set([first])), second);
});
