# Pi Taskwatch

Taskwatch keeps an opted-in interactive Pi **1.8.x** session working through its **existing todo list**. It reads the structured snapshots from `@juicesharp/rpiv-todo` (verified with **2.12.0**). It doesn't reconstruct the assignment from chat, call a separate assessment model, or keep its own list.

## Use it

With `rpiv-todo` active in Pi, load this checkout for one invocation:

```sh
pi -e /absolute/path/to/taskwatch
```

Give Pi the assignment in normal chat or use an existing list. Open `/taskwatch` and select **Watch todos**. Pi gets instructions to create or maintain the todos as it works; you don't need to select a chat message or enter the assignment again.

To opt in on startup, use `--taskwatch`. Put `--` before an initial prompt:

```sh
pi -e /absolute/path/to/taskwatch --taskwatch -- 'Implement the agreed change, run the checks, and collect both requested reviews.'
```

The flag is for new sessions; it doesn't enable watching on a resumed session or fork. Watch state and explicit controls survive reload in the same session when the extension remains loaded. A watch from the old transcript-based version starts off rather than attaching itself to your todos; choose **Watch todos** once if you want to enable it there.

| Status | Meaning |
| --- | --- |
| **Ready — no todos yet** | Watching is enabled. Ask Pi for work in normal chat; it can create the todos. |
| **Working through todos: …** | The list has runnable work. If Pi would otherwise stop, Taskwatch starts another turn. |
| **Waiting for input: …** | The agent marked an item as waiting and has no independent work to do. Answer it in normal chat. The agent updates the list. |
| **Waiting for … readers** | The agent registered a Herdr wait. A change to one of those runs wakes the coordinator. |
| **Peer wait not registered: …** | The agent marked a peer wait but no wake is armed for it. A reader finishing won't wake this session through Taskwatch until it registers the run. |
| **Todo tool unavailable** | The `todo` tool isn't active. Taskwatch can't follow the list in this session. |

When the list finishes, the watch ends. **Pause watching** and **Stop watching** stop automatic turns without interrupting work already running. Escape keeps its normal interrupt behavior; you can resume watching from the menu. Closing the menu does not pause it.

## Agent workflow

The agent owns the todo list. It records work it agreed to do, uses `blockedBy` for dependencies between items, and marks items completed as it finishes them. For external waits it sets todo metadata to `{"taskwatchWait":"input"}` or `{"taskwatchWait":"peer"}`. It clears the wait with `{"taskwatchWait":null}` when the item becomes runnable, or completes the item when done. An explicit wait doesn't stop independent runnable work. A user reply is just normal Pi input; Taskwatch does not decide what the reply means.

Taskwatch only schedules continuation. It doesn't verify the agent's work, choose review findings, grant permission, enforce review gates, or decide when it is safe to deliver. If the agent leaves the wrong item runnable, Taskwatch can keep nudging it; fix the todo or pause the watch.

## Coordinating readers in Herdr

When the Herdr tools are active, Taskwatch includes coordination guidance in Pi's model prompt. No skill or invocation command is required. The bundled [Taskwatch skill](skills/taskwatch/SKILL.md) adds a runnable lookup example. The coordinator marks the relevant todo as waiting for a peer, gets references with `taskwatch_get_reader_runs`, and registers them with `taskwatch_wait_for_peers`. The readers don't need Taskwatch. The coordinator collects results, updates its todos, and registers any remaining wait. There is no polling or extra model call while registered runs are unchanged.

For reusable panes, match an exact `pool` and optional `role` tag in the Herdr label, for example `Release notes [pool=ravn role=release]`. Pool discovery stays in the coordinator's own tab; a verified explicit handoff can cross tabs. Tags help the coordinator choose a pane, but do not grant permission to dispatch or change what Taskwatch watches. If authorized to start new agents and there aren't enough suitable panes, the coordinator creates new panes in its own tab and labels them itself. A pre-existing pool or a user-supplied tag is not required.

Taskwatch uses Herdr 0.9.5's local status subscription for exact registered runs. It distinguishes a blocked, closed, or replaced reader from a settled one, and reconciles state after reconnect or same-session reload. A wake reports a change, not a successful result. Taskwatch doesn't launch agents, allocate slots, collect reports, or restart a lost process. Use one continuation mechanism per session.

## Local checks

```sh
npm ci
npm run check
npm test
npm run test:native  # Pi 1.8, Python 3, pexpect and installed rpiv-todo
npm run test:herdr   # Also requires Herdr 0.9.5 and its installed Pi lifecycle hook
npm pack --dry-run
```

The native tests use a disposable profile and a scripted local model. Set `PI_BIN`, `TASKWATCH_TODO_PACKAGE`, or `HERDR_PI_HOOK` if those prerequisites aren't at their default paths. The Herdr tests start a separate local server; they don't change existing sessions. These checks exercise real Pi/Herdr behavior, not a real model's ability to maintain an accurate todo list.
