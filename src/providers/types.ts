export type Tier = "free" | "subscription" | "local";

/** ask = answer only, no tools; agent = read-only tools inside cwd; write = may edit files inside cwd. */
export type Mode = "ask" | "agent" | "write";

/** headless: a throwaway browser profile. chrome: the user's real Chrome, with their logins. */
export type Browser = "headless" | "chrome";
export const BROWSERS: readonly Browser[] = ["headless", "chrome"];

export type ParserId = "claude-json" | "gemini-json" | "opencode-jsonl" | "text";

export interface Limits {
  perMinute?: number;
  perHour?: number;
  perDay?: number;
  perMonth?: number;
}

export interface ProviderSpec {
  id: string;
  label: string;
  bin: string;
  /** Arguments placed before every mode's arguments (lets one binary host several providers, e.g. tests). */
  baseArgs: string[];
  tier: Tier;
  /** Lower runs first within a tier. */
  priority: number;
  enabled: boolean;
  promptVia: "stdin" | "arg";
  parser: ParserId;
  /** Per-mode argument templates. `{prompt}` is substituted when promptVia is "arg". Omitted modes are unsupported. */
  modes: Partial<Record<Mode, string[]>>;
  /** Appended when a model is chosen; `{model}` is substituted. */
  modelArgs?: string[];
  /** Appended when resuming a session; `{session}` is substituted. */
  resumeArgs?: string[];
  /** Starts a new session under an id the switchboard picks (`{session}`), so the id is known before the run ends. */
  sessionIdArgs?: string[];
  defaultModel?: string;
  models?: string[];
  /** Run `bin ...args` and keep every line matching `pattern` (capture group 1 is the model id). */
  discover?: { args: string[]; pattern: string };
  limits?: Limits;
  /** "lane" counts usage and cools down per model; "provider" shares one bucket across models. */
  quotaScope: "provider" | "lane";
  cooldownSeconds: number;
  /** 0-10 fit per task tag (code, reasoning, research, long-context, writing, fast, private); `default` covers the rest. */
  quality: Record<string, number>;
  /** Arg templates that replace `modes` when a request asks for a browser. */
  browser?: Partial<Record<Browser, Partial<Record<Mode, string[]>>>>;
  /** Extra environment for a request that asks for this browser only (e.g. the kit's Chrome opt-in). */
  browserEnv?: Partial<Record<Browser, Record<string, string>>>;
  /** Per-model fit scores by glob (e.g. "z-ai/*"), applied in order over the size-adjusted provider scores. */
  modelQuality?: Record<string, Record<string, number>>;
  /** Extra environment for this CLI; `{stateDir}` expands to the switchboard state directory. */
  env?: Record<string, string>;
  /** Arguments that start this CLI's interactive sign-in (run with the terminal attached). Omit if none is needed. */
  loginArgs?: string[];
  login: string;
  install: string;
}
