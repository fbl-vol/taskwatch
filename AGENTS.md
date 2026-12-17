# Taskwatch

## One job: keep the agent working through its todos

The opted-in session's todo list is the source of truth for what work remains. When Pi is about to settle, Taskwatch requests another turn if the list has runnable work. If the only remaining items are explicitly waiting, it stays quiet until normal input or an already registered peer event wakes the agent. A finished list ends the watch. Waiting is a scheduling state, not an approval or a verdict.

The agent and its task-start skill create and maintain the list: what to do, what depends on what, what is waiting, and what is done. Taskwatch reads that state; it does not create, revise, or complete todos. Users give the assignment once in normal chat or supply an existing list. Do not add a message picker, a second backlog, or a required setup or resume command for routine work.

Taskwatch is not responsible for agent behavior. Do not make it inspect chat, code, review findings, permissions, or delivery evidence to decide whether work is appropriate or complete. Do not add policy checks, content-based classification, permission gates, progress policing, or workflow-specific rules. Implementation, research, review, fixing findings, and delivery are all just todo items to Taskwatch. The user, the agent, and their existing tools and instructions own those workflows. If the agent leaves the wrong item runnable, Taskwatch can continue it; fix the list or the skill rather than adding a second decision-maker.

Keep the extension opt-in and session-local. Preserve Pi's normal input, interruption, and native UI behavior and the user's watch controls. A registered Herdr wait only supplies a wakeup for that run; it does not judge results, schedule readers, or act on their behalf.

## Working on this repository

See [README.md](README.md) for the todo provider, agent conventions and disposable Pi/Herdr checks. Do not treat documentation or a plan as live setup or publication authorization.
