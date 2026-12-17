#!/bin/bash
# Reprovision the launchd services for the computer-use MCP on a Mac mini.
# Prereqs: repo cloned at ~/repos/devin-computer-use, node+npm in ~/.local/bin,
# and ~/.config/devin-computer-use/env defining MCP_AUTH_TOKEN (>= 32 chars).
set -euo pipefail
cd "$(dirname "$0")/.."

home="$HOME"
agents="$home/Library/LaunchAgents"
mkdir -p "$agents" "$home/Library/Logs/devin-computer-use"

sed "s|__HOME__|$home|g" scripts/launchd/ai.devin.computer-use-mcp.plist > "$agents/ai.devin.computer-use-mcp.plist"
cp scripts/launchd/ai.devin.computer-use-keepawake.plist "$agents/ai.devin.computer-use-keepawake.plist"

uid=$(id -u)
for label in ai.devin.computer-use-mcp ai.devin.computer-use-keepawake; do
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$uid" "$agents/$label.plist"
done

echo "installed and loaded: ai.devin.computer-use-mcp, ai.devin.computer-use-keepawake"
