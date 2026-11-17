import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export interface ModelChoice {
  provider: string;
  model: string;
  thinking: ThinkingLevel;
}

const configPath = () => join(getAgentDir(), "pi-sub-model.json");

function loadModel() {
  const path = configPath();
  let data: string;
  try {
    data = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `Cannot read ${path}: ${String(error)}. Check the file and run /sub:model.`,
      { cause: error },
    );
  }
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("expected an object");
    const { provider, model, thinking } = value as Record<string, unknown>;
    const nonempty = (s: unknown): s is string =>
      typeof s === "string" && s.trim().length > 0;
    if (!nonempty(provider) || !nonempty(model) || !nonempty(thinking))
      throw new Error("expected provider, model and thinking strings");
    return { provider, model, thinking };
  } catch (error) {
    throw new Error(
      `Invalid model configuration in ${path}: ${String(error)}. Run /sub:model to replace it.`,
      { cause: error },
    );
  }
}

function saveModel(choice: ModelChoice): void {
  const path = configPath();
  mkdirSync(getAgentDir(), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(choice, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function resolveModel(ctx: ExtensionContext): ModelChoice {
  const choice = loadModel();
  if (!choice)
    throw new Error(
      "No subagent model configured. Run /sub:model to select one.",
    );
  const model = ctx.modelRegistry
    .getAvailable()
    .find((m) => m.provider === choice.provider && m.id === choice.model);
  if (!model)
    throw new Error(
      `Subagent model ${choice.provider}/${choice.model} is unavailable. Check model availability or run /sub:model to select another.`,
    );
  const thinking = getSupportedThinkingLevels(model).find(
    (level) => level === choice.thinking,
  );
  if (!thinking)
    throw new Error(
      `Subagent model ${choice.provider}/${choice.model} does not support thinking level ${choice.thinking}. Run /sub:model to select a supported level.`,
    );
  return { ...choice, thinking };
}

export async function configureModel(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (!ctx.hasUI) throw new Error("/sub:model requires an interactive UI.");
  let current: ReturnType<typeof loadModel>;
  try {
    current = loadModel();
  } catch (error) {
    ctx.ui.notify(String(error), "warning");
  }
  const models = ctx.modelRegistry.getAvailable();
  if (!models.length) {
    ctx.ui.notify(
      "No models available. Configure a provider and try /sub:model again.",
      "warning",
    );
    return;
  }
  const currentLabel = current
    ? `${current.provider}/${current.model}:${current.thinking}`
    : "not configured";
  const filter = args.trim().toLowerCase();
  const label = (m: (typeof models)[number]) => `${m.provider}/${m.id}`;
  const currentModel = (m: (typeof models)[number]) =>
    m.provider === current?.provider && m.id === current.model;
  const matches = models
    .filter((m) => label(m).toLowerCase().includes(filter))
    .sort(
      (a, b) =>
        Number(currentModel(b)) - Number(currentModel(a)) ||
        label(a).localeCompare(label(b)),
    );
  if (!matches.length) {
    ctx.ui.notify(`No available models match "${args.trim()}".`, "info");
    return;
  }
  const labels = matches.map(label);
  const selected = await ctx.ui.select(
    `Subagent model (current: ${currentLabel})`,
    labels,
  );
  if (selected === undefined) return;
  const model = matches[labels.indexOf(selected)];
  if (!model)
    throw new Error(
      "Selected model is no longer available. Run /sub:model again.",
    );
  const levels = getSupportedThinkingLevels(model);
  if (!levels.length) {
    ctx.ui.notify(`No supported thinking levels for ${selected}.`, "warning");
    return;
  }
  if (currentModel(model))
    levels.sort(
      (a, b) =>
        Number(b === current?.thinking) - Number(a === current?.thinking),
    );
  const selectedThinking =
    levels.length === 1
      ? levels[0]
      : await ctx.ui.select(`Thinking for ${selected}`, levels);
  if (selectedThinking === undefined) return;
  const thinking = levels.find((level) => level === selectedThinking);
  if (!thinking)
    throw new Error(
      "Selected thinking level is not supported. Run /sub:model again.",
    );
  const choice = {
    provider: model.provider,
    model: model.id,
    thinking,
  };
  saveModel(choice);
  ctx.ui.notify(`Subagent model: ${selected}:${thinking}`, "info");
}
