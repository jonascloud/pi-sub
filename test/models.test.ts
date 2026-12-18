import { expect, test } from "vitest";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionContext,
  ScopedModel,
} from "@earendil-works/pi-coding-agent";
import { modelGuidance, resolveModel } from "../src/models.ts";

const small = {
  provider: "p",
  id: "vendor/small:free",
  reasoning: false,
} as unknown as Model<Api>;

const large = {
  provider: "p",
  id: "large",
  reasoning: true,
  contextWindow: 500000,
  cost: {
    input: 1,
    output: 5,
    tiers: [{ inputTokensAbove: 272000, input: 2, output: 7.5 }],
  },
} as unknown as Model<Api>;

const extra = {
  provider: "other",
  id: "expensive",
  reasoning: true,
  contextWindow: 200000,
  cost: { input: 10, output: 50 },
} as unknown as Model<Api>;

function context({
  available = [small, large, extra],
  model,
  scopedModels = [],
}: {
  available?: Model<Api>[];
  model?: Model<Api>;
  scopedModels?: ScopedModel[];
} = {}) {
  return {
    model,
    scopedModels,
    modelRegistry: { getAvailable: () => available },
  } as unknown as ExtensionContext;
}

test("unscoped session allows only the active session model, not the full catalog", () => {
  const ctx = context({ model: large });
  const guidance = modelGuidance(ctx);
  expect(guidance).toContain(
    "p/large (off/minimal/low/medium/high) — 500k context, 1/5, >272k: 2/7.5",
  );
  expect(guidance).not.toContain("small");
  expect(guidance).not.toContain("expensive");

  expect(resolveModel(ctx, "p/large", "medium")).toEqual({
    provider: "p",
    model: "large",
    thinking: "medium",
  });
  expect(() => resolveModel(ctx, "other/expensive", "high")).toThrow(
    /not allowed/,
  );
  expect(() => resolveModel(ctx, "p/large", "xhigh")).toThrow(
    /Allowed: off, minimal, low, medium, high/,
  );
});

test("scoped models combine pinned and unpinned levels and include an active out-of-scope model", () => {
  const ctx = context({
    model: extra,
    scopedModels: [
      { model: small },
      { model: large, thinkingLevel: "low" },
      { model: large, thinkingLevel: "high" },
    ],
  });
  const guidance = modelGuidance(ctx);
  expect(guidance).toContain("p/vendor/small:free (off) — ? context, ?");
  expect(guidance).toContain(
    "p/large (low/high) — 500k context, 1/5, >272k: 2/7.5",
  );
  expect(guidance).toContain(
    "other/expensive (off/minimal/low/medium/high) — 200k context, 10/50",
  );

  expect(resolveModel(ctx, "p/vendor/small:free", "off")).toEqual({
    provider: "p",
    model: "vendor/small:free",
    thinking: "off",
  });
  expect(resolveModel(ctx, "p/large", "low")).toEqual({
    provider: "p",
    model: "large",
    thinking: "low",
  });
  expect(resolveModel(ctx, "p/large", "high")).toEqual({
    provider: "p",
    model: "large",
    thinking: "high",
  });
  expect(resolveModel(ctx, "other/expensive", "medium")).toEqual({
    provider: "other",
    model: "expensive",
    thinking: "medium",
  });
  expect(() => resolveModel(ctx, "p/large", "medium")).toThrow(
    /Allowed: low, high/,
  );

  for (const name of [
    "large",
    "p/large:high",
    "other/large",
    "P/large",
    " p/large",
    "",
  ])
    expect(() => resolveModel(ctx, name, "high")).toThrow(/not allowed/);
});

test("active session model never widens a pinned scoped entry or overrides unsupported pins", () => {
  const pinnedCtx = context({
    model: large,
    scopedModels: [{ model: large, thinkingLevel: "medium" }],
  });
  expect(modelGuidance(pinnedCtx)).toContain("p/large (medium)");
  expect(() => resolveModel(pinnedCtx, "p/large", "high")).toThrow(
    /Allowed: medium/,
  );

  const unsupportedPin = context({
    model: small,
    scopedModels: [
      { model: small, thinkingLevel: "high" as ThinkingLevel },
      { model: large, thinkingLevel: "high" },
    ],
  });
  const guidance = modelGuidance(unsupportedPin);
  expect(guidance).not.toContain("small");
  expect(guidance).toContain("p/large (high)");
  expect(() =>
    resolveModel(unsupportedPin, "p/vendor/small:free", "off"),
  ).toThrow(/not allowed/);
});

test("unavailable models are excluded and an empty usable set fails clearly", () => {
  const missing = {
    provider: "p",
    id: "missing",
    reasoning: false,
  } as unknown as Model<Api>;

  const partial = context({
    available: [large],
    model: missing,
    scopedModels: [{ model: missing }, { model: large }],
  });
  expect(modelGuidance(partial)).not.toContain("missing");
  expect(() => resolveModel(partial, "p/missing", "off")).toThrow(
    /not allowed/,
  );
  expect(resolveModel(partial, "p/large", "high")).toEqual({
    provider: "p",
    model: "large",
    thinking: "high",
  });

  for (const empty of [
    context({ model: undefined, scopedModels: [] }),
    context({ available: [], model: large, scopedModels: [{ model: large }] }),
    context({
      available: [small],
      model: small,
      scopedModels: [{ model: small, thinkingLevel: "high" as ThinkingLevel }],
    }),
  ]) {
    expect(() => modelGuidance(empty)).toThrow(/\/model or \/scoped-models/);
    expect(() => resolveModel(empty, "p/large", "high")).toThrow(
      /\/model or \/scoped-models/,
    );
  }
});
