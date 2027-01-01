// Token shapes shared with the mtcode kit's secrets plugin.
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
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g,
];
const REDACTED = "[redacted secret]";
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:SECRET|PASSWORD|PASSWD|PASS|PASSPHRASE|TOKEN|API_?KEY|PRIVATE_KEY|ACCESS_KEY|BEARER|AUTH)[A-Za-z0-9_]*)(\s*[=:]\s*)(?!\[redacted)(['"]?)([^\s'"]{8,})\3/gi;
const JSON_SECRET =
  /("[A-Za-z0-9_-]*(?:secret|password|passwd|pass|passphrase|token|api_?key|private_?key|access_?key|auth)[A-Za-z0-9_-]*"\s*:\s*")([^"]{8,})"/gi;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;
const KEY_HEADER = /\b((?:x-api-key|api-key|x-auth-token)\s*:\s*)\S{12,}/gi;
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)@/gi;

/** Blank anything shaped like a credential before text leaves the machine. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of TOKENS) out = out.replace(re, REDACTED);
  return out
    .replace(JSON_SECRET, `$1${REDACTED}"`)
    .replace(BEARER, `$1${REDACTED}`)
    .replace(KEY_HEADER, `$1${REDACTED}`)
    .replace(ASSIGNMENT, `$1$2${REDACTED}`)
    .replace(URL_PASSWORD, `$1${REDACTED}@`);
}
