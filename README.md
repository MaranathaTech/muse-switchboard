# muse-switchboard

Make **Meta Muse** your main orchestrator and let it hand work to every other AI you have access to.
That means Claude Code, OpenAI Codex, Antigravity CLI, Gemini CLI, Qwen Code, GitHub Copilot CLI,
Grok Build (formerly Cursor), opencode's free Zen models, your [mtcode kit](https://github.com/MaranathaTech/opencode-kit), and local
Ollama models. It uses **the free and subscription tiers of accounts you sign into once, with no API
keys**. The one exception is opt-in: mtcode bills its own keys per token, and the switchboard never
sees them.

**It scales across a fleet.** Every spare computer you own can join as a worker. Muse still
connects to one switchboard, the hub, which spreads work over all of them: tasks run in parallel on
each machine's CPU, memory and GPU, every machine's local models become free extra capacity, and
coding work runs on whichever machine has the project. Muse is no longer limited to what its own VM
or a single computer can do. (More machines add capacity, not subscription quota: one account is one
quota however many machines use it.) See [A fleet of machines](#a-fleet-of-machines).

**Platforms: Linux and macOS only, for now.** Windows, including WSL, is not supported; the
installer stops on anything else.

```
 Meta Muse (cloud VM on your tailnet)
      │  MCP over HTTPS, bearer token
      ▼
 Tailscale Serve   https://<machine>.<tailnet>.ts.net/mcp   (tailnet only; Funnel optional)
      │
      ▼
 muse-switchboard hub  (this machine, Linux or macOS, 127.0.0.1:8790)
      │  quota ledger · router · failover · task queue
      ├── worker switchboards on your other machines, over the tailnet (optional)
      │     mac-mini: claude@mac-mini, ollama@mac-mini:…   laptop: codex@laptop, …
      ├── agy           free    Antigravity CLI, free Google account (weekly quota)
      ├── opencode      free    Zen "-free" models, no account (one shared daily quota)
      ├── grok          free    Grok Build, formerly Cursor (limited free X tier)
      ├── openrouter    free    OpenRouter ":free" models via the mtcode kit (50/day, 1000 with $10 credit)
      ├── copilot       free    Copilot Free (≈50 requests/month)
      ├── codex         sub     ChatGPT Plus or higher
      ├── gemini        sub     Gemini Code Assist license (free personal sign-in ended 2026-06)
      ├── claude        sub     Claude plan
      ├── qwen          sub     Qwen subscription (free OAuth ended 2026-04)
      ├── mtcode        sub     mtcode kit: GLM via Z.ai/Fireworks, your keys, pay per token
      └── ollama        local   unlimited, runs on this machine

Provider plans change often. This list was checked on 2026-12-31. `switchboard_providers` and
`doctor` show what actually works on your machine.
```

## How it gets the most out of every provider

- **Official CLIs, your own sign-ins.** Each provider is driven through its own CLI in headless
  mode, using the OAuth login that CLI stores under your home directory.
- **No API keys.** `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` and every other
  `*_API_KEY` variable are stripped from the child processes. No CLI can quietly fall back to
  pay-per-token billing.
- **Routing you can change from Muse** (see [Routing](#routing)): best fit for the task by
  default, or free tiers first to save subscription credits.
- **Rotation.** Lanes of equal rank rotate least-recently-used. opencode's free models are each a
  separate lane, so load spreads across all of them. A model that is blocked for your account or
  region is benched for a day.
- **Lean calls.** Claude Code runs `ask` without tools, MCP servers or skills. That uses about 60%
  less of your subscription quota per question.
- **Isolation.** Prompts from Muse never reach your own MCP servers (mail, GitHub, cloud consoles):
  - Claude Code runs with `--strict-mcp-config`. In write mode it works unattended (`auto` permission
    mode): it edits, runs tests and commits on its own branch, and pushes only when asked. It is told
    never to push to a protected branch, force-push or merge, and the usual forms of those commands are
    blocked.
  - opencode runs as a private server with an empty config.
  - The exception is mtcode, which keeps your kit's MCP servers so its agents can read mail and
    GitHub. It runs in the kit's headless mode (`MTCODE_HEADLESS=1`): anything that would ask you
    is refused. In write mode it may push branches and open pull requests, but never push to a
    protected branch (`main`, `master`, `dev`, `develop`, `prod`, `production`), force-push,
    merge, delete or change repo settings. Read-only work never pushes.
- **Quota ledger.** Every request is counted in rolling minute, hour, day and 30-day windows,
  persisted in `~/.local/state/muse-switchboard/ledger.json`. A lane at its configured limit is
  skipped before it can error.
- **Failover.** When a CLI reports a rate limit or usage cap (429, `RESOURCE_EXHAUSTED`,
  "usage limit reached… resets at 3pm"…), the lane is cooled down until the reset time it
  reported, and the task moves to the next lane.
- **Error handling per failure type:**
  - Sign-in failure: cools the whole provider down for an hour and shows in `switchboard_providers`.
  - Hung model: a 90 s per-attempt limit in ask mode cools that lane down for 30 minutes.
  - Lane whose last attempt failed: ranked behind its healthy siblings afterward.
- **Fan-out.** One question can go to several providers at once, so Muse can compare answers and
  free capacity isn't left idle.

## Routing

Every provider has 0–10 **fit scores** per task type: `code`, `reasoning`, `research`,
`long-context`, `writing`, `fast`, `private`, plus a `default`. Muse says what kind of work a call
is with `task: [...]`. With several tags the scores are averaged. `delegate` assumes `["code"]`.

| Strategy | Order | Use it when |
|---|---|---|
| `best_fit` (default) | Highest fit for the task first; a tie goes to the cheaper tier | You want the best answer. The top model is used until its quota runs out, then the next best takes over |
| `free_first` | Free tiers, then subscriptions, then local; best fit within each tier | You want to save subscription credits for later |

Either way, a lane that is rate-limited, at its configured limit, signed out or hung is skipped,
and the task fails over to the next lane in the same order. Within equal rank, healthy lanes come
before recently failed ones, then least recently used.

**Changing it on the fly from Muse:**

- *"Save my Claude credits for the rest of the week."* Muse calls `set_routing` with
  `strategy: "free_first"`. This is saved in `~/.local/state/muse-switchboard/settings.json` and
  survives restarts.
- *"Give me the best answer on this one."* Muse passes `strategy: "best_fit"` on that single `ask`,
  `delegate` or `fanout` call.
- *"For coding, use Claude, then mtcode, then Codex."* Muse calls `set_routing` with
  `task_priority: { task: "code", providers: ["claude", "mtcode", "codex"] }`. Those providers are
  tried first, in that order, for any request tagged `code`; the rest follow in the usual order.
  The first of a request's tags that has a list decides. An empty `providers` list clears it. This
  is also saved in `settings.json`.
- `switchboard_providers` reports the current strategy, task priorities, each provider's fit
  scores, and `canWrite`.

**Per-model scores.** A provider's scores apply to its typical model. When a model id gives its
size, the switchboard shifts them: under 4B loses 3 points, under 10B loses 1, 40B to 150B gains 1,
and 150B or more gains 2. `fast` and `private` are never shifted. So OpenRouter's 550B free model
ranks ahead of its 1.7B one. Set exact scores per model with `modelQuality` globs, applied in order:

```json
"openrouter": { "modelQuality": { "z-ai/*": { "code": 9 }, "liquid/*": { "default": 1 } } }
```

`switchboard_providers` shows the resulting scores for every lane.

The built-in fit scores are a starting opinion. Tune them per provider with `quality` in the
config file, and set the startup defaults with `"strategy"` and `"taskPriority"`.

### Terms of service

Every provider is used through its own official client, signed in to your own account, for your
own work. That is what each of these free and paid plans is for. The switchboard deliberately does
**not**:

- scrape web chat UIs
- reuse OAuth tokens outside the CLI that owns them
- rotate several accounts on one provider to multiply its quota

Those break most providers' terms and get accounts banned.

## Tools Muse gets

| Tool | What it does |
|---|---|
| `switchboard_providers` | Current routing strategy; installed CLIs, fit scores, models, usage windows, cooldowns, and which can take work now |
| `set_routing` | Change the default strategy (`best_fit` or `free_first`) and per-task provider priorities; persisted |
| `ask` | One self-contained question, auto-routed with failover (no file access) |
| `delegate` | Run a coding agent in a project directory. By default it works in `write` mode where writes are allowed: it edits, runs tests and may commit. `mode: "agent"` reads only. Returns a `session_id` to continue later with the same provider |
| `fanout` | Same question to 2–8 different providers in parallel; every answer comes back |
| `get_task` / `cancel_task` / `list_tasks` | Work runs in the background; calls wait up to 50 s, then return a `task_id`. Tasks show live `progress` (the model being tried, failovers, fanout providers done and pending) |
| `send_message` | A follow-up to a queued or running `ask` or `delegate` task, run as the next turn of the same session on the same provider (claude, opencode, mtcode, openrouter; claude's `ask` mode keeps no session). `next` (default) waits for the current turn; `interrupt` stops it first, discarding its unfinished work. Forwarded to the worker for fleet tasks. Message states and the turn number show in `get_task` and `task_updates`; earlier turns are in `outcome.turns` |
| `task_updates` | Every task that changed since a cursor, with progress and a short outcome; waits up to 50 s for the next change. Finished tasks are kept across restarts, and tasks cut off by a restart are reported as interrupted |
| `list_memories` | What your other AI tools remember (opt-in, see below): search, list and page, newest first |
| `read_memory` | The full text of one memory, secrets redacted |
| `get_instructions` | The current orchestration brief and switchboard version |
| `check_update` | Installed version, whether a newer one is available and what changed, and how the last update went |
| `update_switchboard` | Update after the user agrees: backup, update, test, restart, roll back and report on failure |
| `list_projects` | Directories under `ALLOWED_ROOTS` that `delegate` may use |

Every routed call accepts `provider` (pin one), `model`, `task` (task-type tags used for fit), and
`strategy` (per-call override).

## Setup

Requires Node 22+, Tailscale, and either **Linux** with systemd or **macOS**. On macOS the service
is a launchd agent; Node can come from Homebrew, nvm or the nodejs.org installer.

One command does everything:

```sh
scripts/setup.sh
```

It runs each AI vendor's own installer without asking (those are not checksum-checked; skip them
with `--no-ai-tools` or `--skip-tools=`), and asks before anything that uses sudo or publishes to
the internet. It is safe to re-run. The seven steps:

1. Installs what it needs: Node.js 22 (the official build, checksum-verified, in your home folder,
   so no sudo), git, Tailscale and the GitHub CLI. Only curl must already be there.
2. Builds and runs the tests.
3. Installs every AI tool: the npm CLIs, each vendor's installer (Claude Code, opencode,
   Antigravity, Grok Build) and the mtcode kit, which asks for a provider key. Ollama is installed
   only with a GPU that has 4 GB or more (NVIDIA, AMD, or Apple Silicon, counted at 70% of its
   memory). If Ollama has no models, setup suggests the largest `qwen3.5` model that fits and
   downloads it only if you say yes; Ollama with models is left alone.
4. Sets up what it just installed: each new tool is offered its sign-in if its test fails for any
   reason, not only a signed-out one. Tools you already had are offered sign-in only when signed
   out. It also offers the GitHub CLI sign-in for bug reports.
5. Installs the background service (systemd on Linux, launchd on macOS). It asks which folders
   Muse may work in, whether agents may edit files, whether to share memories, which browsers to
   allow and whether to install updates automatically.
6. Publishes it on your tailnet with Tailscale Serve (`--funnel` publishes on the internet instead).
   A re-run keeps an existing Funnel publish unless you pass `--tailnet`.
7. Tests every provider and lists what is ready and what still needs you, with the command for
   each. Then it prints the Muse connection steps and offers to copy the token to your clipboard.

Options: `--yes` (accept every default), `--roots=DIR[,DIR]`, `--allow-write`,
`--memories=all|SOURCE[,SOURCE]`, `--browser=all|headless|chrome`, `--no-auto-update`,
`--funnel`, `--tailnet`, `--no-publish` and `--worker`. To install less: `--no-ai-tools`,
`--skip-tools=claude,ollama` (ids as in `doctor`), `--no-mtcode` and `--no-deps` (only check for
Node, git and Tailscale).

Two things to know about the Node install: its checksum list (`SHASUMS256.txt`) comes from the same
nodejs.org server as the download, so it guards against a broken download, not a compromised
server. And setup points npm's global installs at `~/.local` (`npm config set prefix`, written to
`~/.npmrc`), which can conflict with a version manager such as nvm.

The steps are also available on their own:

```sh
node dist/cli.js doctor          # what is installed, how to sign in, publishing status
node dist/cli.js login           # sign in to every provider that reports it is signed out
node dist/cli.js fleet list      # worker machines this hub can use (fleet add / fleet remove)
node dist/cli.js probe           # sends "PONG" through every installed provider
node scripts/eval-live.mjs       # live capability eval: everything Muse uses, end to end (real requests)
scripts/install-clis.sh          # npm-installable CLIs
scripts/install-service.sh       # background service (reads ALLOWED_ROOTS, SWITCHBOARD_ALLOW_WRITE)
scripts/publish.sh [--funnel]    # prints https://<machine>.<tailnet>.ts.net/mcp (--replace to take over another app's port 443)
scripts/uninstall-service.sh     # removes the service and its own 443 Serve/Funnel (keeps token, config and ledger)
```

**Tailnet only vs. Funnel.** By default the switchboard is reachable only from devices on your
tailnet, which is the safer choice when Muse's VM is signed in to your tailnet. Lock it down further
with a tailnet policy grant that lets only Muse's node reach this machine on port 443. Use
`--funnel` only for clients that cannot join the tailnet; the bearer token is then the only
barrier. Funnel must be allowed for this node in the tailnet policy (the admin console offers to
add the `funnel` node attribute the first time you run it). Publishing only ever touches port 443's
`/` handler: if another app already serves it, `publish.sh` refuses unless you pass `--replace` (setup
asks, and never replaces it with `--yes`). Another app's Funnel on another port is left alone and does
not turn Funnel on for the switchboard.

### macOS notes

- **Tailscale CLI.** The scripts and `doctor` find the CLI inside `Tailscale.app` when `tailscale`
  is not on PATH. Set `TAILSCALE_BIN` to override. If `tailscale funnel` is refused by your
  Tailscale build, use the standalone build from tailscale.com or `brew install tailscale`.
- **Staying awake.** The launchd agent runs under `caffeinate -s`, so the Mac does not sleep while
  on AC power and Muse can always reach it. On battery, or with the lid closed and no external
  display, macOS still sleeps. Install with `KEEP_AWAKE=0` to skip `caffeinate`.
- **Must be logged in.** The agent runs in your login session, because Claude Code keeps its
  sign-in in the login keychain. It starts at login and restarts if it crashes.
- **Logs** are in `~/Library/Logs/muse-switchboard.log`. On Linux use
  `journalctl --user -u muse-switchboard -f`.

### Connect Muse

In a Muse chat:

> Create a custom connector for the MCP server at `https://<machine>.<tailnet>.ts.net/mcp`. It uses
> Streamable HTTP with bearer token authentication. Ask me for the token through the secure
> credential prompt, then list its tools.

Enter `SWITCHBOARD_TOKEN` only in Muse's secure credential prompt, never in the chat text. Then
paste the short prompt in [docs/muse-orchestrator-prompt.md](docs/muse-orchestrator-prompt.md) into
Muse once. It tells Muse to fetch the full brief from the switchboard (`get_instructions`) at the
start of every conversation. The brief itself is
[docs/muse-instructions.md](docs/muse-instructions.md), so edits and updates reach Muse without
pasting anything again.

### Updates

Updates install automatically: every six hours (first ten minutes after start), when nothing is
running, the service checks upstream and updates itself. `SWITCHBOARD_AUTO_UPDATE=0` (or
`setup.sh --no-auto-update`) turns that off; Muse then asks you before each update and runs
`update_switchboard` with your yes. Either way, a fleet hub then moves its workers to its own
version (see [A fleet of machines](#a-fleet-of-machines)). Each update runs `scripts/self-update.sh` outside the
service:

1. Backs up the current build and commit to `~/.local/state/muse-switchboard/backups/` (the three
   newest are kept). If the backup can't be written, it stops before changing anything.
2. Fast-forwards the checkout to its upstream branch, then runs `npm ci`, the build and the tests,
   each limited to 20 minutes. The working `node_modules` is kept aside until the new one is in
   place.
3. Waits until no tasks are running or queued (up to 30 minutes, then restarts anyway), restarts
   the service and waits for the new version to answer.

Only one update runs at a time. If the updater itself dies mid-run (a reboot, say), the service
rolls it back the next time it starts.

If any step fails, it restores the backup, restarts the old version and files a GitHub issue on
MaranathaTech/muse-switchboard. The issue has the versions, OS, failed step and the last lines of
its log, with home paths shortened and secrets redacted. It needs a signed-in `gh`; set
`SWITCHBOARD_BUG_REPORTS=0` to turn reports off. The checkout must have no local changes.
A version that rolled back is not retried automatically; the next newer one is. Updates are not
signature-checked: they are whatever the upstream branch holds, tested before they go live. If you
want to read each one first, turn automatic updates off.
`SWITCHBOARD_SELF_UPDATE=0` turns updating off entirely; checking still works.

### Add the mtcode kit (optional)

[opencode-kit](https://github.com/MaranathaTech/opencode-kit) is a hardened OpenCode setup, run as the
`mtcode` command, with GLM through Z.ai or Fireworks on your own pay-per-token keys. When `mtcode` is
on PATH, the switchboard picks it up as the `mtcode` provider, ranked just behind Claude for code.
If the kit has an OpenRouter key (`mtcode key openrouter`), the `openrouter` provider also appears,
with one lane per OpenRouter `:free` model. They share OpenRouter's daily free allowance: 50 requests,
or 1,000 once the account has bought $10 of credits. Raise the switchboard's limit in the config
file (`"openrouter": { "limits": { "perDay": 1000 } }`) if yours is higher.

1. Clone [opencode-kit](https://github.com/MaranathaTech/opencode-kit) and run `./install-mtcode.sh`.
   It asks for a provider and key and stores the key in your keychain, or a private file when there
   is none. The kit is tested on Linux; its macOS support has not been run yet.
2. Check it with `mtcode doctor`.
3. Restart the switchboard: `systemctl --user restart muse-switchboard` (Linux) or
   `launchctl kickstart -k gui/$(id -u)/com.maranathatech.muse-switchboard` (macOS).

The switchboard always runs it in the kit's headless mode (`MTCODE_HEADLESS=1`), with the kit's
`chat` agent for `ask`, `plan` for read-only `delegate` and `auto-build` for write-mode coding. Its agents can read
your mail and GitHub through the kit's MCP servers, and anything that would ask you is refused.
Write-mode coding may push its branch and open a pull request; protected branches, force pushes,
merges, deletes and repo settings stay off limits, so a person still reviews everything before it
lands.

## Configuration

Environment (`~/.config/muse-switchboard/env` for the service):

| Variable | Default | Meaning |
|---|---|---|
| `SWITCHBOARD_TOKEN` | required | Bearer token from `node dist/cli.js token`. Fewer than 32 characters is refused. A longer one that has spaces, non-ASCII or fewer than 10 distinct characters (allowed by 1.2.0) still works, with a startup warning to rotate it |
| `SWITCHBOARD_ALLOWED_ORIGINS` | loopback and this tailnet | Browser `Origin` hosts that may call, comma-separated, `*.x` for subdomains; replaces the defaults |
| `SWITCHBOARD_HOST` / `SWITCHBOARD_PORT` | `127.0.0.1` / `8790` | Listen address. Keep it on loopback; Tailscale Serve/Funnel proxies to it |
| `ALLOWED_ROOTS` | `$HOME` | Comma-separated directories `delegate` may work in |
| `SWITCHBOARD_MACHINE_NAME` | hostname | This machine's name in a fleet |
| `SWITCHBOARD_HUB` | unset | On a worker: the Tailscale machine name of the hub it joins by itself |
| `SWITCHBOARD_FLEET_JOIN` | `1` | On a hub: `0` stops your own machines from joining by themselves |
| `SWITCHBOARD_BROWSER` | `off` | `headless`, `chrome` or `all`: which browsers `ask` and write-mode `delegate` may drive |
| `SWITCHBOARD_AUTO_UPDATE` | `1` | `0`: updates wait for the user's yes through Muse instead of installing automatically |
| `SWITCHBOARD_FLEET_UPDATE` | `1` | On a hub: `0` stops moving workers to the hub's version |
| `SWITCHBOARD_SELF_UPDATE` | `1` | `0` stops `update_switchboard` from updating (checks still work) |
| `SWITCHBOARD_BUG_REPORTS` | `1` | `0` stops failed updates from filing a GitHub issue |
| `SWITCHBOARD_MEMORIES` | `0` | `all` shares every memory source with Muse; a comma list such as `claude,projects` shares only those |
| `SWITCHBOARD_ALLOW_WRITE` | `0` | `1` lets every provider run `delegate` in `write` mode (agents may edit files); a comma list such as `mtcode,claude` allows only those |
| `MAX_CONCURRENT_TASKS` | `4` | Provider CLIs running at once |
| `ASK_TIMEOUT_SECONDS` | `300` | Total budget for an `ask` or `fanout` task |
| `ATTEMPT_TIMEOUT_SECONDS` | `90` | Per-lane limit in ask mode before failing over |
| `TASK_TIMEOUT_SECONDS` | `1800` | Budget for a `delegate` task |
| `MAX_PROMPT_CHARS` | `100000` | Prompt size limit |
| `SWITCHBOARD_CONFIG` | `~/.config/muse-switchboard/config.json` | Optional provider overrides |
| `SWITCHBOARD_STATE_DIR` | `~/.local/state/muse-switchboard` | Where the quota ledger and routing setting live |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (JSON lines on stderr) |

The optional config file ([switchboard.example.json](switchboard.example.json)) can:

- set the startup routing `strategy`
- tune per-provider fit scores with `quality`
- shallow-merge overrides onto any built-in provider: limits, priority, default model, enable or
  disable it, argument templates
- filter discovered models
- add new CLIs: give a `bin`, a `tier`, per-mode argument templates, and a parser (`text`,
  `claude-json`, `gemini-json`, `opencode-jsonl`)

Vendors change CLI flags often. When a provider starts failing in `probe`, fix its `modes` in the
config file rather than in code.

### A fleet of machines

One switchboard can be the hub for others, so Muse's work spreads across every spare computer you
have. Muse connects only to the hub; the other machines run the same switchboard as workers.

On each spare machine, run `scripts/setup.sh --worker`. It finds your hub on your tailnet and the machine
joins by itself; there is no token to copy. If several of your machines run a switchboard, name the hub:
`scripts/setup.sh --hub=<machine name>`.

How joining works:

- The worker sends its name and token to that one hub over https, and only if the hub is signed in to the
  same Tailscale user. It renews this every ten minutes, so a new token or a reset hub needs no work.
- The hub adds a machine only if its own Tailscale says the machine belongs to the same user and the token
  works there. Tagged machines and machines shared from other tailnets are refused.
- So any machine signed in as you can offer itself as a worker, and would then be sent tasks. Set
  `SWITCHBOARD_FLEET_JOIN=0` on the hub to add workers only by hand.
- `fleet remove <name>` on the hub also stops the worker from rejoining; `fleet add` lets it back in.

To add one by hand (a tagged machine, say): `node dist/cli.js fleet add <name> <https://worker.<tailnet>.ts.net/mcp>`
on the hub. It asks for the worker's `SWITCHBOARD_TOKEN` without echoing it, tests the connection, and saves
it to `~/.config/muse-switchboard/fleet.json` (mode 0600), where joined workers are kept too.

The hub checks every worker once a minute and routes to its providers as if they were local, as
`<provider>@<machine>` (for example `ollama@mac-mini:gemma4:12b`):

- **More at once.** Tasks run in parallel on every machine's own CPU, memory and GPU: the hub takes
  its own task limit plus the limits of the workers that can take work. A worker at its task limit,
  offline, silent for three minutes or slow to answer its status check (15 s) is skipped. A dropped
  connection while waiting on a worker is retried for about two minutes before the task is canceled.
- **Local models everywhere.** Each machine's Ollama models are free extra lanes.
- **Projects where they are.** `list_projects` includes every machine's projects;
  `delegate` with `machine` runs there, in that machine's folder. Without `machine`,
  `delegate` stays on the hub. `ask` can go anywhere unless `machine` pins it. Machines go by the
  name you gave them in `fleet add`. A worker's own default name is its short hostname, lowercase,
  without `.local`, which is also what `setup.sh --worker` suggests.
- **Quotas stay honest.** The same account on several machines is one quota, so cloud providers
  share the hub's usage bucket. Local models count per machine. Add `"separateAccounts": true`
  to a worker in `fleet.json` if it is signed in to different accounts.

The worker URL must be `https`, or plain `http` only for loopback and Tailscale addresses
(`*.ts.net`, `100.64.0.0/10`), since the worker's token travels with every call. A chained fleet,
where two hubs list each other, never loops: calls from a hub don't fan out again.

Each worker keeps its own settings: write access, browsers and allowed folders are enforced on the
machine doing the work. The hub applies its own write and browser settings first, so remote work
must pass both. Memory sharing stays on the hub.

Workers run the hub's version. Automatic updates on the hub are optional; however the hub gets a
new version, it then moves every worker that is behind to its exact commit, whatever the worker's
own automatic-update setting:

- The worker takes the commit only if it is already on the worker's own upstream branch (GitHub), so
  the hub chooses the version, never the code.
- It never goes back: a worker with commits past the hub stays where it is and shows as `ahead`.
- It still waits until the worker is idle, backs up first and rolls back on failure, and never
  retries a commit it rolled back. A worker that can't update now is asked again no sooner than 30
  minutes later.
- A worker with `SWITCHBOARD_HUB` (set by `setup.sh --worker`) turns its own six-hourly check off,
  so it never runs ahead of the hub. A worker added by hand keeps its own check: set
  `SWITCHBOARD_AUTO_UPDATE=0` on it to keep it exactly on the hub's version.
- `SWITCHBOARD_SELF_UPDATE=0` on a worker stops its updates, and the hub shows why.
  `SWITCHBOARD_FLEET_UPDATE=0` on the hub turns this off for the whole fleet.
- `switchboard_providers` shows each worker's last answer under `fleet[].update`. Workers on a
  release older than this keep their own setting until they update once.

A failed write task is never handed to a second agent (the first may have edited files), locally or
across the fleet; the error says so. A browser task can hold a process slot until its ask or task
timeout, for example while a Chrome approval waits.

### Browsing

With `SWITCHBOARD_BROWSER` set, `ask` and write-mode `delegate` take `browser: "headless"` or
`"chrome"`, and only providers that can drive that browser are picked:

| Browser | Providers | What it is |
|---|---|---|
| `headless` | `mtcode`, `openrouter` | The kit's `mtcode-browse.ts`: headless Chrome with a throwaway profile and no logins |
| `chrome` | `claude`, `mtcode`, `openrouter` | Your real Chrome, with your logins: Claude in Chrome (it sees only its own tab group) or the kit's `chrome_*` tools |

- Real Chrome runs with your logins, so only allow it if you're comfortable with that. New sites and
  consequential actions may wait for your approval in Chrome, so a task can stall until it times
  out if nobody is at the machine.
- The kit browses through its `auto-build` agent, still headless (no approval prompts; only the
  branch pushes and pull requests described above).
  Claude keeps `--strict-mcp-config`, so your other MCP servers stay out.
- Read-only `delegate` cannot browse. Browsing calls skip the 90-second per-attempt limit; the
  task's own timeout still applies.

### Sharing memories with Muse

If you have used Claude Code, Codex or the others for a while, they know a lot about you and your
projects. With `SWITCHBOARD_MEMORIES` set, Muse can read that through `list_memories` and
`read_memory`, so it starts with the same context. It is off by default; `setup.sh` asks, or pass
`--memories=all`.

| Source | What is shared |
|---|---|
| `claude` | `~/.claude/CLAUDE.md` and Claude Code's per-project memories (`~/.claude/projects/*/memory/*.md`) |
| `codex` | `~/.codex/AGENTS.md` |
| `gemini` | `~/.gemini/GEMINI.md` |
| `qwen` | `~/.qwen/QWEN.md` |
| `copilot` | `~/.copilot/copilot-instructions.md` |
| `mtcode` | The mtcode kit's per-project memories (`~/.local/share/mtcode/memory`) |
| `projects` | `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `QWEN.md` and `.github/copilot-instructions.md` in each project under `ALLOWED_ROOTS` |

- Muse reads on demand; nothing is sent until it asks.
- Secrets (API keys, tokens, private keys, `PASSWORD=` style values, URL passwords, and labels as
  notes write them, such as `**Password:** x` or `| DB password | x |`) are redacted. Only values
  with a digit are taken from note-style labels, so "see 1Password" stays readable.
- In projects, only regular files are read, and a memory's real path must stay inside its project.
  Symlinks are never followed there, including symlinked folders such as a repo's `.github`, so a
  cloned repo cannot point its `CLAUDE.md` at a key file. In the home sources (`~/.claude`,
  `~/.codex` and the like) a dotfile symlink (stow, chezmoi) is followed to a regular file you own,
  never into `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.config/muse-switchboard` or other
  credential folders. Each read checks it is still the file the scan listed (same inode, no symlink,
  FIFO or device swapped in). A hardlink can't be told apart from a regular file, but only someone
  with an account on this machine can create one.
- The switchboard's own token and every fleet token are removed from memories verbatim, on top of
  the pattern-based redaction.
- Muse runs on Meta's servers, so shared memories leave this machine. They are already sent to
  each tool's own provider, but sharing gives Meta all of them together.

### Write mode and safety

By default only devices on your tailnet can reach the switchboard, and the bearer token is the
lock on top. With Funnel it is on the internet and the token is the only lock. Treat it like an
SSH key.

What the switchboard enforces:

- **Writes are off by default.** `delegate` runs agents read-only unless `SWITCHBOARD_ALLOW_WRITE`
  allows it, for all providers or a listed few. Browsing also needs write access, because it runs
  a coding agent.
- **The working folder is confined.** `delegate` starts the agent inside `ALLOWED_ROOTS` (symlinks
  resolved, `..` rejected); `ask` starts it in an empty scratch folder.
- **Answers are scrubbed.** Before an answer reaches Muse, the switchboard token, every fleet
  worker's token and anything shaped like a secret are redacted.
- **Values that look like flags are refused.** A model or session id starting with `-` never
  reaches a CLI.
- **Browsers from other sites are refused.** A request carrying an `Origin` header that is not
  loopback or this machine's tailnet (`*.<tailnet>.ts.net`, read from `tailscale status` at start;
  any `*.ts.net` when Tailscale does not answer) gets a 403, and the log line names the rejected
  host. Muse, curl and fleet hubs send no `Origin` and are unaffected. If a connector does send one,
  set `SWITCHBOARD_ALLOWED_ORIGINS` to the hosts to allow (comma-separated, `*.example.com` for
  subdomains); it replaces the defaults.
- **`/health` says little without the token.** It returns `ok` and the version to anyone who can
  reach it; task counts need the bearer token. Logs record paths, never query strings, and a flood
  of bad tokens is summarized once a minute.

What it cannot promise, because the agents are the vendors' own CLIs running as you:

- **"Read-only" is each CLI's own mode** (Claude `plan`, Codex's `read-only` sandbox, opencode's
  `plan` agent). Those stop edits, not reads: an agent can usually read any file your user can,
  including `~/.config/muse-switchboard/env` and `fleet.json`. The redaction above keeps the
  tokens out of answers, but keep `ALLOWED_ROOTS` narrower than your home folder.
- **Only Claude's ask mode has no tools.** The others run in their most restricted mode.
- **Claude's push limits are guard rails, not a sandbox.** They match how a command is written, so a
  script could get around them. Protect `main` on GitHub where a push deploys.
- **Some write modes skip the CLI's own approvals** (Antigravity's and Grok's), and the mtcode kit
  runs its headless `auto-build` agent. Only allow writes for providers you trust with your files.

Managing it:

- **Rotating the token.** Edit the env file, restart the service, and update the token in Muse.
  On Linux run `systemctl --user restart muse-switchboard`. On macOS run
  `launchctl kickstart -k gui/$(id -u)/com.maranathatech.muse-switchboard`.
- **Unpublishing.** `tailscale serve --https=443 off` (plus `tailscale funnel --https=443 off` if Funnel is on) takes the endpoint offline instantly and leaves other apps' Serve config alone; `scripts/uninstall-service.sh` does this for you when 443 points at the switchboard.

## Development

```sh
npm run typecheck          # src and tests
npm run test:unit          # pure logic: parsers, quota signals, ledger, router, config, task store
npm run test:integration   # real child processes, the full MCP-over-HTTP stack, service templates and shell helpers
npm test                   # both
```

CI runs all of this on Ubuntu and macOS. On macOS it also checks that the scripts parse under
`/bin/bash` 3.2 and that the rendered launchd plist passes `plutil -lint`.

## Project docs

[CHANGELOG.md](CHANGELOG.md) · [COMPLETENESS.md](COMPLETENESS.md) · [CLAUDE.md](CLAUDE.md)

Related: [opencode-kit](https://github.com/MaranathaTech/opencode-kit), the mtcode kit this
switchboard can route coding work to.

## License

[MIT](LICENSE)
