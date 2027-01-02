import type { Fleet } from "./fleet/fleet.js";
import type { Catalog } from "./providers/catalog.js";
import { resumable } from "./providers/command.js";
import type { RouteRequest, Router, TurnHooks } from "./router/router.js";
import type { InboxMessage, MessageDecision, MessageState, TaskInbox, TaskOutcome, TaskSpec } from "./tasks/taskStore.js";

/** One earlier turn of a conversation task, kept in the outcome next to the last turn's result. */
export interface TurnRecord {
  turn: number;
  /** The message this turn answered; the first turn answers the task's own prompt. */
  message?: string;
  ok: boolean;
  provider?: string;
  model?: string;
  text?: string;
  error?: string;
  /** Stopped by an interrupt message. */
  interrupted?: true;
}

export interface ConversationDeps {
  router: Pick<Router, "run">;
  catalog: Pick<Catalog, "spec">;
  fleet: Pick<Fleet, "sendMessage">;
  writeProviders: "all" | string[];
}

const STATES: ReadonlySet<string> = new Set(["queued", "delivering", "delivered", "refused"]);
/** Lane keys are `<provider>` or `<provider>:<model>`; provider ids never hold a colon. */
const providerOf = (key?: string) => (key ? key.split(":")[0] : undefined);
const modelOf = (key?: string) => (key && key.includes(":") ? key.slice(key.indexOf(":") + 1) : undefined);
const peerOf = (provider: string) => provider.slice(provider.lastIndexOf("@") + 1);

/**
 * A task as a series of turns: the first request, then one turn per follow-up message, each resuming
 * the same session on the same lane. There is no routing or failover after the first turn: a
 * different provider would not have the session, and in write mode it would inherit a half-edited tree.
 * A turn on a fleet worker is the worker's: messages are forwarded to its task, which runs them.
 */
