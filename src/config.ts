import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { MEMORY_SOURCES } from "./memories/memories.js";
import { builtinProviders } from "./providers/builtins.js";
import { BROWSERS, type Browser, type ProviderSpec, type Tier } from "./providers/types.js";
import { STRATEGIES, type Strategy } from "./router/router.js";
import { checkServiceToken } from "./shared/auth.js";
import { intEnv, listEnv } from "./shared/env.js";
import { fleetFile } from "./fleet/store.js";
import { resolveRoots } from "./shared/paths.js";
import { APP_DIR } from "./shared/version.js";

const tier = z.enum(["free", "subscription", "local"]);
const argList = z.array(z.string().max(4096)).max(64);

const providerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "provider id must be lowercase letters, digits, - or _"),
  label: z.string().max(200),
  bin: z.string().min(1).max(4096),
  baseArgs: argList.default([]),
  tier,
  priority: z.number().int().min(0).max(1000).default(50),
  enabled: z.boolean().default(true),
  promptVia: z.enum(["stdin", "arg"]).default("stdin"),
  parser: z.enum(["claude-json", "gemini-json", "opencode-jsonl", "text"]).default("text"),
  modes: z
    .object({ ask: argList.optional(), agent: argList.optional(), write: argList.optional() })
    .refine((m) => m.ask || m.agent || m.write, "a provider needs at least one mode"),
  browser: z
    .object({
      headless: z.object({ ask: argList.optional(), agent: argList.optional(), write: argList.optional() }).optional(),
      chrome: z.object({ ask: argList.optional(), agent: argList.optional(), write: argList.optional() }).optional(),
    })
    .optional(),
  browserEnv: z
    .object({
      headless: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(1000)).optional(),
      chrome: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(1000)).optional(),
    })
    .optional(),
  modelArgs: argList.optional(),
  resumeArgs: argList.optional(),
  sessionIdArgs: argList.optional(),
  defaultModel: z.string().max(200).optional(),
  models: z.array(z.string().max(200)).max(200).optional(),
  discover: z.object({ args: argList, pattern: z.string().max(500) }).optional(),
  limits: z
    .object({
      perMinute: z.number().int().positive().optional(),
      perHour: z.number().int().positive().optional(),
      perDay: z.number().int().positive().optional(),
      perMonth: z.number().int().positive().optional(),
    })
    .optional(),
  quotaScope: z.enum(["provider", "lane"]).default("provider"),
  cooldownSeconds: z.number().int().min(0).max(7 * 24 * 3600).default(900),
  quality: z.record(z.string().regex(/^[a-z0-9-]{1,40}$/), z.number().min(0).max(10)).default({}),
  modelQuality: z.record(z.string().min(1).max(200), z.record(z.string().regex(/^[a-z0-9-]{1,40}$/), z.number().min(0).max(10))).optional(),
  env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(4096)).optional(),
  loginArgs: argList.optional(),
  login: z.string().max(500).default(""),
  install: z.string().max(500).default(""),
});

const fileSchema = z.object({
  /** Default routing strategy until changed at runtime with the set_routing tool. */
  strategy: z.enum(STRATEGIES).optional(),
  /** Default per-task provider order (task tag -> provider ids) until changed with set_routing. */
  taskPriority: z.record(z.string(), z.array(z.string())).optional(),
  tierOrder: z.array(tier).min(1).optional(),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  /** Keyed by provider id. Built-in ids are shallow-merged over the built-in spec; other ids define new providers. */
  providers: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
});

export function mergeProviders(overrides: Record<string, Record<string, unknown>>): ProviderSpec[] {
  const builtins = builtinProviders();
  const ids = [...new Set([...builtins.map((b) => b.id), ...Object.keys(overrides)])];
  return ids.map((id) => {
    const base = builtins.find((b) => b.id === id) ?? { label: id };
    const over = overrides[id] ?? {};
    const merged: Record<string, unknown> = { ...base, ...over, id };
    // env and browserEnv merge key by key: a config adding HTTPS_PROXY must not drop a built-in
    // variable such as MTCODE_HEADLESS.
    const baseRec = base as Record<string, unknown>;
    if (over.env && baseRec.env) merged.env = { ...(baseRec.env as object), ...(over.env as object) };
    if (over.browserEnv && baseRec.browserEnv) {
      const b = baseRec.browserEnv as Record<string, object | undefined>;
      const o = over.browserEnv as Record<string, object | undefined>;
      merged.browserEnv = Object.fromEntries([...new Set([...Object.keys(b), ...Object.keys(o)])].map((k) => [k, { ...b[k], ...o[k] }]));
    }
    const parsed = providerSchema.safeParse(merged);
    if (!parsed.success) throw new Error(`Invalid provider "${id}": ${z.prettifyError(parsed.error)}`);
    return parsed.data as ProviderSpec;
  });
}

