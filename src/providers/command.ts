import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { parseOutput } from "./parsers.js";
import { classifyFailure, parseRetryAfterMs, type FailureKind } from "./signals.js";
import type { Browser, Mode, ProviderSpec } from "./types.js";

export interface Invocation {
  spec: ProviderSpec;
  mode: Mode;
  prompt: string;
  model?: string;
  sessionId?: string;
  /** For a new session on a provider with sessionIdArgs: the id to start it under. */
  newSessionId?: string;
  browser?: Browser;
}

/** Claude Code's ask mode runs with this flag, so its sessions can't be resumed. */
const NO_PERSISTENCE = "--no-session-persistence";

const templateFor = (spec: ProviderSpec, mode: Mode, browser?: Browser) => (browser ? spec.browser?.[browser]?.[mode] : spec.modes[mode]);

/** Whether a run in this mode leaves a session a follow-up turn can resume. */
export function resumable(spec: ProviderSpec, mode: Mode, browser?: Browser): boolean {
  const template = templateFor(spec, mode, browser);
  return !!template && !!spec.resumeArgs && !template.includes(NO_PERSISTENCE);
}

export interface Command {
  bin: string;
  args: string[];
  stdin?: string;
}

/** Longest single argv string Linux accepts (MAX_ARG_STRLEN) minus headroom. */
/** Linux caps one argument at 128 KiB (MAX_ARG_STRLEN); stay under it, measured in bytes. */
export const MAX_ARG_PROMPT_BYTES = 120_000;

const fill = (template: string[], key: string, value: string) => template.map((t) => t.replaceAll(`{${key}}`, value));

export function buildCommand(inv: Invocation): Command {
  const { spec } = inv;
  const template = templateFor(spec, inv.mode, inv.browser);
  if (!template) {
    throw new Error(inv.browser ? `${spec.id} has no ${inv.browser} browser for ${inv.mode} mode` : `${spec.id} does not support ${inv.mode} mode`);
  }
  if (inv.sessionId && !spec.resumeArgs) throw new Error(`${spec.id} does not support session resume`);
  // A value that starts with "-" would be parsed by the CLI as another option (e.g. opencode --auto).
  if (inv.model?.startsWith("-")) throw new Error(`model must not start with "-"`);
  if (inv.sessionId?.startsWith("-") || inv.newSessionId?.startsWith("-")) throw new Error(`session id must not start with "-"`);
  if (inv.prompt.includes("\u0000")) throw new Error("the prompt contains a NUL byte, which no CLI can receive");
  if (spec.promptVia === "arg" && Buffer.byteLength(inv.prompt) > MAX_ARG_PROMPT_BYTES) {
    throw new Error(`${spec.id} takes the prompt as an argument; the prompt exceeds ${MAX_ARG_PROMPT_BYTES} bytes`);
  }
  // An argument-style prompt starting with "-" would be read as an option.
  const argPrompt = spec.promptVia === "arg" && inv.prompt.startsWith("-") ? ` ${inv.prompt}` : inv.prompt;

  // The prompt is substituted last and only into whole tokens, so its text is never re-scanned for placeholders.
  const args = [...spec.baseArgs];
  args.push(...template.map((t) => (t === "{prompt}" ? "\u0000PROMPT" : t)));
  if (inv.model && spec.modelArgs) args.push(...fill(spec.modelArgs, "model", inv.model));
  if (inv.sessionId && spec.resumeArgs) args.push(...fill(spec.resumeArgs, "session", inv.sessionId));
  else if (inv.newSessionId && spec.sessionIdArgs && !template.includes(NO_PERSISTENCE)) args.push(...fill(spec.sessionIdArgs, "session", inv.newSessionId));

  return {
    bin: spec.bin,
    args: args.map((a) => (a === "\u0000PROMPT" ? argPrompt : a)),
    stdin: spec.promptVia === "stdin" ? inv.prompt : undefined,
  };
}

const SECRET_ENV = /(^|_)API_?KEY$|^ANTHROPIC_AUTH_TOKEN$|^SWITCHBOARD_/i;

