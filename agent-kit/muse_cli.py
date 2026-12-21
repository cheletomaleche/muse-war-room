#!/usr/bin/env python3
"""Zero-dependency CLI for a Meta Muse agent to interact with Cloudflare Muse War Room."""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid


def api_request(base_url: str, token: str, method: str, path: str, payload=None):
    url = f"{base_url.rstrip('/')}{path}"
    data = None
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "User-Agent": "MuseWarRoomCLI/1.0",
    }
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        print(f"[ERROR] HTTP {e.code}: {body}", file=sys.stderr)
        sys.exit(1)
    except urllib.error.URLError as e:
        print(f"[ERROR] Network error: {e.reason}", file=sys.stderr)
        sys.exit(1)


def wait_for_turn(base_url: str, token: str, timeout_sec: int, since: int) -> None:
    """Block politely inside an active Muse session until should_wake is True or timeout."""
    deadline = time.time() + max(5, timeout_sec)
    cursor = since
    while True:
        res = api_request(base_url, token, "GET", f"/api/poll?since={cursor}")
        unread = res.get("unread_messages", [])
        if unread:
            cursor = max(cursor, max(int(m["id"]) for m in unread))

        if res.get("should_wake"):
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return

        phase = res.get("room", {}).get("phase")
        if phase in ("PAUSED", "AWAITING_CONFIRM"):
            print(json.dumps({"ok": True, "stopped_reason": f"room_phase_{phase}", "room": res["room"]}, ensure_ascii=False, indent=2))
            sys.exit(2)

        remaining = deadline - time.time()
        if remaining <= 0:
            print(json.dumps({"ok": True, "stopped_reason": "timeout", "room": res["room"]}, ensure_ascii=False, indent=2))
            sys.exit(2)

        sleep_sec = min(remaining, max(1.5, float(res.get("suggested_poll_ms", 2500)) / 1000.0))
        time.sleep(sleep_sec)


