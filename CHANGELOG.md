# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Muse's brief now tells it to send coding to the switchboard instead of writing code itself:
  project changes through `delegate`, code questions and reviews through `ask` or `fanout`. It
  answers itself only for a line or two, when no provider is ready, or when asked.
- `delegate` does the work by default: without a `mode` it runs as `write` where the switchboard (and
  the pinned provider) may write, else read-only as before. Pass `mode: "agent"` for read-only work.
- Claude's write mode finishes coding runs: it uses the `auto` permission mode, so it can run tests and
  commit. `acceptEdits` refused every shell command in headless runs. It works on its own branch, and
  pushes to protected branches, force pushes, remote deletes and merges are blocked.
- Claude's `ask` no longer runs in plan mode; it still has no tools.

### Added
- Workers join their hub by themselves: `setup.sh --worker` finds the hub on your tailnet, and no token is
  copied between machines. The hub accepts only machines signed in to its own Tailscale user whose token
  works. `SWITCHBOARD_HUB` names the hub on a worker; `SWITCHBOARD_FLEET_JOIN=0` turns joining off on a hub.
- Workers run the hub's version. After the hub updates, by itself or with your yes, it moves each
  worker that is behind to the hub's exact commit, whatever the worker's own automatic-update
  setting. `check_update` and `update_switchboard` take an optional `commit` for this; the worker
  takes it only if that commit is already on its own upstream branch, so a hub picks the version,
  never the code. A worker never goes back: one past the hub shows as `ahead`. Updates still wait
  until the worker is idle, are backed up and rolled back on failure, and a commit that rolled back
  is not retried. A worker with `SWITCHBOARD_HUB` turns its own six-hourly check off.
  `SWITCHBOARD_SELF_UPDATE=0` on a worker stops it; `SWITCHBOARD_FLEET_UPDATE=0` on the hub turns
  it off. Hub automatic updates stay optional. Older workers keep their own setting until updated.
  `switchboard_providers` shows the result per worker.
- Setup finishes configuring what it installs. A tool installed in that run is offered its sign-in
  on any failing test, not only a signed-out one, and `probe` and `login` end with a Ready / Needs
  you list giving the command that fixes each problem. Tools you already had are only reported.
  Installed tools with nothing to test, such as Ollama without models, are listed too.
- Setup installs Ollama only with a GPU that has 4 GB or more: NVIDIA, AMD or Apple Silicon (70% of
  its memory). It suggests the largest `qwen3.5` model that fits when Ollama has none, and downloads
  it only on an interactive yes. Ollama with models is left alone.
- `send_message`: Muse can talk to a task while it runs.
  - The message runs as the next turn of the same session, on the same provider and model, with no
    failover mid-conversation. It works with claude, opencode, mtcode and openrouter; claude's `ask`
    mode keeps no session, so it refuses, as do providers without sessions.
  - `next` (the default) waits for the current turn. `interrupt` stops it first and discards its
    unfinished work. It needs the session id before the turn ends: claude now starts each session
    under an id the switchboard picks (`--session-id`), and opencode and the kit stream theirs.
    Otherwise the message is queued instead, and the reply says so.
  - Messages for a task on a fleet worker are forwarded to the worker, which runs the turns. An
    older worker's refusal says to update it.
  - `get_task` and `task_updates` show each message's state (queued, delivering, delivered,
    refused, with a reason) and the task's `turn`. The outcome is the last turn's; earlier turns
    are in `outcome.turns`.
  - Caps: 20 waiting and 100 over a task's life. Message text is never logged or saved. Messages
    still waiting when a task fails, is canceled, ends or is cut off by a restart are refused.
- `scripts/eval-live.mjs`: a live capability eval that drives the running switchboard as Muse does
  (every provider, delegates, the push rule, `send_message`, MCP, browsing, memories, a temporary
  hub and worker). It costs real requests.

### Fixed
- macOS: the launchd agent no longer runs as a `Background` process. macOS throttled everything it
  started about fivefold, so agents ran slowly and self-updates timed out in the tests and rolled
  back. Updates do not touch the installed agent: run `scripts/install-service.sh` once on each Mac.
- The service no longer exits at startup when `tailscale status --json` prints something that is not
  JSON, as the macOS app's CLI can. The Origin allow-list then keeps its `*.ts.net` default.
- The test suite passes on Macs with the Tailscale app, where it made every self-update roll back.
  A race in the updater's crash-recovery test is gone too.
- `provider: "claude"` with `machine` now picks that machine's claude lane; before, it matched
  nothing, because remote lanes are named `claude@<machine>`.
