import { expect, test, vi } from "vitest";
import { task as fixture } from "./fixtures/task.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type {
  ExtensionUIContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { TaskView } from "../src/coordinator.ts";
import { mountWidget, renderWidget } from "../src/widget.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Pick<Theme, "fg" | "bold">;
const task = (fields: Partial<TaskView> = {}) =>
  fixture({
    description: "Investigate",
    status: "active",
    activity: "cmd",
    elapsedMs: 65000,
    response: "",
    ...fields,
  });
const render = (
  tasks: TaskView[],
  width = 80,
  delivered = 0,
  parentAborted = false,
) =>
  renderWidget(
    tasks,
    width,
    theme,
    {
      inputTokens: 12345,
      outputTokens: 678,
      delivered,
    },
    parentAborted,
  );

test("delivered work is folded away while outstanding replies remain visible", () => {
  const text = render(
    [
      task({ status: "ready", response: "Important answer" }),
      ...(["queued", "paused", "active"] as const).map((status) =>
        task({
          status,
          description: `${status} continuation`,
          delivered: true,
        }),
      ),
    ],
    80,
    3,
  ).join("\n");
  expect(text).toContain("Important answer");
  for (const status of ["queued", "paused", "active"])
    expect(text).toContain(`${status} continuation`);
  expect(text).toContain("3 delivered");
});

test("gives new questions, failures and pauses priority when rows are scarce", () => {
  const many = [
    ...Array.from({ length: 9 }, (_, i) =>
      task({ description: `Running ${i}` }),
    ),
    task({ status: "paused", description: "Paused" }),
    task({ status: "failed", description: "Broken", error: "exited 1" }),
    task({
      id: "t123456789012002",
      status: "question",
      response: "Which scope?",
    }),
  ];
  const lines = render(many);
  expect(lines).toHaveLength(9);
  expect(lines.slice(0, 4).join()).toMatch(/Running 0.*Running 3/);
  expect(lines[4]).toContain("Paused");
  expect(lines[5]).toContain("Broken · exited 1");
  expect(lines[6]).toMatch(/ask .*#2 Investigate · Which scope\?/);
  expect(lines[7]).toBe("  +5 more");

  const crowded = render([
    ...Array.from({ length: 8 }, () => many[10]!),
    many[11]!,
  ]);
  expect(crowded.some((line) => line.includes("Which scope?"))).toBe(true);
  for (const width of [0, 1, 3, 10, 40])
    for (const line of render(many, width))
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  expect(
    render([
      task({ description: "\x1b[31mRed\x07", response: "a\x1b]8;;x\x07b" }),
    ])[0],
  ).toMatch(/^m +cmd +1:05 #1 Red · ab$/);
});

test("task columns stay aligned across models, states and elapsed hours", () => {
  const running = task({
    description: "Check releases " + "界".repeat(60),
    execution: {
      provider: "openai-codex",
      model: "gpt-6.1-terra",
      thinking: "medium",
    },
  });
  const question = task({
    status: "question",
    response: "Which scope?",
    elapsedMs: 36661000,
    execution: { provider: "p", model: "界".repeat(10), thinking: "high" },
  });
  const [a, b] = render([running, question], 140).map((line) =>
    stripTerminalSequences(line),
  );
  expect(a).toMatch(/^gpt-6\.1-terra cmd    1:05 #1 Check releases/);
  expect(b).toMatch(/^界+… +ask   10h11 #1 Investigate · Which scope\?$/);
  for (const line of [a, b]) expect(visibleWidth(line.split("#")[0])).toBe(26);
  expect(render([running], 32)[0]).toMatch(/^cmd +1:05 #1 Check/);
  for (let width = 1; width <= 140; width++)
    for (const line of render([running, question], width))
      expect(visibleWidth(line)).toBeLessThanOrEqual(Math.min(width, 96));
});

test("widget notifications and clock ticks request renders without listing tasks", ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const requestRender = vi.fn();
  let component:
    { render(width: number): string[]; dispose?(): void } | undefined;
  const ui = {
    theme,
    setWidget(
      _key: string,
      factory: Parameters<ExtensionUIContext["setWidget"]>[1],
    ) {
      if (!factory) {
        component?.dispose?.();
        component = undefined;
        return;
      }
      component = factory(
        { requestRender } as unknown as Parameters<
          NonNullable<typeof factory>
        >[0],
        theme as Theme,
      );
    },
  } as ExtensionUIContext;
  const outstanding = vi.fn(() => [task()]);
  const unsubscribe = vi.fn();
  let notify!: () => void;
  const coordinator = {
    outstanding,
    running: true,
    summary: () => ({ inputTokens: 0, outputTokens: 0, delivered: 0 }),
    subscribe(listener: () => void) {
      notify = listener;
      return unsubscribe;
    },
  };
  let aborted = false;
  const widget = mountWidget(ui, coordinator, () => aborted);
  requestRender.mockClear();
  vi.advanceTimersByTime(1000);
  expect(requestRender).toHaveBeenCalledTimes(1);
  aborted = true;
  widget.refresh();
  expect(requestRender).toHaveBeenCalledTimes(2);
  coordinator.running = false;
  notify();
  vi.advanceTimersByTime(1000);
  expect(requestRender).toHaveBeenCalledTimes(3);
  expect(outstanding).not.toHaveBeenCalled();
  expect(component!.render(80).at(-1)).toContain("/sub:stop to pause");
  expect(outstanding).toHaveBeenCalledOnce();
  expect(render([task()], 80, 0, false).at(-1)).not.toContain("/sub:stop");
  expect(
    render(
      [task({ status: "paused" }), task({ status: "ready" })],
      80,
      0,
      true,
    ).at(-1),
  ).not.toContain("/sub:stop");
  expect(render([task({ status: "queued" })], 80, 0, true).at(-1)).toContain(
    "/sub:stop to pause",
  );
  widget.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