export interface AppConfig {
  token: string;
  /** Set when the token predates the current strength rules: logged at startup, never refused. */
  tokenWarning?: string;
  /** SWITCHBOARD_ALLOWED_ORIGINS: browser Origin hosts that may call, replacing the defaults. */
  allowedOrigins?: string[];
  host: string;
  port: number;
  roots: string[];
  /** Providers that may run `write` mode: "all", or the listed ids (empty: write mode is off). */
  writeProviders: "all" | string[];
  /** Memory sources shared with Muse: "all", the listed ones, or none (the default). */
  memorySources: "all" | string[];
  /** Where the other AI tools keep their memories. */
  home: string;
  /** The checkout self-update works on. */
  appDir: string;
  /** SWITCHBOARD_SELF_UPDATE: on unless "0". */
  selfUpdate: boolean;
  /** SWITCHBOARD_AUTO_UPDATE: install updates without asking; on unless "0". */
  autoUpdate: boolean;
  /** SWITCHBOARD_FLEET_UPDATE: ask workers behind this hub to update themselves. Default: autoUpdate. */
  fleetUpdate?: boolean;
  /** Workers this hub may send work to (fleet.json, 0600). */
  fleetFile: string;
  /** SWITCHBOARD_HUB: the Tailscale machine name of the hub this worker joins by itself. */
  hub?: string;
  /** SWITCHBOARD_FLEET_JOIN: the user's own machines may join this hub by themselves; on unless "0". Never on a worker. */
  fleetJoin?: boolean;
  /** This machine's name in a fleet (SWITCHBOARD_MACHINE_NAME, default the hostname). */
  machineName: string;
  /** Browsers Muse may ask providers to drive (SWITCHBOARD_BROWSER); none by default. */
  browsers: Browser[];
  maxConcurrent: number;
  askTimeoutMs: number;
  attemptTimeoutMs: number;
  taskTimeoutMs: number;
  maxPromptChars: number;
  stateDir: string;
  providers: ProviderSpec[];
  tierOrder: Tier[];
  maxAttempts: number;
  strategy: Strategy;
  taskPriority: Record<string, string[]>;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "muse-switchboard", "config.json");
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "muse-switchboard");
}

async function readConfigFile(file: string, explicit: boolean): Promise<z.infer<typeof fileSchema>> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (!explicit && (err as NodeJS.ErrnoException).code === "ENOENT") return fileSchema.parse({});
    throw new Error(`Cannot read config file ${file}: ${(err as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`Config file ${file} is not valid JSON`);
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) throw new Error(`Invalid config file ${file}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Load providers and routing settings only; needs no secrets (used by `doctor`). */
export async function loadProviderConfig(env: NodeJS.ProcessEnv = process.env) {
  const file = await readConfigFile(env.SWITCHBOARD_CONFIG || defaultConfigPath(env), !!env.SWITCHBOARD_CONFIG);
  return {
    strategy: file.strategy ?? ("best_fit" as Strategy),
    taskPriority: file.taskPriority ?? {},
    providers: mergeProviders(file.providers),
    tierOrder: file.tierOrder ?? (["free", "subscription", "local"] as Tier[]),
    maxAttempts: file.maxAttempts ?? 4,
  };
}

/** SWITCHBOARD_ALLOW_WRITE: "1" for every provider, a comma list of provider ids, or unset/"0" for none. */
function parseWriteProviders(value: string | undefined, providers: ProviderSpec[]): "all" | string[] {
  const v = (value ?? "").trim();
  if (v === "1") return "all";
  if (v === "" || v === "0") return [];
  const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !providers.some((p) => p.id === id));
  if (unknown.length) throw new Error(`SWITCHBOARD_ALLOW_WRITE names unknown providers: ${unknown.join(", ")}`);
  return ids;
}

