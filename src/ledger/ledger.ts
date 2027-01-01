import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { log } from "../shared/logger.js";
import type { FailureKind } from "../providers/signals.js";
import type { Limits } from "../providers/types.js";

const MINUTE = 60_000;
const WINDOWS = {
  perMinute: MINUTE,
  perHour: 60 * MINUTE,
  perDay: 24 * 60 * MINUTE,
  perMonth: 30 * 24 * 60 * MINUTE,
} as const satisfies Record<keyof Limits, number>;
const FLUSH_DELAY_MS = 1_000;
/** A cooldown never lasts longer than this, even if the clock jumped or the file says otherwise. */
const MAX_COOLDOWN_MS = 7 * 24 * 60 * MINUTE;
const DEFAULT_MAX_ENTRIES = 1_000;
let tmpCounter = 0;

const entrySchema = z.object({
  starts: z.array(z.number()),
  cooldownUntil: z.number(),
  successes: z.number(),
  failures: z.number(),
  lastUsedAt: z.number().optional(),
  lastFailureKind: z.enum(["quota", "auth", "unsupported", "error"]).optional(),
  lastError: z.string().optional(),
});

interface Entry {
  starts: number[];
  cooldownUntil: number;
  successes: number;
  failures: number;
  lastUsedAt?: number;
  lastFailureKind?: FailureKind;
  lastError?: string;
}

export interface Usage {
  minute: number;
  hour: number;
  day: number;
  month: number;
}

export interface LedgerSnapshot {
  usage: Usage;
  cooldownRemainingMs: number;
  successes: number;
  failures: number;
  lastUsedAt?: string;
  lastFailureKind?: FailureKind;
  lastError?: string;
}

export interface LedgerOptions {
  file?: string;
  now?: () => number;
  /** Most entries kept on disk (the most recently used, plus active cooldowns first). */
  maxEntries?: number;
}

/** Tracks request counts per quota bucket in rolling windows, plus cooldowns after quota or auth failures. */
export class Ledger {
  private entries = new Map<string, Entry>();
  private readonly now: () => number;
  private flushTimer?: NodeJS.Timeout;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly opts: LedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  async load(): Promise<void> {
    if (!this.opts.file) return;
    try {
      const data = JSON.parse(await readFile(this.opts.file, "utf8")) as { entries?: Record<string, unknown> };
      const now = this.now();
      this.entries = new Map();
      for (const [key, raw] of Object.entries(data.entries ?? {})) {
        const parsed = entrySchema.safeParse(raw);
        if (!parsed.success) {
          log.warn("ledger entry unreadable; dropped", { key });
          continue;
        }
        const e = parsed.data;
        this.entries.set(key, { ...e, starts: e.starts.filter((t) => t <= now), cooldownUntil: Math.min(e.cooldownUntil, now + MAX_COOLDOWN_MS) });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("ledger state unreadable; starting empty", { file: this.opts.file, error: String(err) });
      }
    }
  }

  recordStart(key: string): void {
    const entry = this.entry(key);
    entry.starts.push(this.now());
    entry.lastUsedAt = this.now();
    this.changed();
  }

  recordSuccess(key: string): void {
    const entry = this.entry(key);
    entry.successes++;
    entry.lastFailureKind = undefined;
    entry.lastError = undefined;
    this.changed();
  }

  recordFailure(key: string, kind: FailureKind, error: string, cooldownMs = 0): void {
    const entry = this.entry(key);
    entry.failures++;
    entry.lastFailureKind = kind;
    entry.lastError = error.slice(0, 500);
    if (cooldownMs > 0) entry.cooldownUntil = Math.max(entry.cooldownUntil, this.now() + cooldownMs);
    this.changed();
  }

  cooldownRemainingMs(key: string): number {
    return Math.min(MAX_COOLDOWN_MS, Math.max(0, (this.entries.get(key)?.cooldownUntil ?? 0) - this.now()));
  }

  lastFailed(key: string): boolean {
    return this.entries.get(key)?.lastFailureKind !== undefined;
  }

  lastUsedAt(key: string): number {
    return this.entries.get(key)?.lastUsedAt ?? 0;
  }

  usage(key: string): Usage {
    const starts = this.entries.get(key)?.starts ?? [];
    const count = (windowMs: number) => starts.filter((t) => t <= this.now() && this.now() - t < windowMs).length;
    return {
      minute: count(WINDOWS.perMinute),
      hour: count(WINDOWS.perHour),
      day: count(WINDOWS.perDay),
      month: count(WINDOWS.perMonth),
    };
  }

  /** Returns the first limit that is already used up, or undefined if a request may start. */
  limitHit(key: string, limits: Limits | undefined): keyof Limits | undefined {
    if (!limits) return undefined;
    const starts = this.entries.get(key)?.starts ?? [];
    for (const name of Object.keys(WINDOWS) as (keyof Limits)[]) {
      const max = limits[name];
      if (max === undefined) continue;
      if (starts.filter((t) => t <= this.now() && this.now() - t < WINDOWS[name]).length >= max) return name;
    }
    return undefined;
  }

  snapshot(key: string): LedgerSnapshot {
    const entry = this.entries.get(key);
    return {
      usage: this.usage(key),
      cooldownRemainingMs: this.cooldownRemainingMs(key),
      successes: entry?.successes ?? 0,
      failures: entry?.failures ?? 0,
      lastUsedAt: entry?.lastUsedAt ? new Date(entry.lastUsedAt).toISOString() : undefined,
      lastFailureKind: entry?.lastFailureKind,
      lastError: entry?.lastError,
    };
  }

  /** Writes are serialized, each through its own temp file, so concurrent flushes cannot collide. */
  flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const next = this.saving.then(() => this.write());
    this.saving = next.catch(() => undefined);
    return next;
  }

  private async write(): Promise<void> {
    if (!this.opts.file) return;
    const now = this.now();
    const cutoff = now - WINDOWS.perMonth;
    for (const [key, entry] of this.entries) {
      entry.starts = entry.starts.filter((t) => t > cutoff && t <= now);
      if (!entry.starts.length && entry.cooldownUntil <= now) this.entries.delete(key);
    }
    const max = this.opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (this.entries.size > max) {
      const rank = (e: Entry) => (e.cooldownUntil > now ? Number.MAX_SAFE_INTEGER : (e.lastUsedAt ?? 0));
      const keep = [...this.entries].sort(([, a], [, b]) => rank(b) - rank(a)).slice(0, max);
      this.entries = new Map(keep);
    }
    const body = JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) });
    await mkdir(path.dirname(this.opts.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.opts.file}.${process.pid}.${++tmpCounter}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, this.opts.file);
  }

  private entry(key: string): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { starts: [], cooldownUntil: 0, successes: 0, failures: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private changed(): void {
    if (!this.opts.file || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flush().catch((err) => log.error("ledger flush failed", { file: this.opts.file, error: String(err) }));
    }, FLUSH_DELAY_MS);
    this.flushTimer.unref();
  }
}
