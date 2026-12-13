import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initTheme,
  type KeybindingsManager,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { configureModels, modelGuidance, resolveModel } from "../src/models.ts";

const saved = { provider: "p", model: "vendor/small", thinking: "off" };
const large = { provider: "p", model: "large", thinking: "high" };
let profile: string;
const config = () => join(profile, "pi-sub-model.json");
beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), "pi-sub-model-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", profile);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(profile, { recursive: true, force: true });
});

function context(ui: Partial<ExtensionCommandContext["ui"]> = {}) {
  return {
    hasUI: true,
    modelRegistry: {
      getAvailable: () => [
        { provider: "p", id: "vendor/small", reasoning: false },
        {
          provider: "p",
          id: "large",
          reasoning: true,
          contextWindow: 500000,
          cost: {
            input: 1,
            output: 5,
            tiers: [{ inputTokensAbove: 272000, input: 2, output: 7.5 }],
          },
        },
      ],
    },
    ui: { notify: () => {}, ...ui },
  } as unknown as ExtensionCommandContext;
}

test.each([
  ["invalid JSON", "{"],
  ["incomplete choice", JSON.stringify({ provider: "p", model: "large" })],
  ["duplicate choice", JSON.stringify({ ...saved, alternatives: [saved] })],
  ["invalid alternative", JSON.stringify({ ...saved, alternatives: [{}] })],
  ["invalid list", JSON.stringify({ ...saved, alternatives: large })],
  [
    "same model ID under the wrong provider",
    JSON.stringify({ ...saved, provider: "other" }),
  ],
  ["unavailable model", JSON.stringify({ ...saved, model: "missing" })],
  ["unsupported thinking", JSON.stringify({ ...saved, thinking: "high" })],
])("rejects %s instead of substituting an available execution", (_, data) => {
  writeFileSync(config(), data);
  expect(() => resolveModel(context())).toThrow(/\/sub:models/);
});

test("only exact approved assignments are selectable and priced, including the default", () => {
  const ctx = context();
  writeFileSync(config(), JSON.stringify({ ...saved, alternatives: [large] }));
  expect(modelGuidance(ctx)).toContain(
    "p/large:high — 500k context, 1/5, >272k: 2/7.5",
  );
  expect(modelGuidance(ctx)).toContain(
    "p/vendor/small:off (default) — ? context, ?",
  );
  expect(resolveModel(ctx, "p/vendor/small:off")).toEqual(resolveModel(ctx));
  expect(resolveModel(ctx, "p/large:high")).toEqual(large);
  for (const name of [
    "large",
    "p/large",
    "other/large:high",
    "p/large:off",
    "P/large:high",
    " p/large:high",
    "",
  ])
    expect(() => resolveModel(ctx, name)).toThrow(/not approved/);
});

test("unusable approvals stay out of guidance without falling back or blocking other choices", () => {
  const ctx = context();
  writeFileSync(
    config(),
    JSON.stringify({
      ...saved,
      thinking: "high",
      alternatives: [large, { ...saved, model: "missing" }],
    }),
  );
  const guidance = modelGuidance(ctx);
  expect(guidance).toContain("Default unavailable");
  expect(guidance).toContain("p/large:high");
  expect(guidance).not.toMatch(/missing|vendor/);
  expect(() => resolveModel(ctx)).toThrow(/unsupported/);
  expect(() => resolveModel(ctx, "p/missing:off")).toThrow(/unavailable/);
  expect(resolveModel(ctx, "p/large:high")).toEqual(large);
});

