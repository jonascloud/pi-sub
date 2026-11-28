import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { configureModel, resolveModel } from "../src/models.ts";

const saved = { provider: "p", model: "vendor/small", thinking: "off" };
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

function context(select?: ExtensionCommandContext["ui"]["select"]) {
  return {
    hasUI: true,
    modelRegistry: {
      getAvailable: () => [
        { provider: "p", id: "vendor/small", reasoning: false },
        { provider: "p", id: "large", reasoning: true },
      ],
    },
    ui: { select, notify: () => {} },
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
  expect(() => resolveModel(context())).toThrow(/\/sub:model/);
});

test("cancelling either picker leaves the previous execution intact", async () => {
  const original = JSON.stringify(saved);
  writeFileSync(config(), original);
  for (const answers of [[undefined], ["p/large", undefined]]) {
    const ctx = context(async (_title, options) => {
      if (!answers.length)
        throw new Error("Unexpected prompt after cancellation");
      const answer = answers.shift();
      if (answer !== undefined) expect(options).toContain(answer);
      return answer;
    });
    await configureModel("", ctx);
    expect(answers).toHaveLength(0);
    expect(readFileSync(config(), "utf8")).toBe(original);
    expect(resolveModel(ctx)).toEqual(saved);
  }
});
