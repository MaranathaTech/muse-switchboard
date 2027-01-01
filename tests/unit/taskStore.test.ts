import { describe, expect, it } from "vitest";
import { TaskStore, type TaskSpec } from "../../src/tasks/taskStore.js";

function deferred() {
  let resolve!: (v: { ok: boolean; text?: string }) => void;
  const promise = new Promise<{ ok: boolean; text?: string }>((r) => (resolve = r));
  return { promise, resolve };
}

const spec = (run: TaskSpec["run"], timeoutMs = 5_000): TaskSpec => ({ kind: "ask", summary: "s", timeoutMs, run });

describe("TaskStore", () => {
  it("runs a task and lets callers wait for it", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const t = store.create(spec(async () => ({ ok: true, text: "hi" })));
    const done = await store.waitFor(t.id, 1000);
    expect(done).toMatchObject({ status: "succeeded", outcome: { ok: true, text: "hi" } });
  });

  it("marks failed outcomes and thrown errors as failed", async () => {
    const store = new TaskStore({ maxConcurrent: 2, maxHistory: 10 });
    const a = store.create(spec(async () => ({ ok: false, error: "nope" })));
    const b = store.create(spec(async () => Promise.reject(new Error("crash"))));
    expect((await store.waitFor(a.id, 1000))?.status).toBe("failed");
    expect((await store.waitFor(b.id, 1000))?.outcome?.error).toBe("crash");
  });

  it("respects the concurrency limit and cancels queued tasks", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const gate = deferred();
    const first = store.create(spec(() => gate.promise));
    const second = store.create(spec(async () => ({ ok: true })));
    expect(store.stats()).toEqual({ running: 1, queued: 1 });
    expect(store.cancel(second.id)?.status).toBe("canceled");
    gate.resolve({ ok: true });
    expect((await store.waitFor(first.id, 1000))?.status).toBe("succeeded");
  });

  it("aborts running tasks on cancel and on timeout", async () => {
    const store = new TaskStore({ maxConcurrent: 2, maxHistory: 10 });
    const untilAbort: TaskSpec["run"] = (signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: String(signal.reason) })));
    const canceled = store.create(spec(untilAbort));
    const timedOut = store.create(spec(untilAbort, 20));
    store.cancel(canceled.id);
    expect((await store.waitFor(canceled.id, 1000))?.status).toBe("canceled");
    expect(await store.waitFor(timedOut.id, 1000)).toMatchObject({ status: "failed", outcome: { error: "timed out after 0s" } });
  });

  it("returns the current state when the wait elapses and undefined for unknown ids", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const gate = deferred();
    const t = store.create(spec(() => gate.promise));
    expect((await store.waitFor(t.id, 10))?.status).toBe("running");
    expect(await store.waitFor("missing", 10)).toBeUndefined();
    gate.resolve({ ok: true });
  });

  it("prunes old finished tasks beyond maxHistory", async () => {
    const store = new TaskStore({ maxConcurrent: 5, maxHistory: 2 });
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const t = store.create(spec(async () => ({ ok: true })));
      await store.waitFor(t.id, 1000);
      ids.push(t.id);
    }
    store.create(spec(async () => ({ ok: true })));
    expect(store.get(ids[0])).toBeUndefined();
    expect(store.get(ids[3])).toBeDefined();
  });
});

describe("TaskStore queue limit", () => {
  it("refuses new tasks once the queue is full, so a flood cannot grow it without bound", () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 50, maxQueued: 2 });
    const never = () => new Promise<never>(() => {});
    store.create({ kind: "k", summary: "running", timeoutMs: 60_000, run: never });
    store.create({ kind: "k", summary: "q1", timeoutMs: 60_000, run: never });
    store.create({ kind: "k", summary: "q2", timeoutMs: 60_000, run: never });
    expect(() => store.create({ kind: "k", summary: "q3", timeoutMs: 60_000, run: never })).toThrow(/queue is full/);
    store.cancelAll();
  });
});

describe("TaskStore and tasks that ignore their abort", () => {
  it("frees the slot of a timed-out task that never settles, so the next task runs", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10, abortGraceMs: 50 });
    const stuck = store.create({ kind: "k", summary: "stuck", timeoutMs: 50, run: () => new Promise(() => {}) });
    const next = store.create({ kind: "k", summary: "next", timeoutMs: 5_000, run: async () => ({ ok: true }) });
    const done = await store.waitFor(next.id, 2_000);
    expect(done?.status).toBe("succeeded");
    expect(store.get(stuck.id)).toMatchObject({ status: "failed", outcome: { ok: false, error: expect.stringMatching(/timed out/) } });
  });

  it("frees the slot of a canceled task that never settles, and ignores its late result", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10, abortGraceMs: 50 });
    let finishLate!: (o: { ok: boolean }) => void;
    const stuck = store.create({ kind: "k", summary: "stuck", timeoutMs: 60_000, run: () => new Promise((r) => (finishLate = r)) });
    store.cancel(stuck.id);
    const next = store.create({ kind: "k", summary: "next", timeoutMs: 5_000, run: async () => ({ ok: true }) });
    expect((await store.waitFor(next.id, 2_000))?.status).toBe("succeeded");
    finishLate({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(store.get(stuck.id)?.status).toBe("canceled");
    expect(store.stats()).toEqual({ running: 0, queued: 0 });
  });
});
