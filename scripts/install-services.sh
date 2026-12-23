#!/bin/bash
# Reprovision the launchd services for the computer-use MCP on a Mac mini.
# Prereqs: repo cloned at ~/repos/devin-computer-use, node+npm in ~/.local/bin,
# and ~/.config/devin-computer-use/env defining MCP_AUTH_TOKEN (>= 32 chars).
set -euo pipefail
cd "$(dirname "$0")/.."

home="$HOME"
agents="$home/Library/LaunchAgents"
mkdir -p "$agents" "$home/Library/Logs/devin-computer-use"

# The MCP service crashes in a launchd restart loop without its dependencies.
export PATH="$home/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
npm ci
printf '%s\n' "$(shasum -a 256 package-lock.json | cut -d' ' -f1)" > node_modules/.dcu-install-stamp

sed "s|__HOME__|$home|g" scripts/launchd/ai.devin.computer-use-mcp.plist > "$agents/ai.devin.computer-use-mcp.plist"
cp scripts/launchd/ai.devin.computer-use-keepawake.plist "$agents/ai.devin.computer-use-keepawake.plist"
sed "s|__HOME__|$home|g" scripts/launchd/ai.devin.computer-use-watchdog.plist > "$agents/ai.devin.computer-use-watchdog.plist"

uid=$(id -u)
for label in ai.devin.computer-use-mcp ai.devin.computer-use-keepawake ai.devin.computer-use-watchdog; do
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$uid" "$agents/$label.plist"
done

echo "installed and loaded: ai.devin.computer-use-mcp, ai.devin.computer-use-keepawake, ai.devin.computer-use-watchdog"
