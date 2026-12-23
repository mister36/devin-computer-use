#!/bin/bash
# Self-healing watchdog for the local computer-use HTTP MCP server.
# Polls http://127.0.0.1:18801/healthz and kickstarts ai.devin.computer-use-mcp
# if it fails to respond for ~60s (4 consecutive failures at 15s intervals).
set -uo pipefail

ENV_FILE="${MCP_ENV_FILE:-$HOME/.config/devin-computer-use/env}"
if [ -f "$ENV_FILE" ]; then
  set +u
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  set -u
fi

MCP_HOST_RESOLVED="${MCP_HOST:-127.0.0.1}"
case "$MCP_HOST_RESOLVED" in
  "0.0.0.0"|"::")
    MCP_HOST_RESOLVED="127.0.0.1"
    ;;
  \[*\])
    ;;
  *:*)
    MCP_HOST_RESOLVED="[$MCP_HOST_RESOLVED]"
    ;;
esac
MCP_PORT_RESOLVED="${MCP_PORT:-18801}"
HEALTH_URL="${MCP_HEALTH_URL:-http://${MCP_HOST_RESOLVED}:${MCP_PORT_RESOLVED}/healthz}"
TARGET_LABEL="${MCP_TARGET_LABEL:-ai.devin.computer-use-mcp}"
TARGET_PLIST="${MCP_TARGET_PLIST:-$HOME/Library/LaunchAgents/$TARGET_LABEL.plist}"
INTERVAL_SECS="${WATCHDOG_INTERVAL_SECS:-15}"
CURL_TIMEOUT_SECS="${WATCHDOG_CURL_TIMEOUT_SECS:-5}"
FAILURE_THRESHOLD="${WATCHDOG_FAILURE_THRESHOLD:-4}"
COOLDOWN_SECS="${WATCHDOG_COOLDOWN_SECS:-120}"
MAX_TICKS="${WATCHDOG_MAX_TICKS:-0}"
CURL_BIN="${WATCHDOG_CURL_BIN:-/usr/bin/curl}"
LAUNCHCTL_BIN="${WATCHDOG_LAUNCHCTL_BIN:-/bin/launchctl}"
UID_NUM="${WATCHDOG_UID:-$(id -u)}"

consecutive_failures=0
last_kickstart_at=0
ticks=0

log() {
  printf '%s watchdog: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

kickstart_mcp() {
  local service="gui/$UID_NUM/$TARGET_LABEL"
  if "$LAUNCHCTL_BIN" kickstart -k "$service" 2>&1; then
    log "kickstarted $service"
    return 0
  fi
  if [ -f "$TARGET_PLIST" ]; then
    log "kickstart failed for $service; attempting bootstrap from $TARGET_PLIST"
    if "$LAUNCHCTL_BIN" bootstrap "gui/$UID_NUM" "$TARGET_PLIST" 2>&1; then
      log "bootstrapped $service"
      return 0
    fi
  fi
  log "failed to recover $service"
  return 1
}

while true; do
  if "$CURL_BIN" -fsS --max-time "$CURL_TIMEOUT_SECS" "$HEALTH_URL" >/dev/null 2>&1; then
    if [ "$consecutive_failures" -gt 0 ]; then
      log "healthz recovered after $consecutive_failures failure(s)"
    fi
    consecutive_failures=0
  else
    consecutive_failures=$((consecutive_failures + 1))
    log "healthz check failed ($consecutive_failures/$FAILURE_THRESHOLD) for $HEALTH_URL"
    if [ "$consecutive_failures" -ge "$FAILURE_THRESHOLD" ]; then
      now=$(date +%s)
      if [ "$last_kickstart_at" -gt 0 ] && [ $((now - last_kickstart_at)) -lt "$COOLDOWN_SECS" ]; then
        log "skipping kickstart (in ${COOLDOWN_SECS}s cooldown)"
      else
        last_kickstart_at=$now
        if kickstart_mcp; then
          consecutive_failures=0
        fi
      fi
    fi
  fi

  ticks=$((ticks + 1))
  if [ "$MAX_TICKS" -gt 0 ] && [ "$ticks" -ge "$MAX_TICKS" ]; then
    break
  fi
  sleep "$INTERVAL_SECS"
done
