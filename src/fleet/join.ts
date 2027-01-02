import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { tokensEqual } from "../shared/auth.js";
import { HttpError } from "../shared/http.js";
import { log } from "../shared/logger.js";
import { Fleet } from "./fleet.js";
import { readFleet, writeFleet, writePrivateJson, type PeerConfig } from "./store.js";

/**
 * Workers join their hub by themselves. The worker sends its name and token to the one hub it was set up
 * for; the hub adds it only if Tailscale says the machine belongs to the hub's own user and the token works
 * there. Nothing in the request is trusted to say who sent it, so the endpoint needs no token of its own:
 * the worst a stranger can do is ask the hub to add a machine the user owns, with that machine's real token.
 */
export const JOIN_PATH = "/fleet/join";

export interface Device {
  /** MagicDNS name, lowercase, without the trailing dot. */
  dns: string;
  ips: string[];
  online: boolean;
}

interface StatusNode {
  DNSName?: unknown;
  UserID?: unknown;
  Tags?: unknown;
  TailscaleIPs?: unknown;
  Online?: unknown;
}

/** This machine and the user's other devices, from `tailscale status --json`. Tagged and shared-in machines never count. */
export function ownDevices(statusJson: string): { self?: Device; others: Device[] } {
  const status = JSON.parse(statusJson) as { Self?: StatusNode; Peer?: Record<string, StatusNode> | null };
  const self = status.Self;
  const tagged = (n: StatusNode) => Array.isArray(n.Tags) && n.Tags.length > 0;
  // Every tagged machine shares one pseudo-user, so a tagged machine has no owner to compare with.
  if (!self || typeof self.UserID !== "number" || tagged(self)) return { others: [] };
  const device = (n: StatusNode): Device | undefined => {
    const dns = typeof n.DNSName === "string" ? n.DNSName.replace(/\.$/, "").toLowerCase() : "";
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(dns)) return undefined;
    return { dns, ips: Array.isArray(n.TailscaleIPs) ? n.TailscaleIPs.map(String) : [], online: n.Online === true };
  };
  const others = Object.values(status.Peer ?? {}).filter((n) => n.UserID === self.UserID && !tagged(n));
  return { self: device(self), others: others.flatMap((n) => device(n) ?? []) };
}

const label = (d: Device) => d.dns.split(".")[0];
const workerUrl = (d: Device) => `https://${d.dns}/mcp`;

/** The device a hub setting names: its machine name or its full MagicDNS name. */
export function findDevice(devices: Device[], name: string): Device | undefined {
  const want = name.trim().replace(/\.$/, "").toLowerCase();
  return devices.find((d) => d.dns === want || label(d) === want);
}

const requestSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  dns: z.string().max(253),
  token: z.string().min(32).max(512).regex(/^[\x21-\x7e]+$/),
});

/** Workers the user removed: they may not come back by themselves. `fleet add` clears the entry. */
const removedFile = (fleetFile: string) => path.join(path.dirname(fleetFile), "fleet-removed.json");

async function readRemoved(fleetFile: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(removedFile(fleetFile), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return z.array(z.string()).parse(JSON.parse(raw));
}

const hostOf = (url: string) => new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();

export async function setRemoved(fleetFile: string, url: string, removed: boolean): Promise<void> {
  const host = hostOf(url);
  const before = await readRemoved(fleetFile);
  if (before.includes(host) === removed) return;
  await writePrivateJson(removedFile(fleetFile), removed ? [...before, host] : before.filter((h) => h !== host));
}

/** Calls the worker with its token; returns why it failed, or undefined when it answered. */
async function checkWorker(peer: PeerConfig): Promise<string | undefined> {
  const fleet = new Fleet({ peers: async () => [peer] });
  await fleet.refresh();
  const [s] = fleet.statuses();
  return s?.online ? undefined : (s?.error ?? "no answer");
}

export interface JoinHubOptions {
  fleetFile: string;
  /** `tailscale status --json` on the hub. */
  status: () => Promise<string>;
  check?: (peer: PeerConfig) => Promise<string | undefined>;
  onJoined?: () => void;
  maxPerMinute?: number;
}

/** The hub's side: one request at a time, a few per minute. */
export class JoinHub {
  private busy = false;
  private recent: number[] = [];

  constructor(private readonly opts: JoinHubOptions) {}

  async handle(body: unknown): Promise<{ joined: true; name: string }> {
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "Invalid join request");
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    if (this.busy || this.recent.length >= (this.opts.maxPerMinute ?? 20)) throw new HttpError(429, "Too many join requests; try again in a minute");
    this.recent.push(now);
    this.busy = true;
    try {
      return await this.join(parsed.data);
    } finally {
      this.busy = false;
    }
  }

  private async join({ name, dns, token }: z.infer<typeof requestSchema>): Promise<{ joined: true; name: string }> {
    let devices: Device[];
    try {
      devices = ownDevices(await this.opts.status()).others;
    } catch {
      throw new HttpError(503, "The hub cannot read its Tailscale status");
    }
    const device = devices.find((d) => d.dns === dns.toLowerCase());
    if (!device) throw new HttpError(403, "Only machines signed in to the hub's own Tailscale user can join (not tagged or shared ones)");
    const hosts = new Set([device.dns, ...device.ips.map((ip) => ip.toLowerCase())]);
    const mine = (p: PeerConfig) => hosts.has(hostOf(p.url));
    const removed = await readRemoved(this.opts.fleetFile);
    if (removed.some((h) => hosts.has(h))) throw new HttpError(403, "This worker was removed on the hub; run `fleet add` there to bring it back");

    const existing = (await readFleet(this.opts.fleetFile)).find(mine);
    if (existing && tokensEqual(existing.token, token)) return { joined: true, name: existing.name };
    // An entry added by hand keeps its name, address and account setting; only its token is renewed.
    const candidate: PeerConfig = existing ? { ...existing, token } : { name, url: workerUrl(device), token };
    const problem = await (this.opts.check ?? checkWorker)(candidate);
    if (problem) {
      log.warn("worker could not join", { device: device.dns, error: problem });
      throw new HttpError(502, "The hub could not reach this worker with its token; is it published with Tailscale Serve?");
    }
    // Read again: the check takes seconds, and `fleet add` or `fleet remove` may have run meanwhile.
    const peers = await readFleet(this.opts.fleetFile);
    if ((await readRemoved(this.opts.fleetFile)).some((h) => hosts.has(h))) throw new HttpError(403, "This worker was removed on the hub");
    const others = peers.filter((p) => !mine(p));
    if (others.some((p) => p.name === candidate.name)) {
      candidate.name = label(device).slice(0, 40);
      if (others.some((p) => p.name === candidate.name)) throw new HttpError(409, `The fleet already has another worker named ${candidate.name}; set SWITCHBOARD_MACHINE_NAME on this one`);
    }
    await writeFleet(this.opts.fleetFile, [...others, candidate]);
    log.info(existing ? "worker renewed its token" : "worker joined the fleet", { name: candidate.name, device: device.dns });
    this.opts.onJoined?.();
    return { joined: true, name: candidate.name };
  }
}

