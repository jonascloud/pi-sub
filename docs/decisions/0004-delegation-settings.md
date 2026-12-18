# 0004 — Subagent models follow Pi’s session scope

Status: Accepted

## Decision

Subagents use the models the user has already configured in Pi, with no separate approval file, command or default model. Allowed models come from `ctx.scopedModels` (Pi’s `/scoped-models`, `enabledModels` setting and `--models` CLI flag), plus the active session model (`ctx.model`) if it is not already in the scope. When no scope is configured, only the active session model is allowed — never the full available catalog.

Each available scoped entry either pins a specific thinking level (for example `provider/model:high`) or leaves thinking open to every level supported by that model. Repeated entries in `ctx.scopedModels` for the same model union their supported thinking levels. If a model appears in `ctx.scopedModels`, its pinned thinking constraints are not widened by `ctx.model`.

The parent explicitly specifies both `model` (exact `provider/model`) and `thinking` (exact allowed thinking level) on every `sub_task` call. Match both against the current allowed set without parsing model IDs, inferring aliases or substituting a fallback. This is a choice of Pi catalog entry, not control over routing inside a provider or a virtual model.

Bind the model and thinking level to the task at creation. Require project trust and an exact, currently available assignment. List only usable models and levels at prompt preparation, and recheck `ctx.scopedModels`, `ctx.model` and `ctx.modelRegistry.getAvailable()` again at task creation. Changing the session model or scope affects only new tasks, never an existing task’s queued execution or follow-up. The task’s details show its actual assignment even after the session changes.

Show context windows and Pi catalog input/output prices per million tokens, including tier thresholds. Treat missing or all-zero rates as unknown. Do not rank capabilities by price, infer a bill from catalog rates, or automatically escalate to a different model. The parent weighs the judgment needed, context kept out of its conversation and total expected cost, including verification and rework.

## Rationale

Pi already owns model authentication, scoping and session selection. Deriving subagent permissions from the active model and session scope removes duplicate configuration, lets single-model delegation work immediately, avoids default-model bias and allows the parent to calibrate thinking effort per task without multiplying approval entries. Binding each task to its original assignment lets the user switch models or change scope without silently redirecting an existing conversation. Task isolation and process ownership follow [0002](0002-process-lifetime-and-interruption.md).
