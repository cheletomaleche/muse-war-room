#!/usr/bin/env bash
# Zero-token Meta Muse Hatch Hook for Cloudflare Muse War Room.
#
# Runs on Muse's OS-level hook runtime ($HATCH_HOOK_RUNTIME) without opening an LLM turn
# unless /api/poll reports should_wake=true with a new wake_key.
#
# Configuration (optional env vars):
#   WAR_ROOM_CLI       Path to muse_cli.py (or compatible warroom.py helper)
#   WAR_ROOM_ENV_FILE  Path to .env file exporting WAR_ROOM_URL and WAR_ROOM_TOKEN
#                      (default: $HOME/war-room/.env)
set -uo pipefail

if [ -z "${HATCH_HOOK_RUNTIME:-}" ] || [ ! -r "$HATCH_HOOK_RUNTIME" ]; then
  echo "[war-room-wake] HATCH_HOOK_RUNTIME is not set or unreadable" >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$HATCH_HOOK_RUNTIME"

if ! command -v jq >/dev/null 2>&1; then
  log "dependency_missing" '{"missing":"jq"}'
  silent "jq missing" '{"missing":"jq"}'
  exit 0
fi

# Load credentials from env file only if not already provided in environment.
ENV_FILE="${WAR_ROOM_ENV_FILE:-$HOME/war-room/.env}"
if [ -z "${WAR_ROOM_URL:-}" ] || [ -z "${WAR_ROOM_TOKEN:-}" ]; then
  if [ -r "$ENV_FILE" ]; then
    set -a
    # shellcheck source=/dev/null
    source "$ENV_FILE"
    set +a
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_helper() {
  local candidate
  for candidate in \
    "${WAR_ROOM_CLI:-}" \
    "$SCRIPT_DIR/muse_cli.py" \
    "$HOME/war-room/muse_cli.py" \
    "$HOME/workspace/custom-connectors/custom.muse-war-room/bin/warroom.py"; do
    if [ -n "$candidate" ] && [ -r "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

atomic_write() {
  local target="$1"
  local value="$2"
  local tmp="${target}.tmp.$$"
  printf '%s' "$value" > "$tmp" && mv -f "$tmp" "$target"
}

HELPER="$(resolve_helper || true)"
if [ -z "$HELPER" ]; then
  log "helper_missing" '{"reason":"no muse_cli.py or warroom.py found"}'
  silent "helper missing" '{}'
  exit 0
fi

STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/war-room/.hook-state}"
mkdir -p "$STATE_DIR"
WAKE_STATE_FILE="$STATE_DIR/last_wake_key"
CURSOR_STATE_FILE="$STATE_DIR/last_msg_id"

LAST_MSG_ID="0"
if [ -r "$CURSOR_STATE_FILE" ]; then
  RAW_CURSOR="$(cat "$CURSOR_STATE_FILE" 2>/dev/null || true)"
  if [[ "$RAW_CURSOR" =~ ^[0-9]+$ ]]; then
    LAST_MSG_ID="$RAW_CURSOR"
  fi
fi

# Prefer --since cursor to prevent phantom re-wakes on old EXECUTING messages.
# Fall back to plain `poll` only for legacy warroom.py helpers that do not accept --since.
OUT=""
if ! OUT="$(python3 "$HELPER" poll --since "$LAST_MSG_ID" 2>/dev/null)"; then
  if [ "$(basename "$HELPER")" = "warroom.py" ]; then
    OUT="$(python3 "$HELPER" poll 2>/dev/null)" || OUT=""
  else
    OUT=""
  fi
fi

if [ -z "$OUT" ]; then
  log "poll_failed" '{"reason":"helper produced no output"}'
  silent "poll failed" '{}'
  exit 0
fi

PARSED="$(printf '%s' "$OUT" | jq -r '
  [
    (if .ok == true then "true" else "false" end),
    ((.agent // "none") | tostring | gsub("[\u001f\r\n]"; " ")),
    (if .should_wake == true then "true" else "false" end),
    ((.wake_key // "") | tostring | gsub("[\u001f\r\n]"; " ")),
    ((.wake_reason // "") | tostring | gsub("[\u001f\r\n]"; " ")),
    ((.room.phase // "unknown") | tostring | gsub("[\u001f\r\n]"; " ")),
    ((([.unread_messages[]?.id // 0] | max) // 0) | tostring)
  ] | join("\u001f")
' 2>/dev/null || true)"

if [ -z "$PARSED" ]; then
  log "poll_parse_failed" '{"reason":"invalid JSON from helper"}'
  silent "poll parse failed" '{}'
  exit 0
fi

IFS=$'\x1f' read -r OK AGENT SHOULD_WAKE WAKE_KEY WAKE_REASON PHASE UNREAD_MAX <<< "$PARSED"

if ! [[ "${UNREAD_MAX:-0}" =~ ^[0-9]+$ ]]; then
  UNREAD_MAX=0
fi
if [ "$UNREAD_MAX" -gt "$LAST_MSG_ID" ]; then
  MAX_MSG_ID="$UNREAD_MAX"
else
  MAX_MSG_ID="$LAST_MSG_ID"
fi

OK_JSON="false"
[ "$OK" = "true" ] && OK_JSON="true"
SHOULD_WAKE_JSON="false"
[ "$SHOULD_WAKE" = "true" ] && SHOULD_WAKE_JSON="true"

POLL_META="$(jq -cn \
  --argjson ok "$OK_JSON" \
  --arg agent "$AGENT" \
  --arg phase "$PHASE" \
  --argjson should_wake "$SHOULD_WAKE_JSON" \
  --arg wake_key "$WAKE_KEY" \
  --arg wake_reason "$WAKE_REASON" \
  --argjson since "$LAST_MSG_ID" \
  --argjson max_msg_id "$MAX_MSG_ID" \
  '{ok:$ok,agent:$agent,phase:$phase,should_wake:$should_wake,wake_key:$wake_key,wake_reason:$wake_reason,since:$since,max_msg_id:$max_msg_id}')"

log "poll" "$POLL_META"

if [ "$OK" != "true" ]; then
  NOT_OK_META="$(jq -cn --arg agent "$AGENT" '{agent:$agent}')"
  silent "poll not ok" "$NOT_OK_META"
  exit 0
fi

if [ "$SHOULD_WAKE" = "true" ] && [ -n "$WAKE_KEY" ]; then
  LAST_WAKE=""
  [ -r "$WAKE_STATE_FILE" ] && LAST_WAKE="$(cat "$WAKE_STATE_FILE" 2>/dev/null || true)"
  if [ "$WAKE_KEY" != "$LAST_WAKE" ]; then
    if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
      atomic_write "$WAKE_STATE_FILE" "$WAKE_KEY"
      if [ "$MAX_MSG_ID" -gt "$LAST_MSG_ID" ]; then
        atomic_write "$CURSOR_STATE_FILE" "$MAX_MSG_ID"
      fi
    fi
    WAKE_META="$(jq -cn \
      --arg wake_key "$WAKE_KEY" \
      --arg wake_reason "$WAKE_REASON" \
      --arg phase "$PHASE" \
      --arg agent "$AGENT" \
      --argjson max_msg_id "$MAX_MSG_ID" \
      '{wake_key:$wake_key,wake_reason:$wake_reason,phase:$phase,agent:$agent,max_msg_id:$max_msg_id}')"
    LABEL="${WAKE_REASON:-turn}"
    wake "war room ($LABEL): $WAKE_KEY" "$WAKE_META"
    exit 0
  fi

  # Same wake_key already delivered; keep cursor unchanged so newly arriving
  # supervisor/peer messages remain unread until the pending wake completes.
  DUP_META="$(jq -cn --arg phase "$PHASE" --arg wake_key "$WAKE_KEY" '{phase:$phase,wake_key:$wake_key}')"
  silent "wake already delivered" "$DUP_META"
  exit 0
fi

if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ] && [ "$MAX_MSG_ID" -gt "$LAST_MSG_ID" ]; then
  atomic_write "$CURSOR_STATE_FILE" "$MAX_MSG_ID"
fi

SILENT_META="$(jq -cn --arg phase "$PHASE" --argjson cursor "$MAX_MSG_ID" '{phase:$phase,cursor:$cursor}')"
silent "no new turn" "$SILENT_META"
