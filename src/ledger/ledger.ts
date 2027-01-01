import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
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
}

/** Tracks request counts per quota bucket in rolling windows, plus cooldowns after quota or auth failures. */
export class Ledger {
  private entries = new Map<string, Entry>();
  private readonly now: () => number;
  private flushTimer?: NodeJS.Timeout;

  constructor(private readonly opts: LedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  async load(): Promise<void> {
    if (!this.opts.file) return;
    try {
      const data = JSON.parse(await readFile(this.opts.file, "utf8")) as { entries?: Record<string, Entry> };
      this.entries = new Map(Object.entries(data.entries ?? {}));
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
    return Math.max(0, (this.entries.get(key)?.cooldownUntil ?? 0) - this.now());
  }

  lastFailed(key: string): boolean {
    return this.entries.get(key)?.lastFailureKind !== undefined;
  }

  lastUsedAt(key: string): number {
    return this.entries.get(key)?.lastUsedAt ?? 0;
  }

  usage(key: string): Usage {
    const starts = this.entries.get(key)?.starts ?? [];
    const count = (windowMs: number) => starts.filter((t) => this.now() - t < windowMs).length;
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
      if (starts.filter((t) => this.now() - t < WINDOWS[name]).length >= max) return name;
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

  async flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.opts.file) return;
    const cutoff = this.now() - WINDOWS.perMonth;
    for (const entry of this.entries.values()) entry.starts = entry.starts.filter((t) => t > cutoff);
    const body = JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) });
    await mkdir(path.dirname(this.opts.file), { recursive: true });
    const tmp = `${this.opts.file}.${process.pid}.tmp`;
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
