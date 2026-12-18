# 0003 — Messages, not interactive child UI

Status: Accepted

## Decision

Use ordinary saved replies for questions and answers. The child knows when it needs a decision. Only the parent knows when the assignment is complete. A reply ends an execution, not the conversation ([0002](0002-process-lifetime-and-interruption.md)).

At execution end classify a failure as `failed`, a successful reply starting with the literal `NEEDS_INPUT:` as `question`, and other replies as `ready`. Never classify drafts, punctuation or a partial answer from a failed run. A missed marker can delay delivery; an unnecessary one can cost a parent turn. Neither affects the ability to follow up.

## Delivery and observation

The current outcomes are the inbox. Each records the parent turn of its first delivery. Handing the result or its reference to Pi counts as delivery, not proof it was read or resolved. A tool return, boundary message and idle notification all consume the same novelty. A follow-up replaces the outcome; a late handoff must not consume its replacement. No second queue, cursor or model acknowledgement is required.

All tool calls in a single assistant response are planned together. Sequential execution is not another opportunity to decide. At `turn_start` rotate a private identity; only a delivery under an earlier identity permits the parent to replace or discard that outcome. This protects replies that arrive between a decision and its execution as well as replies delivered by an earlier call in the same response. Re-reading a result does not move its first delivery. No turn identity crosses the model boundary.

- **Inspect** (`sub_inspect`) returns the selected snapshots in order, even after delivery.
- **Wait** (`sub_wait`) joins exactly the selected tasks with one deadline. Ordinary replies wait for the group. A new question or failure, a pause, timeout or user steering returns early. Return all `states` in request order and only unseen results in `updates`, each identified by task ID. A delivered question stays visible without repeating its text or waking the same join again. Freeze this distinction in oversized handoffs too ([0007](0007-bounded-report-cache.md)). Waiting never closes a task, so the last child to ask a question is as reachable as the first.
- **Report** (`sub_report`) pages a frozen report by ID without task arguments.
- **Control** (`sub_control`) pauses, continues or stops explicit task IDs. Stopping a settled task requires its outcome to have been delivered before this turn.

Batch outstanding replies into one persisted message at native turn boundaries, or flush them before a new user run starts (`before_agent_start`). Natural continuation satisfies a boundary batch's continuation request. Coalesce idle arrivals once per event-loop turn without polling or debounce. Native dialogs defer delivery until they close. After a parent abort, idle arrivals still post silently (`triggerTurn: false`) without waking the parent until explicit input.

Steering reaches the parent only after its current tools finish. It releases every wait without stopping children. Pi announces neither the queueing nor the withdrawal of a steering message, so an open wait checks for it while one is expected. Aborting remains an interruption.

## Nested calls

Expose only `sub_task` and `sub_report` as Pi `direct` tools. A script can construct assignments and process frozen evidence. Neither operation takes delivery. Keep waiting, inspection, follow-ups and control `model-only`: nested results go to the caller, not the parent transcript. A script that filters a result or fails after observing it must not suppress a new reply or enable its replacement. Once started, a task belongs to the parent session, not the script.

Bound one decision to eight successful starts across direct and nested calls. A short loop can otherwise enqueue arbitrary work despite the four-process limit ([0002](0002-process-lifetime-and-interruption.md)). Allow two waves of workers per decision; reject further starts individually without rolling back earlier ones. This is neither a session quota nor a spending limit.

## Instructions and presentation

Keep guidance in a stable system-prompt section and operation-specific tool contracts. Task state belongs in conversation, not the cached prompt prefix. Record a user stop as a bounded event with the newly paused task IDs. This gives the next parent turn a precise selection without repeating the event on later requests. The model list reflects Pi's current session scope and catalog ([0004](0004-delegation-settings.md)), never individual task requests or token counters. Some providers resend the whole conversation uncached when the prefix changes. The parent frames the problem and integrates the work. Delegate independently useful results, not individual files or steps. Group related investigation when it avoids repeated setup and synthesis. Briefings give scope, success criteria and decisive context, not another copy of native instructions.

Keep investigation history in the session that can use it. Lead with the conclusion, implications and strongest evidence. Give precise references, verification and material uncertainty. The parent integrates supported conclusions and checks gaps, conflicts and high-impact assumptions. A related question belongs with the same child; a change in the shared files may require a fresh check. Do not treat model identity as a substitute for evidence.

Distinguish three ways to return to work: inspect the current result by task ID, page the frozen evidence by report ID, or ask the session to reason again with a message. Only the last starts another execution. Inspection can show previously delivered results even in a batch overview; notification and waiting spend context only on new outcomes.

Task and report IDs use a random decimal namespace and a local sequence. This keeps repeated references compact and makes accidental reuse across runtime changes unlikely. The UI shows the task sequence, not a shared prefix. Only the full ID addresses a task.

Derive at most eight task diagnostics from the handoff, even if thousands of short states fit in the model envelope. Count all statuses; prioritize new questions, failures and answers in previews, without reordering the model payload. Expansion renders known payloads as multiline replies and preserves unrecognized text. Details never archive another full copy or pending instructions. The widget shows outstanding work, prioritizing new questions, failures and pauses. Live and recorded rows share one layout. Show the assigned model, not the current session model. Delivery folds an outcome into a count. Rendering neither acknowledges nor accepts work. Streamed activity changes can refresh the widget without evaluating joins.

## Native boundaries

Child widgets, titles, editor changes and dialogs are not forwarded. Print mode has no interactive UI and cannot expose every attempted prompt. Native defaults return `false` for `confirm` and `undefined` for `select`, `input` and `editor`. Extensions must honor denial, cancellation and `ctx.hasUI`. A dialog without a new saved assistant reply is not a successful execution. Never approve automatically, forward permission decisions to an LLM or patch SDK UI objects. Process separation is not a sandbox.
