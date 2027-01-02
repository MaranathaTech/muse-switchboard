# CLAUDE.md

Guidance for AI agents working in this repo. Read README.md first for what the project does and how
it is deployed.

## What this is

A Node 22 / TypeScript MCP server (Streamable HTTP, stateless) that Meta Muse reaches through
Tailscale (Serve on the tailnet by default, Funnel optionally). It routes Muse's requests to locally installed AI CLIs that are signed in with the
user's own accounts. **Never add API-key based providers or code paths**: the project's point is
using subscription and free-tier sign-ins, and `childEnv` strips `*_API_KEY` variables on purpose.
The one exception is the `mtcode` builtin: the user's own kit loads and bills its own keys, the
switchboard never handles them, and it always runs with `MTCODE_HEADLESS=1`.

## Layout

```
src/
  cli.ts              entry: serve | doctor | probe | login | token
  app.ts              composition root; invokeCli wires buildCommand → runProcess → interpretProcess
  config.ts           env + optional JSON config (zod), merges overrides onto builtins
  service.ts          Switchboard: ask / delegate / fanout / providers / routing (business logic, no HTTP)
  settings.ts         runtime routing strategy, persisted to <stateDir>/settings.json
  mcp/tools.ts        MCP tool definitions (thin: validate, call service, format JSON)
  mcp/httpServer.ts   node:http, bearer auth, fresh McpServer+transport per request
  providers/
    types.ts          ProviderSpec, Mode (ask/agent/write), Tier
    builtins.ts       built-in CLI specs (arg templates per mode); vendor flags live here
    command.ts        buildCommand, childEnv (secret stripping), runProcess, interpretProcess
    parsers.ts        stdout parsers per CLI output format
    signals.ts        quota/auth classification and retry-after parsing from CLI output
    catalog.ts        which CLIs are installed, model discovery, Lane construction
    readiness.ts      probe/login's Ready / Needs you list, and which failures get a sign-in offer
  ledger/ledger.ts    rolling-window usage counts and cooldowns, persisted JSON
  router/router.ts    ranking by strategy (best_fit: fit → tier; free_first: tier → fit; then priority → health → LRU) and failover
  tasks/taskStore.ts  async tasks: progress reports, seq cursor for task_updates, long-poll waits, message inbox, saved to tasks.json (unfinished ones load as interrupted)
  conversation.ts     ask/delegate as turns: the first request, then one resumed turn per send_message
  update/update.ts    check_update (git fetch, behind count, upstream version) and update_switchboard (starts scripts/self-update.sh detached)
  fleet/store.ts      fleet.json (0600): the workers a hub may use
  fleet/fleet.ts      Fleet: polls workers' switchboard_providers, turns them into <id>@<peer> lanes, forwards attempts over MCP
  memories/memories.ts read-only index of other tools' memory files (opt-in via SWITCHBOARD_MEMORIES)
  shared/             auth, bin (PATH lookup), env, http, logger, paths (root confinement), redact, tailscale, version
deploy/               systemd unit and launchd plist templates (@PLACEHOLDER@, rendered by scripts/render-template.mjs)
scripts/              self-update.sh (backup, ff-merge, ci, build, test, restart, health, rollback, gh issue), setup.sh (one-command install), install/uninstall service, publish.sh (tailnet or --funnel), install CLIs; lib.sh shared helpers
```

## Key concepts

- **Fit** = `fitScore(provider.quality, req.task)`: the mean of per-tag 0–10 scores, falling back
  to `quality.default`, then 5. The strategy decides whether fit or tier sorts first.
- **Instructions** Muse follows live in `docs/muse-instructions.md`, served by `get_instructions` and
  read fresh on every call. `docs/muse-orchestrator-prompt.md` is only the short bootstrap pasted
  into Muse. Update the brief whenever tools change.
