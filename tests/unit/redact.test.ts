import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/shared/redact.js";

describe("redactSecrets", () => {
  it("removes token shapes, key assignments, URL passwords and private keys", () => {
    const text = [
      "openai sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234",
      "gh ghp_0123456789abcdefghijklmnopqrstuvwxyzAB",
      "aws AKIAIOSFODNN7EXAMPLE",
      "FIREWORKS_API_KEY=fw_3ZabcdefghijklmnopqrstuV",
      'password: "hunter2hunter2"',
      "db postgres://me:s3cretpass@db.example.com/app",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const out = redactSecrets(text);
    for (const leaked of ["sk-proj-AbCd", "ghp_0123", "AKIAIOSFODNN7EXAMPLE", "fw_3Z", "hunter2", "s3cretpass", "b3BlbnNzaC1rZXk"]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("[redacted secret]");
    expect(out).toContain("postgres://me:[redacted secret]@db.example.com/app");
  });

  it("leaves ordinary text alone", () => {
    const text = "Prefers terse answers. Token budget is tight. Uses pnpm, not npm.";
    expect(redactSecrets(text)).toBe(text);
  });
});

describe("redactSecrets, more shapes", () => {
  it("removes JSON-quoted secrets, bearer headers, Tailscale and Hugging Face keys", () => {
    const text = [
      '{"password": "hunter2hunter2", "api_key":"abcd1234efgh5678"}',
      "Authorization: Bearer 0123456789abcdef0123456789abcdef",
      "tskey-auth-kAbCdEfGh1CNTRL-0123456789abcdefghijklmnopqrstuv",
      "hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    ].join("\n");
    const out = redactSecrets(text);
    for (const leaked of ["hunter2", "abcd1234efgh5678", "0123456789abcdef0123456789abcdef", "tskey-auth-kAbC", "hf_AbCd"]) expect(out).not.toContain(leaked);
  });
});
