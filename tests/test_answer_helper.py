#!/usr/bin/env python3
"""Tests for bin/pi-notify-answer (the approval button helper).

Runs the real shim against a local mock of pi-web's API and checks the two
security-critical paths:

  * no session pinned -> the helper refuses (exit 4) and sends no answer, even
    when another session holds a dialog with the same title
  * session pinned -> the helper still answers, by pinned dialog id or by an
    in-session title match

Usage: python3 tests/test_answer_helper.py
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHIM = os.path.join(ROOT, "bin", "pi-notify-answer")

failures = []


def check(name, cond, info=""):
    if cond:
        print(f"PASS {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}: {info}")


class MockPiWeb:
    """Minimal pi-web API: statuses, session-board, session locate, answer."""

    def __init__(self, statuses):
        self.statuses = statuses
        self.answers = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _json(self, code, payload):
                body = json.dumps(payload).encode()
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                path = urllib.parse.urlparse(self.path).path
                if path == "/api/sessions/statuses":
                    return self._json(200, outer.statuses)
                if path == "/api/session-board":
                    return self._json(200, {"listings": []})
                if path.endswith("/locate"):
                    return self._json(200, {"id": "sess-1", "cwd": "/w/a"})
                return self._json(404, {"error": "no route"})

            def do_POST(self):
                size = int(self.headers.get("content-length", 0))
                payload = json.loads(self.rfile.read(size) or b"{}")
                outer.answers.append((self.path, payload))
                return self._json(200, {"result": "closed"})

        self.httpd = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def dialog(dialog_id="dlg-1", title="run it", sid="sess-1", cwd="/w/a"):
    return {"sessionId": sid, "cwd": cwd, "pendingDialogs": [
        {"dialogId": dialog_id, "kind": "confirm", "title": title}]}


def run_helper(mock, *, act="approve", hint="", dialog_id="", session=""):
    state_dir = tempfile.mkdtemp(prefix="pi-notify-answer-test-")
    env = dict(os.environ)
    env.update({
        "PI_NOTIFY_PYTHON": sys.executable,
        "PI_NOTIFY_STATE_DIR": state_dir,
        # Do not read a developer's real config.env / visual settings.
        "PI_NOTIFY_CONF": os.path.join(state_dir, "no-such-config.env"),
        "PI_NOTIFY_WEB_URL": mock.base,
    })
    proc = subprocess.run(
        ["bash", SHIM, act, hint, dialog_id, session],
        capture_output=True, text=True, timeout=30, env=env)
    log_path = os.path.join(state_dir, "answer.log")
    log = open(log_path, encoding="utf-8", errors="replace").read() if os.path.exists(log_path) else ""
    return proc, log


# --- unpinned: fail-closed, nothing is answered -----------------------------
mock = MockPiWeb({"statuses": [dialog(dialog_id="dlg-other", title="run it", sid="sess-other")]})
proc, log = run_helper(mock, hint="run it")
mock.close()
check("unpinned: exits with code 4", proc.returncode == 4, f"rc={proc.returncode} out={proc.stdout!r} err={proc.stderr!r}")
check("unpinned: no answer POST is sent to another session's same-title dialog",
      mock.answers == [], f"answers={mock.answers!r}")
check("unpinned: reason is logged",
      "refusing to answer" in proc.stdout and "fail-closed" in proc.stdout and "refusing to answer" in log,
      f"out={proc.stdout!r} log={log!r}")

# --- pinned: existing answer path keeps working -----------------------------
mock = MockPiWeb({"statuses": [dialog(dialog_id="dlg-1", title="run it", sid="sess-1")]})
proc, _ = run_helper(mock, dialog_id="dlg-1", session="sess-1")
mock.close()
check("pinned by dialog id: answers with that dialog",
      proc.returncode == 0 and len(mock.answers) == 1
      and mock.answers[0][0].endswith("/api/sessions/sess-1/dialogs/answer")
      and mock.answers[0][1].get("dialogId") == "dlg-1"
      and mock.answers[0][1].get("value") is True
      and mock.answers[0][1].get("cwd") == "/w/a",
      f"rc={proc.returncode} answers={mock.answers!r} out={proc.stdout!r}")

mock = MockPiWeb({"statuses": [dialog(dialog_id="dlg-1", title="run it", sid="sess-1")]})
proc, _ = run_helper(mock, hint="run it", session="sess-1")
mock.close()
check("pinned without dialog id: in-session title match answers",
      proc.returncode == 0 and len(mock.answers) == 1
      and mock.answers[0][1].get("dialogId") == "dlg-1",
      f"rc={proc.returncode} answers={mock.answers!r} out={proc.stdout!r}")

mock = MockPiWeb({"statuses": [
    dialog(dialog_id="dlg-1", title="run it", sid="sess-1"),
    dialog(dialog_id="dlg-2", title="run it", sid="sess-2"),
]})
proc, _ = run_helper(mock, hint="run it", session="sess-1")
mock.close()
check("pinned: another session's same-title dialog is ignored",
      proc.returncode == 0 and len(mock.answers) == 1
      and mock.answers[0][1].get("dialogId") == "dlg-1",
      f"rc={proc.returncode} answers={mock.answers!r} out={proc.stdout!r}")

mock = MockPiWeb({"statuses": [dialog(dialog_id="dlg-1", title="run it", sid="sess-1")]})
proc, _ = run_helper(mock, act="deny", dialog_id="dlg-1", session="sess-1")
mock.close()
check("pinned deny: sends value=false",
      proc.returncode == 0 and len(mock.answers) == 1
      and mock.answers[0][1].get("value") is False,
      f"rc={proc.returncode} answers={mock.answers!r} out={proc.stdout!r}")

mock = MockPiWeb({"statuses": [
    dialog(dialog_id="dlg-1", title="same", sid="sess-1"),
    dialog(dialog_id="dlg-2", title="same", sid="sess-1"),
]})
proc, _ = run_helper(mock, hint="same", session="sess-1")
mock.close()
check("pinned ambiguous: refuses without answering",
      proc.returncode == 3 and mock.answers == [],
      f"rc={proc.returncode} answers={mock.answers!r} out={proc.stdout!r}")

print("\nFAILURES:", failures if failures else "none")
sys.exit(1 if failures else 0)
