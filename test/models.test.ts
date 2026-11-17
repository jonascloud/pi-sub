import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureModel, resolveModel } from "../src/models.ts";

let dir: string;
vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => dir }));
const model = { provider: "p", id: "vendor/m", reasoning: false };
const choice = { provider: "p", model: "vendor/m", thinking: "off" };
const context = (answers: (string | undefined)[] = [], models = [model]) =>
  ({
    hasUI: true,
    scopedModels: [],
    modelRegistry: { getAvailable: () => models },
    ui: { select: vi.fn(async () => answers.shift()), notify: vi.fn() },
  }) as any;
const path = () => join(dir, "pi-sub-model.json");
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-sub-model-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("subagent model", () => {
  it("requires explicit configuration", () => {
    expect(() => resolveModel(context())).toThrow(
      "No subagent model configured. Run /sub:model to select one.",
    );
  });
  it("resolves the exact native model independently of parent scope", () => {
    writeFileSync(path(), JSON.stringify(choice));
    expect(resolveModel(context())).toEqual(choice);
    expect(() => resolveModel(context([], []))).toThrow(
      "Subagent model p/vendor/m is unavailable. Check model availability or run /sub:model to select another.",
    );
    writeFileSync(path(), JSON.stringify({ ...choice, thinking: "high" }));
    expect(() => resolveModel(context())).toThrow(
      "Subagent model p/vendor/m does not support thinking level high. Run /sub:model to select a supported level.",
    );
  });
  it("rejects malformed configuration without falling back", () => {
    for (const value of [
      "{",
      "null",
      JSON.stringify({ ...choice, thinking: "" }),
      "{} ",
    ]) {
      writeFileSync(path(), value);
      expect(() => resolveModel(context())).toThrow(
        /Invalid model configuration.*\/sub:model/,
      );
    }
  });
  it("skips thinking selection when only one level is supported", async () => {
    const ctx = context(["p/vendor/m"]);
    await configureModel("", ctx);
    expect(ctx.ui.select.mock.calls[0][0]).toContain("not configured");
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(path(), "utf8"))).toEqual(choice);
    expect(resolveModel(ctx)).toEqual(choice);
  });
  it("does not write when either selection is cancelled", async () => {
    const original = JSON.stringify(choice);
    writeFileSync(path(), original);
    const reasoning = { ...model, reasoning: true };
    for (const answers of [[undefined], ["p/vendor/m", undefined]]) {
      const ctx = context(answers, [reasoning]);
      await configureModel("", ctx);
      expect(ctx.ui.select.mock.calls[0][0]).toContain("p/vendor/m:off");
      expect(readFileSync(path(), "utf8")).toBe(original);
    }
  });
  it("filters case-insensitively, sorts and prioritizes the saved model and thinking", async () => {
    const reasoning = { ...model, reasoning: true };
    const other = { ...reasoning, id: "alpha" };
    writeFileSync(path(), JSON.stringify({ ...choice, thinking: "high" }));
    const ctx = context(["p/vendor/m", "low"], [reasoning, other]);
    await configureModel("P/", ctx);
    expect(ctx.ui.select.mock.calls[0][1]).toEqual(["p/vendor/m", "p/alpha"]);
    expect(ctx.ui.select.mock.calls[1][1][0]).toBe("high");
    expect(JSON.parse(readFileSync(path(), "utf8")).thinking).toBe("low");
    const filtered = context([undefined], [reasoning, other]);
    await configureModel("ALPHA", filtered);
    expect(filtered.ui.select.mock.calls[0][1]).toEqual(["p/alpha"]);
    const none = context([], [reasoning]);
    await configureModel("missing", none);
    expect(none.ui.select).not.toHaveBeenCalled();
    expect(none.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("No available models match"),
      "info",
    );
  });
});