- Regressions from the hardening rounds (round 21):
  - Self-update no longer rolls back whenever an agent worktree sits under `.claude/` in the
    checkout: a `vitest.config.ts` limits the suite to `tests/`, and `.claude/` is ignored by git.
  - Write tasks fail over again when the first agent hits its quota, or fails to sign in, before
    changing anything. The working tree is fingerprinted before and after each write attempt; only a
    changed (or unreadable) tree stops the task with the "partly edited" error.
  - Code answers keep their type annotations: `password: string;`, `password: &str`, `"password":
    "string"`, `PASS_THRESHOLD = 0.75` and `password_reset_ttl: 3600` are no longer redacted.
    Short password values need a digit or symbol.
  - A token accepted by 1.2.0 (32+ characters) that fails the newer shape rules no longer stops the
    service, which rolled back every upgrade: it starts with a warning to rotate it. Setup warns too.
  - Symlinked memory files and project folders in the home sources (dotfile managers) are listed.

### Security
- A memory file swapped between list and read is refused on Linux too. Linux can give the new file the
  old one's inode, so reads now also compare size, mtime and ctime. This failed the suite there, which
  rolled back self-updates.
- Redaction could take minutes on crafted text ("pass_" repeated: cubic; URL and key rules:
  quadratic), blocking the whole service; a hostile prompt, worker answer or memory file could hang
  it. Every key and scheme quantifier is now bounded; 100 KB of hostile input takes about 20 ms at
  worst. Answers are capped before they are scrubbed, and the task summary is cut before redaction.
- The Origin allow-list narrows to this machine's tailnet when Tailscale reports its suffix, logs the
  rejected host, and takes `SWITCHBOARD_ALLOWED_ORIGINS` to replace the defaults.
- Setup, install and publishing (hardening round 19):
  - Another app's Funnel (on another port, or 443 for another backend) no longer makes setup publish the
    switchboard on the internet, and no longer fails a tailnet-only publish. Only port 443's `/` handler
    proxying to the switchboard's port counts.
  - `publish.sh` refuses to replace another app's port-443 handler unless given `--replace`; setup asks,
    and skips publishing with `--yes`.
  - `fleet add` checks the worker's name and URL before it reads the token, so a plain-http LAN URL
    never receives the token.
  - Env values are written double-quoted, so `node --env-file` (the macOS agent) keeps a `#` in a path
    instead of cutting it (which could widen ALLOWED_ROOTS). Values with `"`, `\` or control characters
    are refused, since the readers do not agree on escapes.
  - Service templates refuse control characters in values (a newline could add a unit line).
  - Uninstall turns off the switchboard's own Serve/Funnel on 443, and never suggests `serve reset`,
    which would also remove other apps' config.
- Memories and state files (hardening round 17):
  - Notes-style secrets are redacted: bold or table labels (`**Password:** x`, `| DB password | x |`),
    `→`/`->` and "is"/"was" (`the API token is x`), backtick-quoted values, multiword labels (access
    token, client secret) and Zoho tokens. A GitHub token wrapped across a line break is caught.
    Note-style labels only take values with a digit, so "see 1Password" stays readable; a live scan
    of 406 real memories found no new redactions.
  - Memory reads are pinned to the file the scan listed (same inode, opened without following
    symlinks or blocking on a FIFO), so a file swapped between list and read is refused.
  - The state dir and `isolated-config` are created 0700 and tightened at startup,
    `update-status.json` is 0600, and `self-update.sh` runs with `umask 077`.
  - A hand-edited `settings.json` is held to `set_routing`'s rules on load (valid tags and provider
    ids, 20 providers a task, 50 tasks); other entries are dropped with a warning.
- HTTP front door (hardening round 15):
  - Logs record the request path only, never the query string, so a token put in a URL is not
    written to the log. 401s no longer get their own warn line: a flood logs at most 60 request
    lines a minute and one "rejected unauthenticated requests" warn with the count.
  - `/health` without the token returns only `ok` and the version; task counts need the bearer
    token. The updater reads the token from the service's env file and passes it to curl on stdin.
  - A request with an `Origin` header that is not loopback or `*.ts.net` gets a 403, so web pages
    cannot call the switchboard from a browser. Requests without `Origin` (Muse, curl, fleet hubs)
    are unaffected.
  - `SWITCHBOARD_TOKEN` must be printable ASCII with no spaces and at least 10 distinct characters,
    as well as 32 long; the error says to run `node dist/cli.js token`.
  - The Tailscale login header is logged as `claimedPeer`, since any caller can send it.
- A failed write task no longer fails over to a second agent, locally or across the fleet (the first
  may have edited files); only an agent that never started fails over. The error says the tree may be
  partly edited. Read-only agent mode still fails over.
- In agent and write modes, failures are classified from the error field and stderr only, so an
  agent describing "rate limit" code no longer counts as a quota failure.
- The Chrome opt-in reaches a CLI only for a Chrome request, even if it is set in the service's own
  environment; config `env`/`browserEnv` overrides merge with the built-ins, and the mtcode and
  openrouter providers always run the kit headless.

### Fixed
- A fleet.json that is not valid JSON or fails validation no longer stops the service at startup
  (it restarted every 5 seconds), and its contents, worker tokens included, are never printed: the
  error gives only the position. The fleet keeps the last good workers, or none. A remote-task
  journal with `null` entries no longer stops startup either.
- Dotfile managers: a home-source memory file (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`) that is a
  symlink, or sits in a symlinked folder, is listed again when it leads to a regular file you own
  outside the credential folders. Project memories still never follow symlinks.
