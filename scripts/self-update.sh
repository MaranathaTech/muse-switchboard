#!/usr/bin/env bash
# Update a muse-switchboard checkout in place, started by the update_switchboard tool:
#   scripts/self-update.sh <app dir> <state dir>
# Backs up the build and commit, fast-forwards to upstream, installs, builds, tests, restarts and
# waits for the new version to answer. Any failure restores the backup, restarts the old version and
# files a sanitized GitHub issue (SWITCHBOARD_BUG_REPORTS=0 turns that off).
# Progress and the result go to <state dir>/update-status.json.
set -uo pipefail

# git replaces this file mid-run; bash reads scripts lazily, so run from a private copy.
if [[ -z "${SB_SELF_COPY:-}" ]]; then
  copy="$(mktemp "${TMPDIR:-/tmp}/sb-self-update.XXXXXX")"
  cp "$0" "$copy"
  SB_SELF_COPY="$copy" exec /bin/bash "$copy" "$@"
fi
trap 'rm -f "$SB_SELF_COPY"' EXIT

APP="$1"
STATE="$2"
STATUS="$STATE/update-status.json"
cd "$APP" || exit 1

PORT="$(sed -n 's/^SWITCHBOARD_PORT=//p' "$HOME/.config/muse-switchboard/env" 2>/dev/null | tail -n 1)"
INSTALL_CMD="${SB_INSTALL_CMD:-npm ci --no-audit --no-fund}"
BUILD_CMD="${SB_BUILD_CMD:-npm run build}"
TEST_CMD="${SB_TEST_CMD:-npm test}"
HEALTH_CMD="${SB_HEALTH_CMD:-curl -fsS --max-time 5 http://127.0.0.1:${PORT:-8790}/health}"
HEALTH_TRIES="${SB_HEALTH_TRIES:-30}"
REDACT_MODULE="${SB_REDACT_MODULE:-$APP/dist/shared/redact.js}"
GH="${SB_GH:-gh}"
BUG_REPO="${SWITCHBOARD_BUG_REPO:-MaranathaTech/muse-switchboard}"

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
ref_json() { printf '{"version":"%s","commit":"%s"}' "$1" "${2:0:12}"; }

# status <state> [step] [extra json fields]
status() {
  local extra="${3:-}"
  printf '{"state":"%s","step":"%s","from":%s,"to":%s,"startedAt":"%s","backup":"%s","pid":%s%s%s}\n' \
    "$1" "${2:-}" "$FROM_JSON" "$TO_JSON" "$STARTED" "$BACKUP" "$$" \
    "$([[ $1 == running ]] || printf ',"finishedAt":"%s"' "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" "$extra" > "$STATUS.tmp"
  mv "$STATUS.tmp" "$STATUS"
}

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
FROM="$(git rev-parse HEAD)"
FROM_VERSION="$(version_of package.json)"
FROM_JSON="$(ref_json "$FROM_VERSION" "$FROM")"
TO_JSON="null"
LOCK_BEFORE="$(cat package-lock.json 2>/dev/null | cksum)"
BACKUP="$STATE/backups/$(date +%Y%m%d-%H%M%S)-${FROM:0:12}"
STEP_LOG="$STATE/update-step.log"
INSTALLED=0
: > "$STEP_LOG"

mkdir -p "$BACKUP"
[[ -d dist ]] && cp -R dist "$BACKUP/dist"
[[ -f package-lock.json ]] && cp package-lock.json "$BACKUP/"
echo "$FROM" > "$BACKUP/commit"

# step <name> <command>: runs it, logging output; returns its status.
step() {
  status running "$1"
  { echo "== $1: $2"; bash -c "$2"; } >> "$STEP_LOG" 2>&1
}

healthy_as() { # healthy_as <version>: the running service reports exactly this version
  local i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    bash -c "$HEALTH_CMD" 2>/dev/null | grep -q "\"version\": *\"$1\"" && return 0
    sleep 2
  done
  echo "== health: never reported version $1" >> "$STEP_LOG"
  return 1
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

report() { # report <step>: files a GitHub issue once per target commit; prints its URL
  [[ "${SWITCHBOARD_BUG_REPORTS:-1}" == 0 ]] && return 0
  local reports="$STATE/update-reports" filed url
  filed="$(awk -v t="$TO" '$1 == t { print $2; exit }' "$reports" 2>/dev/null || true)"
  if [[ -n "$filed" ]]; then echo "$filed"; return 0; fi
  command -v "$GH" >/dev/null 2>&1 || return 0
  local body
  body="$(mktemp "${TMPDIR:-/tmp}/sb-report.XXXXXX")"
  {
    echo "An automatic update failed and was rolled back."
    echo
    echo "- From: $FROM_VERSION (${FROM:0:12})"
    echo "- To: $TO_VERSION (${TO:0:12})"
    echo "- Failed step: $1"
    echo "- OS: $(uname -sr)"
    echo "- Node: $(node --version 2>/dev/null)"
    echo
    echo '```'
    tail -n 80 "$STEP_LOG" | sanitize
    echo
    echo '```'
  } > "$body"
  url="$("$GH" issue create -R "$BUG_REPO" --title "Update $FROM_VERSION -> $TO_VERSION failed at $1" --body-file "$body" 2>/dev/null | tail -n 1)"
  rm -f "$body"
  if [[ -n "$url" ]]; then echo "$TO $url" >> "$reports"; echo "$url"; fi
}

rollback() { # rollback <failed step>
  local failed="$1" url
  status running "rollback after $failed"
  {
    echo "== rollback to ${FROM:0:12}"
    git reset -q --hard "$FROM"
    # node_modules holds the new dependencies whenever the install step ran, even when the lockfile matches.
    if [[ $INSTALLED == 1 || "$(cat package-lock.json 2>/dev/null | cksum)" != "$LOCK_BEFORE" ]]; then bash -c "$INSTALL_CMD"; fi
    rm -rf dist
    [[ -d "$BACKUP/dist" ]] && cp -R "$BACKUP/dist" dist
    restart_service
  } >> "$STEP_LOG" 2>&1
  local state=rolled_back
  healthy_as "$FROM_VERSION" || state=failed
  url="$(report "$failed")"
  status "$state" "$failed" "${url:+,\"report\":\"$url\"}"
  exit 1
}

UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}')"
# Nothing has changed yet if the fetch fails: no rollback, no restart, no bug report.
step fetch "git fetch --quiet ${UPSTREAM%%/*}" || { status failed fetch; exit 1; }
TO="$(git rev-parse "$UPSTREAM")"
TO_VERSION="$(git show "$UPSTREAM:package.json" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).version)')"
TO_JSON="$(ref_json "$TO_VERSION" "$TO")"
step merge "git merge --quiet --ff-only $UPSTREAM" || rollback merge
INSTALLED=1
step install "$INSTALL_CMD" || rollback install
step build "$BUILD_CMD" || rollback build
step test "$TEST_CMD" || rollback test
status running restart
{ echo "== restart"; restart_service; } >> "$STEP_LOG" 2>&1 || rollback restart
status running health
healthy_as "$TO_VERSION" || rollback health
status succeeded done

# Keep the three newest backups.
ls -1dt "$STATE"/backups/*/ 2>/dev/null | tail -n +4 | while read -r old; do rm -rf "$old"; done
exit 0
