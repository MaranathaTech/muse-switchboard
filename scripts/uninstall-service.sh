#!/usr/bin/env bash
# Stop and remove the background service. Leaves the env file, config and quota ledger in place.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib.sh
. "$APP_DIR/scripts/lib.sh"

case "$(os_name)" in
  linux)
    systemctl --user disable --now muse-switchboard.service 2>/dev/null || true
    rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/muse-switchboard.service"
    systemctl --user daemon-reload
    ;;
  macos)
    launchctl bootout "gui/$(id -u)/$SWITCHBOARD_LABEL" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/$SWITCHBOARD_LABEL.plist"
    ;;
  *)
    echo "Nothing to uninstall on this OS." >&2
    exit 1
    ;;
esac
echo "Service removed. Kept $CONF_DIR (token, config) and the quota ledger."
# Unpublish only the switchboard's own 443 handler; another app's Serve or Funnel config stays.
if TS="$(tailscale_bin 2>/dev/null)"; then
  unpublish_switchboard "$TS" "$(switchboard_port)"
fi