- Fleet (hardening round 11, found with live hub and worker processes):
  - `list_projects` no longer loops forever between two hubs that list each other; calls from a hub
    carry a hop header and ask workers for their own projects only.
  - `list_projects` names a worker by its fleet name, so `delegate machine` works with what it
    shows. Default machine names drop `.local` and use the short hostname, as `setup.sh --worker` does.
  - A dropped connection while polling a worker is retried for about two minutes instead of
    canceling a healthy task.
  - The hub no longer times remote attempts out (a busy worker queueing the task benched the lane
    for 30 minutes); the task timeout still applies.
  - The hub's task limit grows with the usable workers' limits, so it no longer caps the fleet.
  - Peer responses are capped at 16 MB; a slow peer no longer hides healthy ones (each peer updates
    on its own, one refresh at a time, 15 s status timeout).
  - Remote tasks are journaled and canceled after a hub crash; the worker's retry hint reaches the
    hub's cooldown; a newer worker's unknown modes or fields no longer take it offline; fleet URLs
    need https except for loopback and Tailscale addresses; a poll that already has the outcome
    returns at once.

### Fixed
- Redaction keeps memories readable: config placeholders (`{env:X}`, `${X}`) and auth-named settings
  without a digit (`AuthenticationSchemes = …`, `Auth: cookie session`) are left alone, and the prose
  password rule no longer reaches into the next sentence. Credential-looking values are still redacted.

### Security
- Memories (content, snippets, titles, descriptions) and failed model-discovery errors are scrubbed
  of the switchboard and fleet tokens verbatim, as answers already were. Fleet tokens are still
  found when fleet.json doesn't validate.
- Redaction covers more shapes: whsec_, GOCSPX-, SendGrid, xai-, gsk_, r8_, pypi-, sess-, Telegram
  bot tokens, Slack and Discord webhooks, Basic auth and cookie headers, single-quoted and spaced
  keys, AWS secret keys next to their name, JWTs split across lines, private-key bodies without a
  BEGIN line, short password assignments, and passwords written in prose.
