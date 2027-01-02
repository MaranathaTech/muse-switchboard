// Token shapes, kept in step with the mtcode kit's secrets plugin (kit/plugin/mtcode-secrets.js).
const TOKENS = [
  /(?<![A-Za-z0-9])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])[srp]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}/g,
  /(?<![A-Za-z0-9])A[KS]IA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])glrt-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9])xapp-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])fw_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])tskey-[A-Za-z0-9-]{20,}/g,
  /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])1\/\/0[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])whsec_[A-Za-z0-9+/=]{20,}/g,
  /(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g,
  /(?<![A-Za-z0-9])xai-[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])r8_[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{50,}/g,
  /(?<![A-Za-z0-9])sess-[A-Za-z0-9]{30,}/g,
  /(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{28,38}(?![A-Za-z0-9_-])/g,
  // Zoho OAuth refresh and access tokens.
  /(?<![A-Za-z0-9])100[0-9]\.[0-9a-f]{32}\.[0-9a-f]{32}(?![0-9a-f])/g,
  /https?:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g,
  /https?:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+/g,
  // JWTs, including ones wrapped across lines.
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.\s*eyJ[A-Za-z0-9_-]{8,}\.\s*[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
  // Private-key bodies pasted without their BEGIN line: DER ("MII…") or OpenSSH ("b3BlbnNzaC1rZXktdjE…").
  /(?<![A-Za-z0-9+/])(?:MII[A-Za-z0-9+/]{60,}|b3BlbnNzaC1rZXktdjE[A-Za-z0-9+/]{40,})={0,2}(?:\r?\n[A-Za-z0-9+/]{40,}={0,2})*/g,
  // Several consecutive 64-character base64 lines: the body of a PEM block.
  /(?<=^|\n)(?:[A-Za-z0-9+/]{64}\r?\n){2,}[A-Za-z0-9+/=]{1,64}/g,
];
const REDACTED = "[redacted secret]";
const KEY_WORDS = "secret|password|passwd|pass|passphrase|token|api_?key|private_?key|access_?key|auth";
const ASSIGNMENT =
  /\b([A-Za-z0-9_]{0,60}?(?:SECRET|PASSWORD|PASSWD|PASS|PASSPHRASE|TOKEN|API_?KEY|PRIVATE_KEY|ACCESS_KEY|BEARER|AUTH)[A-Za-z0-9_]{0,40})(\s*[=:]\s*)(?!\[redacted)(['"]?)([^\s'"]{8,})\3/gi;
// Password-family keys get a lower floor, but only when PASS is its own word in the key (db_password,
// PASSWORD, smtp_pass), so "bypass: true" and "compass: north" stay intact. The key starts at a word
// start and its segments cannot overlap, so matching stays linear ("pass_pass_…" was cubic).
const PASS_ASSIGNMENT =
  /(?<![A-Za-z0-9_])((?:[A-Za-z0-9]{1,30}_){0,4}(PASSWORD|PASSWD|PASSPHRASE|PASS)(_[A-Za-z0-9_]{0,40})?)(\s*[=:]\s*)(?!\[redacted)(['"]?)([^\s'"]{4,})\3/gi;
// A dotted identifier such as `items.length;` is code, not a secret.
const CODE_EXPRESSION = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+[;,)\]]*$/;
// So is a call such as `getToken()` or `vault.read(name);`.
const CODE_CALL = /^[A-Za-z_$][\w$.]*\([\w$.,\s'"]*\)[;,)\]]*$/;
// Config placeholders name a secret without holding one: {env:X}, ${X}, ${{ secrets.X }}, $X.
const PLACEHOLDER = /^(\{env:|\$\{|\{\{|\$[A-Za-z_])/;
// A type in an annotation or a schema names a field's type, not its value: `password: string;`,
// `password: &str`, `password: Option<String>`, `"password": "string"`.
const TYPE_NAME =
  /^&?(?:'[A-Za-z_]+\s*)?(?:mut\s*)?(?:string|str|String|number|int|integer|i32|i64|u32|u64|usize|float|f32|f64|double|bool|boolean|any|unknown|object|Object|char|bytes|Bytes|SecretString|SecretStr|null|undefined|void|Option<[^>]*>|Optional\[[^\]]*\]|Vec<u8>|\[u8\])(?:\[\])?\??[;:,)\]}>|]*$/;
const NUMBER = /^-?\d+(?:\.\d+)?[;,)\]}]*$/;
/** A value that is code, a placeholder or a type rather than a secret. */
const notASecret = (value: string): boolean => {
  const v = value.replace(/^["'`]+/, "").replace(/["'`]+([;:,)\]}>|]*)$/, "$1");
  return CODE_EXPRESSION.test(v) || CODE_CALL.test(v) || PLACEHOLDER.test(v) || TYPE_NAME.test(v);
};
/** A key that only says "auth" (AuthenticationSchemes, authMode) is as often a setting as a secret. */
const AUTH_ONLY_KEY = /auth/i;
const STRONG_KEY = /SECRET|PASS|TOKEN|API_?KEY|PRIVATE_KEY|ACCESS_KEY|BEARER/i;
const JSON_SECRET = new RegExp(`("[A-Za-z0-9_ -]{0,60}?(?:${KEY_WORDS})[A-Za-z0-9_ -]{0,60}"\\s*:\\s*")([^"]{8,})"`, "gi");
const SINGLE_QUOTED_SECRET = new RegExp(`('[A-Za-z0-9_ -]{0,60}?(?:${KEY_WORDS})[A-Za-z0-9_ -]{0,60}'\\s*:\\s*')([^']{4,})'`, "gi");
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;
const BASIC = /\b(Authorization\s*:\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi;
const COOKIE = /\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi;
const KEY_HEADER = /\b((?:x-api-key|api-key|x-auth-token)\s*:\s*)\S{12,}/gi;
// An AWS secret access key is 40 base64 characters with no prefix: only trusted next to its name.
const AWS_SECRET = /\b((?:aws[_ ]?)?secret(?:[_ ]?access)?(?:[_ ]?key)?\s*[:=]?\s*['"]?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi;
// "my NAS password is Nas!Pass2026": only values that contain a digit or a symbol, so prose such as
// "the password is stored in the keychain" is left alone.
// The gap never crosses a sentence end (". ") or a line, so a later sentence is never taken as the value.
const PROSE_PASSWORD = /\b(password|passphrase|passcode|pin)\b((?:(?![.!?]\s)[^\n]){0,40}?(?:\bis\b|[:=]))(\s*)(\S{4,})/gi;
// Labels as people write them in notes: "**Password:** x", "| DB password | x |", "API token → x",
// "the token is x", "access token `x`". Only values with a digit, so "**Password:** see 1Password" and
// "the token is stored in the keychain" stay readable.
const LABELED =
  /(?<![A-Za-z0-9])((?:password|passphrase|passwd|passcode|secret|token|(?:api|access|private|secret|license)[ _-]?key)[A-Za-z0-9_]{0,40})(\s*(?:[*_]{1,2}\s*)?(?::|\||→|->|=|\bis\b|\bwas\b)?\s*(?:[*_]{1,2}\s*)?)(`?)([^\s`|]{8,})\3/gi;
// A GitHub token wrapped across a line break (the whole-token rule only sees one line).
const WRAPPED_GITHUB = /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_)([A-Za-z0-9_]{6,})\r?\n([A-Za-z0-9_]{4,})/g;
// user:password@host, where the password may itself contain "@": everything up to the last "@" before the path.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]{1,256}:)([^\s/]{1,512})@(?=[^\s@/])/gi;

/** Blank anything shaped like a credential before text leaves the machine. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of TOKENS) out = out.replace(re, REDACTED);
  out = out.replace(WRAPPED_GITHUB, (all, a: string, b: string) => ((a + b).length >= 30 ? REDACTED : all));
  return out
    .replace(JSON_SECRET, `$1${REDACTED}"`)
    .replace(SINGLE_QUOTED_SECRET, `$1${REDACTED}'`)
    .replace(BEARER, `$1${REDACTED}`)
    .replace(BASIC, `$1${REDACTED}`)
    .replace(COOKIE, `$1${REDACTED}`)
    .replace(KEY_HEADER, `$1${REDACTED}`)
    .replace(AWS_SECRET, `$1${REDACTED}`)
    .replace(PASS_ASSIGNMENT, (all, key: string, _word: string, suffix: string | undefined, sep: string, q: string, value: string) => {
      if (notASecret(value)) return all;
      // password_reset_ttl: 3600, PASS_THRESHOLD = 0.75: a number under a key that goes on past the word.
      if (suffix && NUMBER.test(value)) return all;
      // Short values must look like a credential (a digit or a symbol), so "pass: none" stays.
      if (value.length < 8 && !/[^A-Za-z]/.test(value)) return all;
      return `${key}${sep}${REDACTED}`;
    })
    .replace(ASSIGNMENT, (all, key: string, sep: string, q: string, value: string) => {
      if (notASecret(value)) return all;
      // Under an auth-only key, redact only values that look like credentials (they carry a digit).
      if (AUTH_ONLY_KEY.test(key) && !STRONG_KEY.test(key) && !/\d/.test(value)) return all;
      return `${key}${sep}${REDACTED}`;
    })
    .replace(URL_PASSWORD, `$1${REDACTED}@`)
    .replace(PROSE_PASSWORD, (all, word: string, gap: string, space: string, value: string) =>
      value.includes("[redacted") || !/[^A-Za-z]/.test(value.replace(/[.,;!?)]+$/, "")) || notASecret(value)
        ? all
        : `${word}${gap}${space}${REDACTED}`,
    )
    .replace(LABELED, (all, label: string, sep: string, q: string, value: string) =>
      (!q && !/[:|=→]|->|\bis\b|\bwas\b/i.test(sep)) || value.includes("[redacted") || !/\d/.test(value) ||
      CODE_EXPRESSION.test(value) || CODE_CALL.test(value) || PLACEHOLDER.test(value) || /^["'{(]/.test(value)
        ? all
        : `${label}${sep}${q}${REDACTED}${q}`,
    );
}

/** Remove secrets the switchboard knows verbatim (its own token, fleet tokens), then anything shaped like one. */
export function scrub(text: string, known: readonly string[]): string {
  let out = text;
  for (const secret of known) if (secret.length >= 16) out = out.split(secret).join(REDACTED);
  return redactSecrets(out);
}

/** Token values from a fleet file that may not validate, so they are still scrubbed. */
export function looseTokens(raw: string): string[] {
  return [...raw.matchAll(/"token"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
}
