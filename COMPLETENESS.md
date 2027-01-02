# Completeness

Status of muse-switchboard as of 2026-12-31.

## Built

- MCP server over Streamable HTTP with bearer-token auth, published on the tailnet with Tailscale Serve (Funnel optional).
- HTTP front door hardening: path-only logs, rate-limited 401 logging, token-gated `/health` task counts, foreign-`Origin` refusal, token strength check.
- Tools: `switchboard_providers`, `ask`, `delegate` (agent/write, session resume), `fanout`,
  `get_task`, `cancel_task`, `list_tasks`, `task_updates`, `list_projects`, `send_message`
  (follow-up turns in the same session; interrupt; forwarded to fleet workers). Tested with fake
  CLIs only: not yet run against real claude, opencode or mtcode sessions.
- Router:
  - `best_fit` (default) and `free_first` strategies, switchable at runtime via `set_routing`
    and per call
  - per-task fit scores, health demotion, LRU rotation, limits and cooldowns
  - failover by failure kind, per-attempt timeout in ask mode
- Persistent quota ledger.
- Config file overrides and custom providers.
- `openrouter` provider: 12 free models discovered here; a probe answered through the kit.
- Per-model fit scores from model size and `modelQuality` globs.
- Fleet hub (workers, `machine`, fleet-wide projects and providers, shared quotas, hub capacity that
  grows with workers, crash recovery of remote tasks): tested with two and three real switchboard
  processes on one machine (round 11). Not yet run across two physical machines.
- Browsing (`browser: headless|chrome`): both answered live, through mtcode (headless) and Claude in
  Chrome. The kit's `chrome_*` path is configured but not yet run through the switchboard.
- `setup.sh` installs dependencies and all AI tools by default: the Node install and opt-out helpers
  are tested; the git, Tailscale and GitHub CLI installs use the system package manager and are
  untested in CI.
- Hardening round 3 (router, ledger, resource limits): process-group kills, abandoned-task slots, a
  process semaphore, answer caps and ledger pruning, tested with fake CLIs.
- Hardening round 5 (tasks and fleet): time-based task cursors with reset, prompt remote cancel,
  coalesced digest saves with byte caps, worker session-id checks. Unit tested; not yet run against
  a real worker machine.
- Workers follow the hub's version: the hub sends its commit, the worker takes it only from its
  own upstream branch and never goes back. The updater and self-update.sh are tested against real
  git repos; the hub side uses fake workers over real MCP HTTP. Not yet run across machines.
- Setup finishes what it installs (sign-in for new tools on any failure, a Ready / Needs you list)
  and installs Ollama only with a 4 GB+ GPU, suggesting a model that fits. Helpers tested with fake
  GPU tools; `login --new` checked by hand against fake tools. Not yet run on a fresh machine.
- Write-mode failover: fails over when the working tree is unchanged (fingerprinted before and after
  each attempt, round 21), stops when it changed; env opt-ins and headless are forced per request.
- Round 21 (regressions from hardening): linear-time redaction, type-annotation-safe password rules,
  1.2.0 tokens kept with a warning, test collection limited to `tests/`, tailnet-narrowed Origin
  list with an override.
- Hardening round 17 (memories and state files): a bad fleet.json, journal or settings.json no
  longer stops the service; the state dir is 0700; note-style secret labels are redacted.
- An adversarial review (2027-01-01) found 12 issues, and hardening rounds have found more; all are
  fixed with tests, including step time limits in `self-update.sh`.
- Automatic updates (idle-only, six-hourly, no retry of a rolled-back version): unit/integration
  tested; not yet seen installing a real release.
- Served instructions (`get_instructions`) and self-update (`check_update`, `update_switchboard`)
  with backup, rollback and GitHub issue reports. Tested against throwaway git repos, and a
  real update (npm ci, build, full tests) ran in a sandbox clone. The systemd-run launch works on
  Linux; a live self-restart of the service and the macOS launch are untested.
- Memory sharing (`list_memories`, `read_memory`): opt-in, redacted plus known-token scrub, no symlinks
  or symlinked folders in projects, dotfile symlinks (files, memory files and project folders) followed in home sources, inode-pinned reads
  (round 17). Verified live on 406
  real memories. Codex's SQLite memory store is not read (internal format; only `~/.codex/AGENTS.md`).
- `mtcode` provider (the user's kit, headless): probed and answered through the live service.
- Model discovery (opencode, ollama).
- `doctor`, `probe`; service install and uninstall for Linux (systemd) and macOS (launchd),
  publish (tailnet or Funnel; only ever port 443's `/` handler, never another app's without `--replace`)
  and CLI-install scripts. Uninstall unpublishes the switchboard's own 443 handler.
- CI matrix on Ubuntu and macOS.
- Unit and integration tests (real processes and the real MCP client).

## Verified against real CLIs

- Claude Code, opencode free models and Ollama: `probe` and a live server smoke test, including a
  real failover from a hanging free model.

## Partial or unverified

- **macOS has not been run on real hardware yet.** Verified so far:
  - the launchd plist parses with `plistlib`
  - the scripts run under bash 3.2.57 in Docker
  - `node --env-file` startup
  - CI on `macos-latest` still needs to run, which requires a push
  - Still untested: launchd loading, keychain access for Claude Code, and Funnel on the Mac app.
- **Built-in fit scores** are a judgment call, not benchmarks. Tune `quality` in the config file as
  you see which models do well.

- **Provider status on the development machine (2026-12-31):**
  - Claude, Copilot, opencode (free) and Ollama pass `probe`.
  - Codex, Gemini and Qwen are installed and their flags checked against `--help`; they are
    waiting on sign-in.
  - Antigravity (`agy`) and Grok Build are configured from official docs but not installed or run
    yet.
- **Default limits** (Gemini 60/min and 1000/day, Qwen 2000/day, Copilot 50/month) are published
  free-tier figures and may change. The ledger can only enforce what it is told; real quota errors
  are still caught by failover.
- **Plan facts** come from vendor docs and third-party write-ups checked on 2026-12-31, and they
  change often. Recheck quarterly.
- **`scripts/setup.sh`:**
  - Verified: syntax on bash 3.2 and 5, plus its helpers.
  - Not yet: an interactive end-to-end run on a fresh machine.

## Not started

- OAuth 2.1 (dynamic client registration) for the Muse connector, if Muse refuses bearer-token
  connectors on some accounts.
- Usage dashboard and history beyond the ledger snapshot in `switchboard_providers`.
