import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_LIFETIME_MESSAGES, MAX_QUEUED_MESSAGES, MessageError, TaskStore, type TaskInbox, type TaskSpec } from "../../src/tasks/taskStore.js";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

/** A conversation-style task: runs turns until the inbox is empty, each turn waiting for `step`. */
function conversation(step: () => Promise<void>, onMessage?: TaskSpec["onMessage"]): TaskSpec & { turns: string[] } {
  const turns: string[] = [];
  return {
    turns,
    kind: "delegate:write",
    summary: "s",
    timeoutMs: 5_000,
    onMessage: onMessage ?? (() => undefined),
    run: async (_signal, _report, inbox: TaskInbox) => {
      let text = "first";
      for (let turn = 1; ; turn++) {
        inbox.setTurn(turn);
        await step();
        turns.push(text);
        const m = inbox.next();
        if (!m) return { ok: true, text: `last: ${text}` };
        text = m.text;
        inbox.delivered(m.id);
      }
    },
  };
}

describe("task messages", () => {
  it("queues a message while a task runs and hands it to the next turn", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const g = gate();
    const spec = conversation(() => g.opened);
    const t = store.create(spec);
    const posted = await store.post(t.id, { text: "also add tests", mode: "next" });
    expect(posted).toEqual({ accepted: true, message_id: "m1", state: "queued", position: 1 });
    g.open();
    const done = await store.waitFor(t.id, 2000);
    expect(spec.turns).toEqual(["first", "also add tests"]);
    expect(done).toMatchObject({ status: "succeeded", turn: 2, outcome: { text: "last: also add tests" } });
    expect(done?.messages).toEqual([{ id: "m1", state: "delivered", mode: "next", at: expect.any(String) }]);
    // The view never carries message text.
    expect(JSON.stringify(done?.messages)).not.toContain("also add tests");
  });

  it("numbers messages and reports each one's place in the queue", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const g = gate();
    const t = store.create(conversation(() => g.opened));
    await store.post(t.id, { text: "a", mode: "next" });
    const second = await store.post(t.id, { text: "b", mode: "next" });
    expect(second).toMatchObject({ message_id: "m2", position: 2 });
    g.open();
    await store.waitFor(t.id, 2000);
  });

  it("refuses unknown, finished and message-less tasks with what to do instead", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    await expect(store.post("nope", { text: "x", mode: "next" })).rejects.toThrow(/No task nope/);
    const plain = store.create({ kind: "fanout", summary: "s", timeoutMs: 5000, run: async () => ({ ok: true }) });
    const done = store.create(conversation(async () => {}));
    await store.waitFor(plain.id, 1000);
    await store.waitFor(done.id, 1000);
    await expect(store.post(done.id, { text: "x", mode: "next" })).rejects.toThrow(/already finished.*session_id/s);
    const live = store.create({ kind: "fanout", summary: "s", timeoutMs: 5000, run: () => new Promise(() => {}) });
    await expect(store.post(live.id, { text: "x", mode: "next" })).rejects.toThrow(/does not take messages/);
    store.cancel(live.id);
  });

  it("drops a message the task refuses, so it never counts or shows", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const g = gate();
    const t = store.create(conversation(() => g.opened, () => ({ refuse: "ollama keeps no sessions" })));
    await expect(store.post(t.id, { text: "x", mode: "next" })).rejects.toThrow(MessageError);
    await expect(store.post(t.id, { text: "x", mode: "next" })).rejects.toThrow(/ollama keeps no sessions/);
    expect(store.get(t.id)?.messages).toBeUndefined();
    g.open();
    await store.waitFor(t.id, 1000);
  });

  it("caps the queue and the messages over a task's life", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const g = gate();
    const t = store.create(conversation(() => g.opened));
    for (let i = 0; i < MAX_QUEUED_MESSAGES; i++) await store.post(t.id, { text: `q${i}`, mode: "next" });
    await expect(store.post(t.id, { text: "one more", mode: "next" })).rejects.toThrow(new RegExp(`${MAX_QUEUED_MESSAGES} messages are already waiting`));
    g.open();
    await store.waitFor(t.id, 2000);

    // Lifetime cap: a task that keeps taking messages stops at MAX_LIFETIME_MESSAGES.
    let spec!: ReturnType<typeof conversation>;
    const steps: (() => void)[] = [];
    spec = conversation(() => new Promise<void>((r) => steps.push(r)));
    const long = store.create(spec);
    let refused: unknown;
    for (let i = 0; i <= MAX_LIFETIME_MESSAGES && !refused; i++) {
      try {
        await store.post(long.id, { text: `m${i}`, mode: "next" });
      } catch (err) {
        refused = err;
      }
      steps.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(String(refused)).toMatch(new RegExp(`at most ${MAX_LIFETIME_MESSAGES} messages`));
    while (steps.length || store.get(long.id)?.status === "running") {
      steps.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    }
  });

  it("refuses queued messages when the task is canceled, fails or ends first", async () => {
    const store = new TaskStore({ maxConcurrent: 3, maxHistory: 10 });
    const hang = conversation(() => new Promise(() => {}));
    const a = store.create(hang);
    await store.post(a.id, { text: "x", mode: "next" });
    store.cancel(a.id);
    const canceled = await store.waitFor(a.id, 1000);
    expect(canceled?.messages?.[0]).toMatchObject({ state: "refused", reason: expect.stringMatching(/canceled/) });

    const g = gate();
    const failing = store.create({
      kind: "delegate:write", summary: "s", timeoutMs: 5000, onMessage: () => undefined,
      run: async (_s, _r, inbox) => {
        await g.opened;
        inbox.refuseQueued("the previous turn failed: boom");
        return { ok: false, error: "boom" };
      },
    });
    await store.post(failing.id, { text: "x", mode: "next" });
    g.open();
    expect((await store.waitFor(failing.id, 1000))?.messages?.[0]).toMatchObject({ state: "refused", reason: "the previous turn failed: boom" });

    // A run that returns without reading its inbox leaves nothing queued behind.
    const g2 = gate();
    const ignoring = store.create({ kind: "delegate:write", summary: "s", timeoutMs: 5000, onMessage: () => undefined, run: async () => (await g2.opened, { ok: true }) });
    await store.post(ignoring.id, { text: "x", mode: "next" });
    g2.open();
    expect((await store.waitFor(ignoring.id, 1000))?.messages?.[0]).toMatchObject({ state: "refused", reason: expect.stringMatching(/finished before/) });
  });

  it("lets onMessage act on a message as it arrives (interrupt, forward)", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const g = gate();
    const seen: string[] = [];
    const t = store.create(
      conversation(
        () => g.opened,
        (m, inbox) => {
          seen.push(`${m.id}:${m.mode}`);
          if (m.mode === "interrupt") {
            inbox.prioritize(m.id);
            return { note: "the current turn is being stopped" };
          }
        },
      ),
    );
    await store.post(t.id, { text: "later", mode: "next" });
    const urgent = await store.post(t.id, { text: "stop, do this", mode: "interrupt" });
    expect(urgent).toMatchObject({ message_id: "m2", position: 1, note: "the current turn is being stopped" });
    g.open();
    await store.waitFor(t.id, 1000);
    expect(seen).toEqual(["m1:next", "m2:interrupt"]);
  });

  it("bumps the task on every message change, so task_updates reports it", async () => {
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10 });
    const g = gate();
    const t = store.create(conversation(() => g.opened));
    const before = store.updates().cursor;
    await store.post(t.id, { text: "x", mode: "next" });
    const after = store.updates(before);
    expect(after.tasks.map((x) => x.id)).toEqual([t.id]);
    expect(after.tasks[0].messages?.[0].state).toBe("queued");
    g.open();
    await store.waitFor(t.id, 1000);
  });

  it("saves messages without their text and refuses queued ones after a restart", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sb-msg-"));
    const file = path.join(dir, "tasks.json");
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10, file });
    const t = store.create(conversation(() => new Promise(() => {})));
    await store.post(t.id, { text: "SECRET-PLAN-TEXT", mode: "next" });
    await store.flush();
    const saved = await readFile(file, "utf8");
    expect(saved).toContain('"m1"');
    expect(saved).not.toContain("SECRET-PLAN-TEXT");

    const reloaded = new TaskStore({ maxConcurrent: 1, maxHistory: 10, file });
    await reloaded.load();
    expect(reloaded.get(t.id)?.messages?.[0]).toMatchObject({ id: "m1", state: "refused", reason: expect.stringMatching(/restarted/) });
    await expect(reloaded.post(t.id, { text: "x", mode: "next" })).rejects.toThrow(/already finished/);
  });

  it("drops malformed saved messages instead of the whole task", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sb-msg-"));
    const file = path.join(dir, "tasks.json");
    const task = { id: "t1", kind: "ask", status: "succeeded", summary: "s", createdAt: new Date().toISOString(), seq: 1, messages: [{ id: 5 }, { id: "m1", state: "delivered", mode: "next", at: "x" }] };
    await writeFile(file, JSON.stringify({ seq: 1, tasks: [task] }));
    const store = new TaskStore({ maxConcurrent: 1, maxHistory: 10, file });
    await store.load();
    expect(store.get("t1")?.messages).toEqual([{ id: "m1", state: "delivered", mode: "next", at: "x" }]);
  });
});
