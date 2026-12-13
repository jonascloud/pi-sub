import { expect, test } from "vitest";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { first, second, task } from "./fixtures/task.ts";
import { ReportStore } from "../src/report-store.ts";
import { prepareToolResult, readReport, replyBatch } from "../src/reports.ts";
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
    execution: {
      provider: "local",
      model: "vendor/reasoner",
      thinking: "high",
    },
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
  expect(overview).toMatch(/Ready · #1 · Research +m · off\nA real reply/);
  expect(overview).toMatch(
    /Question · #2 · Scope +vendor\/reasoner · high\nWhich scope\?/,
  );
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
      if (oversized) {
        expect(expanded).toContain("New questions and failures: 2");
        expect(expanded).toContain("New answers: 1");
        expect(expanded).toContain(`Subagent ${first}\nA real reply`);
        expect(expanded).toContain(`Subagent ${second}\nWhich scope?`);
      } else {
        expect(expanded).toContain("Subagent verify");
        expect(expanded).toContain("A real error\n");
        expect(expanded).toContain("Last response:\nPartial answer");
        if (typeof wire === "string" && wire.startsWith("{")) {
          expect(expanded).toContain(
            "States (in request order): ready, question, failed, active, stopped",
          );
        } else {
          expect(expanded.startsWith(`${wire}\n\n`)).toBe(true);
        }
      }
      expect(expanded).toContain(`Question · #2 · Scope\nID: ${second}`);
      expect(expanded).toContain("local/vendor/reasoner:high");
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

test("inline tool deliveries expand decoded multiline text and distinguish operator holds", ({
  onTestFinished,
}) => {
  const store = new ReportStore();
  onTestFinished(() => store.dispose());
  const held = task({
    id: "held",
    status: "failed",
    operatorPaused: true,
    response: 'First "quote"\nSecond \\path\n\x1b[31mThird\x1b[0m\x07',
    error: "Evidence\nDetails",
    report: store.put("Full evidence"),
    unsent: 2,
  });
  const paused = task({
    id: "model",
    status: "paused",
    description: "Rethink",
  });
  for (const mode of ["inspect", "wait"] as const) {
    const result = prepareToolResult([held, paused], store, mode).result;
    const collapsed = toolView(result).join("\n");
    expect(collapsed).toContain("Failed · held · Held by operator");
    expect(collapsed).toContain("Paused · model · Rethink");
    const expanded = toolView(result, true)
      .map((line) => line.trimEnd())
      .join("\n");
    expect(expanded).toContain(
      'Evidence\nDetails\n\nLast response:\nFirst "quote"\nSecond \\path\nThird',
    );
    expect(expanded).toContain("Unsent instructions: 2");
    expect(expanded).toContain(`Report: ${held.report!.id}`);
    expect(expanded).not.toMatch(/[\x07\x1b]|\\u00/);
    expect(result.details.tasks[0]!.preview).not.toContain("\n");
  }
  expect(messageView(replyBatch([held], store)).join("\n")).toContain(
    "Held by operator",
  );
});

test("collapsed rows stay bounded even when every task fits on the wire", ({
  onTestFinished,
}) => {
  const store = new ReportStore();
  onTestFinished(() => store.dispose());
  const tasks = [
    ...Array.from({ length: 10 }, (_, i) =>
      task({ id: `old-${i}`, status: "ready", delivered: true }),
    ),
    task({ id: second, status: "ready", response: "New answer" }),
  ];
  const result = prepareToolResult(tasks, store, "wait").result;
  expect(result.details.report).toBeUndefined();
  const collapsed = toolView(result);
  expect(collapsed[0]).toBe("11 tasks · 11 ready");
  expect(collapsed.filter((line) => line.startsWith("Ready ·"))).toHaveLength(
    8,
  );
  expect(collapsed).toContain("New answer");
  expect(collapsed).toContain("Showing 8 of 11 tasks");
  expect(toolView(result, true).join("\n")).toContain(`ID: ${second}`);
});

test("report pages retain their own text format", ({ onTestFinished }) => {
  const store = new ReportStore();
  onTestFinished(() => store.dispose());
  const { id } = store.put('{"response":"One\\nTwo"}\nSecond line');
  const page = readReport(store, id);
  expect(toolView(page)[0]).toContain(`Report ${id} · byte 0`);
  expect(
    toolView(page, true)
      .map((line) => line.trimEnd())
      .join("\n"),
  ).toContain('{"response":"One\\nTwo"}\nSecond line');
});

test("tool expansion sanitizes and wraps unrecognized text without interpreting it", () => {
  const text = JSON.stringify({
    id: "unknown",
    response: "A\nB",
    extra: "x".repeat(100),
  });
  for (const input of [text, `\x1b[31m${text}\x1b[0m`]) {
    const lines = toolView(
      { content: [{ type: "text", text: input }], details: { tasks: [] } },
      true,
      20,
    );
    expect(lines.every((line) => line.length <= 20)).toBe(true);
    expect(lines.map((line) => line.trimEnd()).join("")).toBe(text);
  }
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
  expect(call("sub_task", { description: "Check", model: "p/small:off" })).toBe(
    "Delegate · Check",
  );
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
