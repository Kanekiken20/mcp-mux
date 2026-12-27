import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactEnv, SENSITIVE_ENV_KEY_RE } from '../src/util/redact.js';

test('sensitive env key matching and resolved value redaction', () => {
  assert.equal(SENSITIVE_ENV_KEY_RE.test('GITHUB_PERSONAL_ACCESS_TOKEN'), true);
  assert.equal(SENSITIVE_ENV_KEY_RE.test('PUBLIC_NAME'), false);
  assert.deepEqual(redactEnv({ TOKEN: 'secret123', LABEL: 'visible' }), { TOKEN: '[REDACTED]', LABEL: 'visible' });
  assert.equal(redact('token=ghp_abcdefghijklmnopqrstuvwxyz', {}), 'token=[REDACTED]');
});

test('credential formats are scrubbed from logs', () => {
  const input = 'Bearer abc https://user:password@example.test --token=value sk-ab12 ghp_abcdefgh xoxb-abcd';
  const output = redact(input, {});
  for (const secret of ['abc', 'user:password', '--token=value', 'sk-ab12', 'ghp_abcdefgh', 'xoxb-abcd']) {
    assert.equal(output.includes(secret), false);
  }
});
