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

export function assertStrongToken(name: string, value: string | undefined): string {
  if (!value || value.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `${name} must be set to a random secret of at least ${MIN_TOKEN_LENGTH} characters (try: openssl rand -hex 32)`,
    );
  }
  return value;
}
