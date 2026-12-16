#!/usr/bin/env python3
"""Synchronous Claude PermissionRequest bridge for remote Dash approvals."""
import hashlib
import json
import os
import re
import secrets
import signal
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

# Tools whose approval needs a changed input (an answer or a plan choice); they stay in the terminal.
TERMINAL_ONLY_TOOLS = {"AskUserQuestion", "ExitPlanMode"}
MAX_INPUT_BYTES = 64 * 1024
SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
TOOL_RE = re.compile(r"^[A-Za-z0-9_.:@/-]{1,256}$")
MODE_RE = re.compile(r"^[A-Za-z]{1,32}$")
DENY_MESSAGE = "The owner denied this tool call remotely from Dash."


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


class Stopped(Exception):
    """Claude Code stopped the hook (the terminal answered) or the deadline passed."""


def stop(_signal, _frame):
    raise Stopped()


def read_payload():
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        return None
    if not isinstance(payload, dict) or payload.get("hook_event_name") != "PermissionRequest":
        return None
    session = payload.get("session_id")
    tool_name = payload.get("tool_name")
    tool_input = payload.get("tool_input")
    if not isinstance(session, str) or not SESSION_RE.match(session):
        return None
    if not isinstance(tool_name, str) or not TOOL_RE.match(tool_name) or tool_name in TERMINAL_ONLY_TOOLS:
        return None
    if not isinstance(tool_input, dict):
        return None
    # The exact text the owner approves: the hub shows it and both sides hash it.
    canonical = json.dumps(tool_input, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    encoded = canonical.encode("utf-8")
    if len(encoded) > MAX_INPUT_BYTES:
        return None
    cwd = payload.get("cwd")
    mode = payload.get("permission_mode")
    return {
        "session": session,
        "tool_name": tool_name,
        "tool_input": canonical,
        "input_hash": hashlib.sha256(encoded).hexdigest(),
        "cwd": cwd if isinstance(cwd, str) and len(cwd) <= 4096 else None,
        "permission_mode": mode if isinstance(mode, str) and MODE_RE.match(mode) else None,
    }


def request_json(opener, url, method, headers, body, timeout):
    encoded = None if body is None else json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    request = Request(url, data=encoded, headers=headers, method=method)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read()
    except HTTPError as error:
        return error.code, error.read()


def cancel(opener, base, headers, session, approval_id):
    url = base.rstrip("/") + "/approval/cancel?" + urlencode({"session": session, "approval": approval_id})
    try:
        request_json(opener, url, "DELETE", headers, None, 2)
    except (OSError, URLError, TimeoutError, ValueError, Stopped):
        pass


def decision_output(decision):
    body = {"behavior": decision}
    if decision == "deny":
        body["message"] = DENY_MESSAGE
    return json.dumps({
        "hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": body},
    }, separators=(",", ":"))


def run():
    # Only an interactive CLI session has a terminal prompt to fall back on.
    if os.environ.get("CLAUDE_CODE_ENTRYPOINT") != "cli":
        return
    if len(sys.argv) != 7 or sys.argv[1] != "--hub-url" or sys.argv[3] != "--host" or sys.argv[5] != "--timeout-ms":
        return
    base, host, raw_timeout = sys.argv[2], sys.argv[4], sys.argv[6]
    if not base.startswith(("http://", "https://")) or not host or not raw_timeout.isdigit():
        return
    timeout_ms = int(raw_timeout)
    if not 10000 <= timeout_ms <= 3600000:
        return
    payload = read_payload()
    if payload is None:
        return
    session = payload["session"]
    approval_id = secrets.token_urlsafe(32)
    deadline = time.monotonic() + timeout_ms / 1000
    headers = {"Content-Type": "application/json", "X-Dash-Host": host, "X-Dash-Entrypoint": "cli"}
    opener = build_opener(NoRedirect)
    registration_attempted = False
    previous = {number: signal.signal(number, stop) for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGALRM)}
    signal.setitimer(signal.ITIMER_REAL, max(0.001, deadline - time.monotonic()))
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        registration_attempted = True
        status, _ = request_json(opener, base.rstrip("/") + "/approval/register", "POST", headers, {
            "sessionId": session,
            "invocationId": approval_id,
            "toolName": payload["tool_name"],
            "toolInput": payload["tool_input"],
            "inputHash": payload["input_hash"],
            "cwd": payload["cwd"],
            "permissionMode": payload["permission_mode"],
            "timeoutMs": timeout_ms,
        }, min(5, remaining))
        if status != 201:
            return
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            wait_seconds = max(1, min(25, int(remaining)))
            url = base.rstrip("/") + "/approval/wait?" + urlencode({
                "session": session, "approval": approval_id, "wait": wait_seconds,
            })
            status, body = request_json(opener, url, "GET", headers, None, min(wait_seconds + 5, remaining + 0.5))
            if status == 204:
                continue
            if status != 200:
                return
            try:
                result = json.loads(body.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                return
            if not isinstance(result, dict):
                return
            decision = result.get("decision")
            # The decision must be for exactly the input this prompt shows, and still in time.
            if decision not in ("allow", "deny") or result.get("inputHash") != payload["input_hash"] or time.monotonic() >= deadline:
                return
            signal.setitimer(signal.ITIMER_REAL, 0)
            for number in previous:
                signal.signal(number, signal.SIG_IGN)
            registration_attempted = False
            sys.stdout.write(decision_output(decision) + "\n")
            sys.stdout.flush()
            return
    except (OSError, URLError, TimeoutError, ValueError, Stopped):
        return
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        try:
            if registration_attempted:
                # A second signal must not cut the cancellation short; it has its own 2 s bound.
                for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
                    signal.signal(number, signal.SIG_IGN)
                signal.signal(signal.SIGALRM, stop)
                signal.setitimer(signal.ITIMER_REAL, 2)
                cancel(opener, base, headers, session, approval_id)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            for number, handler in previous.items():
                signal.signal(number, handler)


if __name__ == "__main__":
    try:
        run()
    except BaseException:
        # A bridge failure must print no decision, so the terminal prompt stays the way to answer.
        pass