- **Setup configures what it installs.** `setup.sh` records `present_tools` before step 3 and
  passes `new_tools` as `login --new=<ids>`; `wantsSignIn` offers those a sign-in on any failure
  except `unavailable` and `quota`, others only on `auth`. Ollama: `gpu_memory_gb` (nvidia-smi,
  AMD sysfs via `SB_SYSFS`, 70% of Apple Silicon RAM) and `ollama_model_for` in lib.sh decide
  whether to install it and which model to suggest; a pull needs an interactive yes. Tests fake
  the GPU tools on a minimal PATH (`toolbox` in deploy.integration.test.ts).
- **Self-update** runs outside the service: a transient `systemd-run --user` unit on Linux (the
  service's cgroup dies on restart) or a detached process group elsewhere. The script re-execs from
  a temp copy because `git merge` rewrites it mid-run. Its test seams are `SB_*_CMD` variables.
- **Lane fit** = `laneQuality` (`router/quality.ts`): provider scores shifted by the model size read
  from its id (`modelSizeB`), then `modelQuality` glob overrides.
- **Task priority** (`set_routing` `task_priority`, config `taskPriority`) ranks a task's listed
  providers first, in order, ahead of fit and tier. The first request tag with a list decides.
- **Write access** is `SWITCHBOARD_ALLOW_WRITE`: `1` for all, or a list of provider ids. `delegate`
  without a `mode` is a write where that allows it. Claude's write args are `CLAUDE_AUTO_BUILD`. Write
  requests only route to allowed providers (`RouteRequest.onlyProviders`).
- **Fleet.** Remote lanes have `Lane.peer`; `buildApp` sends them to `Fleet.invoke`, which pins the
  provider and model on the worker (`ask`/`delegate`, then `get_task` polling, `cancel_task` on
  abort). Plain ids never match `<id>@<peer>`, so a worker cannot forward the work again. Cloud
  tiers share the hub's quota key; local tier or `separateAccounts` get `@peer` keys.
  `RouteRequest.machine` pins a machine (`""` = the hub); with a machine, a plain provider id
  matches that machine's lane. `FleetUpdates` (fleet/updates.ts) runs after each fleet refresh and
  moves workers to the hub's commit: `check_update {commit}`, then `update_switchboard {commit}`
  when the worker can update and is idle, whatever its own `autoUpdate`. The worker's `Updater`
  takes a target only if it is on its own upstream branch, never goes back (`ahead`), and
  `self-update.sh`'s third argument re-checks that. Workers echo `target`; an older worker without
  it keeps the old rule (its own `autoUpdate`). Once per hub commit (`fleet-update.json`), 30
  minutes between tries, never a commit the worker rolled back. `Updater.followsHub`
  (`SWITCHBOARD_HUB` set) turns the worker's own timer off. On unless `SWITCHBOARD_FLEET_UPDATE=0`,
  independent of the hub's `SWITCHBOARD_AUTO_UPDATE`.
- **Per-browser env:** `ProviderSpec.browserEnv[browser]` is added to a child's env only for requests
  with that browser (the kit's `MTCODE_HEADLESS_CHROME` opt-in); `childEnv` still strips keys after.
- **Browsing** is off unless `SWITCHBOARD_BROWSER` is set. `ProviderSpec.browser[headless|chrome][mode]`
  replaces `modes` for a request with `browser`; the router only picks providers that have it.
  `Switchboard.checkBrowser` enforces the setting and refuses read-only agent mode.
- **Memories** are off unless `SWITCHBOARD_MEMORIES` is set. `MemoryIndex` re-scans fixed locations
  on every call, resolves ids only to files it listed, and runs `scrub` on everything returned.
  Project files must be regular files inside their project (never symlinks); home sources follow a
  dotfile symlink to a user-owned regular file outside `NEVER_FOLLOW_INTO`. Every read goes
  through `readPinned` (O_NOFOLLOW; same dev, inode, size, mtime and ctime as the scan saw, since Linux reuses inodes).
- **Messages** (`send_message`). `TaskStore.post` holds a per-task inbox; the text stays in memory and
  is never logged or saved. `conversation()` runs follow-up turns on the same lane with the session
  id (`resumeArgs`), never failing over. `resumable()` says whether a mode keeps a session (not with
  `--no-session-persistence`).
  - An interrupt aborts only the turn's controller, so it needs the session id early: from
    `sessionIdArgs`, which claude gets as `--session-id`, or streamed from opencode-jsonl output.
  - Fleet turns are forwarded (`Fleet.sendMessage`) and mirrored through `RouteRequest.hooks`.
- **State files** are read defensively: a bad fleet.json, journal or settings.json logs a warning and
  never stops startup (cli.ts's startup chain has a `.catch`); settings load is held to
  `set_routing`'s limits. The state dir is 0700.
- **Lane** = provider plus optional model. `quotaScope: "lane"` gives each model its own bucket
  (opencode free models, ollama). `"provider"` shares one bucket.
- **Failure kinds and what the router does:**
  - `quota` cools down the quota bucket, using the CLI's retry hint or `cooldownSeconds`.
  - `auth` cools down the whole provider for an hour.
  - `unavailable` (binary missing) cools down the provider for 10 minutes.
  - `timeout` (ask mode only) cools down the lane for 30 minutes.
  - `error` gets no cooldown. It fails over in ask mode only.
  - **Write mode fails over only when the tree is untouched:** on `unavailable` (the agent never
    started), or when `treeFingerprint` (`shared/tree.ts`: git HEAD, status and the size and mtime of
    each changed path; an mtime walk outside git) is the same before and after the failed attempt.
    Then it behaves like read-only agent mode (fails over, except on `error`). If the tree changed,
    or could not be fingerprinted, the task ends with an error saying the tree may be partly edited.
    A fleet write fails over only when the worker refused it before starting (`treeUntouched`).
    Read-only agent mode keeps failing over (except on `error`).
- `classifyFailure` is only applied to runs that already failed, so model text that mentions "rate
  limit" cannot trigger it. In agent and write modes it reads only the parsed error and stderr, never
  the agent's own account of its work on stdout.
- Child env: provider `env` and `browserEnv` merge key by key with the built-ins; browserEnv keys are
  removed from every request except one for that browser (even if set in the service's own env); the
  mtcode and openrouter builtins always get `MTCODE_HEADLESS=1`.

## Commands

```sh
npm run build && npm run typecheck
npm run test:unit
npm run test:integration     # spawns tests/fixtures/fake-cli.mjs; starts a real HTTP server on port 0
node dist/cli.js doctor      # real CLIs on this machine
node dist/cli.js probe       # costs one request per installed provider
node scripts/eval-live.mjs   # live capability eval through the running service (real requests)
```

## Conventions

- TDD for logic (parsers, signals, ledger, router): write the failing test first.
- Provider plans and CLI flags change often. Before changing a builtin, check the CLI's `--help`
  and the vendor's docs, and record the date in a comment when a plan fact drives the setting.
- Never let a provider reach the user's own MCP servers or agents (except `mtcode`, whose headless
  mode makes them read-only). Use per-provider `env`
  isolation or `--strict-mcp-config` style flags.
- Integration tests use `tests/integration/helpers.ts#fakeProviders`, which disables all builtins.
  Never call real provider CLIs from tests.
- When a vendor changes CLI flags, update `builtins.ts` and the README provider list together.
- Log with `shared/logger.ts` (JSON lines on stderr). Never log prompts, tokens or full CLI output.
- **Only Linux and macOS are supported** (Windows and WSL deliberately are not, for now). Scripts must run under macOS's bash 3.2: no
  associative arrays, no `mapfile`, no `${x,,}`, no `sed -i`, and never expand an empty array
  under `set -u`. Use node, not python3, for JSON in scripts. Tests must not assume real paths
  under `os.tmpdir()`, because macOS symlinks `/var` to `/private/var`; call `realpath` on them.
- No Dockerfile, deliberately: the service must run on the host. It needs the user's signed-in
  CLIs, their OAuth credential files and Tailscale. Deployment is a systemd user unit
  (Linux) or a launchd agent (macOS), both via `scripts/install-service.sh`. Tests gate the
  install script instead of an image build.
- Keep CHANGELOG.md `[Unreleased]` and COMPLETENESS.md current in the same change.
