"""Pi and Herdr integration, with real terminal lifecycles and a scripted local model."""

import json
import os
import shutil
import subprocess
import threading
import time
import unittest
from pathlib import Path

from pi_fixture import PiFixture, until
from test_pi import ROOT, attach, create, menu, update, watches

HERDR = shutil.which(os.environ.get("HERDR_BIN", "herdr"))
HOOK = Path(os.environ.get("HERDR_PI_HOOK", Path.home() / ".pi/agent/extensions/herdr-agent-state.ts"))
WAKE = "pi-taskwatch.peer-settled"
CAPTURE_TOOL = "taskwatch_get_reader_runs"
WAIT_TOOL = "taskwatch_wait_for_peers"
COORDINATOR = "taskwatch-coordinator"


class HerdrFixture:
    def __init__(self, fixture):
        self.root = fixture.root
        self.cwd = fixture.cwd
        self.env = {key: os.environ[key] for key in ("PATH", "LANG") if key in os.environ}
        self.env.update(HOME=str(self.root), TERM="xterm", SHELL="/bin/bash", PI_OFFLINE="1")
        for name in ("CONFIG", "DATA", "STATE"):
            self.env[f"XDG_{name}_HOME"] = str(self.root / name.lower())
        pi = shutil.which(os.environ.get("PI_BIN", "pi"))
        self.env["PATH"] = str(Path(pi).parent) + os.pathsep + self.env["PATH"]
        self.socket = self.root / "config/herdr/herdr.sock"
        self.env["HERDR_SOCKET_PATH"] = str(self.socket)
        self.profile = self.root / "readers"
        (self.profile / "extensions").mkdir(parents=True)
        shutil.copyfile(fixture.profile / "models.json", self.profile / "models.json")
        shutil.copyfile(HOOK, self.profile / "extensions/herdr-agent-state.ts")

    def __enter__(self):
        self.server = subprocess.Popen([HERDR, "server"], cwd=self.root, env=self.env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            until(self.socket.exists, "isolated Herdr socket", timeout=4)
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        self.server.terminate()
        try:
            self.server.wait(4)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait()

    def call(self, *args):
        assert self.socket.is_socket(), "Refusing to call Herdr without the isolated socket"
        proc = subprocess.run([HERDR, *args], env=self.env, cwd=self.root, text=True, capture_output=True, timeout=12)
        if proc.returncode:
            raise AssertionError(f"Herdr {args[:2]} failed: {proc.stdout} {proc.stderr}")
        return json.loads(proc.stdout)["result"]

    def pane(self, name):
        root = self.call("workspace", "create", "--cwd", str(self.cwd), "--label", name)["root_pane"]
        return root["pane_id"]

    def start_reader(self, name):
        pane = self.pane(name)
        self.call("agent", "start", name, "--kind", "pi", "--pane", pane, "--timeout", "8000", "--",
                  "--agent-dir", str(self.profile), "--model", "fixture/scripted", "--offline", "--no-tools",
                  "--no-context-files", "--no-approve", "--no-mcp", "--tui-mode", "regular")
        agent = self.call("agent", "prompt", pane, name, "--wait", "--until", "working", "--timeout", "4000")["agent"]
        assert agent["agent_status"] == "working", agent["agent_status"]
        return {"paneId": pane, "session": agent["agent_session"]["value"], "workingSeq": agent["state_change_seq"]}

    def status(self, reader):
        return self.call("agent", "get", reader["paneId"])["agent"]["agent_status"]

    def environment(self, pane):
        return {"HERDR_ENV": "1", "HERDR_PANE_ID": pane, "HERDR_SOCKET_PATH": str(self.socket)}


def wake_events(fixture):
    return [entry for entry in fixture.entries(COORDINATOR) if entry.get("customType") == WAKE]


def active_calls(request):
    return {tool["function"]["name"] for tool in request.get("tools", [])}


def lookup_result(message):
    if message["role"] != "tool":
        return None
    content = message["content"]
    if isinstance(content, list):
        content = "".join(block["text"] for block in content if block["type"] == "text")
    if content.startswith('[{"paneId":'):
        return json.loads(content)
    return None


@unittest.skipUnless(HERDR and HOOK.is_file(), "requires Herdr and its installed Pi lifecycle hook")
class HerdrWaitTests(unittest.TestCase):
    def test_exact_run_wakes_coordinator_without_callbacks_and_resume_catches_up(self):
        release = {name: threading.Event() for name in ("reader-a", "reader-b", "reader-c", "unrelated")}
        readers = []
        owner_requests = []

        def respond(request):
            message = request["messages"][-1]
            last = str(message["content"])
            for name, flag in release.items():
                if last == str([{"type": "text", "text": name}]):
                    flag.wait(45)
                    return f"Result from {name}; no callback"
            owner_requests.append(request)
            if len(owner_requests) == 1:
                return create("Keep three family research readers working", metadata={"taskwatchWait": "peer"})
            if "Taskwatch observed" in last and readers[1]["paneId"] in last:
                return update(1, status="completed")
            if len(owner_requests) == 7:
                return "Collected all three results."
            if (runs := lookup_result(message)) is not None:
                return WAIT_TOOL, {"readers": [run["ref"] for run in runs]}
            pending = readers[1:] if "Taskwatch observed" in last else readers
            assert CAPTURE_TOOL in active_calls(request)
            return CAPTURE_TOOL, {"paneIds": [reader["paneId"] for reader in pending]}

        with PiFixture(respond) as fixture, HerdrFixture(fixture) as herdr:
            (fixture.profile / "extensions" / "approval.ts").write_text('''
export default pi => pi.registerCommand("fixture-approval", {
  handler: async (_, ctx) => {
    await ctx.ui.confirm("Fixture approval", "This dialog must stay untouched");
  },
});
''')
            peers = [herdr.start_reader(name) for name in release]
            readers.extend(peers[:3])
            attach(fixture, extension=False)
            child = fixture.launch("-e", str(ROOT), "--taskwatch", "--session-id", COORDINATOR,
                                   extension_tools=True, skills=True, extra_env=herdr.environment(herdr.pane("coordinator")))
            child.expect_exact("Ready — no todos yet")
            child.send("/skill:taskwatch Collect all three reader results.\r")
            child.expect_exact("Waiting for 3 readers")
            instruction = str(owner_requests[0]["messages"][-1]["content"])
            self.assertIn("/skills/taskwatch/SKILL.md", instruction)
            self.assertIn("Before moving to the next finished reader", instruction)
            self.assertEqual(len(owner_requests), 3)  # Create the todo, look up readers, register the wait.

            release["unrelated"].set()
            until(lambda: herdr.status(peers[3]) in ("idle", "done"), "unrelated completion")
            time.sleep(0.25)
            self.assertEqual(len(owner_requests), 3)
            self.assertEqual(wake_events(fixture), [])

            # Pi's own selectors don't emit extension ui_prompt events. Escape
            # must dismiss the selector without cancelling the registered wake.
            child.send("/settings\r")
            child.expect_exact("Auto-compact")
            child.send("\x1b")
            menu(child, "Pause watching")
            child.send("\x1b")

            child.send("/fixture-approval\r")
            child.expect_exact("Fixture approval")
            release["reader-a"].set()
            child.expect_exact("Reader update pending")
            self.assertEqual(len(owner_requests), 3)
            self.assertEqual(wake_events(fixture), [])
            child.send("\x1b")
            child.expect_exact("Waiting for 2 readers")
            seen = wake_events(fixture)
            self.assertEqual(len(seen), 1)
            self.assertEqual(seen[0]["details"]["changes"], [{**readers[0], "status": "settled"}])
            self.assertIn("refill that pane before moving to the next", seen[0]["content"])
            self.assertEqual(herdr.status(readers[1]), "working")
            self.assertEqual(len(owner_requests), 5)

            menu(child, "Pause watching")
            child.send("\r")
            until(lambda: watches(fixture, COORDINATOR)[-1]["mode"] == "paused", "watch paused")
            release["reader-b"].set()
            release["reader-c"].set()
            until(lambda: all(herdr.status(reader) in ("idle", "done") for reader in readers[1:]), "both readers settled during pause")
            child.send("/reload\r")
            child.expect_exact("Reloaded")
            self.assertEqual(len(wake_events(fixture)), 1)
            self.assertEqual(len(owner_requests), 5)

            menu(child, "Resume watching")
            child.send("\r")
            until(lambda: watches(fixture, COORDINATOR)[-1]["mode"] == "done", "resumed and collected the remaining results")
            self.assertEqual([entry["details"]["changes"] for entry in wake_events(fixture)], [
                [{**readers[0], "status": "settled"}], [{**reader, "status": "settled"} for reader in readers[1:]],
            ])
            self.assertEqual(len(owner_requests), 7)
            self.assertEqual(len([e for e in fixture.entries(COORDINATOR) if e.get("message", {}).get("role") == "user"]), 1)

    def test_interrupted_wait_survives_reload_until_explicit_resume(self):
        release = threading.Event()

        def respond(request):
            message = request["messages"][-1]
            if message["content"] == [{"type": "text", "text": "reader"}]:
                release.wait(25)
                return "Reader result."
            if "Taskwatch observed" in str(message):
                return update(1, status="completed")
            if message["role"] == "user":
                return create("Collect result", metadata={"taskwatchWait": "peer"})
            if (runs := lookup_result(message)) is not None:
                return WAIT_TOOL, {"readers": [runs[0]["ref"]]}
            if "completed" in str(message):
                return "Collected."
            return CAPTURE_TOOL, {"paneIds": [reader["paneId"]]}

        with PiFixture(respond) as fixture, HerdrFixture(fixture) as herdr:
            attach(fixture)
            reader = herdr.start_reader("reader")
            child = fixture.launch("--taskwatch", "--session-id", COORDINATOR, "--", "Wait for the result.",
                                   extension_tools=True, extra_env=herdr.environment(herdr.pane("coordinator")))
            child.expect_exact("Waiting for 1 reader")
            child.send("\x1b")
            child.expect_exact("Taskwatch · Interrupted")
            release.set()
            until(lambda: herdr.status(reader) in ("idle", "done"), "reader settled during interruption")
            child.send("/reload\r")
            child.expect_exact("Reloaded")
            menu(child, "Resume watching")
            self.assertEqual(wake_events(fixture), [])
            child.send("\r")
            child.expect_exact("Collected.")
            self.assertEqual(len(wake_events(fixture)), 1)

    def test_fresh_reference_preserves_exact_run_and_capacity_only_wake(self):
        release = threading.Event()
        refs = []
        owner_requests = []

        def respond(request):
            message = request["messages"][-1]
            last = str(message["content"])
            if last == str([{"type": "text", "text": "capacity-reader"}]):
                release.wait(25)
                return "Result for the other coordinator."
            owner_requests.append(request)
            if len(owner_requests) == 1:
                return create("Wait for a reader slot", metadata={"taskwatchWait": "peer"})
            if "Taskwatch observed" in last:
                return update(1, status="completed")
            if message["role"] == "tool" and "completed" in last:
                return "Rechecked the shared capacity; left the other reader's result alone."
            if (runs := lookup_result(message)) is not None:
                refs.append(runs[0]["ref"])
                if len(refs) == 1:
                    return CAPTURE_TOOL, {"paneIds": [reader["paneId"]]}
                return WAIT_TOOL, {"readers": [], "capacity": [refs[0]]}
            if "Unknown reader reference" in last:
                release.set()
                until(lambda: herdr.status(reader) in ("idle", "done"), "reader settled before registration")
                return WAIT_TOOL, {"readers": [], "capacity": [refs[1]]}
            if CAPTURE_TOOL in active_calls(request):
                return CAPTURE_TOOL, {"paneIds": [reader["paneId"]]}
            return "Waiting for a shared reader slot."

        with PiFixture(respond) as fixture, HerdrFixture(fixture) as herdr:
            attach(fixture)
            reader = herdr.start_reader("capacity-reader")
            child = fixture.launch("--taskwatch", "--session-id", COORDINATOR, "--", "Wait for an available reader slot.",
                                   extension_tools=True, extra_env=herdr.environment(herdr.pane("coordinator")))
            child.expect_exact("Rechecked the shared capacity")
            # This launch has skills disabled. Guidance must arrive before the first tool call.
            system_prompt = " ".join(str(message["content"]) for message in owner_requests[0]["messages"]
                                     if message["role"] == "system")
            self.assertIn("short standalone Bash call", system_prompt)
            self.assertIn("a missing line is not evidence that a variable is unset", system_prompt)
            self.assertIn("[pool=<name> role=<name>]", system_prompt)
            self.assertIn("In that tab, match an exact `pool`", system_prompt)
            self.assertIn("Only an explicit handoff allows adopting another tab's pane", system_prompt)
            self.assertIn("When authorized to start new agents and there are not enough suitable panes", system_prompt)
            self.assertIn("choose a short, distinct pool for the workstream yourself", system_prompt)
            self.assertIn("Do not ask the user to provide tags or pre-create panes", system_prompt)
            self.assertIn("do not wait for the other readers to finish", system_prompt)
            self.assertIn("Before registering a wait, check your available panes", system_prompt)
            self.assertIn("capacity only when they affect a shared limit", system_prompt)
            until(lambda: (states := watches(fixture, COORDINATOR)) and states[-1]["mode"] == "done",
                  "coordinator caught the earlier completion")
            self.assertEqual(len(set(refs)), 2)
            tool_results = [entry["message"] for entry in fixture.entries(COORDINATOR)
                            if entry.get("message", {}).get("role") == "toolResult"]
            for result in tool_results:
                self.assertNotIn(reader["session"], str(result["content"]))
            results = [result for result in tool_results if result["toolName"] == WAIT_TOOL]
            self.assertEqual([result["isError"] for result in results], [True, False])
            self.assertIn("Unknown reader reference", results[0]["content"][0]["text"])
            [wake] = wake_events(fixture)
            self.assertEqual(wake["details"]["changes"], [{**reader, "capacityOnly": True, "status": "settled"}])
            self.assertIn("Shared capacity only", wake["content"])
            self.assertNotIn("Your readers:", wake["content"])
            self.assertIn("do not collect these reports", wake["content"])
