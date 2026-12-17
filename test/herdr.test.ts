import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { observeReaders, readerChanges, validateReaderRuns } from "../src/herdr.ts";
import { PEER_WAKE, readerAlreadyReported } from "../src/watch.ts";

const endpoint = { socket: "/tmp/herdr.sock", paneId: "owner" };
const reader = { paneId: "reader", session: "/session/reader.jsonl", workingSeq: 8 };
const working = { pane_id: reader.paneId, agent_status: "working" as const, state_change_seq: 8,
  agent_session: { value: reader.session } };

test("same-session completion is new evidence; unrelated and unchanged runs do not wake", () => {
  const unrelated = { ...working, pane_id: "other", agent_status: "idle" as const, completion_seq: 100 };
  assert.deepEqual(readerChanges([reader], [working, unrelated]), []);
  const completed = { ...working, agent_status: "idle" as const, completion_seq: 12, state_change_seq: 12 };
  validateReaderRuns(endpoint, [reader], [completed]); // Settled before the wait was registered.
  assert.deepEqual(readerChanges([reader], [completed]), [{ ...reader, status: "settled" }]);
});

test("a blocked, missing, or replaced reader is never treated as completion", () => {
  const crashed = { ...working, agent_status: "idle" as const, state_change_seq: 14 };
  const replaced = { ...crashed, completion_seq: 14, agent_session: { value: "/session/new.jsonl" } };
  const blocked = { ...working, agent_status: "blocked" as const, state_change_seq: 10 };
  assert.deepEqual(readerChanges([reader], [blocked]), [{ ...reader, status: "blocked" }]);
  assert.deepEqual(readerChanges([reader], []), [{ ...reader, status: "pane lost" }]);
  assert.deepEqual(readerChanges([reader], [crashed]), [{ ...reader, status: "run changed" }]);
  assert.deepEqual(readerChanges([reader], [replaced]), [{ ...reader, status: "session changed" }]);
  assert.throws(() => validateReaderRuns(endpoint, [reader], [replaced]), /inspect the pane/);
  assert.throws(() => validateReaderRuns({ ...endpoint, paneId: reader.paneId }, [reader], [working]), /not this pane/);
});

test("reconnection finds a completion that sent no event", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "taskwatch-reconnect-"));
  const path = join(dir, "herdr.sock");
  const connections = new Set<Socket>();
  let firstSubscription: Socket | undefined;
  let subscriptions = 0;
  let settled = false;
  const server = createServer(socket => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    const lines = createInterface({ input: socket });
    lines.once("line", line => {
      const { id, method } = JSON.parse(line);
      if (method === "events.subscribe") {
        if (++subscriptions === 1) firstSubscription = socket;
        socket.write(`${JSON.stringify({ id, result: { type: "subscription_started" } })}\n`);
      } else {
        assert.equal(method, "session.snapshot");
        const agent = settled ? { ...working, agent_status: "idle", state_change_seq: 10, completion_seq: 10 } : working;
        socket.end(`${JSON.stringify({ id, result: { type: "session_snapshot", snapshot: { agents: [agent] } } })}\n`);
      }
    });
  });
  try {
    server.listen(path);
    await once(server, "listening");
    const connected: boolean[] = [];
    const changes = await observeReaders({ ...endpoint, socket: path }, [reader], AbortSignal.timeout(6000), value => {
      connected.push(value);
      if (value && !settled) {
        settled = true;
        firstSubscription?.destroy(); // There is deliberately no completion frame to replay.
      }
    });
    assert.deepEqual(connected, [true, false, true]);
    assert.equal(subscriptions, 2);
    assert.deepEqual(changes, [{ ...reader, status: "settled" }]);
  } finally {
    connections.forEach(socket => socket.destroy());
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a delivered wake is scoped to one owner session and one reader run", () => {
  const notice: SessionEntry = { type: "custom_message", customType: PEER_WAKE,
    id: "notice", parentId: null, timestamp: "", content: "Reader settled", display: false,
    details: { sessionId: "owner", changes: [{ ...reader, status: "settled" }] } };
  assert.equal(readerAlreadyReported([notice], "owner", reader), true);
  assert.equal(readerAlreadyReported([notice], "owner-fork", reader), false);
  assert.equal(readerAlreadyReported([notice], "owner", { ...reader, workingSeq: 20 }), false);
});