export function conversation(base: RouteRequest, deps: ConversationDeps): Pick<TaskSpec, "run" | "onMessage"> {
  let lane: string | undefined;
  let session = base.sessionId;
  let turnControl: AbortController | undefined;
  let remote: { peer: string; taskId: string } | undefined;
  let inbox: TaskInbox | undefined;

  const current = () => providerOf(lane) ?? base.provider;

  /** Why this provider can't take a follow-up turn here, or undefined. A worker decides for its own providers. */
  const cannotTake = (provider: string | undefined): string | undefined => {
    if (!provider || provider.includes("@")) return undefined;
    const spec = deps.catalog.spec(provider);
    if (!spec || !resumable(spec, base.mode, base.browser)) {
      const where = spec?.resumeArgs ? ` in ${base.mode} mode` : "";
      return `${provider} keeps no session${where}, so it can't take messages; send the follow-up as a new ask or delegate instead`;
    }
    if (base.mode === "write" && deps.writeProviders !== "all" && !deps.writeProviders.includes(provider)) {
      return `${provider} may no longer write on this switchboard, so the conversation can't continue`;
    }
    return undefined;
  };

  const forward = async (m: InboxMessage, box: TaskInbox): Promise<MessageDecision> => {
    const r = remote!;
    const res = await deps.fleet.sendMessage(r.peer, r.taskId, m.text, m.mode);
    if (!res.ok) return { refuse: res.error };
    box.update(m.id, { remoteId: res.messageId ?? "unknown", ...(res.state === "delivering" ? { state: "delivering" as const } : {}) });
    return { note: `forwarded to the task on ${r.peer}, which runs the follow-up turns` };
  };

  const hooks: TurnHooks = {
    session: (id) => {
      session = id;
    },
    remoteTask: (task) => {
      remote = task;
      const box = inbox;
      if (!task || !box) return;
      // Messages that arrived before the worker's task id did go now, in order.
      const waiting = box.queued().filter((m) => !m.remoteId);
      void (async () => {
        for (const m of waiting) {
          const d = await forward(m, box).catch((err: Error) => ({ refuse: `${task.peer}: ${err.message}` }));
          if (d && "refuse" in d) box.refuse(m.id, d.refuse);
        }
      })();
    },
    remoteView: (view) => {
      if (!inbox || !remote || !Array.isArray(view.messages)) return;
      for (const rm of view.messages as unknown[]) {
        if (!rm || typeof rm !== "object") continue;
        const { id, state, reason } = rm as { id?: unknown; state?: unknown; reason?: unknown };
        const local = inbox.all().find((m) => m.remoteId !== undefined && m.remoteId === id);
        if (!local || typeof state !== "string" || !STATES.has(state)) continue;
        inbox.update(local.id, { state: state as MessageState, ...(typeof reason === "string" ? { reason: `${remote.peer}: ${reason.slice(0, 500)}` } : {}) });
      }
    },
  };

  const onMessage = async (m: InboxMessage, box: TaskInbox): Promise<MessageDecision> => {
    inbox = box;
    const provider = current();
    const why = cannotTake(provider);
    if (why) return { refuse: why };
    if (remote) return forward(m, box);
    if (provider?.includes("@")) return { note: `queued until the task on ${peerOf(provider)} has started; then it is forwarded there` };
    if (m.mode !== "interrupt") return undefined;
    box.prioritize(m.id);
    if (!turnControl) return { note: "no turn is running yet, so there is nothing to stop; this message runs first after the first turn" };
    if (!session) {
      return { note: "queued instead: this provider reports its session id only when a turn ends, so stopping the turn now would lose the conversation; the message runs right after it" };
    }
    turnControl.abort(`interrupted by message ${m.id}`);
    return { note: "the current turn is being stopped; this message runs next, in the same session. The stopped turn's unfinished work is lost, and files may be partly edited." };
  };

  const run = async (signal: AbortSignal, report: (p: Record<string, unknown>) => void, box: TaskInbox): Promise<TaskOutcome> => {
    inbox = box;
    const earlier: TurnRecord[] = [];
    let req: RouteRequest = { ...base, hooks };
    let carrying: InboxMessage | undefined;
    for (let turn = 1; ; turn++) {
      box.setTurn(turn);
      const control = new AbortController();
      turnControl = control;
      const r = await deps.router.run(req, AbortSignal.any([signal, control.signal]), (p) => {
        lane = p.lane;
        report({ ...p, turn });
      });
      turnControl = undefined;
      remote = undefined;
      if (carrying) box.delivered(carrying.id);
      const interrupted = control.signal.aborted && !signal.aborted;
      if (r.ok) session = r.sessionId ?? session;
      const record: TurnRecord = {
        turn,
        ...(carrying ? { message: carrying.id } : {}),
        ok: r.ok,
        provider: r.provider ?? providerOf(lane),
        model: r.model ?? modelOf(lane),
        ...(r.text !== undefined ? { text: r.text } : {}),
        ...(r.error !== undefined ? { error: r.error } : {}),
        ...(interrupted ? { interrupted: true as const } : {}),
      };
      const outcome = (): TaskOutcome => ({ ...r, ...(session && !r.sessionId ? { sessionId: session } : {}), ...(earlier.length ? { turns: earlier } : {}) });
      if (signal.aborted) return outcome();
      if (!r.ok && !interrupted) {
        box.refuseQueued(`the previous turn failed: ${(r.error ?? "failed").slice(0, 300)}`);
        return outcome();
      }
      const next = box.next();
      if (!next) return outcome();
      const provider = record.provider;
      const why = !session
        ? "the first turn reported no session id, so the conversation can't continue; send the follow-up as a new delegate (or ask)"
        : provider?.includes("@")
          ? `the task on ${peerOf(provider)} ended before this message reached it; continue with delegate using provider ${provider} and session_id ${session}`
          : cannotTake(provider);
      if (why) {
        box.refuse(next.id, why);
        box.refuseQueued(why);
        return outcome();
      }
      earlier.push(record);
      report({ step: "message-delivered", message: next.id, turn: turn + 1, note: `message ${next.id} delivered` });
      carrying = next;
      // The same lane and session; strategy and exclusions no longer matter with the lane pinned.
      req = { ...base, hooks, prompt: next.text, provider, model: record.model, sessionId: session, exclude: undefined, strategy: undefined };
    }
  };

  return { run, onMessage };
}
