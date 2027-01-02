#!/usr/bin/env bash
# Update a muse-switchboard checkout in place, started by the update_switchboard tool or auto-update:
#   scripts/self-update.sh <app dir> <state dir> [commit]   (commit: a fleet hub's version, on upstream)
#   scripts/self-update.sh --recover <app dir> <state dir>   (roll back an updater that died mid-run)
# Backs up the build and commit, fast-forwards to upstream, installs, builds, tests, waits until the
# service is idle, restarts it and waits for the new version to answer. Any failure restores the backup,
# restarts the old version and files a sanitized GitHub issue (SWITCHBOARD_BUG_REPORTS=0 turns that off).
# Progress and the result go to <state dir>/update-status.json. Exit 3: another updater holds the lock.
# Must stay compatible with macOS's bash 3.2 (no flock, no coreutils timeout).
set -uo pipefail
# Backups, logs and status hold the checkout and its state: private to this user.
umask 077

# git replaces this file mid-run; bash reads scripts lazily, so run from a private copy.
if [[ -z "${SB_SELF_COPY:-}" ]]; then
  copy="$(mktemp "${TMPDIR:-/tmp}/sb-self-update.XXXXXX")"
  cp "$0" "$copy"
  SB_SELF_COPY="$copy" exec /bin/bash "$copy" "$@"
fi

MODE=update
if [[ "${1:-}" == --recover ]]; then
  MODE=recover
  shift
fi
APP="$1"
STATE="$2"
TARGET="${3:-}"
STATUS="$STATE/update-status.json"
LOCK="$STATE/update.lock"
HAVE_LOCK=0
mkdir -p "$STATE"

cleanup() {
  rm -f "$SB_SELF_COPY"
  if [[ $HAVE_LOCK == 1 && "$(cat "$LOCK/pid" 2>/dev/null)" == "$$" ]]; then rm -rf "$LOCK"; fi
}
trap cleanup EXIT

cd "$APP" || exit 1

# The service's env file, found the way the service finds it; quotes are stripped as systemd and node do.
CONF_ENV="${XDG_CONFIG_HOME:-$HOME/.config}/muse-switchboard/env"
PORT="$(sed -n 's/^SWITCHBOARD_PORT=//p' "$CONF_ENV" 2>/dev/null | tail -n 1)"
PORT="${PORT#\"}"
PORT="${PORT%\"}"
PORT="${PORT#\'}"
PORT="${PORT%\'}"
PORT="${PORT:-8790}"
# /health shows task counts only with the token. Only the health command gets it, and curl reads it from stdin, never argv.
SB_HEALTH_TOKEN="$(sed -n 's/^SWITCHBOARD_TOKEN=//p' "$CONF_ENV" 2>/dev/null | tail -n 1)"
SB_HEALTH_TOKEN="${SB_HEALTH_TOKEN#\"}"
SB_HEALTH_TOKEN="${SB_HEALTH_TOKEN%\"}"
SB_HEALTH_TOKEN="${SB_HEALTH_TOKEN#\'}"
SB_HEALTH_TOKEN="${SB_HEALTH_TOKEN%\'}"

INSTALL_CMD="${SB_INSTALL_CMD:-npm ci --no-audit --no-fund}"
BUILD_CMD="${SB_BUILD_CMD:-npm run build}"
TEST_CMD="${SB_TEST_CMD:-npm test}"
HEALTH_CMD="${SB_HEALTH_CMD:-printf 'Authorization: Bearer %s\\n' \"\$SB_HEALTH_TOKEN\" | curl -fsS --max-time 5 -H @- http://127.0.0.1:$PORT/health}"
HEALTH_TRIES="${SB_HEALTH_TRIES:-30}"
IDLE_CMD="${SB_IDLE_CMD:-$HEALTH_CMD}"
IDLE_POLL="${SB_IDLE_POLL:-10}"
IDLE_MAX="${SB_IDLE_MAX:-1800}"
STEP_TIMEOUT="${SB_STEP_TIMEOUT:-1200}"
REDACT_MODULE="${SB_REDACT_MODULE:-$APP/dist/shared/redact.js}"
GH="${SB_GH:-gh}"
BUG_REPO="${SWITCHBOARD_BUG_REPO:-MaranathaTech/muse-switchboard}"
STEP_LOG="$STATE/update-step.log"

