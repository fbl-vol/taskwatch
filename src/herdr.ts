import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export type ReaderRun = { paneId: string; session: string; workingSeq: number; capacityOnly?: true };
export type ReaderChange = ReaderRun & { status: "settled" | "blocked" | "pane lost" | "session changed" | "run changed" };

type Agent = {
  pane_id: string;
  agent_status: "working" | "idle" | "done" | "blocked" | "unknown";
  agent_session?: { value: string };
  state_change_seq?: number;
  completion_seq?: number;
};

type Frame = {
  id?: string;
  result?: { type: string; snapshot?: { agents: Agent[] } };
  error?: { message?: string };
  event?: string;
  data?: { pane_id?: string };
};

type Endpoint = { socket: string; paneId: string };

export function herdrEndpoint(env = process.env): Endpoint | undefined {
  if (env.HERDR_ENV !== "1" || !env.HERDR_SOCKET_PATH || !env.HERDR_PANE_ID) return;
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\${env.HERDR_SOCKET_PATH}` : env.HERDR_SOCKET_PATH;
  return { socket, paneId: env.HERDR_PANE_ID };
}

async function* frames(socket: Socket): AsyncGenerator<Frame> {
  socket.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of socket) {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      yield JSON.parse(line) as Frame;
    }
  }
}

function connect(endpoint: Endpoint, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection({ path: endpoint.socket, signal });
  socket.setTimeout(5000, () => socket.destroy(new Error("Herdr did not respond")));
  return socket;
}

function request(socket: Socket, method: string, params: object) {
  socket.write(`${JSON.stringify({ id: "taskwatch", method, params })}\n`);
}

export async function snapshot(endpoint: Endpoint, signal: AbortSignal): Promise<Agent[]> {
  const socket = connect(endpoint, signal);
  try {
    request(socket, "session.snapshot", {});
    const { value } = await frames(socket).next();
    if (!Array.isArray(value?.result?.snapshot?.agents)) throw new Error(value?.error?.message ?? "No Herdr snapshot");
    return value.result.snapshot.agents;
  } finally {
    socket.destroy();
  }
}

export function validateReaderRuns(endpoint: Endpoint, readers: ReaderRun[], agents: Agent[]) {
  const panes = new Set<string>();
  for (const reader of readers) {
    if (reader.paneId === endpoint.paneId || panes.has(reader.paneId)) throw new Error("Use distinct reader panes, not this pane");
    panes.add(reader.paneId);
    const agent = agents.find(agent => agent.pane_id === reader.paneId);
    if (agent?.agent_session?.value !== reader.session || (agent.state_change_seq ?? 0) < reader.workingSeq ||
        (agent.state_change_seq === reader.workingSeq && agent.agent_status !== "working")) {
      throw new Error(`Herdr no longer confirms that reader run for ${reader.paneId}; inspect the pane first`);
    }
  }
}

export function readerChanges(readers: ReaderRun[], agents: Agent[]): ReaderChange[] {
  const changes: ReaderChange[] = [];
  for (const reader of readers) {
    const agent = agents.find(agent => agent.pane_id === reader.paneId);
    if (!agent) changes.push({ ...reader, status: "pane lost" });
    else if (agent.agent_session?.value !== reader.session) changes.push({ ...reader, status: "session changed" });
    else if ((agent.agent_status === "idle" || agent.agent_status === "done") &&
             (agent.completion_seq ?? 0) > reader.workingSeq) changes.push({ ...reader, status: "settled" });
    else if (agent.agent_status === "blocked" && (agent.state_change_seq ?? 0) > reader.workingSeq) {
      changes.push({ ...reader, status: "blocked" });
    } else if (agent.agent_status !== "working" || agent.state_change_seq !== reader.workingSeq) {
      changes.push({ ...reader, status: "run changed" });
    }
  }
  return changes;
}

export async function observeReaders(endpoint: Endpoint, readers: ReaderRun[], signal: AbortSignal,
                                     onConnection: (connected: boolean) => void): Promise<ReaderChange[]> {
  const targets = new Set(readers.map(reader => reader.paneId));
  const subscriptions = [
    ...readers.map(reader => ({ type: "pane.agent_status_changed", pane_id: reader.paneId })),
    { type: "pane.closed" }, { type: "pane.exited" },
  ];
  while (!signal.aborted) {
    const socket = connect(endpoint, signal);
    try {
      // A subscription owns its socket; snapshots use a separate request. Subscribe before taking
      // the snapshot so a reader that settles while we begin listening cannot slip between them.
      request(socket, "events.subscribe", { subscriptions });
      const events = frames(socket);
      const ack = await events.next();
      if (ack.value?.result?.type !== "subscription_started") throw new Error("Herdr did not start the subscription");
      socket.setTimeout(0);
      let changes = readerChanges(readers, await snapshot(endpoint, signal));
      onConnection(true);
      if (changes.length) return changes;

      for await (const event of events) {
        if (!event.data?.pane_id || !targets.has(event.data.pane_id)) continue;
        changes = readerChanges(readers, await snapshot(endpoint, signal));
        if (changes.length) return changes;
      }
    } catch {
      if (signal.aborted) return [];
    } finally {
      socket.destroy();
    }
    if (signal.aborted) break;
    onConnection(false);
    // Only reconnect a dropped socket. An unchanged, healthy wait makes no timed model calls.
    await delay(2000, undefined, { signal, ref: false }).catch(() => undefined);
  }
  return [];
}
