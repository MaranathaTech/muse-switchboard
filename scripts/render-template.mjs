// Usage: node render-template.mjs <template> <output> [--xml] KEY=VALUE...
// Replaces @KEY@ placeholders. With --xml, values are XML-escaped (for launchd plists),
// except @PROGRAM_ARGS@, whose value is a newline-separated list rendered as <string> elements.
import { readFileSync, writeFileSync } from "node:fs";

const [template, output, ...rest] = process.argv.slice(2);
const xml = rest.includes("--xml");
const escape = (v) => (xml ? v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : v);
const values = Object.fromEntries(
  rest.filter((a) => a !== "--xml").map((a) => {
    const i = a.indexOf("=");
    if (i < 1) throw new Error(`Expected KEY=VALUE, got ${a}`);
    return [a.slice(0, i), a.slice(i + 1)];
  }),
);

let text = readFileSync(template, "utf8");
for (const [key, value] of Object.entries(values)) {
  const rendered =
    xml && key === "PROGRAM_ARGS"
      ? value.split("\n").filter(Boolean).map((v) => `    <string>${escape(v)}</string>`).join("\n")
      : escape(value);
  text = text.replaceAll(`@${key}@`, rendered);
}
const left = /@[A-Z_]+@/.exec(text.replace(/^<!--.*-->$/gm, "").replace(/^#.*$/gm, ""));
if (left) throw new Error(`Unfilled placeholder ${left[0]} in ${template}`);
writeFileSync(output, text);
