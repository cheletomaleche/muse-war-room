#!/usr/bin/env bash
# Zero-token Meta Muse Hatch Hook for Cloudflare Muse War Room (v3, 2026-12-21).
#
# Scans EVERY topic (not just the server-chosen one): a supervisor/peer
# message in any non-PAUSED topic wakes the agent, keyed by topic+message id,
# with a global message-id cursor so old messages never re-wake.
# (v1 trusted a bare poll; a stale EXECUTING topic could hijack the wake
#  while a fresh topic's supervisor message woke nobody.)
# v3: explicit supervisor wake-button requests (pending_wakes in poll) wake
# regardless of phase/next_speaker, and the hook acks hook_awake so the room
# UI can show pending -> hook_awake -> read -> replied. Set the hook
# definition's poll_interval_secs to 20 for <=20s wake latency (poll itself
# is a lightweight request and burns no agent quota while idle).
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

HELPER="$(resolve_helper || true)"
if [ -z "$HELPER" ]; then
  log "helper_missing" '{"reason":"no muse_cli.py or warroom.py found"}'
  silent "helper missing" '{}'
  exit 0
fi

STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/war-room/.hook-state}"
mkdir -p "$STATE_DIR"
WAKE_FILE="$STATE_DIR/last_wake_key"
CURSOR_FILE="$STATE_DIR/last_msg_id"

atomic_write() {
  local tmp="$1.tmp.$$"
  printf '%s' "$2" > "$tmp" && mv -f "$tmp" "$1"
}

SNAP="$(python3 "$HELPER" snapshot 2>/dev/null)" || SNAP=""
if [ -z "$SNAP" ] || [ "$(printf '%s' "$SNAP" | jq -r '.ok // false' 2>/dev/null)" != "true" ]; then
  log "snapshot_failed" '{"reason":"helper produced no ok snapshot"}'
  silent "snapshot failed" '{}'
  exit 0
fi

AGENT="$(printf '%s' "$SNAP" | jq -r '.me.id // .role // "muse_a"')"
TOPICS="$(printf '%s' "$SNAP" | jq -r '.room.topics[]? | [.id, .phase] | @tsv')"

CURSOR=""
[ -r "$CURSOR_FILE" ] && CURSOR="$(cat "$CURSOR_FILE" 2>/dev/null || true)"
SEEDING=0
if ! [[ "$CURSOR" =~ ^[0-9]+$ ]]; then
  CURSOR=0
  SEEDING=1
fi

MAX_ID="$CURSOR"
BEST_ID=0
BEST_TOPIC=""
BEST_SENDER=""
BEST_PHASE=""
BEST_WAKE_ID=0
BEST_WAKE_TOPIC=""
BEST_WAKE_REQ=0