/** SWITCHBOARD_MEMORIES: "all" (or "1"), a comma list of sources, or unset/"0" for none. */
function parseMemorySources(value: string | undefined): "all" | string[] {
  const v = (value ?? "").trim();
  if (v === "all" || v === "1") return "all";
  if (v === "" || v === "0") return [];
  const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !(MEMORY_SOURCES as readonly string[]).includes(id));
  if (unknown.length) throw new Error(`SWITCHBOARD_MEMORIES names unknown sources: ${unknown.join(", ")} (known: ${MEMORY_SOURCES.join(", ")})`);
  return ids;
}

/** SWITCHBOARD_BROWSER: "all", "headless", "chrome" or a comma list; unset, "0" or "off" for none. */
function parseBrowsers(value: string | undefined): Browser[] {
  const v = (value ?? "").trim();
  if (v === "" || v === "0" || v === "off") return [];
  if (v === "all") return [...BROWSERS];
  const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !(BROWSERS as readonly string[]).includes(id));
  if (unknown.length) throw new Error(`SWITCHBOARD_BROWSER names unknown browsers: ${unknown.join(", ")} (known: all, ${BROWSERS.join(", ")})`);
  return ids as Browser[];
}

function sanitizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}

/** The machine's fleet name: short hostname, lowercase, ".local" dropped. setup.sh --worker uses the same rule. */
export function defaultMachineName(hostname: string): string {
  return sanitizeName(hostname.replace(/\.local$/i, "").split(".")[0]);
}

/** "muse.example.com, *.corp.example": hosts (a pasted URL keeps only its host), lowercase. */
export function parseAllowedOrigins(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
    .map((v) => (/^[a-z][a-z0-9+.-]*:\/\//.test(v) ? v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/:?#]/)[0] : v));
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<AppConfig> {
  const routing = await loadProviderConfig(env);
  const roots = listEnv(env, "ALLOWED_ROOTS");
  const { token, warning: tokenWarning } = checkServiceToken("SWITCHBOARD_TOKEN", env.SWITCHBOARD_TOKEN);
  return {
    ...routing,
    token,
    ...(tokenWarning ? { tokenWarning } : {}),
    ...(env.SWITCHBOARD_ALLOWED_ORIGINS ? { allowedOrigins: parseAllowedOrigins(env.SWITCHBOARD_ALLOWED_ORIGINS) } : {}),
    host: env.SWITCHBOARD_HOST || "127.0.0.1",
    port: intEnv(env, "SWITCHBOARD_PORT", 8790, 1),
    roots: await resolveRoots(roots.length ? roots : [os.homedir()]),
    writeProviders: parseWriteProviders(env.SWITCHBOARD_ALLOW_WRITE, routing.providers),
    memorySources: parseMemorySources(env.SWITCHBOARD_MEMORIES),
    home: env.HOME || os.homedir(),
    appDir: APP_DIR,
    selfUpdate: env.SWITCHBOARD_SELF_UPDATE !== "0",
    autoUpdate: env.SWITCHBOARD_AUTO_UPDATE !== "0",
    fleetUpdate: env.SWITCHBOARD_FLEET_UPDATE === undefined ? env.SWITCHBOARD_AUTO_UPDATE !== "0" : env.SWITCHBOARD_FLEET_UPDATE !== "0",
    browsers: parseBrowsers(env.SWITCHBOARD_BROWSER),
    fleetFile: fleetFile(env),
    ...(env.SWITCHBOARD_HUB?.trim() ? { hub: env.SWITCHBOARD_HUB.trim() } : {}),
    fleetJoin: !env.SWITCHBOARD_HUB?.trim() && env.SWITCHBOARD_FLEET_JOIN !== "0",
    machineName: env.SWITCHBOARD_MACHINE_NAME ? sanitizeName(env.SWITCHBOARD_MACHINE_NAME) : defaultMachineName(os.hostname()),
    maxConcurrent: intEnv(env, "MAX_CONCURRENT_TASKS", 4, 1),
    askTimeoutMs: intEnv(env, "ASK_TIMEOUT_SECONDS", 300, 1) * 1000,
    attemptTimeoutMs: intEnv(env, "ATTEMPT_TIMEOUT_SECONDS", 90, 1) * 1000,
    taskTimeoutMs: intEnv(env, "TASK_TIMEOUT_SECONDS", 1800, 1) * 1000,
    maxPromptChars: intEnv(env, "MAX_PROMPT_CHARS", 100_000, 1),
    stateDir: env.SWITCHBOARD_STATE_DIR || defaultStateDir(env),
  };
}
