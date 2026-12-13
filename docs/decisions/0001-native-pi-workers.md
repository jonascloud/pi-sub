# 0001 — Coordinate native Pi executions

Status: Accepted

## Decision

The parent needs local conclusions without accumulating every search, log and draft. Assign a coherent area of work to one independently continuable context. Keep that context where the investigation happens; return findings and ask the same session about later implications. The parent owns synthesis across areas and the conversation with the user. This separation is useful even with identical models. Smaller parent context does not imply less total inference or lower latency.

Build a small coordinator around the native single-shot CLI: `pi --mode json --print --session <file>`. Send the instruction over stdin. Pi owns sessions, conversation history, tools, compaction, retries and restoration. The coordinator owns subagent model selection, task admission, process ownership and compact presentation.

All work is asynchronous. Waiting observes an existing task, not a separate foreground runner. Native JSON events show progress; process exit ends an execution. Output is progress only and the saved journal is the result, so draining after exit is bounded: a descendant holding an inherited pipe cannot keep an execution open.

## Rationale and consequences

The process boundary replaces our in-process framework, not merely its executor. Do not introduce session construction, provider replay, transcript reconstruction, role presets, turn loops, budgets or a service/event platform.

Each continuation pays process startup and reloads native resources. In-memory extension state does not survive. An explicitly loaded native extension checks the assigned provider, model and thinking before requests, including native thinking clamps. It uses public hooks and abort, not SDK patches or private fields.

Children use native Pi configuration; parent-only runtime registrations are not inherited. Process separation is not a filesystem sandbox. Task/session lifetime is defined in [0002](0002-process-lifetime-and-interruption.md).
