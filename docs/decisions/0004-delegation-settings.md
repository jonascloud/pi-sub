# 0004 — Delegation settings belong to the profile

Status: Accepted

## Decision

The user sets the worker model, thinking level and maximum concurrent executions with `/sub:settings`. The parent chooses the work to delegate, not its model or resource limit. Store these choices in the Pi profile, independent of Pi's own settings and the shared project.

Bind the model and thinking level to the task at creation. Require project trust and an exact, available choice; do not infer a default or silently substitute a model. Changing the model must not change an existing task’s queued execution or follow-up. Tell the parent the configured choice for new tasks at prompt preparation; resolve it again at creation. The task’s details show the actual assignment, even after a profile change.

Apply the concurrency limit at admission, not at task creation. Each parent session owns its slots. An increased limit admits waiting work immediately in the session that changed it. A decreased limit leaves active processes alone. Pending work waits until the active count is below the limit. Other sessions read the profile limit on their next successful `sub_task` call. The settings dialog shows both limits when they differ; viewing or cancelling it does not change admission.

## Rationale

Model choice identifies how a task should continue. Parallelism limits the resources in use now. Binding the former to the task and the latter to the coordinator lets each setting change without restarting or reassigning work. Task isolation and process ownership follow [0002](0002-process-lifetime-and-interruption.md).
