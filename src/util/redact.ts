export const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE|PRIVATE)/i;

const credentialPatterns = [
  /Bearer\s+\S+/gi,
  /:\/\/[^:\s]+:[^@\s]+@/g,
  /--(?:token|key|secret|password)[=\s]+\S+/gi,
  /sk-[A-Za-z0-9_-]+/g,
  /gh[pousr]_[A-Za-z0-9_]+/g,
  /xox[baprs]-[A-Za-z0-9-]+/g
];

export function redact(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let result = value;
  for (const [key, secret] of Object.entries(env)) {
    if (secret && secret.length >= 6 && SENSITIVE_ENV_KEY_RE.test(key)) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  for (const pattern of credentialPatterns) result = result.replace(pattern, '[REDACTED]');
  return result;
}

export function redactEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [
    key,
    SENSITIVE_ENV_KEY_RE.test(key) && value.length >= 6 ? '[REDACTED]' : value
  ]));
}
