"""Disposable Pi 1.8 TUI and loopback model for native integration checks."""

import json
import os
import shutil
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pexpect


class PiFixture:
    def __init__(self, respond):
        self.temp = tempfile.TemporaryDirectory(prefix="taskwatch-test-")
        self.root = Path(self.temp.name)
        self.profile = self.root / "profile"
        self.cwd = self.root / "workspace"
        self.cwd.mkdir()
        (self.profile / "extensions").mkdir(parents=True)
        self.requests = []
        self.processes = []
        self.respond = respond
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.requests.append(request)
                reply = fixture.respond(request)
                if isinstance(reply, str):
                    delta = {"role": "assistant", "content": reply}
                    finish_reason = "stop"
                else:
                    name, arguments = reply
                    delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"tool-{len(fixture.requests)}",
                             "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}]}
                    finish_reason = "tool_calls"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                try:
                    response = {"id": "fixture", "object": "chat.completion.chunk", "created": 1,
                                "model": "scripted", "choices": [{"index": 0,
                                "delta": delta, "finish_reason": finish_reason}]}
                    self.wfile.write(f"data: {json.dumps(response)}\n\ndata: [DONE]\n\n".encode())
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The test may have cancelled this request.

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        model = {"providers": {"fixture": {
            "api": "openai-completions",
            "baseUrl": f"http://127.0.0.1:{self.server.server_port}/v1",
            "apiKey": "local-fixture-not-a-secret",
            "models": [{"id": "scripted", "name": "Scripted fixture", "contextWindow": 32768, "maxTokens": 4096}],
        }}}
        (self.profile / "models.json").write_text(json.dumps(model))
        settings = {"doubleEscapeAction": "none", "compaction": {"enabled": False}}
        (self.profile / "settings.json").write_text(json.dumps(settings))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        for child in self.processes:
            child.close(force=True)
        self.server.shutdown()
        self.server.server_close()
        self.temp.cleanup()

    def launch(self, *args, extra_env=None, columns=100, extension_tools=False, skills=False, tools=None):
        env = {key: os.environ[key] for key in ("PATH", "LANG") if key in os.environ}
        env.update(HOME=str(self.root), TERM="xterm-256color", PI_OFFLINE="1")
        env.update(extra_env or {})
        exe = shutil.which(os.environ.get("PI_BIN", "pi"))
        assert exe, "Pi executable not found"
        # The installed wrapper may use the real home to locate its executable.
        exe = os.path.realpath(exe)
        tool_args = ["--tools", tools] if tools else ["--no-builtin-tools" if extension_tools else "--no-tools"]
        child = pexpect.spawn(exe, ["--agent-dir", str(self.profile), "--model", "fixture/scripted",
                                   "--no-approve", "--no-mcp", *([] if skills else ["--no-skills"]),
                                   *tool_args, "--no-context-files", "--tui-mode", "regular", *args],
                              cwd=str(self.cwd), env=env, encoding="utf-8",
                              dimensions=(30, columns), timeout=12)
        self.processes.append(child)
        return child

    def entries(self, session_id=None):
        paths = list((self.profile / "sessions").rglob("*.jsonl"))
        if session_id:
            paths = [path for path in paths if path.name.endswith(f"_{session_id}.jsonl")]
        if not paths:
            return []
        [path] = paths
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def until(predicate, description, timeout=8):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        result = predicate()
        if result:
            return result
        time.sleep(0.02)
    raise AssertionError(f"Timed out: {description}")