/** Environment for provider CLIs: API keys are removed so every CLI falls back to its signed-in account. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !SECRET_ENV.test(k)) out[k] = v;
  out.NO_COLOR = "1";
  return out;
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
  aborted?: string;
}

const MAX_STDOUT_CHARS = 10 * 1024 * 1024;
const MAX_STDERR_CHARS = 32 * 1024;
const KILL_GRACE_MS = 5_000;
/** After the CLI exits, how long to wait for its output pipes to close (a helper may still hold them). */
const EXIT_GRACE_MS = 2_000;

export function runProcess(
  cmd: Command,
  opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; onStdout?: (chunk: string) => void },
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      // Its own process group, so a kill reaches every helper the CLI started.
      child = spawn(cmd.bin, cmd.args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (err) {
      // spawn throws synchronously for E2BIG and invalid arguments; that is a failed attempt, not a crash.
      resolve({ exitCode: null, stdout: "", stderr: "", spawnError: (err as Error).message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;
    let exitTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    const settle = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      if (exitTimer) clearTimeout(exitTimer);
      resolve(result);
    };
    const onAbort = () => {
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      if (stdout.length < MAX_STDOUT_CHARS) stdout += d;
      opts.onStdout?.(d);
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr = (stderr + d).slice(-MAX_STDERR_CHARS);
    });
    const finish = (code: number | null) =>
      settle({ exitCode: code, stdout, stderr, aborted: opts.signal.aborted ? String(opts.signal.reason ?? "aborted") : undefined });
    child.on("error", (err) => settle({ exitCode: null, stdout, stderr, spawnError: err.message }));
    child.on("exit", (code) => {
      // Helpers the CLI left behind must not outlive it or keep its pipes open.
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
      exitTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, EXIT_GRACE_MS);
      exitTimer.unref();
    });
    child.on("close", (code) => finish(code));

    child.stdin.on("error", () => {});
    child.stdin.end(cmd.stdin ?? "");
  });
}

export type AttemptFailure = FailureKind | "unavailable" | "aborted" | "timeout";

export interface AttemptResult {
  ok: boolean;
  text?: string;
  sessionId?: string;
  costUsd?: number;
  failure?: AttemptFailure;
  error?: string;
  retryAfterMs?: number;
  /** A fleet worker refused the task before starting it, so its tree is as it was. */
  treeUntouched?: boolean;
}

function tail(text: string, chars = 1500): string {
  const t = text.trim();
  return t.length > chars ? `…${t.slice(-chars)}` : t;
}

/** Turn a finished CLI process into an attempt result, classifying failures so the router can fail over. */
export function interpretProcess(spec: ProviderSpec, proc: ProcessResult, mode: Mode = "ask"): AttemptResult {
  if (proc.spawnError) return { ok: false, failure: "unavailable", error: `could not start ${spec.bin}: ${proc.spawnError}` };
  if (proc.aborted) return { ok: false, failure: "aborted", error: proc.aborted };

  const parsed = parseOutput(spec.parser, proc.stdout);
  if (proc.exitCode === 0 && !parsed.error) {
    return { ok: true, text: parsed.text, sessionId: parsed.sessionId, costUsd: parsed.costUsd };
  }
  // An agent's stdout is its own account of the work ("added a rate limit…"); only the error field and
  // stderr say why a run failed. Ask-mode stdout is short and error-only output is common, so keep it there.
  const combined = mode === "ask" ? `${parsed.error ?? ""}\n${proc.stderr}\n${proc.stdout.slice(-4000)}` : `${parsed.error ?? ""}\n${proc.stderr}`;
  const failure = classifyFailure(combined);
  return {
    ok: false,
    failure,
    sessionId: parsed.sessionId,
    retryAfterMs: failure === "quota" ? parseRetryAfterMs(combined) : undefined,
    error: `${spec.id} exited with code ${proc.exitCode}: ${tail(parsed.error && !proc.stderr.trim() ? parsed.error : proc.stderr || parsed.error || proc.stdout) || "no output"}`,
  };
}