# take_lock: one updater at a time across processes. A lock whose pid is dead is taken over atomically.
take_lock() {
  if mkdir "$LOCK" 2>/dev/null; then
    echo "$$" > "$LOCK/pid"
    HAVE_LOCK=1
    return 0
  fi
  local pid
  pid="$(cat "$LOCK/pid" 2>/dev/null)"
  if [[ -z "$pid" ]]; then
    sleep 2 # the holder may be between mkdir and writing its pid
    pid="$(cat "$LOCK/pid" 2>/dev/null)"
  fi
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then return 1; fi
  local stale="$LOCK.stale.$$"
  mv "$LOCK" "$stale" 2>/dev/null || return 1
  rm -rf "$stale"
  mkdir "$LOCK" 2>/dev/null || return 1
  echo "$$" > "$LOCK/pid"
  HAVE_LOCK=1
}

restart_service() {
  if [[ -n "${SB_RESTART_CMD:-}" ]]; then
    bash -c "$SB_RESTART_CMD"
  elif [[ "$(uname -s)" == Darwin ]]; then
    launchctl kickstart -k "gui/$(id -u)/com.maranathatech.muse-switchboard"
  else
    systemctl --user restart muse-switchboard
  fi
}

version_of() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$1"; }

# status <state> <step> [report url] [note]: written by node with JSON.stringify, so no upstream string
# (a hostile version, for example) can change the JSON's shape.
status() {
  SB_S_STATE="$1" SB_S_STEP="${2:-}" SB_S_REPORT="${3:-}" SB_S_NOTE="${4:-}" SB_S_FILE="$STATUS" SB_S_PID="$$" \
    SB_S_FROM="${FROM:-}" SB_S_FROM_VERSION="${FROM_VERSION:-}" SB_S_TO="${TO:-}" SB_S_TO_VERSION="${TO_VERSION:-}" \
    SB_S_STARTED="${STARTED:-}" SB_S_BACKUP="${BACKUP:-}" node -e '
    const fs = require("fs");
    const e = process.env;
    const ref = (version, commit) => (commit ? { version, commit: commit.slice(0, 12) } : null);
    const out = {
      state: e.SB_S_STATE,
      step: e.SB_S_STEP,
      from: ref(e.SB_S_FROM_VERSION, e.SB_S_FROM),
      to: ref(e.SB_S_TO_VERSION, e.SB_S_TO),
      startedAt: e.SB_S_STARTED,
      backup: e.SB_S_BACKUP,
      pid: Number(e.SB_S_PID),
    };
    if (e.SB_S_STATE !== "running") out.finishedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    if (e.SB_S_REPORT) out.report = e.SB_S_REPORT;
    if (e.SB_S_NOTE) out.note = e.SB_S_NOTE;
    const tmp = e.SB_S_FILE + "." + e.SB_S_PID + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(out) + "\n");
    fs.renameSync(tmp, e.SB_S_FILE);
  '
}

# timed <seconds> <command>: runs it in its own process group and kills the group past the limit (exit 124).
timed() {
  SB_T="$1" node -e '
    const { spawn } = require("child_process");
    const child = spawn("bash", ["-c", process.argv[1]], { stdio: "inherit", detached: true });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 5000).unref();
    }, Number(process.env.SB_T) * 1000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (late) { console.error("timed out after " + process.env.SB_T + "s"); process.exit(124); }
      process.exit(code === null ? 1 : code);
    });
  ' "$2"
}

# step <name> <command>: a time-limited shell step, logged.
step() {
  status running "$1"
  { echo "== $1: $2"; timed "$STEP_TIMEOUT" "$2"; } >> "$STEP_LOG" 2>&1
}

# step_args <name> <program> [args...]: runs a program with plain arguments, never through a shell, so
# upstream-controlled names (branches, remotes) cannot run as code.
step_args() {
  local name="$1"
  shift
  status running "$name"
  { echo "== $name: $*"; "$@"; } >> "$STEP_LOG" 2>&1
}

healthy_as() { # healthy_as <version>: the running service reports exactly this version
  local i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    SB_HEALTH_TOKEN="$SB_HEALTH_TOKEN" bash -c "$HEALTH_CMD" 2>/dev/null | SB_WANT="$1" node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try { process.exit(JSON.parse(s).version === process.env.SB_WANT ? 0 : 1); } catch { process.exit(1); }
      });
    ' && return 0
    sleep 2
  done
  echo "== health: never reported version $1" >> "$STEP_LOG"
  return 1
}

