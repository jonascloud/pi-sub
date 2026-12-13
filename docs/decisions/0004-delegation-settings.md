# 0004 — Delegation settings belong to the profile

Status: Accepted

## Decision

The user approves a default and optional additional Pi model assignments in `/sub:settings`. Each approval names a provider, model ID and thinking level together. Search narrows the settings list without changing the action. Adding an approval keeps the default; making an approval the default keeps the previous one available. Changing a thinking level replaces only that approval. The parent chooses among approvals for each new task, not from the full provider registry. Omission selects the default; an explicit choice must match its complete label. Match labels against approvals without parsing model IDs or inferring aliases. This is a choice of Pi catalog entry, not control over routing inside a provider or a virtual model.

Store approvals together in the profile's `pi-sub-model.json`. The top-level choice is the default; `alternatives` is optional. Reject malformed or duplicate approvals. Check the original file under an exclusive staging file before replacing it so a stale dialog cannot restore a revoked approval. Save the independent concurrency limit separately.

Bind the model and thinking level to the task at creation. Require project trust and an exact, available choice; do not infer a default or silently substitute a model. Changing the model must not change an existing task’s queued execution or follow-up. List only usable approvals at prompt preparation and check the current profile and native registry again at creation. An unavailable default does not disable explicit alternatives. The task’s details show the actual assignment, even after a profile change.

Show context windows and Pi catalog input/output prices per million tokens, including tier thresholds. Treat missing or all-zero rates as unknown. Do not rank capabilities by price, infer a bill from catalog rates, or automatically escalate to a different model. The parent weighs the judgment needed, context kept out of its conversation and total expected cost, including verification and rework.

Apply the concurrency limit at admission, not at task creation. Each parent session owns its slots. An increased limit admits waiting work immediately in the session that changed it. A decreased limit leaves active processes alone. Pending work waits until the active count is below the limit. Other sessions read the profile limit on their next successful `sub_task` call. The settings dialog shows both limits when they differ; viewing or cancelling it does not change admission.

## Rationale

Model choice identifies how a task should continue. Parallelism limits the resources in use now. Binding the former to the task and the latter to the coordinator lets each setting change without restarting or reassigning work. Task isolation and process ownership follow [0002](0002-process-lifetime-and-interruption.md).