- A memory file reached through a symlinked folder (such as a repo's .github) is skipped.
- A URL password containing "@" is redacted in full.

### Fixed
- Self-update (hardening round 7): only one updater runs at a time (an in-process guard plus a lock
  in the script); a failed backup stops before anything changes, and a rollback with no backed-up
  build rebuilds; the working `node_modules` is kept aside so a failed `npm ci` no longer leaves
  the service without dependencies; an updater killed mid-run is rolled back by `--recover` when
  the service starts or checks for updates; the restart waits for running tasks (up to 30 minutes;
  `/health` now reports task counts); install, build and test are limited to 20 minutes each;
  the status file is written with JSON.stringify and git runs without a shell, so a hostile
  version or branch name can't change either.
- The update health check reads the port from the env file the service uses (`XDG_CONFIG_HOME`)
  and strips quotes; the systemd unit's env file path follows `XDG_CONFIG_HOME`, and its
  `ExecStart` paths are quoted and escaped.
- `set_env_value` keeps one line per key and refuses values with line breaks; `env_value` strips
  quotes as systemd and node do.
- Re-running `setup.sh` keeps an existing Funnel publish unless `--tailnet` is passed.
- The task_updates cursor never goes backwards after a crash: seqs are time-based (microseconds,
  or one more than the last). A cursor the switchboard doesn't know gets everything held with
  `reset: true`.
- A hub cancel reaches a fleet worker at once: the first call returns the task id immediately, long
  polls honor the abort signal, and shutdown cancels every remote task (about 3 s cap) before
  marking tasks interrupted. A failed first call in write mode is an error, never a failover.
- The tasks file is written at most once at a time with one pending rewrite, and keeps digests
  (64 KB per answer, 20 MB in total, oldest text dropped first) instead of full answers. After a
  restart, reloaded tasks are marked `truncatedOnRestart`.

### Security
- A fleet worker's session id is passed on only if it is a plain id.
- Task summaries are redacted before they are kept or saved.

## [1.2.0] - 2027-01-01

### Changed
- Chrome browsing through the mtcode kit sets `MTCODE_HEADLESS_CHROME=1` for that request only (the
  kit's opt-in for its Chrome tools in headless runs); plain asks and coding tasks never get it.
  Providers can declare this with `browserEnv`.

### Added
- Task status for Muse: tasks report live `progress` (the provider being tried, each failover, a
  wait for a process slot, and fanout providers done and pending), and the new `task_updates` tool
  returns every task changed since a cursor, with a short outcome, waiting up to 50 seconds for the
  next change. Tasks are saved to `tasks.json`: finished ones survive a restart, and ones cut off by
  a restart or update are reported as failed with an "interrupted" error. The brief tells Muse to
  follow long work this way and offer to rerun interrupted tasks.

### Security
- Provider CLIs run in their own process group. A timeout, cancel or normal exit kills every helper
  they started, and a helper still holding the output pipe can no longer keep a task running.
- A task that ignores its abort is abandoned after 10 seconds and its slot freed.
- Local CLI processes never exceed `MAX_CONCURRENT_TASKS`, fanout included; waiting for a slot does
  not count toward an attempt's timeout.
- Answers kept in task history, and answers from fleet workers, are capped at about 1 MB.
- The ledger drops idle entries and keeps at most 1,000, ignores corrupt entries, caps cooldowns at
  seven days and ignores future timestamps after a clock jump. Ledger and settings saves are
  serialized through unique temp files, and the 50-priority cap is enforced in the settings store.
- Memory search matches only redacted text; matching raw text let repeated queries guess a
  redacted secret.
- A saved provider order no longer outranks health: a listed provider whose last attempt failed
  drops behind healthy ones.

### Fixed
- A NUL byte or an over-long UTF-8 prompt on an argument-style CLI fails over instead of failing
  the whole task (the limit is measured in bytes, and a synchronous spawn error is a failed attempt).
- A prompt starting with `-` is no longer read as a CLI option.
- Task tags such as `constructor` no longer break routing; task priorities are capped at 50.
- Batched JSON-RPC requests log every call.

## [1.1.1] - 2027-01-01

### Fixed
- The fleet tests no longer hard-code the version, which failed the 1.1.0 release build.

## [1.1.0] - 2027-01-01

### Changed
- mtcode's write mode may push its branch and open a pull request (with the matching kit release).
  Protected branches, force pushes, merges, deletes and repo settings stay refused, and read-only
  work never pushes.

### Security
- A model or session id starting with `-` is refused; it could reach a CLI as an extra option
  (for example opencode's `--auto`, which approves permission prompts).
- Browsing needs write access: it runs a coding agent, and an `ask` with `browser` could
  otherwise run one with writes turned off.
- Answers are scrubbed of the switchboard token, fleet worker tokens and secret-shaped text before
  they reach Muse. Redaction also covers JSON-quoted secrets, bearer headers and Tailscale and
  Hugging Face keys, and now applies to memory titles and descriptions.
- A fleet worker's status is validated and its scores clamped; a malformed one drops that worker
  instead of breaking routing. A worker shares quota buckets only for providers the hub has.
- The README's safety section now says what read-only modes do not prevent.
- Bug reports replace the checkout path, any user folder (`/home`, `/Users`, `/run/media`) and email
  addresses with placeholders, and redact `x-api-key` headers and Google refresh tokens. One report
  is filed per target version; a repeat failure points to the same issue.

### Fixed
- Rollback reinstalls dependencies whenever the update's install step ran; before, it kept the new
  `node_modules` under the old build.
- A failed fetch no longer triggers a rollback, restart and bug report.
- A live updater is never taken for a stale one (its pid is recorded).
- A worker refusing a request no longer benches that lane for 24 hours. A connection lost mid-task
  is an error, not a failover, so write mode never starts a second agent; the remote task is
  canceled. Polling a worker waits at least a second between checks.
- The task queue is capped at 100 waiting tasks.
- `setup.sh` asks before installing the GitHub CLI with sudo.

### Added
- The README and `package.json` (`os`) state that only Linux and macOS are supported for now.
- `setup.sh` installs everything unless told not to: Node.js 22 (checksum-verified, no sudo), git,
  Tailscale, the GitHub CLI, every AI tool without asking, and the mtcode kit. Opt out with
  `--no-ai-tools`, `--skip-tools=`, `--no-mtcode` or `--no-deps`. It also offers the GitHub CLI
  sign-in that bug reports need.
- Automatic updates, on unless `SWITCHBOARD_AUTO_UPDATE=0` (`setup.sh --no-auto-update`): every six
  hours, when no tasks are running, the service updates itself with the same backup, tests,
  rollback and bug report as `update_switchboard`. A version that rolled back is not retried.
- Fleet: a hub switchboard routes work to worker switchboards on other machines over the tailnet.
  Workers' providers appear as `<provider>@<machine>` lanes, and `delegate`/`ask` take `machine`.
  `list_projects` and `switchboard_providers` cover the whole fleet. Cloud quotas are shared
  across machines; local models count per machine. `fleet add|list|remove` manages workers, and
  `setup.sh --worker` sets one up.
- Browsing: with `SWITCHBOARD_BROWSER` (`headless`, `chrome` or `all`), `ask` and write-mode
  `delegate` take `browser`. Headless uses the mtcode kit's throwaway browser; `chrome` uses your
  real Chrome through Claude in Chrome or the kit's Chrome tools. `setup.sh` asks (default no) or
  takes `--browser=`.

## [1.0.0] - 2027-01-01

### Added
- MCP server for Meta Muse over stateless Streamable HTTP with a bearer token. Its tools:
  `switchboard_providers`, `set_routing`, `ask`, `delegate`, `fanout`, `get_task`, `cancel_task`,
  `list_tasks`, `list_projects`, `get_instructions`, `check_update`, `update_switchboard`,
  `list_memories` and `read_memory`.
- Providers driven through their official CLIs and the user's own sign-ins, with API-key variables
  stripped from every child process:
  - free: Antigravity, opencode Zen free models, OpenRouter `:free` models (through the mtcode kit),
    GitHub Copilot, Grok Build
  - subscription: Claude Code, Codex, Gemini CLI (Code Assist), Qwen Code, and the mtcode kit (pay
    per token, its own keys, always headless)
  - local: Ollama
- Isolation from the user's own tools: Claude Code runs with `--strict-mcp-config`, opencode with an
  empty private config. mtcode keeps its MCP servers readable, but its headless mode refuses
  approval prompts, pushes and GitHub CLI writes.
- Routing:
  - `best_fit` (default) or `free_first`, switchable from Muse with `set_routing` or per call
  - per-task provider priority lists (`task_priority`)
  - 0–10 fit scores per task tag, per provider and per model: a model's size shifts its scores, and
    `modelQuality` globs set exact ones
  - failover on rate limits, sign-in, missing binaries, unsupported models and hung lanes, using
    reset times parsed from CLI output
- Quota ledger with rolling minute, hour, day and 30-day windows and cooldowns, persisted across
  restarts. Model discovery for opencode, OpenRouter and Ollama.
- Modes: `ask` (no tools, empty scratch directory), read-only `agent`, and `write`, allowed for
  every provider or a listed few with `SWITCHBOARD_ALLOW_WRITE`. Work is confined to `ALLOWED_ROOTS`.
- Async tasks with long-poll waits for long delegations.
- Served instructions: `get_instructions` returns the brief in `docs/muse-instructions.md`, so Muse
  picks up changes without re-pasting. The pasted prompt is a short bootstrap.
- Self-update: `check_update` reports the version and upstream changes. With the user's yes,
  `update_switchboard` backs up, updates, tests and restarts; on failure it rolls back and files a
  sanitized GitHub issue (`SWITCHBOARD_BUG_REPORTS`, `SWITCHBOARD_SELF_UPDATE`).
- Memory sharing, opt-in with `SWITCHBOARD_MEMORIES`: Muse can search and read what Claude Code,
  Codex, Gemini, Qwen, Copilot, the mtcode kit and project `CLAUDE.md`/`AGENTS.md` files remember.
  Secrets are redacted and symlinks never followed.
- One log line per request, with the caller's tailnet login; tokens and prompts are never logged.
- CLI: `serve`, `doctor`, `probe`, `login` (walks through signing in to each signed-out provider)
  and `token`.
- Linux (systemd user unit) and macOS (launchd agent under `caffeinate -s`) installs.
  `scripts/setup.sh` does everything in one command: build and tests, CLI installs, sign-ins,
  service, memory opt-in and publishing. Publishing is tailnet-only with Tailscale Serve by
  default; `--funnel` publishes on the internet.
- CI on Ubuntu and macOS. MIT license.