# wait_for_idle: restart only when no tasks are running or queued, up to IDLE_MAX seconds, so an update
# never cuts off a task it could have waited for. A service that does not answer counts as idle.
wait_for_idle() {
  local waited=0 out
  status running "waiting for idle"
  while :; do
    out="$(SB_HEALTH_TOKEN="$SB_HEALTH_TOKEN" bash -c "$IDLE_CMD" 2>/dev/null)"
    if [[ -z "$out" ]] || printf '%s' "$out" | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        let t;
        try { t = JSON.parse(s).tasks; } catch { process.exit(0); }
        process.exit(!t || (t.running === 0 && t.queued === 0) ? 0 : 1);
      });
    '; then
      return 0
    fi
    if ((waited >= IDLE_MAX)); then
      echo "== idle: still busy after ${IDLE_MAX}s; restarting anyway" >> "$STEP_LOG"
      return 0
    fi
    sleep "$IDLE_POLL"
    waited=$((waited + (IDLE_POLL > 0 ? IDLE_POLL : 1)))
  done
}

sanitize() { # stdin -> stdout: user paths and emails replaced, secrets redacted, size capped
  SB_APP="$APP" node -e '
    const home = process.env.HOME || "";
    let text = require("fs").readFileSync(0, "utf8");
    if (process.env.SB_APP) text = text.split(process.env.SB_APP.replace(/\/$/, "")).join("<switchboard>");
    if (home.length > 1) text = text.split(home).join("~");
    text = text
      .replace(/(\/(?:home|Users|run\/media|media))\/[^/\s]+/g, "$1/<user>")
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
    import(process.argv[1]).then((m) => m.redactSecrets(text), () => text.replace(/\S*(token|secret|password|api_?key)\S*/gi, "[redacted]"))
      .then((t) => process.stdout.write(t.slice(-6000)));
  ' "$REDACT_MODULE"
}

safe_version() { printf '%s' "$1" | LC_ALL=C tr -cd 'A-Za-z0-9.+_-' | cut -c1-40; }

report() { # report <step>: files a GitHub issue once per target commit; prints its URL
  [[ "${SWITCHBOARD_BUG_REPORTS:-1}" == 0 ]] && return 0
  local reports="$STATE/update-reports" filed url from_v to_v
  filed="$(awk -v t="${TO:-none}" '$1 == t { print $2; exit }' "$reports" 2>/dev/null || true)"
  if [[ -n "$filed" ]]; then echo "$filed"; return 0; fi
  command -v "$GH" >/dev/null 2>&1 || return 0
  from_v="$(safe_version "${FROM_VERSION:-}")"
  to_v="$(safe_version "${TO_VERSION:-}")"
  local body
  body="$(mktemp "${TMPDIR:-/tmp}/sb-report.XXXXXX")"
  {
    echo "An automatic update failed and was rolled back."
    echo
    echo "- From: $from_v (${FROM:0:12})"
    echo "- To: $to_v (${TO:0:12})"
    echo "- Failed step: $1"
    echo "- OS: $(uname -sr)"
    echo "- Node: $(node --version 2>/dev/null)"
    echo
    echo '```'
    tail -n 80 "$STEP_LOG" | sanitize
    echo
    echo '```'
  } > "$body"
  url="$("$GH" issue create -R "$BUG_REPO" --title "Update $from_v -> $to_v failed at $1" --body-file "$body" 2>/dev/null | tail -n 1)"
  rm -f "$body"
  if [[ -n "$url" ]]; then echo "${TO:-none} $url" >> "$reports"; echo "$url"; fi
}

# rollback <failed step> [only-restart-if-needed]: back to FROM, the backed-up build and the old
# dependencies, then restart and confirm the old version answers.
rollback() {
  local failed="$1" lazy_restart="${2:-}" url note=""
  status running "rollback after $failed"
  {
    echo "== rollback to ${FROM:0:12}"
    git reset -q --hard "$FROM"
    if [[ -d node_modules.sb-old ]]; then
      rm -rf node_modules
      mv node_modules.sb-old node_modules
    elif [[ $INSTALLED == 1 || "$(cat package-lock.json 2>/dev/null | cksum)" != "$LOCK_BEFORE" ]]; then
      timed "$STEP_TIMEOUT" "$INSTALL_CMD" || note="reinstalling the old dependencies failed"
    fi
    rm -rf dist
    if [[ -d "$BACKUP/dist" ]]; then
      cp -R "$BACKUP/dist" dist
    else
      timed "$STEP_TIMEOUT" "$BUILD_CMD" || note="${note:+$note; }rebuilding the old version failed"
    fi
    if [[ -z "$lazy_restart" ]] || ! healthy_as_quick "$FROM_VERSION"; then restart_service; fi
  } >> "$STEP_LOG" 2>&1
  local state=rolled_back
  healthy_as "$FROM_VERSION" || state=failed
  [[ -n "$note" ]] && state=failed
  url="$(report "$failed")"
  status "$state" "$failed" "$url" "$note"
  exit 1
}

