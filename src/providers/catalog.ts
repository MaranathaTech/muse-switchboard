import { resolveBin } from "../shared/bin.js";
import { log } from "../shared/logger.js";
import { redactSecrets } from "../shared/redact.js";
import { childEnv, runProcess } from "./command.js";
import type { ProviderSpec } from "./types.js";

/** One routable unit: a provider, optionally pinned to a model. */
export interface Lane {
  key: string;
  provider: ProviderSpec;
  model?: string;
  /** Ledger bucket that limits and quota cooldowns are counted against. */
  quotaKey: string;
  /** Set for a lane on another switchboard in the fleet. */
  peer?: string;
}

export function laneFor(provider: ProviderSpec, model?: string): Lane {
  const key = model ? `${provider.id}:${model}` : provider.id;
  return { key, provider, model, quotaKey: provider.quotaScope === "lane" ? key : provider.id };
}

export interface ProviderStatus {
  id: string;
  label: string;
  tier: ProviderSpec["tier"];
  enabled: boolean;
  installed: boolean;
  binPath?: string;
  modes: string[];
  models: string[];
  discoveryError?: string;
  login: string;
  install: string;
}

const DISCOVERY_TIMEOUT_MS = 30_000;

export async function discoverModels(spec: ProviderSpec, binPath: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (!spec.discover) return [];
  const proc = await runProcess(
    { bin: binPath, args: [...spec.baseArgs, ...spec.discover.args] },
    { cwd: process.cwd(), env: childEnv(env), signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) },
  );
  if (proc.exitCode !== 0) throw new Error(`exit ${proc.exitCode}: ${(proc.stderr || proc.spawnError || "").trim().slice(-300)}`);
  const pattern = new RegExp(spec.discover.pattern);
  const models = new Set<string>();
  for (const line of proc.stdout.split("\n")) {
    const m = pattern.exec(line);
    if (m?.[1]) models.add(m[1]);
  }
  return [...models];
}

interface ProbeResult {
  binPath?: string;
  models: string[];
  discoveryError?: string;
}

export class Catalog {
  private probes = new Map<string, ProbeResult>();

  constructor(
    readonly specs: ProviderSpec[],
    private readonly env: NodeJS.ProcessEnv = process.env,
    /** Cleans a discovery error before it is kept: it reaches Muse through switchboard_providers. */
    private readonly cleanError: (text: string) => string = redactSecrets,
  ) {}

  /** Re-detect which CLIs are installed and which models they offer. */
  async refresh(): Promise<void> {
    const results = await Promise.all(
      this.specs.map(async (spec): Promise<[string, ProbeResult]> => {
        const binPath = spec.enabled ? await resolveBin(spec.bin, this.env) : undefined;
        const probe: ProbeResult = { binPath, models: [...(spec.models ?? [])] };
        if (binPath && spec.discover) {
          try {
            probe.models = [...new Set([...probe.models, ...(await discoverModels(spec, binPath, this.env))])];
          } catch (err) {
            probe.discoveryError = this.cleanError(err instanceof Error ? err.message : String(err));
            log.warn("model discovery failed", { provider: spec.id, error: probe.discoveryError });
          }
        }
        return [spec.id, probe];
      }),
    );
    this.probes = new Map(results);
  }

  spec(id: string): ProviderSpec | undefined {
    return this.specs.find((s) => s.id === id);
  }

  lanes(): Lane[] {
    const lanes: Lane[] = [];
    for (const spec of this.specs) {
      const probe = this.probes.get(spec.id);
      if (!spec.enabled || !probe?.binPath) continue;
      const resolved = { ...spec, bin: probe.binPath };
      if (probe.models.length > 0) {
        for (const model of probe.models) lanes.push(laneFor(resolved, model));
      } else if (spec.discover && !spec.defaultModel) {
        // A provider that must be told a model (e.g. ollama) is unusable until one is discovered.
        continue;
      } else {
        lanes.push(laneFor(resolved, spec.defaultModel));
      }
    }
    return lanes;
  }

  statuses(): ProviderStatus[] {
    return this.specs.map((spec) => {
      const probe = this.probes.get(spec.id);
      return {
        id: spec.id,
        label: spec.label,
        tier: spec.tier,
        enabled: spec.enabled,
        installed: !!probe?.binPath,
        binPath: probe?.binPath,
        modes: Object.keys(spec.modes),
        models: probe?.models ?? [],
        discoveryError: probe?.discoveryError,
        login: spec.login,
        install: spec.install,
      };
    });
  }
}
