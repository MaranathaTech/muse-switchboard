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
