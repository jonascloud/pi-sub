import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { configureSettings, resolveSettings } from "../src/settings.ts";

const saved = { provider: "p", model: "vendor/small", thinking: "off" };
let profile: string;
const config = () => join(profile, "pi-sub-model.json");
const limitConfig = () => join(profile, "pi-sub-limit.json");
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
        { provider: "p", id: "large", reasoning: true },
      ],
    },
    ui: { notify: () => {}, ...ui },
  } as unknown as ExtensionCommandContext;
}

test.each([
  ["invalid JSON", "{"],
  ["incomplete choice", JSON.stringify({ provider: "p", model: "large" })],
  [
    "same model ID under the wrong provider",
    JSON.stringify({ ...saved, provider: "other" }),
  ],
  ["unavailable model", JSON.stringify({ ...saved, model: "missing" })],
  ["unsupported thinking", JSON.stringify({ ...saved, thinking: "high" })],
])("rejects %s instead of substituting an available execution", (_, data) => {
  writeFileSync(config(), data);
  expect(() => resolveSettings(context())).toThrow(/\/sub:settings/);
});

test("cancelling the thinking choice does not partially save the selected model", async () => {
  writeFileSync(config(), JSON.stringify(saved));
  const select = vi
    .fn<ExtensionCommandContext["ui"]["select"]>()
    .mockResolvedValueOnce("p/large")
    .mockResolvedValueOnce(undefined);
  const ctx = context({ select });
  await configureSettings("large", ctx, 4, vi.fn());
  expect(select).toHaveBeenLastCalledWith(
    "Thinking for p/large",
    expect.arrayContaining(["high"]),
  );
  expect(resolveSettings(ctx)).toEqual({ execution: saved, maxWorkers: 4 });
});

test("rejecting a zero limit changes neither the profile nor the live session", async () => {
  writeFileSync(limitConfig(), JSON.stringify({ maxWorkers: 2 }));
  const apply = vi.fn();
  const notify = vi.fn();
  await configureSettings(
    "",
    context({
      select: async (_title, options) => options[1],
      input: async () => "0",
      notify,
    }),
    2,
    apply,
  );
  expect(notify).toHaveBeenCalledWith(expect.any(String), "warning");
  expect(apply).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(limitConfig(), "utf8")).maxWorkers).toBe(2);
});

test("saving a model preserves a concurrent change to the profile limit", async () => {
  writeFileSync(config(), JSON.stringify(saved));
  const ctx = context({
    select: async (_title, options) => {
      if (!options.includes("high")) return "p/large";
      writeFileSync(limitConfig(), JSON.stringify({ maxWorkers: 7 }));
      return "high";
    },
  });
  await configureSettings("large", ctx, 4, vi.fn());
  expect(resolveSettings(ctx)).toEqual({
    execution: { provider: "p", model: "large", thinking: "high" },
    maxWorkers: 7,
  });
});

test("a malformed saved limit blocks admission until repaired, without losing the model", async () => {
  writeFileSync(config(), JSON.stringify(saved));
  writeFileSync(limitConfig(), JSON.stringify({ maxWorkers: -1 }));
  const ctx = context({
    select: async (_title, options) =>
      options.find(
        (option) =>
          option.startsWith("Max. parallel tasks") &&
          option.includes("invalid"),
      ),
    input: async () => "2",
  });
  expect(() => resolveSettings(ctx)).toThrow(
    /pi-sub-limit\.json.*\/sub:settings/,
  );
  await configureSettings("", ctx, 4, vi.fn());
  expect(resolveSettings(ctx)).toEqual({ execution: saved, maxWorkers: 2 });
});
