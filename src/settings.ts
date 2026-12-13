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

// Separate files let two Pi processes update different fields independently.
const modelFile = "pi-sub-model.json";
const limitFile = "pi-sub-limit.json";
export const DEFAULT_MAX_WORKERS = 4;

function readConfig<T>(
  file: string,
  parse: (value: Record<string, unknown>) => T,
): T | undefined {
  const path = join(getAgentDir(), file);
  let data: string;
  try {
    data = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `Cannot read ${path}: ${String(error)}. Check the file and run /sub:settings.`,
      { cause: error },
    );
  }
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("expected an object");
    return parse(value as Record<string, unknown>);
  } catch (error) {
    throw new Error(
      `Invalid settings in ${path}: ${String(error)}. Run /sub:settings to replace the invalid setting.`,
      { cause: error },
    );
  }
}

function loadModel() {
  return readConfig(modelFile, ({ provider, model, thinking }) => {
    const nonempty = (s: unknown): s is string =>
      typeof s === "string" && s.trim().length > 0;
    if (!nonempty(provider) || !nonempty(model) || !nonempty(thinking))
      throw new Error("expected provider, model and thinking strings");
    return { provider, model, thinking };
  });
}

export function isWorkerLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function readMaxWorkers(): number {
  return (
    readConfig(limitFile, ({ maxWorkers }) => {
      if (!isWorkerLimit(maxWorkers))
        throw new Error("maxWorkers must be a positive integer");
      return maxWorkers;
    }) ?? DEFAULT_MAX_WORKERS
  );
}

function saveConfig(file: string, value: object): void {
  const dir = getAgentDir();
  const path = join(dir, file);
  mkdirSync(dir, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function resolveSettings(ctx: ExtensionContext): {
  execution: ModelChoice;
  maxWorkers: number;
} {
  const maxWorkers = readMaxWorkers();
  const choice = loadModel();
  if (!choice)
    throw new Error(
      "No subagent model configured. Run /sub:settings to select one.",
    );
  const model = ctx.modelRegistry
    .getAvailable()
    .find((m) => m.provider === choice.provider && m.id === choice.model);
  if (!model)
    throw new Error(
      `Subagent model ${choice.provider}/${choice.model} is unavailable. Check model availability or run /sub:settings to select another.`,
    );
  const thinking = getSupportedThinkingLevels(model).find(
    (level) => level === choice.thinking,
  );
  if (!thinking)
    throw new Error(
      `Subagent model ${choice.provider}/${choice.model} does not support thinking level ${choice.thinking}. Run /sub:settings to select a supported level.`,
    );
  return { execution: { ...choice, thinking }, maxWorkers };
}

export function modelLabel(choice: ReturnType<typeof loadModel>): string {
  return choice
    ? `${choice.provider}/${choice.model}:${choice.thinking}`
    : "not configured";
}

function settingValue(read: () => string): string {
  try {
    return read();
  } catch {
    return "invalid";
  }
}

export async function configureSettings(
  args: string,
  ctx: ExtensionCommandContext,
  effectiveMaxWorkers: number,
  onLimitChange: (maxWorkers: number) => void,
): Promise<void> {
  if (!ctx.hasUI) throw new Error("/sub:settings requires an interactive UI.");
  const filter = args.trim();
  if (filter) return configureModel(filter, ctx);

  const model = `Model: ${settingValue(() => modelLabel(loadModel()))}`;
  const sessionLimit = String(effectiveMaxWorkers);
  const profileLimit = settingValue(() => String(readMaxWorkers()));
  const limitValue =
    sessionLimit === profileLimit
      ? sessionLimit
      : `${sessionLimit} (session), ${profileLimit} (profile)`;
  const limit = `Max. parallel tasks: ${limitValue}`;
  const selected = await ctx.ui.select("Subagent settings", [model, limit]);
  if (selected === model) return configureModel("", ctx);
  if (selected !== limit) return;

  const input = await ctx.ui.input(limit, "Enter a positive integer");
  if (input === undefined) return;
  const trimmed = input.trim();
  const maxWorkers = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !isWorkerLimit(maxWorkers)) {
    ctx.ui.notify("Max. parallel tasks must be a positive integer.", "warning");
    return;
  }
  saveConfig(limitFile, { maxWorkers });
  onLimitChange(maxWorkers);
  ctx.ui.notify(`Max. parallel tasks: ${maxWorkers}`, "info");
}

async function configureModel(
  filter: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  let current: ReturnType<typeof loadModel>;
  try {
    current = loadModel();
  } catch (error) {
    ctx.ui.notify(String(error), "warning");
  }
  const models = ctx.modelRegistry.getAvailable();
  if (!models.length) {
    ctx.ui.notify(
      "No models available. Configure a provider and try /sub:settings again.",
      "warning",
    );
    return;
  }
  const query = filter.toLowerCase();
  const label = (m: (typeof models)[number]) => `${m.provider}/${m.id}`;
  const currentModel = (m: (typeof models)[number]) =>
    m.provider === current?.provider && m.id === current.model;
  const matches = models
    .filter((m) => label(m).toLowerCase().includes(query))
    .sort(
      (a, b) =>
        Number(currentModel(b)) - Number(currentModel(a)) ||
        label(a).localeCompare(label(b)),
    );
  if (!matches.length) {
    ctx.ui.notify(`No available models match "${filter}".`, "info");
    return;
  }
  const labels = matches.map(label);
  const selected = await ctx.ui.select(
    `Subagent model (current: ${modelLabel(current)})`,
    labels,
  );
  if (selected === undefined) return;
  const model = matches[labels.indexOf(selected)];
  if (!model)
    throw new Error(
      "Selected model is no longer available. Run /sub:settings again.",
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
      "Selected thinking level is not supported. Run /sub:settings again.",
    );
  const choice = {
    provider: model.provider,
    model: model.id,
    thinking,
  };
  saveConfig(modelFile, choice);
  ctx.ui.notify(`Subagent model: ${selected}:${thinking}`, "info");
}
