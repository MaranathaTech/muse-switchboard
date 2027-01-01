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

describe("redactSecrets, round 9 shapes", () => {
  const secrets: Record<string, [string, string]> = {
    prose: ["My NAS password is Nas!Pass2026", "Nas!Pass2026"],
    proseColon: ["Password is: Tr0ub4dor&3xyz", "Tr0ub4dor&3xyz"],
    shortAssign: ["db_password=abc123", "abc123"],
    whsec: ["whsec_abcdefghijklmnopqrstuvwxyz012345", "whsec_abcdef"],
    gocspx: ["GOCSPX-abcdefghijklmnopqrstuvwxyz12", "GOCSPX-abcdef"],
    sendgrid: ["SG.abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG", "SG.abcdefghij"],
    xai: ["xai-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN", "xai-abcdef"],
    groq: ["gsk_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN", "gsk_abcdef"],
    replicate: ["r8_abcdefghijklmnopqrstuvwxyz0123456789", "r8_abcdef"],
    pypi: ["pypi-AgEIcHlwaS5vcmcCJGFiY2RlZmdoLWlqa2wtbW5vcC1xcnN0LXV2d3h5ejAxMjM0NQ", "pypi-AgEIcH"],
    sess: ["sess-abcdefghijklmnopqrstuvwxyz0123456789ABCD", "sess-abcdef"],
    telegram: ["bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw here", "AAHdqTcvCH1v"],
    slack: ["https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX", "XXXXXXXXXXXX"],
    discord: ["https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyzABCDEFGH", "abcdefghijklmnop"],
    basic: ["Authorization: Basic dXNlcjpwYXNzd29yZGxvbmdsb25n", "dXNlcjpwYXNz"],
    cookie: ["Cookie: session=abcdefghijklmnopqrstuvwxyz0123456789", "abcdefghijklmnop"],
    setCookie: ["Set-Cookie: sid=zyxwvutsrqponmlk; Path=/", "zyxwvutsrqponmlk"],
    pyDict: ["{'access_token': 'abcdefghijklmnopqrstuvwxyz'}", "abcdefghijklmnopqrst"],
    jsonSpace: ['{"client secret": "abcdefghijklmnopq"}', "abcdefghijklmnopq"],
    awsProse: ["aws secret: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
    awsFile: ["aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
    jwtSplit: ["token eyJhbGciOiJIUzI1NiJ9.\neyJzdWIiOiIxMjM0NTY3ODkwIn0.\nSflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c", "SflKxwRJSMeKKF2"],
    derBody: ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvuNMoSfm76oqFvAp8Gy0iz5sxjZmSnXyCdPEovGhLa0VzMaQ8s", "MIIEvQIBADANBgkq"],
    opensshBody: ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQAAACDx", "b3BlbnNzaC1rZXkt"],
    urlAt: ["https://ernie:s3cr3tP@ss@github.com/o/r.git", "ss@github"],
  };
  for (const [name, [text, leak]] of Object.entries(secrets)) {
    it(`redacts ${name}`, () => expect(redactSecrets(text)).not.toContain(leak));
  }

  it("keeps the host of a URL whose password has a raw @", () => {
    expect(redactSecrets("https://ernie:s3cr3tP@ss@github.com/o/r.git")).toBe("https://ernie:[redacted secret]@github.com/o/r.git");
  });

  it("leaves ordinary prose and code alone", () => {
    for (const text of [
      "The password is stored in the keychain.",
      "Reset your password at the login page.",
      "compass: north, bypass: true",
      "const passCount = items.length;",
      "The API token expires after an hour.",
      "function getSecret(name) { return vault.read(name); }",
      "Use the aws secret manager for this.",
    ]) expect(redactSecrets(text), text).toBe(text);
  });
});

describe("scrub and loose fleet tokens", () => {
  it("removes known secrets verbatim, then redacts shapes", async () => {
    const { scrub } = await import("../../src/shared/redact.js");
    const known = "k".repeat(40);
    expect(scrub(`token ${known} and ghp_0123456789abcdefghijklmnopqrstuvwxyzAB`, [known])).toBe("token [redacted secret] and [redacted secret]");
  });

  it("pulls token values out of a fleet file that won't validate", async () => {
    const { looseTokens } = await import("../../src/shared/redact.js");
    expect(looseTokens('[{"name":"Bad Name","url":"x","token": "' + "t".repeat(40) + '"}, {"token":"' + "u".repeat(40) + '"}]')).toEqual(["t".repeat(40), "u".repeat(40)]);
  });
});

describe("redactSecrets keeps code and notes readable", () => {
  it("leaves auth-named identifiers, placeholders and prose labels alone", () => {
    for (const text of [
      "[Authorize(AuthenticationSchemes = JwtBearerDefaults.AuthenticationScheme)]",
      'apiKey: "{env:MTCODE_ZAI_API_KEY}"',
      "Auth: cookie session, refreshed hourly",
      "authMode = interactive",
      "token: ${{ secrets.GITHUB_TOKEN }}",
    ]) expect(redactSecrets(text), text).toBe(text);
  });

  it("still redacts credential-looking values under auth and token names", () => {
    for (const [text, leak] of [
      ["AUTH_TOKEN=9f8e7d6c5b4a39281706", "9f8e7d6c5b4a39281706"],
      ["auth: Zx81kQ0pL2mN7vB4cX9s", "Zx81kQ0pL2mN7vB4cX9s"],
      ['"token": "abcd1234efgh5678ijkl"', "abcd1234efgh5678ijkl"],
    ]) expect(redactSecrets(text), text).not.toContain(leak);
  });
});

describe("prose password rule", () => {
  it("does not reach across a sentence into the next one", () => {
    const text = "The password lives in `wp_options`. Transport is smtp.example.com:587";
    expect(redactSecrets(text)).toBe(text);
    expect(redactSecrets("My NAS password is Nas!Pass2026")).not.toContain("Nas!Pass2026");
  });
});
