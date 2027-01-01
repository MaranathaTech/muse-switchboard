import { mkdtemp, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

describe("TaskStore progress and change feed", () => {
  it("records progress with elapsed time, and bumps seq on every change", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const gate = deferred();
    const t = store.create({ kind: "ask", summary: "s", timeoutMs: 5_000, run: (_s, report) => (report({ step: "trying", lane: "a" }), gate.promise) });
    const running = store.get(t.id)!;
    expect(running.progress).toMatchObject({ step: "trying", lane: "a" });
    expect(typeof running.progress!.elapsedMs).toBe("number");
    expect(running.seq).toBeGreaterThan(t.seq);
    gate.resolve({ ok: true });
    const done = await store.waitFor(t.id, 1000);
    expect(done!.seq).toBeGreaterThan(running.seq);
    expect(done!.updatedAt).toBeTruthy();
  });

  it("returns changes after a cursor, oldest first, with a limit", async () => {
    const store = new TaskStore({ maxConcurrent: 4, maxHistory: 10 });
    const a = store.create(spec(async () => ({ ok: true })));
    await store.waitFor(a.id, 1000);
    const all = store.updates();
    expect(all.tasks.map((x) => x.id)).toEqual([a.id]);
    const b = store.create(spec(async () => ({ ok: true })));
    await store.waitFor(b.id, 1000);
    const since = store.updates(all.cursor);
    expect(since.tasks.map((x) => x.id)).toEqual([b.id]);
    expect(store.updates(since.cursor).tasks).toEqual([]);
    const c = store.create(spec(async () => ({ ok: true })));
    const d = store.create(spec(async () => ({ ok: true })));
    await store.waitFor(c.id, 1000);
    await store.waitFor(d.id, 1000);
    const first = store.updates(since.cursor, 1);
    expect(first.tasks).toHaveLength(1);
    const rest = store.updates(first.cursor, 10);
    expect([...first.tasks, ...rest.tasks].map((x) => x.id).sort()).toEqual([c.id, d.id].sort());
  });

  it("long-polls until the next change", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const { cursor } = store.updates();
    const started = Date.now();
    let id = "";
    setTimeout(() => (id = store.create(spec(async () => ({ ok: true }))).id), 50);
    const got = await store.waitForChange(cursor, 2000);
    expect(got.tasks.length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(1500);
    await store.waitFor(id, 1000);
    const quiet = await store.waitForChange(store.updates().cursor, 100);
    expect(quiet.tasks).toEqual([]);
  });
});

describe("TaskStore persistence", () => {
  const tmpFile = async () => path.join(await mkdtemp(path.join(os.tmpdir(), "sb-tasks-")), "tasks.json");

  it("keeps finished tasks across restarts and reports interrupted ones", async () => {
    const file = await tmpFile();
    const first = new TaskStore({ maxConcurrent: 2, maxHistory: 10, file });
    await first.load();
    const done = first.create(spec(async () => ({ ok: true, text: "kept" })));
    await first.waitFor(done.id, 1000);
    const stuck = first.create(spec(() => new Promise(() => {})));
    await first.flush();
    const lastSeq = first.updates().cursor;

    const second = new TaskStore({ maxConcurrent: 2, maxHistory: 10, file });
    await second.load();
    expect(second.get(done.id)).toMatchObject({ status: "succeeded", outcome: { ok: true, text: "kept" } });
    expect(second.get(stuck.id)).toMatchObject({ status: "failed", outcome: { ok: false, error: expect.stringMatching(/^interrupted: the switchboard restarted/) } });
    expect(second.updates(lastSeq).tasks.map((t) => t.id)).toContain(stuck.id);
    first.cancelAll();
  });

  it("drops malformed entries instead of failing to start", async () => {
    const file = await tmpFile();
    await writeFile(file, JSON.stringify({ seq: 5, tasks: [{ id: "x" }, null, { id: "ok", kind: "ask", status: "succeeded", summary: "s", createdAt: new Date().toISOString(), seq: 3, outcome: { ok: true } }] }));
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10, file });
    await store.load();
    expect(store.list().map((t) => t.id)).toEqual(["ok"]);
    expect(store.updates().cursor).toBeGreaterThanOrEqual(5);
  });
});

describe("TaskStore shutdown", () => {
  it("marks unfinished tasks interrupted on shutdown, and a late result does not overwrite that", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const gate = deferred();
    const running = store.create(spec(() => gate.promise));
    const queued = store.create(spec(async () => ({ ok: true })));
    store.interruptAll();
    for (const id of [running.id, queued.id]) {
      expect(store.get(id)).toMatchObject({ status: "failed", outcome: { ok: false, error: expect.stringMatching(/^interrupted/) } });
    }
    gate.resolve({ ok: true, text: "too late" });
    await new Promise((r) => setTimeout(r, 20));
    expect(store.get(running.id)?.outcome?.error).toMatch(/^interrupted/);
  });
});

