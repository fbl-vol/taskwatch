import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Editor, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { herdrEndpoint, observeReaders, snapshot, validateReaderRuns, type ReaderChange, type ReaderRun } from "./herdr.ts";
import { isOpen, readTodos, TODO_GUIDANCE, TODO_TOOL, todoSnapshot, todoToolProblem } from "./todos.ts";
import { NUDGE_ENTRY, PEER_WAKE, readerAlreadyReported, restore, STATE_ENTRY, type PeerWait, type Watch } from "./watch.ts";

const WATCH = "Watch todos";
const PAUSE = "Pause watching";
const RESUME = "Resume watching";
const STOP = "Stop watching";
const CLOSE = "Close";
const CAPTURE_TOOL = "taskwatch_get_reader_runs";
const WAIT_TOOL = "taskwatch_wait_for_peers";

function peerWakeText(changes: ReaderChange[]): string {
  const results = changes.filter(change => !change.capacityOnly).map(({ paneId, status }) => ({ paneId, status }));
  const capacity = changes.filter(change => change.capacityOnly).map(({ paneId, status }) => ({ paneId, status }));
  return [
    "Taskwatch observed changes in registered Herdr reader runs.",
    results.length && `Your readers: ${JSON.stringify(results)}. Inspect each changed reader, collect its result and refill that pane before moving to the next when appropriate. Settled is not proof of success.`,
    capacity.length && `Shared capacity only: ${JSON.stringify(capacity)}. Recheck capacity; do not collect these reports.`,
    "Update the relevant todo and register any remaining waits when no work is runnable.",
  ].filter(Boolean).join(" ");
}