healthy_as_quick() { HEALTH_TRIES=1 healthy_as "$1" 2>/dev/null; }

take_lock || { echo "another updater holds $LOCK" >&2; exit 3; }
: > "$STEP_LOG"

if [[ $MODE == recover ]]; then
  # Read what the dead updater recorded; do nothing unless it really died mid-run.
  eval "$(node -e '
    const fs = require("fs");
    let s = {};
    try { s = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
    const q = (v) => "\x27" + String(v ?? "").replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    console.log("R_STATE=" + q(s.state) + "; R_PID=" + q(s.pid) + "; FROM_VERSION=" + q(s.from && s.from.version) +
      "; FROM=" + q(s.from && s.from.commit) + "; TO_VERSION=" + q(s.to && s.to.version) + "; TO=" + q(s.to && s.to.commit) +
      "; BACKUP=" + q(s.backup) + "; STARTED=" + q(s.startedAt));
  ' "$STATUS")"
  if [[ "$R_STATE" != running ]]; then exit 0; fi
  if [[ -n "$R_PID" && "$R_PID" != "$$" ]] && kill -0 "$R_PID" 2>/dev/null; then exit 0; fi
  if [[ -z "$BACKUP" || ! -d "$BACKUP" ]]; then
    status failed interrupted "" "the updater stopped before it made a backup; nothing was changed"
    exit 1
  fi
  [[ -f "$BACKUP/commit" ]] && FROM="$(cat "$BACKUP/commit")"
  LOCK_BEFORE="$(cat "$BACKUP/package-lock.json" 2>/dev/null | cksum)"
  INSTALLED=0
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    status failed interrupted "" "the checkout has local changes, so it was left as it is; roll back by hand"
    exit 1
  fi
  echo "== recovering an updater that stopped mid-run" >> "$STEP_LOG"
  rollback interrupted lazy
fi

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
FROM="$(git rev-parse HEAD)"
FROM_VERSION="$(version_of package.json)"
TO=""
TO_VERSION=""
LOCK_BEFORE="$(cat package-lock.json 2>/dev/null | cksum)"
BACKUP="$STATE/backups/$(date +%Y%m%d-%H%M%S)-${FROM:0:12}-$$"
INSTALLED=0
echo "== health port: $PORT" >> "$STEP_LOG"

# Nothing may change until the backup is complete.
if ! {
  mkdir -p "$BACKUP" &&
    { [[ ! -d dist ]] || cp -R dist "$BACKUP/dist"; } &&
    { [[ ! -f package-lock.json ]] || cp package-lock.json "$BACKUP/"; } &&
    echo "$FROM" > "$BACKUP/commit"
} >> "$STEP_LOG" 2>&1; then
  BACKUP=""
  status failed backup "" "could not write the backup; nothing was changed"
  exit 1
fi

UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}')"
REMOTE="${UPSTREAM%%/*}"
# Nothing has changed yet if the fetch fails: no rollback, no restart, no bug report.
step_args fetch git fetch --quiet "$REMOTE" || { status failed fetch; exit 1; }
TO="$(git rev-parse "$UPSTREAM")"
# A hub's commit must already be on the upstream branch: a hub can pick the version, never the code.
if [[ -n "$TARGET" ]]; then
  if ! [[ "$TARGET" =~ ^[0-9a-f]{7,40}$ ]]; then status failed target "" "the target is not a commit id; nothing was changed"; exit 1; fi
  T="$(git rev-parse --verify --quiet "$TARGET^{commit}")" || T=""
  if [[ -z "$T" ]] || ! git merge-base --is-ancestor "$T" "$TO"; then
    status failed target "" "$TARGET is not on $UPSTREAM; nothing was changed"
    exit 1
  fi
  TO="$T"
fi
TO_VERSION="$(git show "$TO:package.json" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).version)')"
step_args merge git merge --quiet --ff-only "$TO" || rollback merge
# Keep the working dependencies aside, on the same filesystem, in case the install fails.
rm -rf node_modules.sb-old
if [[ -d node_modules ]]; then mv node_modules node_modules.sb-old; fi
INSTALLED=1
step install "$INSTALL_CMD" || rollback install
step build "$BUILD_CMD" || rollback build
step test "$TEST_CMD" || rollback test
wait_for_idle
status running restart
{ echo "== restart"; restart_service; } >> "$STEP_LOG" 2>&1 || rollback restart
status running health
healthy_as "$TO_VERSION" || rollback health
rm -rf node_modules.sb-old
status succeeded done

# Keep the three newest backups.
ls -1dt "$STATE"/backups/*/ 2>/dev/null | tail -n +4 | while read -r old; do rm -rf "$old"; done
exit 0
