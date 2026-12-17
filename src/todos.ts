import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const TODO_TOOL = "todo";
const WAIT = "taskwatchWait";

type Todo = {
  id: number;
  subject: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  blockedBy?: number[];
  metadata?: Record<string, unknown>;
};

type Snapshot = { id: string; tasks: Todo[]; reset: boolean };

function snapshot(entry: SessionEntry): Snapshot | undefined {
  if (entry.type !== "message" || entry.message.role !== "toolResult" ||
      entry.message.toolName !== TODO_TOOL || entry.message.isError) return;
  // rpiv-todo 2.12 persists this same structured snapshot for its own branch replay.
  const details = entry.message.details as { tasks?: Todo[]; nextId?: number; action?: string } | undefined;
  if (!Array.isArray(details?.tasks) || typeof details.nextId !== "number") return;
  return { id: entry.id, tasks: details.tasks, reset: details.action === "clear" };
}

const open = (todo: Todo) => todo.status === "pending" || todo.status === "in_progress";

export function readTodos(branch: readonly SessionEntry[], after: string | null = null) {
  let latest: Snapshot | undefined;
  let started = false;
  const currentSnapshots = new Set<string>();
  let current = true;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const state = snapshot(entry);
    if (!state) continue;
    latest ??= state;
    if (state.id === after) break;
    // A clear can reuse todo IDs, so peer registrations cannot cross it.
    if (state.reset) current = false;
    if (current) currentSnapshots.add(state.id);
    started ||= state.tasks.some(open);
  }
  const tasks = latest?.tasks ?? [];
  const remaining = tasks.filter(open);
  const dependencies = new Set(remaining.map(todo => todo.id));
  const runnable = remaining.filter(todo => todo.metadata?.[WAIT] !== "input" && todo.metadata?.[WAIT] !== "peer" &&
    !todo.blockedBy?.some(id => dependencies.has(id)));
  return {
    snapshotId: latest?.id ?? null,
    currentSnapshots,
    started,
    remaining,
    next: runnable.find(todo => todo.status === "in_progress") ?? runnable[0],
    input: remaining.find(todo => todo.metadata?.[WAIT] === "input"),
    peers: remaining.filter(todo => todo.metadata?.[WAIT] === "peer"),
  };
}

export const TODO_GUIDANCE = [
  "Taskwatch follows the session's todo list. For an assignment, use the existing relevant todos or create the needed steps with todo. Update the list as you work and mark finished items completed. Use blockedBy for dependencies between todos.",
  `If an item cannot proceed without outside input, name the exact prerequisite or ask the specific question in chat and set its todo metadata {"${WAIT}":"input"}. When waiting for Herdr readers, set {"${WAIT}":"peer"} on that todo and register the reader runs with Taskwatch. On input or a peer wake, update the relevant item yourself; clear its wait with {"${WAIT}":null} when it can run again.`,
  "Before ending a turn with unfinished work, reconcile the todo list with what can actually proceed. If the agreed scope includes independent work you can do now, split it from work that truly needs to wait, record it as runnable, and start it. Recommending it in chat does not make it runnable. Keep real prerequisites and approval gates on the work that needs them.",
].join(" ");
