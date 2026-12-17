"""Exercise the actual Pi TUI and rpiv-todo with a scripted loopback model."""

import json
import os
import threading
import time
import unittest
from pathlib import Path

import pexpect

from pi_fixture import PiFixture, until

ROOT = Path(__file__).resolve().parents[1]
TODO_PACKAGE = Path(os.environ.get("TASKWATCH_TODO_PACKAGE", Path.home() / ".pi/agent/npm/node_modules/@juicesharp/rpiv-todo"))
STATE = "pi-taskwatch.state"
NUDGE = "pi-taskwatch.continue"


def watches(fixture, session=None):
    return [entry["data"]["watch"] for entry in fixture.entries(session) if entry.get("customType") == STATE]


def nudges(fixture):
    return [entry for entry in fixture.entries() if entry.get("customType") == NUDGE]


def attach(fixture, *, extension=True):
    assert (TODO_PACKAGE / "package.json").is_file(), "Set TASKWATCH_TODO_PACKAGE to an installed rpiv-todo package"
    (fixture.profile / "extensions" / "todo-provider").symlink_to(TODO_PACKAGE, target_is_directory=True)
    if extension:
        (fixture.profile / "extensions" / "taskwatch").symlink_to(ROOT / "src", target_is_directory=True)


def menu(child, option):
    child.send("/taskwatch\r")
    child.expect_exact(option)


def create(subject, **fields):
    return "todo", {"action": "create", "subject": subject, **fields}


def update(id, **fields):
    return "todo", {"action": "update", "id": id, **fields}


def active_calls(request):
    return {tool["function"]["name"] for tool in request.get("tools", [])}


def snapshots(fixture):
    return [entry["message"]["details"] for entry in fixture.entries()
            if entry.get("message", {}).get("toolName") == "todo" and not entry["message"].get("isError")]