export interface AnnounceOptions {
  /** SWITCHBOARD_HUB: the hub's Tailscale machine name. */
  hub: string;
  name: string;
  token: string;
  status: () => Promise<string>;
  fetch?: typeof fetch;
}

export type AnnounceResult = { joined: true; hub: string; name: string } | { joined: false; reason: string };

/** The worker's side: offer this machine to its hub. The token goes only to that hub, over https, and only if this user owns it. */
export async function announce(opts: AnnounceOptions): Promise<AnnounceResult> {
  let devices: ReturnType<typeof ownDevices>;
  try {
    devices = ownDevices(await opts.status());
  } catch {
    return { joined: false, reason: "cannot read this machine's Tailscale status" };
  }
  if (!devices.self) return { joined: false, reason: "this machine is not signed in to Tailscale as a user (a tagged machine needs `fleet add` on the hub)" };
  const hub = findDevice(devices.others, opts.hub);
  if (!hub) return { joined: false, reason: `${opts.hub} is not one of this user's own Tailscale machines` };
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(`https://${hub.dns}${JOIN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: opts.name, dns: devices.self.dns, token: opts.token }),
      // A redirect could carry the token to another host.
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return { joined: false, reason: `cannot reach ${hub.dns}: ${(err as Error).message}` };
  }
  const body = (await res.json().catch(() => ({}))) as { joined?: unknown; name?: unknown; error?: unknown };
  if (res.ok && body.joined === true) return { joined: true, hub: hub.dns, name: String(body.name ?? opts.name).slice(0, 40) };
  if (res.status === 404) return { joined: false, reason: `${hub.dns} runs an older switchboard that cannot take workers by itself yet; it joins once the hub updates` };
  return { joined: false, reason: `${hub.dns}: ${typeof body.error === "string" ? body.error.slice(0, 300) : `HTTP ${res.status}`}` };
}

const RETRY_MS = 60_000;
const RENEW_MS = 10 * 60_000;

/** Keeps a worker in its hub's fleet: every minute until it is in, then now and then in case the hub was reset. */
export function keepJoined(opts: AnnounceOptions, timing: { retryMs?: number; renewMs?: number } = {}): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let last = "";
  const run = async () => {
    const r = await announce(opts).catch((err): AnnounceResult => ({ joined: false, reason: String(err) }));
    if (stopped) return;
    const line = r.joined ? `joined ${r.hub}` : r.reason;
    // Only changes are logged, so an offline hub does not fill the log.
    if (line !== last) r.joined ? log.info("joined the hub's fleet", { hub: r.hub, name: r.name }) : log.warn("not in the hub's fleet yet", { reason: r.reason });
    last = line;
    timer = setTimeout(() => void run(), r.joined ? (timing.renewMs ?? RENEW_MS) : (timing.retryMs ?? RETRY_MS));
    timer.unref();
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** The user's other machines that run a switchboard and are not workers themselves. Sends no token. */
export async function findHubs(status: () => Promise<string>, get: typeof fetch = fetch): Promise<string[]> {
  const online = ownDevices(await status()).others.filter((d) => d.online);
  const found = await Promise.all(
    online.map(async (d) => {
      try {
        const res = await get(`https://${d.dns}/health`, { redirect: "error", signal: AbortSignal.timeout(6_000) });
        const body = (await res.json()) as { ok?: unknown; version?: unknown; worker?: unknown };
        return res.ok && body.ok === true && typeof body.version === "string" && body.worker !== true ? [label(d)] : [];
      } catch {
        return [];
      }
    }),
  );
  return found.flat();
}
