import type { ProviderStatus } from "./catalog.js";

/** One provider's test request, reduced to what readiness needs. */
export interface ProbeOutcome {
  id: string;
  ok: boolean;
  failure?: string;
  error?: string;
}

export interface ReadinessRow {
  id: string;
  ready: boolean;
  reason?: string;
  fix?: string;
}

type SpecLookup = (id: string) => { bin: string; loginArgs?: string[] } | undefined;

/** Failures a sign-in cannot fix: the binary is gone, or the account is out of quota. */
const NOT_SIGN_IN: ReadonlySet<string> = new Set(["unavailable", "quota"]);

/**
 * Whether to offer a provider its sign-in. Signed-out tools always get it; a tool installed in this
 * setup run gets it on any failure a first sign-in could explain, since it has never been configured.
 */
export function wantsSignIn(r: ProbeOutcome, spec: { loginArgs?: string[] } | undefined, installedNow: boolean): boolean {
  if (r.ok || !spec?.loginArgs) return false;
  if (r.failure === "auth") return true;
  return installedNow && !NOT_SIGN_IN.has(r.failure ?? "error");
}

/** Every enabled, installed provider: ready when its test passed, else why not and what fixes it. */
export function readiness(statuses: ProviderStatus[], results: ProbeOutcome[], spec: SpecLookup): ReadinessRow[] {
  const byId = new Map(results.map((r) => [r.id, r]));
  return statuses
    .filter((s) => s.enabled && s.installed)
    .map((s): ReadinessRow => {
      const r = byId.get(s.id);
      if (!r) return { id: s.id, ready: false, reason: s.discoveryError ? `no models found: ${s.discoveryError}` : "no models yet", fix: s.login };
      if (r.ok) return { id: s.id, ready: true };
      const p = spec(s.id);
      const fix = p?.loginArgs ? `${[p.bin, ...p.loginArgs].join(" ")}   (${s.login})` : s.login;
      return { id: s.id, ready: false, reason: `${r.failure}: ${(r.error ?? "").split("\n")[0].slice(0, 160)}`, fix };
    });
}

export function formatReadiness(rows: ReadinessRow[]): string[] {
  if (!rows.length) return ["No AI tools are installed yet."];
  const ready = rows.filter((r) => r.ready).map((r) => r.id);
  const needs = rows.filter((r) => !r.ready);
  const lines = [`Ready:      ${ready.length ? ready.join(", ") : "none"}`];
  if (needs.length) {
    lines.push("Needs you:");
    for (const r of needs) lines.push(`  ${r.id.padEnd(10)} ${r.reason}`, `             fix: ${r.fix}`);
  }
  return lines;
}
