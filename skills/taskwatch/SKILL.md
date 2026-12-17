---
name: taskwatch
description: Coordinate existing Herdr readers in a Taskwatch-enabled Pi session. Use for 'keep the readers running', 'collect and refill readers', or 'continue coordinating' when a watched coordinator needs to wait for results without polling. Not a delegation or approval workflow.
compatibility: Interactive Pi (tested on 1.8.0 and 1.10.0) with Taskwatch, @juicesharp/rpiv-todo and Herdr 0.9.5.
---

# Coordinate Taskwatch readers

Reuse or create the todo for coordinating these readers. Keep it open until the assignment's work is done. Identify the readers and queue entries you own and any shared concurrency cap from the assignment and queue. A Taskwatch notice reports a run state change, not a successful result.

## Find panes before prompting or waiting

If Herdr access is in doubt, verify it in a standalone Bash call, not alongside a pane listing or another command with large output:

```bash
printf 'HERDR_ENV=%s\nHERDR_PANE_ID=%s\n' "${HERDR_ENV:-<unset>}" "${HERDR_PANE_ID:-<unset>}"
```

If the output was truncated or a check line is missing, rerun this call rather than treating missing output as an unset variable. With `HERDR_ENV=1` and a pane ID, use `herdr pane get "$HERDR_PANE_ID"` to verify the caller pane if access is still in doubt.

To reuse an existing pane, use the exact pane and live Pi session recorded in your assignment or handoff, or find a candidate by pool. Tags are free-form values (single words without spaces, brackets or `=`), not task names or built-in roles.

**Pool tags are for reuse, not a prerequisite for launch.** If the assignment authorizes new agents and you don't have enough suitable panes, create the needed panes in your own tab via the normal Herdr launch workflow (`herdr pane split --pane "$HERDR_PANE_ID"`). Use the existing pool or choose a short, distinct one for your workstream; add a role only if useful. Append the tags to each new pane's label, e.g. `Release notes [pool=ravn role=release]`, and keep them across work items. Don't ask the user to supply tags or panes for an already authorized launch. Respect the cap and scope; don't rename or claim existing panes just to put them in a pool.

When selecting by pool, match the exact pool and, if requested, exact role in your own tab. Use the live tab of your pane, not a tab name or the focused tab. Example (set an empty `role` to match all roles in the pool):

```bash
pool=ravn role=release
panes=$(herdr pane list --workspace "$HERDR_WORKSPACE_ID") &&
  jq --arg pool "$pool" --arg role "$role" '
    .result.panes as $panes
    | ($panes[] | select(.pane_id == env.HERDR_PANE_ID) | .tab_id) as $tab
    | $panes[] | select(.tab_id == $tab and .pane_id != env.HERDR_PANE_ID)
    | ((.label // "") | capture(" \\[pool=(?<pool>[^\\s=\\[\\]]+)(?: role=(?<role>[^\\s=\\[\\]]+))?\\]$")) as $tags
    | select($tags.pool == $pool and ($role == "" or $tags.role == $role))
    | {pane_id, label, agent_status}
  ' <<< "$panes"
```

A match is a candidate, not an assignment or permission to interrupt. Verify its live session and that previous work has been handed back before dispatching. Only an explicit handoff allows adopting another tab's pane; do not broaden discovery on an empty match. An untagged pane can still be reused by its verified handoff. Tags are for selecting panes; register waits on exact runs, never tags.

If Herdr is unavailable, do not treat that as an empty pool or duplicate an uncertain dispatch. If the assigned panes are confirmed gone, clear any stale peer wait without closing the work, recover saved results, and continue directly or replace a pane within existing authorization. If no work can proceed, report the actual blocker; don't wait on missing runs.

## Collect and refill as readers finish

1. Inspect the result of one finished reader for its current assignment. Record the evidence or outcome in the queue or notes you own.
2. Before moving to the next finished reader, refill that pane when there is room under the cap. Use the watched assignment's workflow to choose the next distinct, in-scope assignment, including any discovery work it calls for when its queue is thin. Verify that the reader started. If there is no suitable work under that workflow or capacity is full, handle the next result. Do not wait for the whole batch to finish before refilling.
3. When assigning from a shared queue, include the exact queue entry and tell the reader: “This is your booking. Do the assigned work; only a separate booking covering the same work counts as a duplicate.” Confirm a report belongs to this run before recording it or reusing the pane.

Queue entry ownership and shared capacity are different. Count other coordinators' working readers where the cap applies, but don't collect their reports, edit their bookings, or reassign their panes. A capacity notice is a reason to check for a free slot, not a reservation. Use the existing queue's allocation rules; Taskwatch neither allocates slots nor coordinates concurrent writes.

## Wait only when nothing actionable remains

Before registering a wait, check all your available panes, including ones not listed in the latest wake. Start any distinct, in-scope work you can assign within the cap. The fact that another reader is still working does not make an available pane ineligible.

1. Mark the relevant todo with `metadata: {"taskwatchWait":"peer"}`. Call `taskwatch_get_reader_runs` with the panes you intend to wait on. Include another coordinator's readers only if their capacity matters. The tool returns each pane's status and a short `ref` for an exact working run. If a reader has already finished, collect and refill it now; blocked or missing readers aren't finished results.
2. In a separate, final call, pass those refs to `taskwatch_wait_for_peers`: `readers` for your readers, `capacity` for runs you're watching only for a slot. Example: `{"readers":["<owned ref>"],"capacity":["<other ref>"]}`. If waiting solely for capacity, use `"readers":[]`. Don't schedule checks or send more prompts while the registered readers work.
3. On wake, inspect the changes and update the todo: clear its wait with `metadata: {"taskwatchWait":null}` if it's runnable, mark it completed when the work is done, or register the next wait for outstanding readers. If a reference is rejected, get fresh status rather than replaying the rejected call. If no suitable runs or reliable callback exist, report the actual blocker rather than claiming a wake is armed.

Use these tools only in an opted-in Taskwatch session. Respect explicit pause, native approval, and existing delegation rules; this skill does not start agents, release prompts, or grant access.