test("one terminal visit can search, allow, change thinking and promote without losing the default", async () => {
  initTheme("dark");
  writeFileSync(config(), JSON.stringify(saved));
  const keys = getKeybindings() as KeybindingsManager;
  const theme = {
    bold: (t: string) => t,
    fg: (_color: string, t: string) => t,
  } as Theme;
  const screens: string[] = [];
  const actions = [
    "high",
    "Change thinking to medium",
    "Make default (keep both)",
  ];
  const ctx = context({
    select: async (_title, items) => {
      const action = actions.shift();
      expect(items).toContain(action);
      return action;
    },
    custom: async (factory) => {
      const tui = { requestRender: vi.fn() } as unknown as TUI;
      return new Promise((resolve) => {
        const component = factory(tui, theme, keys, resolve);
        if ("then" in component) throw new Error("Expected synchronous menu");
        if (!screens.length)
          for (const key of "large") component.handleInput!(key);
        screens.push(component.render(90).join("\n"));
        expect(
          component.render(24).every((line) => visibleWidth(line) <= 24),
        ).toBe(true);
        component.handleInput!(screens.length > 3 ? "\x1b" : "\r");
      });
    },
  });
  await configureModels("", { ...ctx, mode: "tui" });
  expect(screens[0]).toContain("Allow: p/large");
  expect(screens[0]).not.toContain("vendor/small");
  expect(screens[1]).toContain("Also allowed: p/large:high");
  expect(screens[2]).toContain("Also allowed: p/large:medium");
  expect(screens[3]).toContain("Default model: p/large:medium");
  expect(resolveModel(ctx)).toEqual({
    ...large,
    thinking: "medium",
  });
  expect(resolveModel(ctx, "p/vendor/small:off")).toEqual(saved);
  expect(() => resolveModel(ctx, "p/large:high")).toThrow(/not approved/);
});

test("additional thinking levels are distinct approvals and removing the default requires a successor", async () => {
  writeFileSync(config(), JSON.stringify(large));
  const actions = [
    "Default model: p/large:high",
    "Allow another thinking level…",
    "medium",
    "Default model: p/large:high",
    "Remove for new tasks",
    undefined,
    "Default model: p/large:high",
    "Remove for new tasks",
    "p/large:medium",
  ];
  const ctx = context({
    select: async (_title, items) => {
      const next = actions.shift();
      if (next) expect(items).toContain(next);
      return next;
    },
  });
  await configureModels("", ctx);
  expect(resolveModel(ctx, "p/large:medium").thinking).toBe("medium");
  await configureModels("", ctx);
  expect(resolveModel(ctx)).toEqual(large);
  await configureModels("", ctx);
  expect(resolveModel(ctx).thinking).toBe("medium");
  expect(() => resolveModel(ctx, "p/large:high")).toThrow(/not approved/);
});

test("a competing writer cannot overwrite or remove an in-progress approval change", async () => {
  writeFileSync(config(), JSON.stringify(saved));
  const pending = config() + ".tmp";
  writeFileSync(pending, "in progress");
  const ctx = context({
    select: async (_title, items) =>
      items.includes("high") ? "high" : "Allow: p/large",
  });
  await expect(configureModels("large", ctx)).rejects.toMatchObject({
    code: "EEXIST",
  });
  expect(readFileSync(pending, "utf8")).toBe("in progress");
  expect(resolveModel(ctx)).toEqual(saved);
});

test("a stale dialog cannot restore a revoked model", async () => {
  writeFileSync(config(), JSON.stringify({ ...saved, alternatives: [large] }));
  const ctx = context({
    select: async (_title, items) => {
      writeFileSync(config(), JSON.stringify(saved));
      return items.find(
        (i) => i.startsWith("Also allowed") || i.startsWith("Make default"),
      );
    },
  });
  await expect(configureModels("", ctx)).rejects.toThrow(/changed/);
  expect(() => resolveModel(ctx, "p/large:high")).toThrow(/not approved/);
});

test("cancelling the thinking choice does not partially save the selected model", async () => {
  writeFileSync(config(), JSON.stringify(saved));
  const select = vi
    .fn<ExtensionCommandContext["ui"]["select"]>()
    .mockResolvedValueOnce("Allow: p/large")
    .mockResolvedValueOnce(undefined);
  const ctx = context({ select });
  await configureModels("large", ctx);
  expect(select).toHaveBeenLastCalledWith(
    "Allow p/large · thinking",
    expect.arrayContaining(["high"]),
  );
  expect(resolveModel(ctx)).toEqual(saved);
});
