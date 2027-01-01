// Usage: node render-template.mjs <template> <output> [--xml|--systemd] KEY=VALUE...
// Replaces @KEY@ placeholders. With --xml, values are XML-escaped (for launchd plists),
// except @PROGRAM_ARGS@, whose value is a newline-separated list rendered as <string> elements.
// With --systemd, "%" becomes "%%" (specifiers) in every value, and the values used inside quoted
// ExecStart words (NODE, APP_DIR) also escape "$", "\\" and '"'.
import { readFileSync, writeFileSync } from "node:fs";

const [template, output, ...rest] = process.argv.slice(2);
const xml = rest.includes("--xml");
const systemd = rest.includes("--systemd");
const EXEC_KEYS = new Set(["NODE", "APP_DIR"]);
const escapeSystemd = (key, v) => {
  const out = v.replace(/%/g, "%%");
  return EXEC_KEYS.has(key) ? out.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "$$$$") : out;
};
const escape = (v) => (xml ? v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : v);
const values = Object.fromEntries(
  rest.filter((a) => a !== "--xml" && a !== "--systemd").map((a) => {
    const i = a.indexOf("=");
    if (i < 1) throw new Error(`Expected KEY=VALUE, got ${a}`);
    return [a.slice(0, i), a.slice(i + 1)];
  }),
);

// A control character would start a new unit line (ExecStartPre=…) or split a plist argument. Only
// PROGRAM_ARGS under --xml uses newlines, as its own separator.
for (const [key, value] of Object.entries(values)) {
  const v = xml && key === "PROGRAM_ARGS" ? value.replace(/\n/g, "") : value;
  if (/[\u0000-\u001f\u007f]/.test(v)) {
    console.error(`render-template: ${key} must not contain control characters (line breaks, tabs, ...)`);
    process.exit(1);
  }
}

let text = readFileSync(template, "utf8");
for (const [key, value] of Object.entries(values)) {
  const rendered =
    xml && key === "PROGRAM_ARGS"
      ? value.split("\n").filter(Boolean).map((v) => `    <string>${escape(v)}</string>`).join("\n")
      : systemd
        ? escapeSystemd(key, value)
        : escape(value);
  text = text.replaceAll(`@${key}@`, () => rendered);
}
const left = /@[A-Z_]+@/.exec(text.replace(/^<!--.*-->$/gm, "").replace(/^#.*$/gm, ""));
if (left) throw new Error(`Unfilled placeholder ${left[0]} in ${template}`);
writeFileSync(output, text);
