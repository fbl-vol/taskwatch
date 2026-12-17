import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readTodos } from "../src/todos.ts";
import { restore, STATE_ENTRY } from "../src/watch.ts";

function snapshot(id: string, tasks: { id: number; subject: string; status: string; blockedBy?: number[]; metadata?: { taskwatchWait: string } }[], options: { isError?: boolean; action?: string } = {}): SessionEntry {
  return { type: "message", id, parentId: null, timestamp: "", message: {
    role: "toolResult", toolName: "todo", toolCallId: id, timestamp: 0, content: [],
    details: { tasks, nextId: 5, action: options.action ?? "update" }, isError: options.isError ?? false,
  } };
}

const todo = (id: number, status: string) => ({ id, status, subject: `Step ${id}` });

test("runnable work wins over explicit waits and unfinished dependencies", () => {
  const branch = [snapshot("current", [
    { ...todo(1, "in_progress"), metadata: { taskwatchWait: "input" } },
    { ...todo(2, "pending"), blockedBy: [1] },
    { ...todo(3, "pending"), blockedBy: [4] },
    todo(4, "completed"), todo(5, "deleted"),
  ]), snapshot("error", [], { isError: true })];
  const list = readTodos(branch);
  assert.equal(list.next?.id, 3);
  assert.equal(list.input?.id, 1);
  assert.equal(list.snapshotId, "current");
  assert.equal(list.started, true);
});

test("a previous completed list does not finish a newly enabled watch", () => {
  const branch = [snapshot("old", [todo(1, "completed")])];
  assert.equal(readTodos(branch, "old").started, false);
  const finished = [...branch, snapshot("open", [todo(2, "pending")]), snapshot("done", [todo(2, "completed")])];
  assert.equal(readTodos(finished, "old").started, true);
  assert.equal(readTodos(finished, "old").remaining.length, 0);
});

test("clearing a list invalidates peer registration anchors even if an ID is reused", () => {
  const peer = { ...todo(1, "pending"), metadata: { taskwatchWait: "peer" } };
  const list = readTodos([snapshot("old", [peer]), snapshot("clear", [], { action: "clear" }), snapshot("new", [peer])]);
  assert.deepEqual([...list.currentSnapshots], ["new"]);
  assert.equal(list.peers[0].id, 1);
});

test("restores controls only in the same session and never reuses a transcript watch", () => {
  const entry = (id: string, sessionId: string, version?: number): SessionEntry => ({
    type: "custom", customType: STATE_ENTRY, id, parentId: null, timestamp: "",
    data: { sessionId, version, watch: { mode: "paused", after: "before" } },
  });
  const entries = [entry("legacy", "old"), entry("current", "owner", 2)];
  assert.deepEqual(restore(entries, "owner"), { mode: "paused", after: "before" });
  assert.deepEqual(restore(entries, "old"), { mode: "off" });
  assert.deepEqual(restore(entries, "fork"), { mode: "off" });
});
