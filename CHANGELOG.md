# Changelog

During 0.x, patch releases are for compatible fixes. New features and breaking changes go in minor releases. Breaking changes will be called out here.

## 0.1.0 - 2026-12-17

First public release. Taskwatch lets you give Pi a multi-step assignment without having to type “continue” between steps.

- Open `/taskwatch` and choose **Watch todos** to follow the current session’s list, or start a new session with `pi --taskwatch`.
- When Pi would stop with a runnable todo, Taskwatch requests another turn. It waits when the remaining work needs input and stops when the list is finished.
- Pause, resume or stop watching from `/taskwatch`. Press **Esc** to interrupt a running turn.
- Optionally register Herdr readers to wake the session when a reader’s status changes.

Requires `@juicesharp/rpiv-todo` (2.16.0 recommended). Extra turns use your configured model and can incur charges. Taskwatch has no turn or spending limit.
