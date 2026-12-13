import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type ModelCostRates,
} from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

interface SavedChoice {
  provider: string;
  model: string;
  thinking: string;
}

export interface ModelChoice extends SavedChoice {
  thinking: ThinkingLevel;
}

export function modelLabel(choice: SavedChoice): string {
  return `${choice.provider}/${choice.model}:${choice.thinking}`;
}

// Separate files let two Pi processes update different fields independently.
const modelFile = "pi-sub-model.json";
const limitFile = "pi-sub-limit.json";
export const DEFAULT_MAX_WORKERS = 4;

function readText(file: string): string | null {
  const path = join(getAgentDir(), file);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Cannot read ${path}: ${String(error)}. Check the file and run /sub:settings.`,
      { cause: error },
    );
  }
}

function readConfig<T>(
  file: string,
  parse: (value: Record<string, unknown>) => T,
  data = readText(file),
): T | undefined {
  if (data === null) return undefined;
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("expected an object");
    return parse(value as Record<string, unknown>);
  } catch (error) {
    throw new Error(
      `Invalid settings in ${join(getAgentDir(), file)}: ${String(error)}. Run /sub:settings to replace the invalid setting.`,
      { cause: error },
    );
  }
}

function parseChoice(value: unknown): SavedChoice {
  const nonempty = (s: unknown): s is string =>
    typeof s === "string" && s.trim().length > 0;
  if (value && typeof value === "object") {
    const { provider, model, thinking } = value as Record<string, unknown>;
    if (nonempty(provider) && nonempty(model) && nonempty(thinking))
      return { provider, model, thinking };
  }
  throw new Error("expected provider, model and thinking strings");
}

// The first choice is the default. No alternatives means only that choice is allowed.
function loadModels(data = readText(modelFile)): SavedChoice[] {
  return (
    readConfig(
      modelFile,
      (value) => {
        const { alternatives = [] } = value;
        if (!Array.isArray(alternatives))
          throw new Error("expected an array of alternatives");
        const choices = [parseChoice(value), ...alternatives.map(parseChoice)];
        if (new Set(choices.map(modelLabel)).size !== choices.length)
          throw new Error("duplicate subagent model choice");
        return choices;
      },
      data,
    ) ?? []
  );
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

function saveConfig(
  file: string,
  value: object,
  expected?: string | null,
): void {
  const dir = getAgentDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  // One staging file per setting serializes the check and atomic replacement
  // across Pi processes. Never unlink another writer's staging file.
  const temporary = path + ".tmp";
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      if (expected !== undefined && readText(file) !== expected)
        throw new Error(
          "Models changed in another session. Reopen /sub:settings.",
        );
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Resolve only approved assignments, never arbitrary registry matches or aliases. */
function settings(ctx: ExtensionContext) {
  const maxWorkers = readMaxWorkers();
  const saved = loadModels();
  if (!saved.length)
    throw new Error(
      "No subagent model configured. Run /sub:settings to select one.",
    );
  const models = ctx.modelRegistry.getAvailable();
  const choices = saved.map((choice) => {
    const model = models.find(
      (m) => m.provider === choice.provider && m.id === choice.model,
    );
    const thinking =
      model &&
      getSupportedThinkingLevels(model).find(
        (level) => level === choice.thinking,
      );
    return {
      label: modelLabel(choice),
      assignment:
        model && thinking
          ? { model, execution: { ...choice, thinking } }
          : undefined,
    };
  });
  return { maxWorkers, choices };
}

export function resolveSettings(
  ctx: ExtensionContext,
  requested?: string,
): {
  execution: ModelChoice;
  maxWorkers: number;
} {
  const { maxWorkers, choices } = settings(ctx);
  const selected =
    requested === undefined
      ? choices[0]
      : choices.find((choice) => choice.label === requested);
  if (!selected)
    throw new Error(
      "Model not approved. Use an exact listed model or omit model for the default. Only the user can change /sub:settings.",
    );
  if (!selected.assignment)
    throw new Error(
      `Subagent model ${selected.label} is unavailable or its thinking level is unsupported. Check /sub:settings.`,
    );
  return { execution: selected.assignment.execution, maxWorkers };
}

function tokens(n: number) {
  return n % 1000 === 0 ? `${n / 1000}k` : String(n);
}

function catalogInfo({ contextWindow, cost }: Model<Api>) {
  const rates = ({ input, output }: ModelCostRates) =>
    input || output ? `${input}/${output}` : "?";
  const prices = cost
    ? [
        rates(cost),
        ...(cost.tiers ?? []).map(
          (t) => `>${tokens(t.inputTokensAbove)}: ${rates(t)}`,
        ),
      ].join(", ")
    : "?";
  return `${contextWindow ? tokens(contextWindow) : "?"} context, ${prices}`;
}

/** Descriptive only. Admission rechecks the profile, including revocations. */
export function modelGuidance(ctx: ExtensionContext): string {
  const { choices } = settings(ctx);
  const lines = choices.flatMap(({ label, assignment }, i) =>
    assignment
      ? [
          `${label}${i === 0 ? " (default)" : ""} — ${catalogInfo(assignment.model)}`,
        ]
      : [],
  );
  if (!lines.length)
    throw new Error(
      "No approved model and thinking level is available. Check /sub:settings.",
    );
  if (!choices[0].assignment)
    lines.unshift("Default unavailable; specify model.");
  return [
    "Approved for new tasks (Pi catalog USD per million input/output tokens, ? unknown):",
    ...lines,
  ].join("\n");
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
  let original: string | null | undefined;
  let choices: SavedChoice[] | undefined;
  try {
    original = readText(modelFile);
    choices = loadModels(original);
  } catch (error) {
    ctx.ui.notify(String(error), "warning");
  }
  const [current, ...others] = choices ?? [];
  const filter = args.trim();
  const label = current
    ? modelLabel(current)
    : choices
      ? "not configured"
      : "invalid";
  const model = `Default model: ${label}`;
  const allowed = others.map((c) => `Also allowed: ${modelLabel(c)}`);
  const add = "Allow another model…";
  const sessionLimit = String(effectiveMaxWorkers);
  const profileLimit = settingValue(() => String(readMaxWorkers()));
  const limitValue =
    sessionLimit === profileLimit
      ? sessionLimit
      : `${sessionLimit} (session), ${profileLimit} (profile)`;
  const limit = `Max. parallel tasks: ${limitValue}`;
  const selected = filter
    ? model
    : await ctx.ui.select("Subagent settings", [
        model,
        ...allowed,
        ...(current ? [add] : []),
        limit,
      ]);
  if (selected === undefined) return;
  if (selected === limit) return configureLimit(ctx, limit, onLimitChange);
  if (original === undefined)
    throw new Error("Cannot replace unreadable model settings.");

  const save = (
    primary: SavedChoice,
    alternatives: SavedChoice[],
    message: string,
  ) => {
    saveConfig(
      modelFile,
      alternatives.length ? { ...primary, alternatives } : primary,
      original,
    );
    ctx.ui.notify(message, "info");
  };
  if (selected === model) {
    const title = current
      ? `Replace default: ${label}`
      : "Choose the default model";
    const choice = await pickModel(filter, ctx, title, current);
    if (!choice) return;
    const name = modelLabel(choice);
    return save(
      choice,
      others.filter((c) => modelLabel(c) !== name),
      `Default model: ${name}`,
    );
  }
  if (!current) return;
  if (selected === add) {
    const choice = await pickModel("", ctx, "Allow for new tasks");
    if (!choice) return;
    const name = modelLabel(choice);
    if (choices?.some((c) => modelLabel(c) === name)) {
      ctx.ui.notify(`Already allowed: ${name}`, "info");
      return;
    }
    return save(current, [...others, choice], `Also allowed: ${name}`);
  }
  const other = others[allowed.indexOf(selected)];
  if (!other) return;
  const name = modelLabel(other);
  const promote = "Make default (keep both)";
  const remove = "Remove for new tasks";
  const action = await ctx.ui.select(name, [promote, remove]);
  const rest = others.filter((c) => c !== other);
  if (action === promote)
    save(other, [current, ...rest], `Default model: ${name}`);
  if (action === remove) save(current, rest, `Removed for new tasks: ${name}`);
}

async function configureLimit(
  ctx: ExtensionCommandContext,
  limit: string,
  onLimitChange: (maxWorkers: number) => void,
) {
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

async function pickModel(
  filter: string,
  ctx: ExtensionCommandContext,
  title: string,
  current?: SavedChoice,
): Promise<ModelChoice | undefined> {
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
  const selected = await ctx.ui.select(title, labels);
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
  return { provider: model.provider, model: model.id, thinking };
}
