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
import { modelMenu, type MenuPosition, type MenuRow } from "./model-menu.ts";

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

const modelPath = () => join(getAgentDir(), "pi-sub-model.json");

function readText(): string | null {
  const path = modelPath();
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Cannot read ${path}: ${String(error)}. Check the file and run /sub:models.`,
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
function loadModels(data = readText()): SavedChoice[] {
  if (data === null) return [];
  try {
    const value: unknown = JSON.parse(data);
    const primary = parseChoice(value);
    const { alternatives = [] } = value as Record<string, unknown>;
    if (!Array.isArray(alternatives))
      throw new Error("expected an array of alternatives");
    const choices = [primary, ...alternatives.map(parseChoice)];
    if (new Set(choices.map(modelLabel)).size !== choices.length)
      throw new Error("duplicate subagent model choice");
    return choices;
  } catch (error) {
    throw new Error(
      `Invalid model approvals in ${modelPath()}: ${String(error)}. Run /sub:models to replace them.`,
      { cause: error },
    );
  }
}

function saveModels(
  primary: SavedChoice,
  alternatives: SavedChoice[],
  expected: string | null,
): void {
  mkdirSync(getAgentDir(), { recursive: true });
  const path = modelPath();
  const value = alternatives.length ? { ...primary, alternatives } : primary;
  // Serialize the check and atomic replacement across Pi processes.
  const temporary = path + ".tmp";
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      if (readText() !== expected)
        throw new Error(
          "Models changed in another session. Reopen /sub:models.",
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

function lookup(choice: SavedChoice, models: Model<Api>[]) {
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
    model,
    assignment:
      model && thinking
        ? { model, execution: { ...choice, thinking } }
        : undefined,
  };
}

/** Resolve only approved assignments, never arbitrary registry matches or aliases. */
function approvedModels(ctx: ExtensionContext) {
  const saved = loadModels();
  if (!saved.length)
    throw new Error(
      "No subagent model configured. Run /sub:models to select one.",
    );
  const models = ctx.modelRegistry.getAvailable();
  return saved.map((choice) => lookup(choice, models));
}

export function resolveModel(
  ctx: ExtensionContext,
  requested?: string,
): ModelChoice {
  const choices = approvedModels(ctx);
  const selected =
    requested === undefined
      ? choices[0]
      : choices.find((choice) => choice.label === requested);
  if (!selected)
    throw new Error(
      "Model not approved. Use an exact listed model or omit model for the default. Only the user can change approvals in /sub:models.",
    );
  if (!selected.assignment)
    throw new Error(
      `Subagent model ${selected.label} is unavailable or its thinking level is unsupported. Check /sub:models.`,
    );
  return selected.assignment.execution;
}

function tokens(n: number) {
  return n % 1000 === 0 ? `${n / 1000}k` : String(n);
}

function catalogInfo({ contextWindow, cost }: Model<Api>, display = false) {
  const rates = ({ input, output }: ModelCostRates) =>
    input || output
      ? display
        ? `$${input} in / $${output} out`
        : `${input}/${output}`
      : "?";
  const parts = [
    `${contextWindow ? tokens(contextWindow) : "?"} context`,
    cost ? rates(cost) : "?",
  ];
  for (const tier of cost?.tiers ?? [])
    parts.push(`>${tokens(tier.inputTokensAbove)}: ${rates(tier)}`);
  if (display && cost && (cost.input || cost.output)) parts[1] += " per 1M";
  return parts.join(display ? " · " : ", ");
}

/** Descriptive only. Task creation rechecks the profile, including revocations. */
export function modelGuidance(ctx: ExtensionContext): string {
  const choices = approvedModels(ctx);
  const lines = choices.flatMap(({ label, assignment }, i) =>
    assignment
      ? [
          `${label}${i === 0 ? " (default)" : ""} — ${catalogInfo(assignment.model)}`,
        ]
      : [],
  );
  if (!lines.length)
    throw new Error(
      "No approved model and thinking level is available. Check /sub:models.",
    );
  if (!choices[0].assignment)
    lines.unshift("Default unavailable; specify model.");
  return [
    "Approved for new tasks (Pi catalog USD per million input/output tokens, ? unknown):",
    ...lines,
  ].join("\n");
}

type Entry = MenuRow &
  (
    | { kind: "add"; model: Model<Api> }
    | { kind: "approved"; choice: SavedChoice }
  );

function approvedLabel(choice: SavedChoice, primary: SavedChoice) {
  return `${choice === primary ? "Default model" : "Also allowed"}: ${modelLabel(choice)}`;
}

function menuRows(choices: SavedChoice[], models: Model<Api>[]): Entry[] {
  const available = new Set(models);
  const rows: Entry[] = choices.map((choice, index) => {
    const { model, assignment: usable } = lookup(choice, models);
    if (model) available.delete(model);
    return {
      kind: "approved",
      choice,
      value: approvedLabel(choice, choices[0]),
      label: `${index === 0 ? "★" : "✓"} ${choice.model} · ${choice.thinking}`,
      description: usable
        ? `${index === 0 ? "Default" : "Allowed"} · ${choice.provider}`
        : "Unavailable",
      detail: usable
        ? catalogInfo(usable.model, true)
        : "Unavailable for new tasks",
    };
  });
  for (const model of [...available].sort(
    (a, b) => a.id.localeCompare(b.id) || a.provider.localeCompare(b.provider),
  )) {
    rows.push({
      kind: "add",
      model,
      value: `${choices.length ? "Allow" : "Set default"}: ${model.provider}/${model.id}`,
      label: `+ ${model.id}`,
      description: model.provider,
      detail: catalogInfo(model, true),
    });
  }
  return rows;
}

export async function configureModels(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (!ctx.hasUI) throw new Error("/sub:models requires an interactive UI.");
  const position: MenuPosition = { query: args.trim() };
  do {
    const original = readText();
    let choices: SavedChoice[] = [];
    try {
      choices = loadModels(original);
    } catch (error) {
      ctx.ui.notify(String(error), "warning");
    }
    const models = ctx.modelRegistry.getAvailable();
    const [current, ...others] = choices;
    const save = (
      primary: SavedChoice,
      alternatives: SavedChoice[],
      focus = primary,
    ) => {
      saveModels(primary, alternatives, original);
      position.query = "";
      position.selected = approvedLabel(focus, primary);
      if (ctx.mode !== "tui")
        ctx.ui.notify(
          `Default: ${modelLabel(primary)} · ${alternatives.length + 1} allowed`,
          "info",
        );
    };

    const row = await modelMenu(ctx, menuRows(choices, models), position);
    if (!row) return;
    if (row.kind === "add") {
      const choice = await pickLevel(
        ctx,
        row.model,
        [],
        current ? "Allow" : "Set default",
      );
      if (choice) {
        if (current) save(current, [...others, choice], choice);
        else save(choice, []);
      }
    } else {
      const changed = await editApproval(ctx, choices, row.choice, models);
      if (changed) save(changed.primary, changed.others, changed.focus);
    }
  } while (ctx.mode === "tui");
}

async function editApproval(
  ctx: ExtensionCommandContext,
  choices: SavedChoice[],
  choice: SavedChoice,
  models: Model<Api>[],
) {
  const { model, assignment } = lookup(choice, models);
  const [primary, ...others] = choices;
  const replacements = others.filter((c) => lookup(c, models).assignment);
  const isDefault = primary === choice;
  const levels = model ? unusedLevels(model, choices) : [];
  const promote = "Make default (keep both)";
  const add = "Allow another thinking level…";
  const remove = "Remove for new tasks";
  const changes = levels.map((level) => `Change thinking to ${level}`);
  const actions = [
    ...(!isDefault && assignment ? [promote] : []),
    ...changes,
    ...(levels.length ? [add] : []),
    ...(!isDefault || replacements.length ? [remove] : []),
  ];
  if (!actions.length) {
    ctx.ui.notify("Allow another model before removing the default.", "info");
    return;
  }
  const action = await ctx.ui.select(modelLabel(choice), actions);
  if (!action || !actions.includes(action)) return;
  const rest = others.filter((c) => c !== choice);
  if (action === promote && !isDefault)
    return { primary: choice, others: [primary, ...rest] };
  if (action === remove && others.length) {
    if (!isDefault) return { primary, others: rest };
    const next = await ctx.ui.select(
      "New default",
      replacements.map(modelLabel),
    );
    const replacement = replacements.find((c) => modelLabel(c) === next);
    if (replacement)
      return {
        primary: replacement,
        others: others.filter((c) => c !== replacement),
      };
  }
  if (action === add && model) {
    const more = await pickLevel(ctx, model, choices, "Allow");
    if (more) return { primary, others: [...others, more], focus: more };
  }
  const thinking = levels[changes.indexOf(action)];
  if (thinking) {
    const focus = { ...choice, thinking };
    return {
      primary: isDefault ? focus : primary,
      others: others.map((c) => (c === choice ? focus : c)),
      focus,
    };
  }
}

function unusedLevels(model: Model<Api>, choices: SavedChoice[]) {
  return getSupportedThinkingLevels(model).filter(
    (level) =>
      !choices.some(
        (c) =>
          c.model === model.id &&
          c.provider === model.provider &&
          c.thinking === level,
      ),
  );
}

async function pickLevel(
  ctx: ExtensionCommandContext,
  model: Model<Api>,
  choices: SavedChoice[],
  title: string,
): Promise<ModelChoice | undefined> {
  const levels = unusedLevels(model, choices);
  const label = `${model.provider}/${model.id}`;
  if (!levels.length) {
    ctx.ui.notify(
      `No other supported thinking levels for ${label}.`,
      "warning",
    );
    return;
  }
  const selected = await ctx.ui.select(`${title} ${label} · thinking`, levels);
  const thinking = levels.find((level) => level === selected);
  if (thinking) return { provider: model.provider, model: model.id, thinking };
}
