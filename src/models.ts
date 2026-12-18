import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type ModelCostRates,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ModelChoice {
  provider: string;
  model: string;
  thinking: ThinkingLevel;
}

interface AllowedModel {
  id: string;
  model: Model<Api>;
  levels: ThinkingLevel[];
}

export function modelLabel(choice: {
  provider: string;
  model: string;
  thinking: string;
}): string {
  return `${choice.provider}/${choice.model}:${choice.thinking}`;
}

/**
 * Derive allowed subagent models from Pi's session scope and active model,
 * rechecked against the live available registry.
 */
function allowedModels(ctx: ExtensionContext): AllowedModel[] {
  const keyOf = (model: Model<Api>) => `${model.provider}\0${model.id}`;
  // Undefined pin means every supported thinking level of that model is allowed.
  const scope = new Map<string, Set<ThinkingLevel | undefined>>();
  for (const { model, thinkingLevel } of ctx.scopedModels ?? []) {
    const key = keyOf(model);
    let pins = scope.get(key);
    if (!pins) {
      pins = new Set();
      scope.set(key, pins);
    }
    pins.add(thinkingLevel);
  }
  if (ctx.model && !scope.has(keyOf(ctx.model))) {
    scope.set(keyOf(ctx.model), new Set([undefined]));
  }

  const available = new Map(
    ctx.modelRegistry.getAvailable().map((model) => [keyOf(model), model]),
  );
  const allowed: AllowedModel[] = [];
  for (const [key, pins] of scope) {
    const model = available.get(key);
    if (!model) continue;
    const levels = getSupportedThinkingLevels(model).filter(
      (level) => pins.has(undefined) || pins.has(level),
    );
    if (levels.length)
      allowed.push({ id: `${model.provider}/${model.id}`, model, levels });
  }
  if (!allowed.length)
    throw new Error(
      "No available model for subagents. Select a model with /model or /scoped-models.",
    );
  return allowed;
}

export function resolveModel(
  ctx: ExtensionContext,
  requestedModel: string,
  requestedThinking: string,
): ModelChoice {
  const allowed = allowedModels(ctx);
  const selected = allowed.find((entry) => entry.id === requestedModel);
  if (!selected)
    throw new Error(
      "Model not allowed. Use an exact listed provider/model. Only the user can change allowed models with /scoped-models or /model.",
    );
  const thinking = selected.levels.find((level) => level === requestedThinking);
  if (!thinking)
    throw new Error(
      `Thinking level "${requestedThinking}" is not allowed for ${selected.id}. Allowed: ${selected.levels.join(", ")}.`,
    );
  return {
    provider: selected.model.provider,
    model: selected.model.id,
    thinking,
  };
}

function tokens(n: number) {
  return n % 1000 === 0 ? `${n / 1000}k` : String(n);
}

function catalogInfo({ contextWindow, cost }: Model<Api>) {
  const rates = ({ input, output }: ModelCostRates) =>
    input || output ? `${input}/${output}` : "?";
  const parts = [
    `${contextWindow ? tokens(contextWindow) : "?"} context`,
    cost ? rates(cost) : "?",
  ];
  for (const tier of cost?.tiers ?? [])
    parts.push(`>${tokens(tier.inputTokensAbove)}: ${rates(tier)}`);
  return parts.join(", ");
}

/** Descriptive only. Task creation rechecks the session scope and registry. */
export function modelGuidance(ctx: ExtensionContext): string {
  const allowed = allowedModels(ctx);
  return [
    "Allowed models for new tasks (provider/model (thinking); Pi catalog USD per million input/output tokens, ? unknown):",
    ...allowed.map(
      ({ id, model, levels }) =>
        `${id} (${levels.join("/")}) — ${catalogInfo(model)}`,
    ),
  ].join("\n");
}