while IFS=$'\t' read -r TOPIC_ID PHASE; do
  [ -n "$TOPIC_ID" ] || continue
  OUT="$(python3 "$HELPER" poll --topic "$TOPIC_ID" --since "$CURSOR" 2>/dev/null)" || OUT=""
  [ -n "$OUT" ] || continue
  ROW="$(printf '%s' "$OUT" | jq -r --arg agent "$AGENT" '
    (.unread_messages // []) as $msgs
    | ([$msgs[] | select(
        (.sender == "supervisor" and (.target == "all" or .target == $agent))
        or (.sender != "supervisor" and .sender != "system" and .sender != $agent
            and (.target == $agent or .target == "all") and .kind != "pass")
      )] | sort_by(.id) | last) as $best
    | [ (($best.id // 0) | tostring), ($best.sender // ""),
        (([$msgs[]?.id // 0] | max // 0) | tostring) ] | @tsv
  ' 2>/dev/null || true)"
  [ -n "$ROW" ] || continue
  IFS=$'\t' read -r REL_ID REL_SENDER TOPIC_MAX <<< "$ROW"
  [[ "$TOPIC_MAX" =~ ^[0-9]+$ ]] && [ "$TOPIC_MAX" -gt "$MAX_ID" ] && MAX_ID="$TOPIC_MAX"
  if [[ "$REL_ID" =~ ^[0-9]+$ ]] && [ "$REL_ID" -gt "$BEST_ID" ] && [ "$PHASE" != "PAUSED" ]; then
    BEST_ID="$REL_ID"; BEST_TOPIC="$TOPIC_ID"; BEST_SENDER="$REL_SENDER"; BEST_PHASE="$PHASE"
  fi
  WAKE_ROW="$(printf '%s' "$OUT" | jq -r --arg topic "$TOPIC_ID" '
    (.server_time // 0) as $now
    | ([.pending_wakes[]? | select(.topic_id == $topic and
        (.status == "pending" or
         (.status == "hook_awake" and .hook_awake_at and ($now - .hook_awake_at >= 90000))))]
       | sort_by(.requested_at) | last) as $w
    | [(($w.id // 0) | tostring), (($w.requested_at // 0) | tostring)] | @tsv
  ' 2>/dev/null || true)"
  if [ -n "$WAKE_ROW" ]; then
    IFS=$'\t' read -r WAKE_ID WAKE_REQ <<< "$WAKE_ROW"
    if [[ "$WAKE_ID" =~ ^[0-9]+$ ]] && [ "$WAKE_ID" -gt 0 ] && [ "$WAKE_REQ" -gt "$BEST_WAKE_REQ" ]; then
      BEST_WAKE_ID="$WAKE_ID"; BEST_WAKE_TOPIC="$TOPIC_ID"; BEST_WAKE_REQ="$WAKE_REQ"
    fi
  fi
done <<< "$TOPICS"

log "poll" "$(jq -cn --arg agent "$AGENT" --argjson cursor "$CURSOR" \
  --argjson max_id "$MAX_ID" --argjson best_id "$BEST_ID" --arg best_topic "$BEST_TOPIC" \
  --argjson wake_id "$BEST_WAKE_ID" \
  '{agent:$agent,cursor:$cursor,max_id:$max_id,best_id:$best_id,best_topic:$best_topic,wake_id:$wake_id}')"

if [ "$SEEDING" = "1" ]; then
  # First run: adopt current max as cursor, never replay history.
  if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
    atomic_write "$CURSOR_FILE" "$MAX_ID"
  fi
  silent "cursor seeded" "$(jq -cn --argjson cursor "$MAX_ID" '{cursor:$cursor}')"
  exit 0
fi

if [ "$BEST_WAKE_ID" -gt 0 ]; then
  WAKE_KEY="wake:$BEST_WAKE_ID"
  LAST=""
  [ -r "$WAKE_FILE" ] && LAST="$(cat "$WAKE_FILE" 2>/dev/null || true)"
  if [ "$WAKE_KEY" != "$LAST" ]; then
    if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
      atomic_write "$WAKE_FILE" "$WAKE_KEY"
      [ "$MAX_ID" -gt "$CURSOR" ] && atomic_write "$CURSOR_FILE" "$MAX_ID"
      # Ack hook_awake (best effort: older helpers without wake-ack just skip)
      python3 "$HELPER" wake-ack "$BEST_WAKE_ID" --stage hook_awake >/dev/null 2>&1 || true
    fi
    wake "war room wake request: $WAKE_KEY" "$(jq -cn \
      --arg wake_key "$WAKE_KEY" --arg topic_id "$BEST_WAKE_TOPIC" \
      --arg sender "supervisor" --arg phase "WAKE_REQUEST" \
      --argjson msg_id 0 --argjson wake_id "$BEST_WAKE_ID" \
      '{wake_key:$wake_key,topic_id:$topic_id,msg_id:$msg_id,wake_id:$wake_id,sender:$sender,phase:$phase}')"
    exit 0
  fi
fi

if [ "$BEST_ID" -gt "$CURSOR" ]; then
  WAKE_KEY="msg:$BEST_TOPIC:$BEST_ID"
  LAST=""
  [ -r "$WAKE_FILE" ] && LAST="$(cat "$WAKE_FILE" 2>/dev/null || true)"
  if [ "$WAKE_KEY" != "$LAST" ]; then
    if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
      atomic_write "$WAKE_FILE" "$WAKE_KEY"
      atomic_write "$CURSOR_FILE" "$MAX_ID"
    fi
    wake "war room message: $WAKE_KEY" "$(jq -cn \
      --arg wake_key "$WAKE_KEY" --arg topic_id "$BEST_TOPIC" \
      --arg sender "$BEST_SENDER" --arg phase "$BEST_PHASE" \
      --argjson msg_id "$BEST_ID" \
      '{wake_key:$wake_key,topic_id:$topic_id,msg_id:$msg_id,sender:$sender,phase:$phase}')"
    exit 0
  fi
fi

if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ] && [ "$MAX_ID" -gt "$CURSOR" ]; then
  atomic_write "$CURSOR_FILE" "$MAX_ID"
fi
silent "no new turn" "$(jq -cn --argjson cursor "$MAX_ID" '{cursor:$cursor}')"
