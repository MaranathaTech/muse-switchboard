import type { ParserId } from "./types.js";

export interface ParsedOutput {
  text?: string;
  sessionId?: string;
  costUsd?: number;
  error?: string;
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(stdout.trim()));
  } catch {
    return undefined;
  }
}

function claudeJson(stdout: string): ParsedOutput {
  const obj = parseJsonObject(stdout);
  if (!obj) return { error: "claude produced no JSON result" };
  const out: ParsedOutput = {};
  if (typeof obj.result === "string") out.text = obj.result;
  if (typeof obj.session_id === "string") out.sessionId = obj.session_id;
  if (typeof obj.total_cost_usd === "number") out.costUsd = obj.total_cost_usd;
  const subtype = typeof obj.subtype === "string" ? obj.subtype : "success";
  if (obj.is_error === true || subtype !== "success") {
    out.error = `claude finished with ${subtype}${out.text ? `: ${out.text}` : ""}`;
  }
  return out;
}

function errorMessage(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  if (!rec) return undefined;
  if (typeof rec.message === "string") return rec.message;
  return errorMessage(rec.data) ?? JSON.stringify(rec);
}

function geminiJson(stdout: string): ParsedOutput {
  const obj = parseJsonObject(stdout);
  if (!obj) return { error: "gemini produced no JSON result" };
  if (obj.error) return { error: errorMessage(obj.error) ?? "gemini reported an error" };
  if (typeof obj.response !== "string" || !obj.response.trim()) return { error: "gemini returned an empty response" };
  return { text: obj.response.trim() };
}

function opencodeJsonl(stdout: string): ParsedOutput {
  let text = "";
  let sessionId: string | undefined;
  let error: string | undefined;
  for (const line of stdout.split("\n")) {
    const event = parseJsonObject(line);
    if (!event) continue;
    if (typeof event.sessionID === "string") sessionId = event.sessionID;
    const part = asRecord(event.part);
    if (event.type === "text" && typeof part?.text === "string") text += part.text;
    if (event.type === "error") error = errorMessage(event.error) ?? "opencode reported an error";
  }
  if (error) return { error, sessionId };
  if (!text.trim()) return { error: "opencode returned no text (empty output)", sessionId };
  return sessionId ? { text: text.trim(), sessionId } : { text: text.trim() };
}

function plainText(stdout: string): ParsedOutput {
  const text = stripAnsi(stdout).trim();
  return text ? { text } : { error: "provider returned empty output" };
}

export function parseOutput(parser: ParserId, stdout: string): ParsedOutput {
  switch (parser) {
    case "claude-json":
      return claudeJson(stdout);
    case "gemini-json":
      return geminiJson(stdout);
    case "opencode-jsonl":
      return opencodeJsonl(stdout);
    case "text":
      return plainText(stdout);
  }
}