describe("TaskStore round 5 hardening", () => {
  const tmpFile = async () => path.join(await mkdtemp(path.join(os.tmpdir(), "sb-tasks5-")), "tasks.json");
  const never = () => new Promise<never>(() => {});

  it("never hands out a cursor that goes backwards after a crash", async () => {
    const file = await tmpFile();
    const a = new TaskStore({ maxConcurrent: 2, maxHistory: 200, file });
    let report!: (p: Record<string, unknown>) => void;
    a.create({ kind: "ask", summary: "x", timeoutMs: 60_000, run: (_s, r) => ((report = r), never()) });
    await a.flush();
    for (let i = 0; i < 20; i++) report({ step: "trying", attempt: i }); // unsaved progress, then a crash
    const seen = a.updates(undefined).cursor;
    const b = new TaskStore({ maxConcurrent: 2, maxHistory: 200, file });
    await b.load();
    b.create({ kind: "ask", summary: "after restart", timeoutMs: 60_000, run: async () => ({ ok: true }) });
    await new Promise((r) => setTimeout(r, 20));
    const after = b.updates(seen);
    expect(after.tasks.map((t) => t.summary).sort()).toEqual(["after restart", "x"]);
    expect(after.cursor).toBeGreaterThan(seen);
  });

  it("answers a cursor from the future with everything held and reset", async () => {
    const s = new TaskStore({ maxConcurrent: 2, maxHistory: 10 });
    s.create({ kind: "ask", summary: "y", timeoutMs: 60_000, run: async () => ({ ok: true }) });
    await new Promise((r) => setTimeout(r, 20));
    const now = s.updates(undefined).cursor;
    const r = s.updates(now + 10_000_000_000);
    expect(r).toMatchObject({ reset: true, cursor: now });
    expect(r.tasks.map((t) => t.summary)).toEqual(["y"]);
    expect(s.updates(now).reset).toBeUndefined();
  });

  it("coalesces saves and stores digests, not full answers", async () => {
    const file = await tmpFile();
    let saves = 0;
    const s = new TaskStore({ maxConcurrent: 8, maxHistory: 200, file, onSaved: () => void saves++ });
    const big = "a".repeat(1_000_000);
    for (let i = 0; i < 10; i++) s.create({ kind: "fanout", summary: "s", timeoutMs: 60_000, run: async () => ({ ok: true, text: big, answers: [{ text: big }, { text: big }] }) });
    await new Promise((r) => setTimeout(r, 50));
    await s.flush();
    expect(saves).toBeLessThanOrEqual(4);
    const { size } = await stat(file);
    expect(size).toBeLessThan(3_000_000);
    expect((s.list()[0].outcome as unknown as { text: string }).text.length).toBe(1_000_000);
    const b = new TaskStore({ maxConcurrent: 1, maxHistory: 200, file });
    await b.load();
    const reloaded = b.list()[0];
    expect(reloaded).toMatchObject({ truncatedOnRestart: true });
    const o = reloaded.outcome as unknown as { text: string; answers: { text: string }[] };
    expect(o.text.length).toBeLessThanOrEqual(64 * 1024 + 200);
    expect(o.answers[0].text.length).toBeLessThanOrEqual(64 * 1024 + 200);
  });

  it("caps the saved bytes by dropping the oldest tasks' text first", async () => {
    const file = await tmpFile();
    const s = new TaskStore({ maxConcurrent: 8, maxHistory: 200, file, maxSavedBytes: 200_000 });
    const text = "b".repeat(60_000);
    for (let i = 0; i < 8; i++) {
      const t = s.create({ kind: "ask", summary: `t${i}`, timeoutMs: 60_000, run: async () => ({ ok: true, text }) });
      await s.waitFor(t.id, 1000);
    }
    await s.flush();
    expect((await stat(file)).size).toBeLessThanOrEqual(200_000);
    const b = new TaskStore({ maxConcurrent: 1, maxHistory: 200, file });
    await b.load();
    const byName = Object.fromEntries(b.list().map((t) => [t.summary, (t.outcome as { text?: string }).text ?? ""]));
    expect(byName.t7.length).toBeGreaterThan(0);
    expect(byName.t0.length).toBe(0);
    expect(b.list()).toHaveLength(8);
  });

  it("redacts secrets in task summaries", () => {
    const s = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const t = s.create({ kind: "ask", summary: "use sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234 please", timeoutMs: 60_000, run: never });
    expect(t.summary).not.toContain("sk-proj-AbCd");
    s.cancelAll();
  });
});

describe("TaskStore limit that follows the fleet", () => {
  it("reads its concurrency limit each time, so fleet capacity can raise it", async () => {
    let limit = 1;
    const store = new TaskStore({ maxConcurrent: () => limit, maxHistory: 20 });
    const gates = [deferred(), deferred(), deferred()];
    const views = gates.map((g) => store.create(spec(() => g.promise)));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.stats()).toMatchObject({ running: 1, queued: 2 });
    limit = 3;
    const more = store.create(spec(() => new Promise(() => {})));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.stats().running).toBe(3);
    gates.forEach((g) => g.resolve({ ok: true }));
    store.cancelAll();
    void views; void more;
  });
});