class TaskwatchNativeTests(unittest.TestCase):
    def test_long_turn_continues_one_visible_research_todo_without_assessment(self):
        def respond(request):
            match len(fixture.requests):
                case 1:
                    assert "Taskwatch follows the session's todo list" in str(request["messages"][0]["content"])
                    return create("Keep three family research readers working")
                case 2:
                    return update(1, status="in_progress")
                case 3:
                    return "Partial work. " + "Evidence to file. " * 2200
                case 4:
                    assert "the todo list has runnable work" in str(request["messages"][-1])
                    return update(1, status="completed")
                case _:
                    return "Research task finished"

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Keep three family research readers working.", extension_tools=True)
            child.expect_exact("Working through todos: Keep three family research readers working")
            child.expect_exact("Research task finished")
            until(lambda: watches(fixture)[-1]["mode"] == "done", "the list finished")
            self.assertEqual(len(fixture.requests), 5)
            self.assertEqual(len(nudges(fixture)), 1)
            self.assertEqual(snapshots(fixture)[-1]["tasks"][0]["status"], "completed")
            self.assertTrue(all("todo" in active_calls(req) for req in fixture.requests))

    def test_ten_steps_continue_without_more_user_input(self):
        def respond(request):
            turn = len(fixture.requests)
            if turn <= 10:
                return create(f"Step {turn}")
            if turn % 2 == 0:
                return update((turn - 10) // 2, status="completed")
            return "All ten steps recorded." if turn == 31 else "Settling after this step."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Work through ten steps.", extension_tools=True)
            child.expect_exact("All ten steps recorded.", timeout=20)
            until(lambda: (states := watches(fixture)) and states[-1]["mode"] == "done", "all ten steps finished", timeout=20)
            self.assertEqual([todo["status"] for todo in snapshots(fixture)[-1]["tasks"]], ["completed"] * 10)
            self.assertEqual(len(nudges(fixture)), 10)
            self.assertEqual(len([e for e in fixture.entries() if e.get("message", {}).get("role") == "user"]), 1)

    def test_user_wait_allows_independent_work_then_resumes_from_normal_reply(self):
        def respond(request):
            match len(fixture.requests):
                case 1:
                    return create("Decide which findings to fix", metadata={"taskwatchWait": "input"})
                case 2:
                    return create("Record the checks")
                case 3:
                    return "Which findings should I fix?"
                case 4:
                    return update(2, status="completed")
                case 5:
                    return "Checks recorded."
                case 6:
                    assert "Fix neither" in str(request["messages"][-1])
                    return update(1, status="completed", metadata={"taskwatchWait": None})
                case _:
                    return "Decision recorded."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Do the checks and ask me about the findings.", extension_tools=True)
            child.expect_exact("Waiting for input: Decide which findings to fix")
            self.assertEqual(len(fixture.requests), 5)
            self.assertEqual(len(nudges(fixture)), 1)
            child.send("Fix neither.\r")
            until(lambda: watches(fixture)[-1]["mode"] == "done", "normal reply finished the waiting item")
            self.assertEqual(len(fixture.requests), 7)

    def test_menu_enables_watch_on_existing_todo_and_quiet_after_completion(self):
        def respond(request):
            if len(fixture.requests) == 1:
                return create("Finish the existing todo")
            if len(fixture.requests) == 3:
                return update(1, status="completed")
            return "Worker settled."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--", "Create a todo before opting in.", extension_tools=True, columns=52)
            child.expect_exact("Worker settled.")
            menu(child, "Watch todos")
            self.assertEqual(len(fixture.requests), 2)
            child.send("\r")
            until(lambda: (states := watches(fixture)) and states[-1]["mode"] == "done", "existing list continued")
            menu(child, "Watch todos")
            child.send("\r")
            child.expect_exact("Ready — no todos yet")
            self.assertEqual(len(fixture.requests), 4)

    def test_pause_resume_compaction_reload_and_fork(self):
        def respond(request):
            if "todo" not in active_calls(request):
                return "Summary: waiting item was released and is now runnable."
            messages = request["messages"]
            message = str(messages[-1])
            if "Set up a wait" in message:
                return create("Waiting item", metadata={"taskwatchWait": "input"})
            if "Release the todo" in message:
                return update(1, status="in_progress", metadata={"taskwatchWait": None})
            if "the todo list has runnable work" in message:
                return update(1, status="completed")
            if messages[-1]["role"] == "tool" and any("Release the todo" in str(m) for m in messages if m["role"] == "user"):
                return "The todo was released."
            return "Worker settled."

        with PiFixture(respond) as fixture:
            attach(fixture)
            (fixture.profile / "settings.json").write_text(json.dumps({"compaction": {"enabled": False, "keepRecentTokens": 1}}))
            child = fixture.launch("--taskwatch", "--", "Set up a wait.", extension_tools=True)
            child.expect_exact("Waiting for input: Waiting item")
            menu(child, "Pause watching")
            child.send("\r")
            child.expect_exact("Taskwatch · Paused")
            child.send("Release the todo.\r")
            child.expect_exact("The todo was released.")
            self.assertEqual(nudges(fixture), [])
            child.send("/compact\r")
            child.expect_exact("Compacted")
            child.send("/reload\r")
            child.expect_exact("Reloaded")
            menu(child, "Resume watching")
            child.send("\r")
            until(lambda: watches(fixture)[-1]["mode"] == "done", "resume used the compacted todo snapshot")
            self.assertEqual(len(nudges(fixture)), 1)
            source = next((fixture.profile / "sessions").rglob("*.jsonl"))
            child.send("/quit\r")
            child.expect(pexpect.EOF)
            forked = fixture.launch("--fork", str(source), "--taskwatch", "--", "Forked work.", extension_tools=True)
            forked.expect_exact("Worker settled.")
            menu(forked, "Watch todos")

    def test_draft_defers_continuation_and_escape_does_not_restart_the_agent(self):
        entered, release = threading.Event(), threading.Event()

        def respond(request):
            if len(fixture.requests) == 1:
                return create("Finish the interrupted todo")
            entered.set()
            release.wait(5)
            return "Stopped at the boundary."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Run this todo.", extension_tools=True)
            self.assertTrue(entered.wait(5))
            child.send("unsent draft")
            child.expect_exact("unsent draft")
            release.set()
            child.expect_exact("Waiting for editor or menu")
            child.send("\x1b")
            child.expect_exact("Taskwatch · Interrupted")
            child.sendcontrol("u")
            child.send("/reload\r")
            child.expect_exact("Reloaded")
            menu(child, "Resume watching")
            child.send("\x1b")
            time.sleep(0.25)
            self.assertEqual(len(fixture.requests), 2)
            self.assertEqual(nudges(fixture), [])

    def test_aborting_the_final_reply_does_not_watch_the_next_assignment(self):
        entered, release = threading.Event(), threading.Event()

        def respond(request):
            match len(fixture.requests):
                case 1:
                    return create("Original assignment")
                case 2:
                    return update(1, status="completed")
                case 3:
                    entered.set()
                    release.wait(5)
                    return "Final report."
                case 4:
                    return create("Unrelated assignment")
                case 5:
                    return "New todo recorded."
                case _:
                    return update(2, metadata={"taskwatchWait": "input"}) if len(fixture.requests) == 6 else "Unexpected restart."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "First assignment.", extension_tools=True)
            self.assertTrue(entered.wait(5))
            self.assertEqual(snapshots(fixture)[-1]["tasks"][0]["status"], "completed")
            child.send("\x1b")
            child.expect_exact("Operation aborted")
            release.set()
            until(lambda: watches(fixture)[-1]["mode"] == "done", "the completed list stopped on abort")
            child.send("Add a new todo.\r")
            child.expect_exact("New todo recorded.")
            menu(child, "Watch todos")
            self.assertEqual(nudges(fixture), [])

    def test_stop_leaves_todos_intact_without_continuing(self):
        def respond(request):
            match len(fixture.requests):
                case 1:
                    return create("Next action", metadata={"taskwatchWait": "input"})
                case 3:
                    return update(1, metadata={"taskwatchWait": None})
                case 4:
                    return "Todo is now runnable."
                case _:
                    return "Waiting for your input."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Set up a todo that waits.", extension_tools=True)
            child.expect_exact("Waiting for input: Next action")
            menu(child, "Stop watching")
            child.send("\x1b[B\r")
            until(lambda: watches(fixture)[-1]["mode"] == "off", "watch stopped")
            child.send("Make the todo runnable.\r")
            child.expect_exact("Todo is now runnable.")
            menu(child, "Watch todos")
            self.assertEqual(len(fixture.requests), 4)
            self.assertEqual(nudges(fixture), [])
            self.assertEqual(snapshots(fixture)[-1]["tasks"][0]["status"], "pending")

    def test_codemode_todos_continue_once_and_stop_on_nested_completion(self):
        def respond(request):
            match len(fixture.requests):
                case 1:
                    return "codemode", {"code": 'text(await tools.todo({action:"create",subject:"Nested job"}))'}
                case 2:
                    return "First part recorded."
                case 3:
                    return "todo", {"action": "list"}  # A direct snapshot now shows the pending task.
                case 4:
                    return "codemode", {"code": 'text(await tools.todo({action:"update",id:1,status:"completed"}))'}
                case 5:
                    return "Finished nested job."
                case _:
                    return "todo", {"action": "list"} if len(fixture.requests) == 6 else "Unexpected continuation."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Start a nested job.", tools="todo,codemode")
            child.expect_exact("Working through todos: Nested job")
            child.expect_exact("Finished nested job.")
            until(lambda: watches(fixture)[-1]["mode"] == "done", "the nested update finished the watch")
            self.assertIn("Updated #1", str(fixture.requests[4]["messages"][-1]))
            self.assertEqual(len(fixture.requests), 5)
            self.assertEqual(len(nudges(fixture)), 1)

    def test_one_script_can_finish_a_previously_empty_list(self):
        def respond(request):
            if len(fixture.requests) == 1:
                return "codemode", {"code": '''
                    await tools.todo({action:"create",subject:"One script"});
                    text(await tools.todo({action:"update",id:1,status:"completed"}));
                '''}
            return "Script finished."

        with PiFixture(respond) as fixture:
            attach(fixture)
            child = fixture.launch("--taskwatch", "--", "Run one script.", tools="todo,codemode")
            child.expect_exact("Script finished.")
            until(lambda: watches(fixture)[-1]["mode"] == "done", "the script finished its own list")
            self.assertEqual(len(fixture.requests), 2)

    def test_unrelated_todo_tool_is_not_an_empty_rpiv_list(self):
        with PiFixture(lambda _: "Worker settled.") as fixture:
            (fixture.profile / "extensions" / "other-todo.ts").write_text('''
import { Type } from "typebox";
export default pi => pi.registerTool({
  name: "todo", label: "Todo", description: "Manage todos by text",
  parameters: Type.Object({action: Type.String(), text: Type.Optional(Type.String())}),
  async execute() { return {content: [], details: {todos: [], nextId: 1}}; },
});
''')
            child = fixture.launch("-e", str(ROOT), "--taskwatch", "--", "Start.", extension_tools=True)
            child.expect_exact("Incompatible todo tool")
            child.expect_exact("@juicesharp/rpiv-todo")
            child.expect_exact("Worker settled.")
            self.assertIn("todo", active_calls(fixture.requests[0]))
            self.assertNotIn("Taskwatch follows", str(fixture.requests[0]["messages"]))
            self.assertEqual(nudges(fixture), [])

    def test_absent_todo_provider_is_not_completion(self):
        with PiFixture(lambda _: "Worker settled.") as fixture:
            child = fixture.launch("-e", str(ROOT), "--taskwatch", "--", "Start.", extension_tools=True)
            child.expect_exact("Todo tool unavailable")
            child.expect_exact("@juicesharp/rpiv-todo")
            child.expect_exact("Worker settled.")
            self.assertEqual(watches(fixture)[-1]["mode"], "watching")
            self.assertEqual(nudges(fixture), [])
