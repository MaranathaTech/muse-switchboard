import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const MIN_TOKEN_LENGTH = 32;

export function tokensEqual(provided: string, expected: string): boolean {
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1];
}

export const MIN_TOKEN_DISTINCT = 10;

export function assertStrongToken(name: string, value: string | undefined): string {
  const printable = new RegExp(`^[\\x21-\\x7e]{${MIN_TOKEN_LENGTH},}$`);
  if (!value || !printable.test(value) || new Set(value).size < MIN_TOKEN_DISTINCT) {
    throw new Error(
      `${name} must be a random secret of at least ${MIN_TOKEN_LENGTH} printable ASCII characters with no spaces and at least ${MIN_TOKEN_DISTINCT} different characters (generate one with: node dist/cli.js token)`,
    );
  }
  return value;
}

/**
 * The service's own check. Setup and `token` make strong tokens, but an install from 1.2.0 may hold one
 * that only met the old rule (32+ characters): refusing it would fail every upgrade's health check and
 * roll it back, so such a token is kept with a warning. Shorter than that is still refused.
 */
export function checkServiceToken(name: string, value: string | undefined): { token: string; warning?: string } {
  if (!value || value.length < MIN_TOKEN_LENGTH) {
    throw new Error(`${name} must be a random secret of at least ${MIN_TOKEN_LENGTH} characters (generate one with: node dist/cli.js token)`);
  }
  try {
    return { token: assertStrongToken(name, value) };
  } catch {
    return { token: value, warning: `weak ${name}; run node dist/cli.js token and update Muse` };
  }
}
