/** Longest answer text kept in a task or passed on from a worker (about 1 MB). */
export const MAX_ANSWER_CHARS = 1_000_000;

export function capText(text: string, max = MAX_ANSWER_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[truncated: the answer was ${text.length} characters; only the first ${max} are kept]`;
}

/**
 * Cap first, then scrub: scrubbing is linear, but there is no point running it over text that is
 * dropped. A margin past the cut lets a secret straddling it still be recognized.
 */
export function scrubCapped(text: string, scrubFn: (t: string) => string, max = MAX_ANSWER_CHARS): string {
  if (text.length <= max) return scrubFn(text);
  return `${scrubFn(text.slice(0, max + 1024)).slice(0, max)}\n\n[truncated: the answer was ${text.length} characters; only the first ${max} are kept]`;
}

/** Counts running CLI processes; waiters queue in order and give up when their signal aborts. */
export class Semaphore {
  private free: number;
  private readonly waiters: { grant: () => void }[] = [];

  constructor(size: number) {
    this.free = Math.max(1, size);
  }

  /** True when an acquire would have to wait. */
  get busy(): boolean {
    return this.free <= 0;
  }

  /** Resolves to a release function, or null if the signal aborted first. */
  acquire(signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (this.free > 0) {
      this.free--;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve) => {
      const waiter = {
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve(this.releaser());
        },
      };
      const onAbort = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next.grant();
      else this.free++;
    };
  }
}
