# pi-sub

Delegate an investigation without bringing its entire working context into your [Pi](https://pi.dev) conversation. The parent keeps the goals, decisions and synthesis. Each child has its own native Pi session and can answer follow-up questions about the same work.

For example, ask two children to investigate separate rollout histories. The parent needs the live versions and the evidence for a common rollback, not both logs. If a later question concerns an earlier release, ask the same children. They can use their histories and check what has changed.

A **task** owns the session. Each **execution** runs a fresh `pi --mode json --print` process. A reply, question or failure ends the execution, not the conversation. Each parent session runs up to four child processes at once. Additional work waits in the queue. Pi owns history, compaction, tools and retries; a follow-up is not a guarantee of exact recall or a cache hit.

## Install

Requires Pi 1.5-compatible host packages and Node.js 22.19 or newer:

```sh
pi install git:github.com/jonascloud/pi-sub
```

Use `/reload` after installation or source changes.

## Models

Subagents use Pi's own model setup — there is no separate approval file or default subagent model:

- **Default (no scope configured):** Only your active session model is allowed, so delegation works out of the box without opening the full provider catalog.
- **Multiple models:** Configure Pi's `/scoped-models`, `enabledModels` or `--models`. Every available scoped model — plus your active `/model` if you switched outside the scope — becomes available to new subagent tasks.
- **Thinking levels:** Unless a scope pattern pins a thinking level (for example `openai-codex/gpt-6.2-sol:medium`), the parent chooses any level supported by that model per task.

The parent sees each allowed model with its allowed thinking levels, context size and Pi catalog prices per million input/output tokens, including longer-input tiers. These are estimates, not a spending limit or a bill. A cheaper model can cost more overall if the parent must redo the work. Changes to `/model` or `/scoped-models` affect new tasks only, not queued work or follow-ups.

## Parent tools

| Tool | Purpose |
| --- | --- |
| `sub_task` | Start work with `prompt`, exact `model`, `thinking` and optional `description`. Returns the task ID and state immediately. |
| `sub_message` | Send `{ id, message }` to the same session. A correction replaces active work after its process closes. |
| `sub_wait` | Wait for selected `ids` with optional `timeout` (default 30s). Returns ordered `states` and only new `updates`. |
| `sub_inspect` | Inspect current snapshots for selected `ids` without waiting, including previously delivered replies. |
| `sub_report` | Page a cached report by `report` ID, optional UTF-8 byte `offset` and `limit`. |
| `sub_control` | Pause, continue or stop explicit `ids`. Stop discards tasks without undoing their work. New outcomes that beat a stop remain available. |

Every `sub_task` call specifies an exact allowed `provider/model` and an allowed `thinking` level. There is no default model, fuzzy matching or automatic fallback. For example:

```js
sub_task({
  model: "openai-codex/gpt-6.1-terra",
  thinking: "medium",
  description: "Audit north rollout",
  prompt: "Read north.log. Return the last two LIVE records verbatim, with line numbers."
})
```

Delegate a coherent question when the findings matter more than the investigation history. Share paths, relevant decisions, constraints and what a good answer must establish. Use separate children for independent results and one writer per area. Check conflicts and consequential assumptions rather than repeating the investigation.

Start tasks and carry on with independent work. Replies arrive automatically at a safe turn boundary or wake an idle parent. If the next decision depends on outstanding work, wait for just those tasks:

```js
sub_wait({ ids: [a, b] })
// { states: ["question", "active"],
//   updates: [{ id: a, response: "NEEDS_INPUT: Which API version?" }] }

// On the next model turn:
sub_message({ id: a, message: "Use v2." })
sub_wait({ ids: [a, b] })
```

**Wait** (`sub_wait`) returns one state per ID in order and only new outcomes in `updates`. A group normally waits until every child replies or fails. A new failure or blocking question from a selected child returns the group early. Children signal a blocking question by starting their final reply with `NEEDS_INPUT:`. A delivered question remains a `question` until superseded, but does not interrupt another wait. A task pause, user steering or the shared `timeout` (default 30 seconds) also releases the wait.

**Inspect** with `sub_inspect({ ids: [a, b] })` to see current snapshots, including previously delivered replies. A tool return counts as delivery, just like an automatic message. Neither closes the conversation. Use distinct IDs, including for a single task (`[a]`). Unknown or removed IDs are errors.

**Control** with `sub_control({ ids: [a, b], action })` to `pause`, `continue` or `stop` selected tasks. Stopping a settled task requires its outcome to have been delivered before this model turn and discards the task and its journal without undoing work. No cleanup call is required when you simply want to keep results.

**Follow up** with `sub_message({ id, message })` for new reasoning or changes. Reuse the task that knows the area; include any decisions or changes it has not seen. The parent can redirect queued or active work and resume paused work. If a reply or failure arrives after the parent planned the message, the message is rejected. All calls in one assistant response share a decision: observing a new outcome and replacing or removing it requires two turns, even when Pi executes the calls sequentially.

If a saved answer wins the race with a correction, the answer stands and the correction is rejected. If the outgoing execution fails while winding down, the correction is marked unsent. Its report contains the previous error and any partial answer, not an answer to the correction.

### Codemode

With Pi's `codemode` enabled, scripts can start tasks and read reports. For example, given two allowed model IDs in `modelsToCompare` that both support `low`:

```js
const prompt = await tools.read({ path: "review-prompt.md" });
return await Promise.allSettled(modelsToCompare.map(model =>
  tools.sub_task({ model, thinking: "low", prompt, description: model })
));
```

Each successful start returns `{ id, status }` immediately. One assistant turn can start up to eight new tasks across direct calls and scripts; four workers can run concurrently. Excess starts fail individually. A failed script does not undo successful starts. Return the IDs and avoid blindly retrying a batch.

Use `sub_wait`, `sub_inspect`, `sub_message` and `sub_control` directly from the parent, outside scripts. Replies still arrive automatically. Given a report ID, `await tools.sub_report({ report })` returns `{ id, bytes, offset, text, next? }`. Pass `next` as the next byte offset until absent. Reading a page does not consume an outcome.

### Reports

Use the task ID to revisit an answer without starting an execution. Each task retains up to 2 KiB of its current answer independently of report eviction. Longer replies initially carry a 512-byte preview. Failures include up to 240 bytes of error. Failures and shortened answers link to the original execution report when available.

An oversized handoff (over 8 KiB) includes a summary and a report for the original batch. Look for new questions and failures in `attention`, then findings in `answers`. An explicit inspection can also show `previous` results; a wait never repeats them. Compare each array with its count (`attentionCount`, `answerCount`, `previousCount`) for omissions. A stored wait preserves the ordered `states` and new `updates`.

Page with `sub_report({ report: id, offset: 0, limit: 4096 })`. Offsets are zero-based UTF-8 byte boundaries. Pages contain plain text and the next offset. Limits are 4–4096 bytes (default 4096).

Reports survive task removal, not cache eviction or runtime teardown. The parent keeps 16 MiB of UTF-8 payloads in FIFO order. Reads do not refresh entries. Temporary files protect fresh reports through the parent's next turn and hold oversized reports. An expired reference returns “Report no longer available”. Preserve material findings before eviction, session change or reload. See [report lifetime](docs/decisions/0007-bounded-report-cache.md).

## Interrupting work

**Escape** interrupts the parent only. Children keep working. Their replies appear in the conversation without waking the parent until your next prompt.

**`/sub:stop`** interrupts the parent and stops running and queued children in this session. Send the command on its own, without arguments. In RPC, use `prompt("/sub:stop")`.

Then talk to the parent as usual. For example: “Let’s review the migration risks before changing any files.” The parent decides which tasks to resume, redirect or discard. A new prompt does not automatically restart the children. You don’t need a second command or any task IDs.

The command stops execution, not the conversation. Interrupted tasks show `pause`. A final reply or failure that arrives during shutdown stands. Previously paused tasks stay paused. The parent can still start new work. Nothing rolls back writes or external effects.

A failed execution leaves its task open. The parent receives the failure like a reply, and a message continues the session, resending instructions that never reached it. Nothing retries on its own. A lost or corrupt journal can prevent continuation.

Removing a task discards its native journal, not its cached reports. Shutdown, reload and session replacement close all executions and delete the temporary workspace; reopening a saved conversation starts without tasks.

## Views and usage

The widget and collapsed transcript use the same compact rows:

```text
gpt-6.1-terra cmd    0:05 #1 Audit deployment history
gpt-6.2-sol   ask    1:08 #2 Verify migration
```

The clock shows minutes and seconds, then hours and minutes (`1h08`). Grouped results show status counts and up to eight task previews, prioritizing new questions, failures and answers. Expand for multiline replies, full task IDs, provider, model, thinking level and usage.

The widget above the editor shows queued, active and paused work and outcomes awaiting delivery. Delivered conversations fold into a count and remain available by ID until explicitly closed or the runtime ends; the summary shows native `↑input ↓output` tokens of all subagents.

Usage is read from each child's saved journal after every execution and charged to the parent session with the next subagent tool result, independent of task removal. Pi offers extensions no other way into session totals, so work confirmed after a session's last subagent tool result is missing from them.

## Boundaries

- Model selection applies to Pi catalog entries, not to the underlying infrastructure of a provider or virtual model. Scope and select only providers and routers you trust.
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
