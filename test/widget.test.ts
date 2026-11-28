import { expect, test } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TaskView } from "../src/coordinator.ts";
import { renderWidget } from "../src/widget.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Pick<Theme, "fg" | "bold">;
const task = (fields: Partial<TaskView> = {}): TaskView => ({
  id: "a",
  description: "Investigate",
  sessionFile: "native.jsonl",
  execution: { provider: "p", model: "m", thinking: "off" },
  status: "active",
  activity: "cmd",
  turns: 7,
  toolUses: 3,
  tokens: 21,
  elapsedMs: 65000,
  response: "",
  unsent: 0,
  delivered: false,
  ...fields,
});
const render = (tasks: TaskView[], width = 80, inputTokens = 12345) =>
  renderWidget(tasks, width, theme, { inputTokens, outputTokens: 678 });

test("delivered work is folded away while outstanding replies remain visible", () => {
  const text = render([
    task({ status: "ready", response: "Important answer" }),
    ...(["queued", "paused", "active"] as const).map((status) =>
      task({ status, description: `${status} continuation`, delivered: true }),
    ),
    task({
      status: "ready",
      description: "Already delivered",
      delivered: true,
    }),
  ]).join("\n");
  expect(text).toContain("Important answer");
  for (const status of ["queued", "paused", "active"])
    expect(text).toContain(`${status} continuation`);
  expect(text).not.toContain("Already delivered");
  expect(text).toContain("1 delivered");
});

test("keeps failures and pauses visible when there are more tasks than rows", () => {
  const many = [
    ...Array.from({ length: 9 }, (_, i) =>
      task({ description: `Running ${i}` }),
    ),
    task({ status: "paused", description: "Paused" }),
    task({ status: "failed", description: "Broken", error: "exited 1" }),
  ];
  const lines = render(many);
  expect(lines).toHaveLength(9);
  expect(lines.slice(0, 5).join()).toMatch(/Running 0.*Running 4/);
  expect(lines[5]).toContain("Paused");
  expect(lines[6]).toContain("Broken · exited 1");
  expect(lines[7]).toBe("  +4 more");
  for (const width of [0, 1, 3, 10, 40])
    for (const line of render(many, width))
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  expect(
    render([
      task({ description: "\x1b[31mRed\x07", response: "a\x1b]8;;x\x07b" }),
    ])[0],
  ).toBe("  cmd  1:05 Red · ab");
});
