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

describe("markdown layouts in memories (round 17)", () => {
  const hex = (n: number) => "0123456789abcdef".repeat(8).slice(0, n);
  const cases: [string, string][] = [
    ["- **Password:** Hunter2x9!", "Hunter2x9!"],
    ["- **Token**: abc123DEF456ghi789", "abc123DEF456ghi789"],
    ["- **API key:** `abc123DEF456ghi789jkl`", "abc123DEF456ghi789jkl"],
    ["- __Client secret__: Qm9vX2sekret77", "Qm9vX2sekret77"],
    ["| DB password | Xy7!pass99 |", "Xy7!pass99"],
    ["| SWITCHBOARD_TOKEN | abcd1234efgh5678ijkl |", "abcd1234efgh5678ijkl"],
    ["The Railway API token is 3f2a9c1e-1111-2222-3333-444455556666", "3f2a9c1e-1111-2222-3333-444455556666"],
    [`Zoho refresh token is 1000.${hex(32)}.${hex(32)}`, `1000.${hex(32)}`],
    [`stray 1000.${hex(32)}.${hex(32)} in a log`, `1000.${hex(32)}`],
    ["access token `q1w2e3r4t5y6u7i8o9p0`", "q1w2e3r4t5y6u7i8o9p0"],
    ["cloudflare api token → cf9Kx2mQ7vL4pR8sT1wZ", "cf9Kx2mQ7vL4pR8sT1wZ"],
    ["auth token -> Zq8Wm3Nx7Ry2Tv5Ub1Lk", "Zq8Wm3Nx7Ry2Tv5Ub1Lk"],
    ["the db password was Pg55!warehouse", "Pg55!warehouse"],
    ["ghp_0123456789abcdefghijk\nlmnopqrstuvwxyzAB", "lmnopqrstuvwxyzAB"],
    ["github_pat_11ABCDEFG0123456789abc\ndefghijklmnopqrstuvwxyz0123456789", "defghijklmnopqrstuvwxyz0123456789"],
  ];
  for (const [text, leak] of cases) it(`redacts ${JSON.stringify(text).slice(0, 50)}`, () => expect(redactSecrets(text)).not.toContain(leak));

  it("leaves markdown notes and code readable", () => {
    for (const text of [
      "the token is stored in the keychain",
      "| key | description |",
      "| Token | Where it lives |",
      "**Password:** see 1Password",
      "- **Token:** in the vault",
      "api key rotation is monthly",
      "The API key is in Railway's variables.",
      "const token = getToken()",
      "The access token → expires hourly",
      "ghp_ tokens start with that prefix\nand are 40 characters",
    ]) expect(redactSecrets(text), text).toBe(text);
  });
});

describe("round 21: type annotations and numbers in code answers", () => {
  it("leaves field types, schema types and numeric settings alone", () => {
    const code = [
      "  password: string;",
      "type Creds = { user: string; password: string }",
      "def login(username: str, password: str):",
      "fn auth(password: &str) -> bool {",
      "let password: String = read_line();",
      "struct Login { password: String, user: String }",
      "  password?: Option<String>,",
      '{ "type": "object", "properties": { "password": "string" } }',
      "PASS_THRESHOLD = 0.75",
      "password_reset_ttl: 3600",
      "pass: none",
    ];
    for (const line of code) expect(redactSecrets(line), line).toBe(line);
  });

  it("still redacts real passwords", () => {
    for (const line of ['password: "Hunter2x9!"', "PASSWORD=s3cr3tP@ss", "pass: 9f8e7d6c5b4a", "db_password: hunterhunter", "smtp_pass=ab3$"]) {
      const out = redactSecrets(line);
      expect(out, line).toContain("[redacted secret]");
      expect(out).not.toMatch(/Hunter2x9|s3cr3tP@ss|9f8e7d6c5b4a|hunterhunter|ab3\$/);
    }
  });
});

describe("round 21: no pattern is super-linear", () => {
  const SIZE = 100_000;
  const prefixes = [
    "pass_", "PASS_", "pass", "a_", "_", "a", "aa=", "x=", "password ", "password: ", "password is x ", "pin is ",
    "token ", "token_", "tokentoken", "**Password:** ", "| password ", "api key ", "secret ", "aws_secret_access_key=",
    '"password":"', "'token':'", '"token', "'token", "Bearer ", "Authorization: Basic ", "Cookie: ", "x-api-key: ",
    "sk-", "ab-", "https://a:", "a://b:c@", "a://b:", "eyJaaaaaaaaa.", "MII", `${"A".repeat(64)}\n`, "ghp_aaaaaaa\n",
    "1000.", "-----BEGIN PRIVATE KEY-----", " is ", "db_", "a:b:", "=",
  ];
  const starts = ["", '"', "'", "a://", "x_", "password "];
  it("redacts 100 KB of hostile text per input in well under 200 ms", () => {
    let worst = { ms: 0, input: "" };
    for (const start of starts) {
      for (const p of prefixes) {
        const text = (start + p.repeat(Math.ceil(SIZE / p.length))).slice(0, SIZE);
        const t = performance.now();
        redactSecrets(text);
        const ms = performance.now() - t;
        if (ms > worst.ms) worst = { ms, input: JSON.stringify(start + p) };
      }
    }
    expect(worst.ms, `slowest: ${worst.input}`).toBeLessThan(200);
  });
});

describe("scrubCapped (round 21)", () => {
  it("caps before scrubbing but still catches a secret that straddles the cut", async () => {
    const { scrubCapped } = await import("../../src/shared/limits.js");
    const secret = "ghp_0123456789abcdefghijklmnopqrstuvwxyzAB";
    const text = `${"a ".repeat(50)}${secret}${" b".repeat(200)}`;
    const out = scrubCapped(text, redactSecrets, 110);
    expect(out).not.toContain("ghp_0123");
    expect(out).toMatch(/\[truncated: the answer was \d+ characters; only the first 110 are kept\]/);
    expect(scrubCapped("short ghp_0123456789abcdefghijklmnopqrstuvwxyzAB", redactSecrets, 110)).toBe("short [redacted secret]");
  });
});
