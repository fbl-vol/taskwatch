import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

export const TODO_TOOL = "todo";
const WAIT = "taskwatchWait";

export function todoToolProblem(pi: ExtensionAPI): string | undefined {
  if (!pi.getActiveTools().includes(TODO_TOOL)) return "Todo tool unavailable — enable @juicesharp/rpiv-todo";
  // Local and symlinked extensions need not expose their npm package name.
  const schema = pi.getAllTools().find(tool => tool.name === TODO_TOOL)?.parameters;
  const fields = schema && "properties" in schema ? schema.properties : undefined;
  const required = ["action", "id", "subject", "status", "metadata", "blockedBy"];
  if (!fields || typeof fields !== "object" || !required.every(key => key in fields)) {
    return "Incompatible todo tool — use @juicesharp/rpiv-todo";
  }
}

type Todo = {
  id: number;
  subject: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  blockedBy?: number[];
  metadata?: Record<string, unknown>;
};

type Snapshot = { id: string; tasks: Todo[]; reset: boolean };

export function todoSnapshot(id: string, value: unknown): Snapshot | undefined {
  const details = value as { tasks?: Todo[]; nextId?: number; action?: string } | undefined;
  if (!Array.isArray(details?.tasks) || typeof details.nextId !== "number") return;
  return { id, tasks: details.tasks, reset: details.action === "clear" };
}

export const isOpen = (todo: Todo) => todo.status === "pending" || todo.status === "in_progress";

export function readTodos(branch: readonly SessionEntry[], after: string | null = null, nested?: Snapshot) {
  let latest: Snapshot | undefined;
  let started = false;
  const currentSnapshots = new Set<string>();
  function accept(state: Snapshot) {
    latest = state;
    if (state.id === after) {
      started = false;
      currentSnapshots.clear();
      return;
    }
    // A clear can reuse todo IDs, so peer registrations cannot cross it.
    if (state.reset) currentSnapshots.clear();
    else currentSnapshots.add(state.id);
    started ||= state.tasks.some(isOpen);
  }

  // Match rpiv-todo replay: once commits exist, tool results can only repeat or
  // predate them. Keep earlier history for watches started before an upgrade.
  let committed = false;
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === "rpiv-todo-state") {
      const state = todoSnapshot(entry.id, entry.data);
      if (state) {
        committed = true;
        accept(state);
      }
    } else if (!committed && entry.type === "message" && entry.message.role === "toolResult" &&
               entry.message.toolName === TODO_TOOL && !entry.message.isError) {
      const state = todoSnapshot(entry.id, entry.message.details);
      if (state) accept(state);
    }
  }
  if (!committed && nested) accept(nested);
  const tasks = latest?.tasks ?? [];
  const remaining = tasks.filter(isOpen);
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
