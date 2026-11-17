# 0004 — One subagent model per profile

Status: Accepted

## Decision

The user chooses one provider, model and thinking level with `/sub:model`. The parent decides what to delegate, not which model should do it. The choice belongs to the Pi profile, independent of the parent session's model and cycling scope. Store it in a dedicated file so pi-sub can update it without rewriting Pi's settings or a shared project's configuration.

Task creation requires project trust and an exact, available model and thinking level. Do not infer a default or fall back to another execution. Bind the choice before queueing, not when a worker gets a slot: changing the model affects new tasks immediately, never an existing task's next execution.

## Rationale

One explicit choice makes delegation predictable without ranking models or classifying each assignment. It selects the worker configuration, not a shared session or a concurrency limit. Task isolation and parallelism still follow [0002](0002-process-lifetime-and-interruption.md).
