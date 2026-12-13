import { expect, test } from "vitest";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { first, second, task } from "./fixtures/task.ts";
import { ReportStore } from "../src/report-store.ts";
import { prepareToolResult, replyBatch } from "../src/reports.ts";
import { renderReplies, taskToolRenderers } from "../src/views.ts";

const theme = {
  bold: (text: string) => text,
  fg: (_color: string, text: string) => text,
} as Parameters<MessageRenderer>[2];
const hint = () => "";
const options = { outputPad: 0, keyText: hint, keyHint: hint };
const renderResult = taskToolRenderers("sub_result").renderResult!;
const toolView = (
  result: Parameters<typeof renderResult>[0],
  expanded = false,
  width = 160,
) =>
  renderResult(result, { expanded, isPartial: false }, theme, {
    outputPad: 0,
    isError: false,
  } as Parameters<typeof renderResult>[3]).render(width);
const messageView = (
  batch: ReturnType<typeof replyBatch>,
  expanded = false,
  width = 160,
) =>
  renderReplies(
    { ...batch, role: "custom", timestamp: 0 },
    { ...options, expanded },
    theme,
  )!.render(width);

const taskSet = [
  task(),
  task({
    id: second,
    status: "question",
    description: "Scope",
    response: "Which scope?",
  }),
  task({
    id: "verify",
    status: "failed",
    description: "Verify",
    response: "Partial answer",
    error: "A real error",
    unsent: 1,
  }),
  task({
    id: "explore",
    status: "active",
    description: "Explore",
    response: "Working draft",
  }),
  task({
    id: "compare",
    status: "stopped",
    description: "Compare",
    response: "Interrupted draft",
  }),
];

test("collapsed deliveries share a structured overview, including questions and failed follow-ups", ({
  onTestFinished,
}) => {
  const store = new ReportStore();
  onTestFinished(() => store.dispose());
  const rows = toolView(prepareToolResult(taskSet, store).result);
  expect(rows).toEqual(messageView(replyBatch(taskSet, store)));
  expect(rows[0]).toMatch(/^5 tasks · .*1 question/);
  const overview = rows.join("\n");
  expect(overview).toContain("Ready · #1 · Research\nA real reply");
  expect(overview).toContain("Question · #2 · Scope\nWhich scope?");
  expect(overview).toContain(
    "A real error\nLast response: Partial answer\nUnsent instructions are kept.",
  );
  expect(overview).not.toMatch(/Working draft|Interrupted draft/);
  expect(toolView(prepareToolResult([], store).result)).toEqual(["No tasks"]);
});

test.for([false, true])(
  "expanded deliveries show delivered text followed by metadata (oversized: %s)",
  (oversized, { onTestFinished }) => {
    const store = new ReportStore();
    onTestFinished(() => store.dispose());
    const tasks = oversized
      ? [
          ...taskSet,
          ...Array.from({ length: 20 }, (_, i) =>
            task({
              id: `paused-${i}`,
              status: "paused",
              description: `Paused ${i}`,
              response: "x".repeat(512),
            }),
          ),
        ]
      : taskSet;
    const { result } = prepareToolResult(
      tasks,
      store,
      oversized ? "inspect" : "wait",
    );
    const batch = replyBatch(tasks, store);
    for (const [wire, report, render] of [
      [
        result.content[0]!.text,
        result.details.report,
        toolView.bind(null, result),
      ],
      [batch.content, batch.details.report, messageView.bind(null, batch)],
    ] as const) {
      const expanded = render(true, 8192)
        .map((line) => line.trimEnd())
        .join("\n");
      expect(expanded.startsWith(`${wire}\n\n`)).toBe(true);
      expect(expanded).toContain(`Question · #2 · Scope\nID: ${second}`);
      expect(expanded).toContain("4 tokens");
      expect(expanded).toContain("Unsent instructions: 1");
      if (oversized) {
        const rows = render(false);
        expect(rows[0]).toContain("20 paused");
        expect(rows).toContain("Showing 8 of 25 tasks");
        expect(rows.at(-1)).toContain(report!.id);
        expect(expanded).toContain("Showing 8 of 25 tasks");
        expect(expanded).toContain(`Report: ${report!.id}`);
      }
    }
  },
);

test("tool expansion sanitizes and wraps the wire text without interpreting it", () => {
  const text =
    '\x1b[31m{"response":"A\\nB","extra":"' + "x".repeat(100) + '"}\x1b[0m';
  const lines = toolView(
    { content: [{ type: "text", text }], details: {} },
    true,
    20,
  );
  expect(lines.every((line) => line.length <= 20)).toBe(true);
  expect(lines.map((line) => line.trimEnd()).join("")).toBe(
    text.replace(/\x1b\[\d+m/g, ""),
  );
});

test("requests distinguish same-runtime tasks and name one result action", () => {
  const call = (
    tool: Parameters<typeof taskToolRenderers>[0],
    args: object,
  ) => {
    const renderCall = taskToolRenderers(tool).renderCall!;
    return renderCall(args, theme, { outputPad: 0 } as Parameters<
      typeof renderCall
    >[2]).render(160)[0];
  };
  expect(call("sub_message", { id: first })).toBe("Message · #1");
  expect(call("sub_message", { id: second })).toBe("Message · #2");
  expect(call("sub_result", { ids: [first, second], wait: true })).toBe(
    "Wait for · #1, #2",
  );
  expect(call("sub_result", { ids: [second], finish: true })).toBe(
    "Accept · #2",
  );
  expect(call("sub_control", { ids: [first], action: "pause" })).toBe(
    "Pause · #1",
  );
});