export default function taskwatch(pi: ExtensionAPI) {
  const herdr = herdrEndpoint();
  let watch: Watch = { mode: "off" };
  let editorFocused: (() => boolean) | undefined;
  let menu = false;
  let dialog = false;
  let recheck = false;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let unsubscribe: (() => void) | undefined;
  let capturedRuns = new Map<string, ReaderRun>();
  let observation: { wait: PeerWait; abort: AbortController } | undefined;
  let peerReady: ReaderChange[] | undefined;
  let herdrDisconnected = false;

  let todoChanged = false;
  let nestedTodo: ReturnType<typeof todoSnapshot>;
  let sawNestedWork = false;
  const hasTodoTool = () => !todoToolProblem(pi);
  const todos = (ctx: ExtensionContext) => readTodos(ctx.sessionManager.getBranch(), "after" in watch ? watch.after : null, nestedTodo);

  function activeWait(list: ReturnType<typeof readTodos>) {
    if (watch.mode !== "watching" || !hasTodoTool()) return;
    const wait = watch.wait;
    if (wait && list.currentSnapshots.has(wait.anchor) && list.peers.some(todo => wait.todos.includes(todo.id))) return wait;
  }

  function status(ctx: ExtensionContext): string {
    if (watch.mode === "off") return "Off";
    if (watch.mode === "done") return "Todos finished";
    if (watch.mode === "paused") return "Paused";
    if (watch.mode === "interrupted") return "Interrupted";
    const problem = todoToolProblem(pi);
    if (problem) return problem;
    if (peerReady) return "Reader update pending";
    if (recheck) return "Waiting for editor or menu";
    const list = todos(ctx);
    if (list.next) return `Working through todos: ${list.next.subject}`;
    if (herdrDisconnected) return "Waiting for Herdr to reconnect";
    const wait = activeWait(list);
    const waitingTodo = wait && list.peers.find(todo => wait.todos.includes(todo.id));
    if (wait && waitingTodo) {
      return `Waiting for ${wait.readers.length} ${wait.readers.length === 1 ? "reader" : "readers"}: ${waitingTodo.subject}`;
    }
    if (list.input) return `Waiting for input: ${list.input.subject}`;
    if (list.peers.length) return `Peer wait not registered: ${list.peers[0].subject}`;
    if (list.remaining.length) return "Waiting on todo dependencies";
    return list.started ? "Todos finished" : "Ready — no todos yet";
  }

  function render(ctx: ExtensionContext) {
    const label = status(ctx).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ").slice(0, 120);
    ctx.ui.setStatus(STATE_ENTRY, watch.mode === "off" || watch.mode === "done" ? undefined : `Taskwatch · ${label}`);
  }

  function syncWaitTools() {
    if (!herdr) return;
    const active = pi.getActiveTools();
    const names = [CAPTURE_TOOL, WAIT_TOOL];
    const next = watch.mode === "watching" && hasTodoTool()
      ? [...active, ...names.filter(name => !active.includes(name))]
      : active.filter(name => !names.includes(name));
    if (next.length !== active.length) pi.setActiveTools(next);
  }

  function save(ctx: ExtensionContext, next: Watch) {
    if (watch.mode !== next.mode) capturedRuns = new Map();
    if (next.mode === "done" || next.mode === "off") sawNestedWork = false;
    watch = next;
    pi.appendEntry(STATE_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), version: 2, watch });
    syncEditorFocus(ctx);
    syncWaitTools();
    syncPeerObservation(ctx);
    render(ctx);
  }

  function stopObservingPeers() {
    observation?.abort.abort();
    observation = undefined;
    peerReady = undefined;
    herdrDisconnected = false;
  }

  function syncPeerObservation(ctx: ExtensionContext) {
    const wait = watch.mode === "watching" && watch.wait ? activeWait(todos(ctx)) : undefined;
    if (wait === observation?.wait) return;
    stopObservingPeers();
    if (!wait) return;
    if (!herdr) {
      herdrDisconnected = true;
      return;
    }
    const observer = { wait, abort: new AbortController() };
    observation = observer;
    void observeReaders(herdr, wait.readers, observer.abort.signal, connected => {
      if (observer !== observation) return;
      herdrDisconnected = !connected;
      render(ctx);
    }).then(changes => {
      if (observer !== observation || !changes.length) return;
      peerReady = changes;
      render(ctx);
      wakeAfterNativeEvent(ctx);
    });
  }

  function syncEditorFocus(ctx: ExtensionContext) {
    if (watch.mode !== "watching") {
      if (editorFocused) ctx.ui.setWidget(STATE_ENTRY, undefined);
      editorFocused = undefined;
      return;
    }
    if (editorFocused) return;
    // Native selectors (e.g. /settings) don't emit ui_prompt events. A zero-row
    // widget gives us the TUI without replacing Pi's editor or taking focus.
    ctx.ui.setWidget(STATE_ENTRY, tui => {
      // Both Pi renderers expose this getter, but the shared TUI type omits it.
      const host = tui as TUI & { getFocusedComponent(): Partial<Editor> | null };
      editorFocused = () => {
        const focused = host.getFocusedComponent();
        return typeof focused?.getText === "function" && !focused.isShowingAutocomplete?.();
      };
      return { render: () => [], invalidate() {} };
    });
  }

  function temporarilyBusy(ctx: ExtensionContext) {
    return menu || dialog || !editorFocused?.() || !!ctx.ui.getEditorText().trim();
  }

  function interrupt(ctx: ExtensionContext) {
    if (watch.mode !== "watching") return;
    recheck = false;
    save(ctx, { ...watch, mode: "interrupted" });
  }

  function wakeAfterNativeEvent(ctx: ExtensionContext) {
    if ((!recheck && !peerReady) || scheduled) return;
    // Input listeners run before Pi edits or submits a draft.
    scheduled = setImmediate(() => {
      scheduled = undefined;
      if (!ctx.isIdle() || ctx.hasPendingMessages() || temporarilyBusy(ctx)) return;
      if (peerReady && activeWait(todos(ctx))) {
        const changes = peerReady;
        peerReady = undefined;
        pi.sendMessage({ customType: PEER_WAKE, display: false,
          details: { sessionId: ctx.sessionManager.getSessionId(), changes },
          content: peerWakeText(changes),
        }, { triggerTurn: true });
        return;
      }
      if (!recheck) return;
      const message = inspect(ctx);
      render(ctx);
      if (message) pi.sendMessage(message, { triggerTurn: true });
    });
  }

  function finishIfComplete(ctx: ExtensionContext, list: ReturnType<typeof readTodos>) {
    if (list.remaining.length || (!list.started && !sawNestedWork)) return false;
    save(ctx, { mode: "done" });
    return true;
  }

  function inspect(ctx: ExtensionContext) {
    recheck = false;
    if (watch.mode !== "watching" || !hasTodoTool() || ctx.hasPendingMessages()) return;
    const list = todos(ctx);
    syncPeerObservation(ctx);
    if (finishIfComplete(ctx, list) || !list.next || peerReady) return;
    if (temporarilyBusy(ctx)) {
      recheck = true;
      return;
    }
    return { customType: NUDGE_ENTRY, display: false, content: "Taskwatch: the todo list has runnable work. Continue working through it and update the list as you go." };
  }

  if (herdr) {
    pi.registerTool({
      name: CAPTURE_TOOL,
      label: "Get Herdr reader runs",
      description: `Look up selected Herdr panes and return status and short references for their exact working runs. Use references from the latest lookup with ${WAIT_TOOL}. Inspect readers who already finished rather than waiting on them.`,
      promptGuidelines: [
        "If you need to verify Herdr access, check `HERDR_ENV` and `HERDR_PANE_ID` in a short standalone Bash call, separate from pane listings or research output. If earlier output was truncated or the check line is missing, rerun the standalone check; a missing line is not evidence that a variable is unset. When both are present and `HERDR_ENV=1`, use `herdr pane get \"$HERDR_PANE_ID\"` to verify the caller pane if access is in doubt.",
        "For reuse, take panes from your verified assignment handoff or discover candidates with `herdr pane list --workspace \"$HERDR_WORKSPACE_ID\"`. Find your live tab by `HERDR_PANE_ID`. In that tab, match an exact `pool` and optional exact `role` from the label suffix `[pool=<name> role=<name>]` (omit the role when unused). Verify each candidate's live session and that previous work has been handed back before dispatching. Only an explicit handoff allows adopting another tab's pane.",
        "Pool tags are for reuse, not a prerequisite for starting agents. When authorized to start new agents and there are not enough suitable panes, create the needed panes in your own tab using `herdr pane split --pane \"$HERDR_PANE_ID\"` and the normal Herdr launch workflow. Label only the new panes: use the assignment's existing pool or choose a short, distinct pool for the workstream yourself; include a role only if useful. Do not ask the user to provide tags or pre-create panes for an already authorized launch. Keep tags across work items and respect the existing cap and scope.",
        "An empty pool is not permission to borrow panes. A Herdr disconnect does not mean panes are gone. If assigned panes are confirmed gone, clear the stale peer wait, recover saved work, and continue directly or replace a pane within existing authorization. If no work can proceed, report the blocker.",
      ],
      defaultActive: false,
      parameters: Type.Object({ paneIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) }),
      async execute(_id, { paneIds }, signal, _onUpdate, ctx) {
        if (watch.mode !== "watching") throw new Error("Taskwatch needs an active watch");
        const before = watch;
        const agents = await snapshot(herdr, signal ?? new AbortController().signal);
        if (watch !== before || signal?.aborted || ctx.hasPendingMessages()) throw new Error("Reader lookup was superseded");

        const refs = new Map<string, ReaderRun>();
        const prefix = randomBytes(6).toString("base64url");
        const panes = [...new Set(paneIds)].map(paneId => {
          if (paneId === herdr.paneId) return { paneId, status: "coordinator" };
          const agent = agents.find(agent => agent.pane_id === paneId);
          const status = agent?.agent_status ?? "not tracked";
          const session = agent?.agent_session?.value;
          const workingSeq = agent?.state_change_seq;
          if (status !== "working" || !session || !workingSeq) return { paneId, status };
          const ref = `${prefix}-${refs.size + 1}`;
          refs.set(ref, { paneId, session, workingSeq });
          return { paneId, status, ref };
        });
        capturedRuns = refs;
        return { content: [{ type: "text", text: JSON.stringify(panes) }], details: undefined };
      },
    });
    pi.registerTool({
      name: WAIT_TOOL,
      label: "Wait for Herdr readers",
      description: `Register exact runs returned by ${CAPTURE_TOOL}. Put your readers in readers and runs observed only for capacity in capacity. Mark the relevant todo with metadata {"taskwatchWait":"peer"} first.`,
      promptGuidelines: [
        "As each reader finishes, collect its result and refill that pane with the next distinct, in-scope assignment when there is room under the existing cap. Do this before moving to the next finished reader; do not wait for the other readers to finish.",
        `Before registering a wait, check your available panes and fill any authorized slot that has suitable work and room under the cap. A working reader is not by itself a reason to wait. When no more work can be started or advanced, look up the exact working runs with ${CAPTURE_TOOL}, then register them with ${WAIT_TOOL} instead of polling. Put another coordinator's runs in capacity only when they affect a shared limit; do not collect or reassign them.`,
      ],
      defaultActive: false,
      parameters: Type.Object({
        readers: Type.Array(Type.String({ minLength: 1 })),
        capacity: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      }),
      async execute(_id, { readers: resultRefs, capacity = [] }, signal, _onUpdate, ctx) {
        if (watch.mode !== "watching") throw new Error("Taskwatch needs an active watch");
        const before = watch;
        const list = todos(ctx);
        if (!list.snapshotId || !list.peers.length) throw new Error('Mark the waiting todo with metadata {"taskwatchWait":"peer"} first');
        const refs = capturedRuns;
        const runFor = (ref: string) => {
          const run = refs.get(ref);
          if (!run) throw new Error(`Unknown reader reference ${JSON.stringify(ref)}; use ${CAPTURE_TOOL} to refresh it`);
          return run;
        };
        const readers: ReaderRun[] = [...resultRefs.map(runFor), ...capacity.map(ref => ({ ...runFor(ref), capacityOnly: true as const }))];
        if (!readers.length) throw new Error("Supply at least one result or capacity reference");
        const branch = ctx.sessionManager.getBranch();
        const sessionId = ctx.sessionManager.getSessionId();
        if (readers.some(reader => readerAlreadyReported(branch, sessionId, reader))) {
          throw new Error("Taskwatch already surfaced one of these runs; register only outstanding runs");
        }
        const agents = await snapshot(herdr, signal ?? new AbortController().signal);
        if (watch !== before || capturedRuns !== refs || signal?.aborted || ctx.hasPendingMessages()) {
          throw new Error("Peer wait was superseded");
        }
        validateReaderRuns(herdr, readers, agents);
        capturedRuns.clear();
        save(ctx, { ...before, wait: { anchor: list.snapshotId, todos: list.peers.map(todo => todo.id), readers } });
        return { content: [{ type: "text", text: `Registered ${readers.length} Herdr reader runs; Taskwatch wakes when a run changes.` }],
          details: undefined, terminate: !list.next };
      },
    });
  }

  pi.registerFlag("taskwatch", { type: "boolean", default: false, description: "Watch todos in this new interactive session" });

  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    const entries = ctx.sessionManager.getEntries();
    watch = restore(entries, ctx.sessionManager.getSessionId());
    if (event.reason === "startup" && watch.mode === "off" && pi.getFlag("taskwatch") &&
        !ctx.sessionManager.getHeader()?.parentSession && !entries.some(entry => entry.type === "message" ||
          (entry.type === "custom" && entry.customType === STATE_ENTRY))) {
      save(ctx, { mode: "watching", after: null });
    }
    syncEditorFocus(ctx);
    syncWaitTools();
    syncPeerObservation(ctx);
    render(ctx);
    unsubscribe = ctx.ui.onTerminalInput(data => {
      if (!menu && !dialog && (recheck || observation) && ctx.isIdle() &&
          getKeybindings().matches(data, "app.interrupt") && editorFocused?.()) {
        interrupt(ctx);
      } else {
        wakeAfterNativeEvent(ctx);
      }
      return undefined;
    });
  });

  pi.on("session_shutdown", () => {
    stopObservingPeers();
    unsubscribe?.();
    if (scheduled) clearImmediate(scheduled);
  });
  function replayBranch(ctx: ExtensionContext) {
    nestedTodo = undefined;
    sawNestedWork = false;
    syncPeerObservation(ctx);
    render(ctx);
  }
  pi.on("session_compact", (_event, ctx) => replayBranch(ctx));
  pi.on("session_tree", (_event, ctx) => {
    capturedRuns = new Map();
    recheck = false;
    replayBranch(ctx);
  });
  pi.on("ui_prompt_start", () => { dialog = true; });
  pi.on("ui_prompt_end", (_event, ctx) => { dialog = false; wakeAfterNativeEvent(ctx); });
  pi.on("before_agent_start", (event, ctx) => {
    recheck = false;
    if (watch.mode === "watching" && event.messageType === "custom" && event.message.customType === PEER_WAKE) {
      save(ctx, { ...watch, wait: undefined });
    }
    syncWaitTools();
    if (watch.mode === "watching" && hasTodoTool()) event.systemPromptOptions.sections.taskwatch = TODO_GUIDANCE;
  });
  pi.on("tool_result", event => {
    if (event.toolName !== TODO_TOOL || event.isError || !hasTodoTool()) return;
    todoChanged = true;
    // Pi omits nested tool results from the transcript. Older rpiv-todo versions
    // only retain them in memory, until the next direct call or branch replay.
    nestedTodo = event.parentToolCallId ? todoSnapshot(event.toolCallId, event.details) : undefined;
    // One script can open and finish the whole list before turn_end.
    if (watch.mode === "watching" && nestedTodo?.tasks.some(isOpen)) sawNestedWork = true;
  });
  pi.on("turn_end", (_event, ctx) => {
    if (!todoChanged) return;
    todoChanged = false;
    if (watch.mode !== "watching") return;
    syncPeerObservation(ctx);
    if (todos(ctx).next) render(ctx);
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (event.outcome !== "completed" || event.continue || event.context.pendingMessages.length) return;
    const message = inspect(ctx);
    render(ctx);
    if (message) return { entries: [...event.entries, { type: "custom_message", ...message }], continue: true };
  });
  pi.on("agent_settled", (event, ctx) => {
    // Aborts skip agent_before_settle. The last tool may already have
    // completed the assignment before the user interrupted the final reply.
    if (watch.mode === "watching" && hasTodoTool() && finishIfComplete(ctx, todos(ctx))) return;
    if (event.aborted) interrupt(ctx);
    render(ctx);
    wakeAfterNativeEvent(ctx);
  });

  pi.registerCommand("taskwatch", {
    description: "Watch, pause, resume or stop this session's todos",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui" || menu || dialog) return;
      const options = watch.mode === "watching" ? [PAUSE, STOP, CLOSE] :
        watch.mode === "paused" || watch.mode === "interrupted" ? [RESUME, STOP, CLOSE] : [WATCH, CLOSE];
      menu = true;
      try {
        const choice = await ctx.ui.select(`Taskwatch · ${status(ctx)}`, options);
        if (!choice || choice === CLOSE) return;
        recheck = choice === WATCH || choice === RESUME;
        if (choice === WATCH) {
          const list = todos(ctx);
          sawNestedWork = !!nestedTodo && list.remaining.length > 0;
          save(ctx, { mode: "watching", after: list.remaining.length ? null : list.snapshotId });
        }
        if (choice === STOP) save(ctx, { mode: "off" });
        if (choice === PAUSE && watch.mode === "watching") save(ctx, { ...watch, mode: "paused" });
        if (choice === RESUME && (watch.mode === "paused" || watch.mode === "interrupted")) {
          save(ctx, { ...watch, mode: "watching" });
        }
      } finally {
        menu = false;
        wakeAfterNativeEvent(ctx);
      }
    },
  });
}
