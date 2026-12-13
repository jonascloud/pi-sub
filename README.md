# pi-sub

A small coordinator for native [Pi](https://pi.dev) subagents. Pi owns conversation history, tools, compaction and retries; pi-sub owns subagent model selection, task and process lifetime, and compact presentation.

A **task** owns a native Pi session. Each **execution** is a fresh `pi --mode json --print` process on that session. A reply, a question or a failure ends the execution, not the conversation. Follow up by task ID without starting over. Only active tasks hold a process.

## Install

Requires Pi 1.5-compatible host packages and Node.js 22.19 or newer:

```sh
pi install git:github.com/jonascloud/pi-sub
```

Use `/reload` after installation or source changes.

## Settings

Open `/sub:settings` to configure delegation for your Pi profile:

- **Model** — choose the model and thinking level for new tasks. Existing tasks, including queued tasks and follow-ups, keep their original choice. The picker is independent of the parent model and its cycling scope; delegation requires an explicit, available model.
- **Max. parallel tasks** — the number of child executions one parent session may run at once (default: 4). Raising it admits waiting work immediately in the current session. Lowering it lets running work finish; no new execution starts until a slot is free.

If the session limit differs from the profile limit, `/sub:settings` shows both. Opening or cancelling settings does not apply the profile limit; a session picks up changes saved elsewhere on its next successful `sub_task` call.

Use `/sub:settings sonnet` to go directly to models matching `sonnet`. The model and limit are stored independently in the Pi profile (`pi-sub-model.json` and `pi-sub-limit.json`); an existing model selection needs no migration.

## Parent tools

| Tool | Purpose |
| --- | --- |
| `sub_task` | Start work with `prompt` and an optional `description`. Returns the task ID and state immediately. |
| `sub_message` | Send `{ id, message }` to the same session. A correction replaces active work after its process closes. |
| `sub_result` | Inspect, wait, finish or read a report. |
| `sub_control` | Pause, continue or stop explicit `ids` or `all: true`. Stop discards tasks without undoing their work. New outcomes that beat a stop remain available. |

Delegate a result you can specify and verify more cheaply than producing it yourself, or one that shortens the critical path. Keep framing and integration with the parent. Group related investigation in one child; use multiple children for independently useful results, not just because slots are free. Give overlapping edits to a single writer.

Start tasks and carry on with independent work. Replies arrive automatically at a safe turn boundary or wake an idle parent. If the next decision depends on outstanding work, wait for just those tasks:

```js
sub_result({ ids: [a, b], wait: true })
// { states: ["question", "active"],
//   updates: [{ id: a, response: "NEEDS_INPUT: Which API version?" }] }

// On the next model turn:
sub_message({ id: a, message: "Use v2." })
sub_result({ ids: [a, b], wait: true })
```

**Wait** returns one state per ID in order and only new outcomes in `updates`. A group normally waits until every child replies or fails. A new failure or blocking question from a selected child returns the group early. Children signal a blocking question by starting their final reply with `NEEDS_INPUT:`. A delivered question remains a `question` until superseded, but does not interrupt another wait. A pause, user steering or the shared `timeout` (default 30 seconds) also releases the wait without stopping work.

**Inspect** with `sub_result({ ids: [a, b] })` to see current snapshots, including previously delivered replies. A tool return counts as delivery, just like an automatic message. Neither closes the conversation. Use distinct IDs, including for a single task (`[a]`). Unknown or removed IDs are errors.

**Finish** with `sub_result({ ids: [a, b], finish: true })` only to give up further contact. This is optional, never combined with waiting, and succeeds for the whole group or none. Each current outcome must have been delivered before this model turn. A successful finish confirms IDs and acceptance without repeating the replies.

**Follow up** with a message. The parent can redirect queued or active work and resume work it paused. If a reply or failure arrives after the parent planned the message, the message is rejected. All calls in one assistant response share a decision: observing a new outcome and replacing or removing it requires two turns, even when Pi executes the calls sequentially.

If a saved answer wins the race with a correction, the answer stands and the correction is rejected. If the outgoing execution fails while winding down, the correction is marked unsent. Its report contains the previous error and any partial answer, not an answer to the correction.

### Reports

Small replies arrive inline. A report over 2 KiB carries at most 512 bytes of response and 240 bytes of error in the handoff. Failures and shortened answers link directly to their individual reports.

If the whole handoff exceeds 8 KiB, the parent gets a summary and previews of new outcomes: blocking questions and failures in `attention`, then successful findings in `answers`. The budget goes to covering more tasks before expanding any one preview. Compare `attentionCount` and `answerCount` with the respective array lengths to spot omitted outcomes. Read an individual report for more evidence on one task, or the batch report for the original handoff. A stored wait keeps its ordered `states` and new `updates`.

Page with `sub_result({ report: id, offset: 0, limit: 4096 })`. Offsets are zero-based UTF-8 byte boundaries. Pages contain plain text and the next offset. Limits are 4–4096 bytes (default 4096).

Reports survive task removal, not cache eviction or runtime teardown. The parent keeps 16 MiB of UTF-8 payloads in FIFO order. Reads do not refresh entries. Temporary files protect pending deliveries and hold oversized reports. An expired reference returns “Report no longer available”. Preserve material findings before eviction, session change or reload. See [report lifetime](docs/decisions/0007-bounded-report-cache.md).

## Pause and continue

Aborting the parent, for example with Escape, stops only the parent. Children keep running; their replies wait and do not wake the parent until your next prompt. To stop children, pause them:

```text
/sub:pause [task-id]
/sub:continue [task-id]
/sub:stop [task-id]
```

For these slash commands, omitting the ID means all applicable tasks. The model tool `sub_control` has no implicit target: the whole selection is checked before any task is changed. `/sub:pause` without an ID stops everything: it pauses every child and aborts the parent. In RPC, send `prompt("/sub:pause")`.

**Only you can release a user pause**, using `/sub:continue`. The parent can inspect the task and read its reports, but cannot resume, replace or remove it. You can still discard it with `/sub:stop`. If an answer or failure arrives during shutdown, releasing the pause leaves that outcome in place without starting another execution. Inspections mark held tasks with `operatorPaused: true`; waits list their IDs in `operatorPaused` when applicable.

Pausing terminates the process (SIGTERM, then SIGKILL) and continuation restarts it on the same session. It does not undo writes or external effects.

A failed execution leaves its task open. The parent receives the failure like a reply, and a message continues the session, resending instructions that never reached it. Nothing retries on its own. A lost or corrupt journal can prevent continuation.

Removing a task discards its native journal, not its cached reports. Shutdown, reload and session replacement close all executions and delete the temporary workspace; reopening a saved conversation starts without tasks.

## Views and usage

The UI labels tasks by creation number (e.g. `#2`). Use the full ID from the expanded view for commands. Grouped results show status counts and up to eight task previews, prioritizing new questions, failures and answers. Expand for the delivered text, including multiline replies, and the IDs, execution details and usage of the previewed tasks.

The widget above the editor shows queued, active and paused work, operator holds and outcomes awaiting delivery. Delivered conversations without a hold fold into a count and remain available by ID until explicitly closed or the runtime ends; the summary shows native `↑input ↓output` tokens of all subagents.

Usage is read from each child's saved journal after every execution and charged to the parent session with the next subagent tool result, independent of acceptance. Pi offers extensions no other way into session totals, so work confirmed after a session's last subagent tool result is missing from them.

## Boundaries

- Children load normal Pi resources from the same profile and working directory, including `AGENTS.md` and project context, but not the parent's conversation, runtime-only registrations or tool filters. The delegation tools are excluded to prevent recursion.
- `--approve` conveys project trust, **not** approval of individual tools. Children have no interactive UI: `confirm` returns `false` and other dialogs return `undefined`. The parent model cannot grant human authorization.
- Separate processes are not a filesystem sandbox. Interruption and replay do not guarantee exactly-once external effects.
- Process exit is not success: a reply requires a new saved assistant response.

## Development

Clone the repository and install its dependencies. To load the local checkout in Pi, run `pi install /absolute/path/to/pi-sub`.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run format:check
```

Tests include real parent/child Pi processes with a synthetic local provider and no paid model calls. They do not establish instruction compliance or token savings with real models.

The [architectural decisions](docs/decisions/) record the contracts behind this behavior. Code is [MIT licensed](LICENSE).
