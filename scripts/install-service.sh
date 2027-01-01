#!/usr/bin/env bash
# Build muse-switchboard and run it as a background service on this machine:
# a systemd user unit on Linux, a launchd agent on macOS.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib.sh
. "$APP_DIR/scripts/lib.sh"
OS="$(os_name)"
NODE="$(command -v node)"

if [[ "$OS" == unsupported ]]; then
  echo "install-service.sh supports Linux (systemd) and macOS (launchd). Run 'node dist/cli.js serve' yourself elsewhere." >&2
  exit 1
fi

# These paths go into the unit or plist (and the plist's newline-separated argument list).
case "$NODE$APP_DIR$ENV_FILE" in
  *[[:cntrl:]]*) echo "The node, checkout or env file path contains a control character (line break, tab); move it to a plain path." >&2; exit 1 ;;
esac

cd "$APP_DIR"
if [[ "${SKIP_BUILD:-0}" != 1 ]]; then
  npm ci --no-audit --no-fund
  npm run build
  npm test
fi

mkdir -p "$CONF_DIR"
chmod 700 "$CONF_DIR"
if [[ ! -f "$ENV_FILE" ]]; then
  NEW_TOKEN="$(node dist/cli.js token)"
  write_new_env_file "$NEW_TOKEN"
  unset NEW_TOKEN
  echo "Wrote $ENV_FILE (new token generated)."
else
  echo "Keeping existing $ENV_FILE."
fi

install_systemd() {
  local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$unit_dir"
  node scripts/render-template.mjs deploy/systemd/muse-switchboard.service "$unit_dir/muse-switchboard.service" --systemd \
    "NODE=$NODE" "APP_DIR=$APP_DIR" "ENV_FILE=$ENV_FILE"
  systemctl --user daemon-reload
  systemctl --user enable muse-switchboard.service
  systemctl --user restart muse-switchboard.service
  systemctl --user --no-pager status muse-switchboard.service | head -5 || true

  if [[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]]; then
    echo
    echo "To keep the service running while you are logged out:  sudo loginctl enable-linger $USER"
  fi
  echo "Logs:  journalctl --user -u muse-switchboard -f"
}

install_launchd() {
  local agents="$HOME/Library/LaunchAgents"
  local plist="$agents/$SWITCHBOARD_LABEL.plist"
  local log_file="$HOME/Library/Logs/muse-switchboard.log"
  local domain="gui/$(id -u)"
  local args=""
  # caffeinate -s keeps the Mac from sleeping while on AC power, so Muse can always reach it.
  if [[ "${KEEP_AWAKE:-1}" == 1 ]]; then args="/usr/bin/caffeinate"$'\n'"-s"$'\n'; fi
  args+="$NODE"$'\n'"--env-file=$ENV_FILE"$'\n'"$APP_DIR/dist/cli.js"$'\n'"serve"

  mkdir -p "$agents" "$HOME/Library/Logs"
  node scripts/render-template.mjs deploy/launchd/$SWITCHBOARD_LABEL.plist "$plist" --xml \
    "LABEL=$SWITCHBOARD_LABEL" "PROGRAM_ARGS=$args" "PATH=$PATH" "APP_DIR=$APP_DIR" "LOG_FILE=$log_file"
  chmod 644 "$plist"
  plutil -lint "$plist"

  launchctl bootout "$domain/$SWITCHBOARD_LABEL" 2>/dev/null || true
  launchctl bootstrap "$domain" "$plist"
  launchctl enable "$domain/$SWITCHBOARD_LABEL"
  launchctl print "$domain/$SWITCHBOARD_LABEL" | grep -E '^\s*(state|pid) =' || true
  echo "Logs:  tail -f $log_file"
  echo "The agent runs while you are logged in (it needs your login keychain, where Claude Code keeps its sign-in)."
}

if [[ "$OS" == linux ]]; then install_systemd; else install_launchd; fi
echo
echo "Next: scripts/publish.sh to give Muse an HTTPS URL on your tailnet (--funnel for the public internet)."
