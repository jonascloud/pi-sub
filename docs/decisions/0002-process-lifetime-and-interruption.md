# 0002 — Tasks own sessions; executions own processes

Status: Accepted

## Decision

A subagent is an assignment with one native Pi session. Each execution is a fresh short-lived process. At most one execution owns that session at a time. Each parent session admits at most four child processes at once to bound resource use without limiting the number of conversations. Further work waits for a process to exit. Paused tasks and tasks holding outcomes retain data, not workers or concurrency slots. Do not pool processes or reuse task sessions for unrelated work. Journals and reports are volatile working data owned by the active parent session, not an archive or automatic job recovery.

```text
queued -- admission --> active -- process exit --------------------> outcome
   |                      |                                             |
   | pause                | pause + process exit                        +-- message --> queued
   v                      v                                             +-- accept or stop --> removed
 paused <-----------------+
   +-- continue or message --> queued

active -- redirect + interrupted exit --> queued
```

The task owns either a queue position, the active execution, a pause or the current outcome. A settled outcome is a reply, blocking question or failure ([0003](0003-messages-not-child-ui.md)). Only the execution owns a process, draft and termination intent. Retries and automatic compaction remain native execution. Pausing and closing address the exact owned execution.

A failure is the outcome of one execution, not the end of its task. A crash, a non-zero exit, a provider error or a missing response leaves the journal as an interruption does, so the task stays open: a message continues its session and resends input the journal does not prove. Admission failures are the same; nothing ran. A lost or corrupt journal can prevent continuation. A journal that never existed loses nothing, so a first start may repeat. Nothing retries on its own: the parent receives the failure like a reply and decides.

Active redirection retains the correction, interrupts the old process, waits for closure and final capture, then queues a new process on the same session. It never injects input into a busy native session. A pause between these steps prevents restart and retains the correction. A final saved answer can precede process exit. If it wins the race with a correction, deliver the answer and reject the stale correction; it must not be replayed. If the outgoing execution fails, do not start the correction automatically. Report it as unsent, keeping the outgoing error and partial answer in that execution's report, not in the correction's answer. Only new saved native user entries prove input persistence, not streamed message events emitted before the write. Instructions without that evidence are retained after interruption or failure; transformed inputs may be conservatively replayed.

Aborting the parent stops the parent. Its children are separate work and keep running: an abort is most often the user interjecting, and stopping work as a side effect would have to be undone by someone. A parent abort neither closes admission nor changes any child’s state.

An aborted parent stays stopped. Replies and failures that arrive while it is idle post into the conversation without waking it, so the user sees them immediately and they precede the next prompt in order. Automatic wake resumes on the next interactive or RPC input.

The control tool takes an explicit selection of task IDs or `all: true`; an omitted target never means all. Resolve the whole selection before changing any task. Pausing requests native SIGTERM shutdown, escalates to SIGKILL on a bounded deadline and awaits exit.

The user has one emergency command, `/sub:stop`. Stop execution, not the sessions. Pause all active and queued tasks as one selection before any process can exit and admit more work. Interrupt the parent so its current plan cannot undo the stop. Wait for parent settlement and worker exit before accepting a new instruction. Report the newly paused IDs and any final outcomes to the next turn without waking the parent.

The parent owns subsequent decisions. One task pause suffices regardless of who initiated it. A message resumes its session with a correction; an explicit continue without pending instructions supplies a generic continuation prompt. This synthetic prompt is never an instruction to replay. New assignments can start immediately. There is no global release that could resume an unrelated task or outrun a correction.

Retaining an outcome requires no acknowledgement or cleanup call. Delivery never removes the task. Queueing a follow-up supersedes the previous reply immediately, even when no execution slot is free. A new execution produces a fresh report ID ([0007](0007-bounded-report-cache.md)). The parent may replace or discard an outcome only on a later turn than delivery ([0003](0003-messages-not-child-ui.md)). Acceptance requires every selected task to have such an outcome.

A parent stop can also cancel active work. If the journal shows a final answer or failure instead of an interruption, keep that task and return its outcome alongside the cancellations. Acceptance and completed stops remove live tasks and unlink their journals after final capture; cached reports survive until eviction or runtime teardown. There are no idempotent task receipts.

Keep all continuable conversations addressable by ID. Admission, automatic delivery and widget rendering use only the live subset: queued, active or paused work and outstanding deliveries. Delivery folds a task out of this set, not out of the session. A follow-up brings it back. Maintain token totals as counts change, rather than replaying dormant sessions. There is no implicit expiry or total journal quota.

After every execution, read final saved native entries, including late shutdown usage. Replace the task's cumulative usage snapshot; never add successive snapshots of the same journal. If final usage cannot be read, retain the confirmed pre-execution snapshot. Charge the growth of each confirmed snapshot once, independent of acceptance: delivered replies need no acceptance, so tying usage to task removal would leave most work uncharged. Pi exposes parent usage only through tool results, so charged usage waits for the next subagent tool result. Confirmed usage outlives task removal. Shutdown, reload and session replacement terminate owned executions without model-managed collection, then dispose of the report cache and the temporary workspace. Reopening parent history does not restore tasks or artifacts. Already-delivered text remains ordinary conversation history, and project changes are untouched. Hard crashes may leave temporary files; no background collector is introduced.

## Native boundaries

Process exit is decisive for execution lifetime, not success or semantic task completion. A zero exit code can accompany a native provider error. Require new native response evidence and inspect exit/error information; do not return a restored old answer as new output. When interrupted, distinguish a final saved failure from an attempt Pi has already removed from context for recovery. Only the latter is resumable as a pause.

Continuation restores saved native history and issues another request. It does not resume an interrupted request, retain extension memory, roll back side effects or guarantee exactly-once actions. Interruption before any journal was created still permits a genuine first start.

An abort is observed only as `agent_settled.aborted`. Bare RPC `abort` has no extension event when the parent is idle, and raw TUI input precedes focused components, so an idle Escape cannot be told from one closing a selector, dialog or autocomplete menu: an idle parent has nothing to stop, and replies wake it as usual. No abort signals are watched, and no parent RPC transport interception or SDK patch is introduced.

## Rationale

Physical process ownership removes child idle inference, heartbeat polling and input/settlement handshakes. The coordinator manages bounded executions and result transfer, not native conversation internals or a second agent engine.