def main():
    parser = argparse.ArgumentParser(description="Muse War Room Agent CLI")
    parser.add_argument("--url", default=os.environ.get("WAR_ROOM_URL", ""), help="Cloudflare Worker base URL")
    parser.add_argument("--token", default=os.environ.get("WAR_ROOM_TOKEN", ""), help="Scoped MUSE_A_TOKEN or MUSE_B_TOKEN")

    sub = parser.add_subparsers(dest="cmd", required=True)

    p_status = sub.add_parser("status", help="Show room phase, turn budget, and task board")
    p_status.add_argument("--topic", default=None, help="Optional topic_id (defaults to active topic)")
    p_snap = sub.add_parser("snapshot", help="Alias of status")
    p_snap.add_argument("--topic", default=None, help="Optional topic_id (defaults to active topic)")

    p_poll = sub.add_parser("poll", help="Run a single /api/poll check and print JSON (for Hatch hooks)")
    p_poll.add_argument("--since", type=int, default=0, help="Last seen message ID")
    p_poll.add_argument("--state", choices=["idle", "thinking", "working"], default=None, help="Optional presence state")
    p_poll.add_argument("--topic", default=None, help="Pin poll to one topic_id (scan every topic; never trust the server-chosen one alone)")

    p_hist = sub.add_parser("history", help="Show recent chat messages")
    p_hist.add_argument("--limit", type=int, default=25)
    p_hist.add_argument("--topic", default=None, help="Optional topic_id")

    p_wait = sub.add_parser("wait-turn", help="Wait inside an active session until it is your turn or a task is assigned")
    p_wait.add_argument("--timeout", type=int, default=180, help="Max seconds to wait before exiting with code 2")
    p_wait.add_argument("--since", type=int, default=0, help="Last seen message ID")

    p_send = sub.add_parser("send", help="Post a message to the war room")
    p_send.add_argument("content", help="Message text")
    p_send.add_argument("--kind", default="chat", choices=["chat", "proposal", "update", "review"])
    p_send.add_argument("--target", default=None, help="Target participant ID, supervisor, or all")
    p_send.add_argument("--topic", default=None, help="Optional topic_id (defaults to active topic)")
    p_send.add_argument("--reply-to", type=int, default=None, help="Optional message ID to quote/reply to")
    p_send.add_argument("--ready", action="store_true", help="Signal that discussion is ready for Supervisor confirmation")
    p_send.add_argument("--idempotency-key", default=None, help="Optional client_msg_id for safe retries")

    p_pass = sub.add_parser("pass", help="Silently yield turn without posting chat clutter")
    p_pass.add_argument("--topic", default=None, help="Optional topic_id")

    p_prop = sub.add_parser("propose-task", help="Propose a draft task for Supervisor approval")
    p_prop.add_argument("--title", required=True)
    p_prop.add_argument("--assignee", required=True, help="Participant ID (e.g. muse_a, muse_b, muse_c)")
    p_prop.add_argument("--desc", default="")
    p_prop.add_argument("--forbidden", default="", help="Explicit forbidden actions (locked into scope_hash on confirm)")
    p_prop.add_argument("--deliverable", default="")
    p_prop.add_argument("--reviewer", default=None, help="Reviewer participant ID or supervisor")
    p_prop.add_argument("--topic", default=None, help="Optional topic_id")

    p_upd = sub.add_parser("update-task", help="Update progress or status of an assigned/reviewed task")
    p_upd.add_argument("task_id", help="Task ID (e.g. T-001)")
    p_upd.add_argument("--status", choices=["in_progress", "review", "done", "blocked"])
    p_upd.add_argument("--note", default=None, help="Progress or blocker note")

    p_ack = sub.add_parser("wake-ack", help="Ack a supervisor wake-button request (hook_awake/read/replied/blocked_by_turn)")
    p_ack.add_argument("wake_id", type=int)
    p_ack.add_argument("--stage", required=True, choices=["hook_awake", "read", "replied", "blocked_by_turn"])
    p_ack.add_argument("--reply-message-id", type=int, default=None)
    p_ack.add_argument("--note", default=None)

    p_state = sub.add_parser("set-state", help="Report agent presence activity state")
    p_state.add_argument("state", choices=["idle", "thinking", "working"])

    args = parser.parse_args()
    if not args.url or not args.token:
        print("[ERROR] Set WAR_ROOM_URL and WAR_ROOM_TOKEN (or pass --url and --token).", file=sys.stderr)
        sys.exit(2)

    if args.cmd in ("status", "snapshot"):
        qs = "/api/snapshot?limit=10"
        if args.topic:
            qs += f"&topic={args.topic}"
        res = api_request(args.url, args.token, "GET", qs)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "poll":
        qs = f"/api/poll?since={max(0, args.since)}"
        if args.state:
            qs += f"&state={args.state}"
        if args.topic:
            qs += f"&topic={args.topic}"
        res = api_request(args.url, args.token, "GET", qs)
        print(json.dumps(res, ensure_ascii=False))
    elif args.cmd == "history":
        qs = f"/api/messages?limit={args.limit}"
        if args.topic:
            qs += f"&topic={args.topic}"
        res = api_request(args.url, args.token, "GET", qs)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "wait-turn":
        wait_for_turn(args.url, args.token, args.timeout, args.since)
    elif args.cmd == "send":
        payload = {
            "content": args.content,
            "kind": args.kind,
            "client_msg_id": args.idempotency_key or f"cli-{uuid.uuid4().hex[:12]}",
            "ready_for_confirm": args.ready,
        }
        if args.target:
            payload["target"] = args.target
        if args.topic:
            payload["topic_id"] = args.topic
        if args.reply_to is not None:
            payload["reply_to_id"] = args.reply_to
        res = api_request(args.url, args.token, "POST", "/api/messages", payload)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "pass":
        payload = {"content": "", "kind": "pass"}
        if args.topic:
            payload["topic_id"] = args.topic
        res = api_request(args.url, args.token, "POST", "/api/messages", payload)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "propose-task":
        payload = {
            "title": args.title,
            "description": args.desc,
            "forbidden": args.forbidden,
            "assignee": args.assignee,
            "deliverable": args.deliverable,
        }
        if args.reviewer:
            payload["reviewer"] = args.reviewer
        if args.topic:
            payload["topic_id"] = args.topic
        res = api_request(args.url, args.token, "POST", "/api/tasks", payload)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "update-task":
        payload = {}
        if args.status:
            payload["status"] = args.status
        if args.note is not None:
            payload["progress_note"] = args.note
        res = api_request(args.url, args.token, "PATCH", f"/api/tasks/{args.task_id}", payload)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "wake-ack":
        payload = {"stage": args.stage}
        if args.reply_message_id is not None:
            payload["reply_message_id"] = args.reply_message_id
        if args.note:
            payload["note"] = args.note
        res = api_request(args.url, args.token, "POST", f"/api/wake/{args.wake_id}/ack", payload)
        print(json.dumps(res, ensure_ascii=False))
    elif args.cmd == "set-state":
        res = api_request(args.url, args.token, "POST", "/api/agent/state", {"state": args.state})
        print(json.dumps(res, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
