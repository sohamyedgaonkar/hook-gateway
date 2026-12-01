/** Keeps provider credentials out of anything that leaves the gateway: client responses and logs. */

import { config } from "../config.js";

const SECRET_ENV_NAME = /(?:API_KEY|SECRET|TOKEN|PASSWORD)$/i;
const MIN_SECRET_LENGTH = 8;

const PATTERNS: RegExp[] = [
  /\b(?:authorization|x-api-key|api-key|proxy-authorization)\s*[:=]\s*(?:bearer\s+)?[^\s,;"'}]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
];

/** Every secret value this process was configured with, longest first so overlapping values redact cleanly. */
function configuredSecrets(): string[] {
  const values = new Set<string>();
  for (const provider of Object.values(config.providers)) {
    if (provider.apiKey) values.add(provider.apiKey);
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (value && SECRET_ENV_NAME.test(name)) values.add(value);
  }
  return [...values].filter((v) => v.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const secret of configuredSecrets()) out = out.split(secret).join("[redacted]");
  for (const pattern of PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}

/**
 * A failed provider call. `message` is safe to show a client; the provider's response body, which may echo
 * request headers, is kept only as redacted `detail` for operators.
 */
export class UpstreamError extends Error {
  readonly detail: string;
  constructor(
    readonly provider: string,
    readonly status: number,
    detail: string
  ) {
    super(`${provider} upstream error (HTTP ${status})`);
    this.name = "UpstreamError";
    this.detail = redactSecrets(detail).slice(0, 500);
  }
}
