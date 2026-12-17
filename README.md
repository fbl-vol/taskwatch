# Pi Taskwatch

Taskwatch keeps an interactive Pi session working through its **existing todo list**. If Pi is about to stop with a runnable todo, Taskwatch requests another turn. It waits when the remaining tasks need input and stops when the list is finished. You opt in per session.

**From the maintainer:** Taskwatch was developed entirely by AI. I use it regularly in my own Pi sessions and plan to keep maintaining it. If you have an idea for improving Taskwatch, [I’d love to hear it](https://github.com/fbl-vol/taskwatch/issues).

**Model usage:** Extra turns use your configured model and can cost money. Taskwatch has no turn or spending limit. If the agent leaves a todo runnable by mistake, it can keep going. Press **Esc** to interrupt a running turn, or choose **Stop watching** in `/taskwatch` to prevent future turns without interrupting the current one.

![Taskwatch in Pi: one task finished, regression tests running, release notes pending](assets/taskwatch.png)

## Quick start

Taskwatch requires [@juicesharp/rpiv-todo](https://pi.dev/packages/@juicesharp/rpiv-todo). Skip the first command if you already have the provider. Herdr is optional and only needed for peer wakeups.

```sh
pi install npm:@juicesharp/rpiv-todo@2.16.0
pi install npm:pi-taskwatch
```

Start Pi (or use `/reload` in an open session), open `/taskwatch`, and select **Watch todos**. Give Pi the assignment in normal chat or use an existing todo list. Pi gets instructions to maintain the list as it works; you don't need to enter the assignment again.

To opt in on startup instead, use `--taskwatch`. Put `--` before an initial prompt:

```sh
pi --taskwatch -- 'Fix the date parser, run the regression tests and update the release notes.'
```

To try the GitHub version instead of npm, replace the second install command with `pi install git:github.com/fbl-vol/taskwatch`. Install Taskwatch from only one source. To try a checkout without installing it, use `pi -e /absolute/path/to/taskwatch` with the todo provider active.

## Watch controls

The flag is for new sessions; it doesn't enable watching on a resumed session or fork. Watch state and explicit controls survive reload in the same session when the extension remains loaded. A watch from the old transcript-based version starts off rather than attaching itself to your todos; choose **Watch todos** once if you want to enable it there.

| Status | Meaning |
| --- | --- |
| **Ready — no todos yet** | Watching is enabled. Ask Pi for work in normal chat; it can create the todos. |
| **Working through todos: …** | The list has runnable work. If Pi would otherwise stop, Taskwatch starts another turn. |
| **Waiting for input: …** | The agent marked an item as waiting and has no independent work to do. Answer it in normal chat. The agent updates the list. |
| **Waiting for … readers** | The agent registered a Herdr wait. A change to one of those runs wakes the coordinator. |
| **Peer wait not registered: …** | The agent marked a peer wait but no wake is armed for it. A reader finishing won't wake this session through Taskwatch until it registers the run. |
| **Todo tool unavailable** | Install or enable `@juicesharp/rpiv-todo`, then `/reload`. |
| **Incompatible todo tool** | Another extension supplies `todo`. Disable the conflicting provider and enable `@juicesharp/rpiv-todo`. |
| **Interrupted** | Automatic turns are suspended. Choose **Resume watching** in `/taskwatch` to continue. |

**Pause watching** and **Stop watching** stop automatic turns without interrupting work already running. Escape can interrupt a running turn, a deferred continuation or a registered reader wait. The interruption survives `/reload`. Using Escape to dismiss a menu does not interrupt the watch.

## Compatibility

Tested with Pi **1.8.0** and **1.10.0**. Use **rpiv-todo 2.16.0** for `codemode`: it saves changes made through other tools as well as direct `todo` calls. Taskwatch reads those saved updates and can also replay older sessions. With **2.12.0**, nested changes are visible during the session but the provider only restores direct results on reload, compaction or branch navigation.

## Agent workflow

The agent owns the todo list. It records work it agreed to do, uses `blockedBy` for dependencies between items, and marks items completed as it finishes them. For external waits it sets todo metadata to `{"taskwatchWait":"input"}` or `{"taskwatchWait":"peer"}`. It clears the wait with `{"taskwatchWait":null}` when the item becomes runnable, or completes the item when done. An explicit wait doesn't stop independent runnable work. A user reply is just normal Pi input; Taskwatch does not decide what the reply means.

Taskwatch only schedules continuation. It doesn't verify the agent's work, choose review findings, grant permission, enforce review gates, or decide when it is safe to deliver.

## Coordinating readers in Herdr

When the Herdr tools are active, Taskwatch includes coordination guidance in Pi's model prompt. No skill or invocation command is required. The bundled [Taskwatch skill](skills/taskwatch/SKILL.md) adds a runnable lookup example. The coordinator marks the relevant todo as waiting for a peer, gets references with `taskwatch_get_reader_runs`, and registers them with `taskwatch_wait_for_peers`. The readers don't need Taskwatch. The coordinator collects results, updates its todos, and registers any remaining wait. There is no polling or extra model call while registered runs are unchanged.

For reusable panes, match an exact `pool` and optional `role` tag in the Herdr label, for example `Release notes [pool=ravn role=release]`. Pool discovery stays in the coordinator's own tab; a verified explicit handoff can cross tabs. Tags help the coordinator choose a pane, but do not grant permission to dispatch or change what Taskwatch watches. If authorized to start new agents and there aren't enough suitable panes, the coordinator creates new panes in its own tab and labels them itself. A pre-existing pool or a user-supplied tag is not required.

Taskwatch uses Herdr 0.9.5's local status subscription for exact registered runs. It distinguishes a blocked, closed, or replaced reader from a settled one, and reconciles state after reconnect or same-session reload. A wake reports a change, not a successful result. Taskwatch doesn't launch agents, allocate slots, collect reports, or restart a lost process. Use one continuation mechanism per session.

## Feedback

Did Pi stop too early or continue when you expected it to wait? [Open an issue](https://github.com/fbl-vol/taskwatch/issues) with your Pi, Taskwatch and rpiv-todo versions, the todo state, and what you expected to happen. A short example with made-up task names is enough. Please leave out private prompts, credentials and session logs.

## Local checks

```sh
npm ci
npm run check
npm test
npm run test:native  # Also requires Python 3.10+ and pexpect
npm run test:herdr   # Also requires Herdr 0.9.5 and its installed Pi lifecycle hook
npm pack --dry-run
```

The native tests use the development versions of Pi and rpiv-todo installed by `npm ci`, a disposable profile and a scripted local model. Set `PI_BIN`, `TASKWATCH_TODO_PACKAGE`, or `HERDR_PI_HOOK` to test other installations. The Herdr tests start a separate local server; they don't change existing sessions. These checks exercise real Pi/Herdr behavior, not a real model's ability to maintain an accurate todo list.
