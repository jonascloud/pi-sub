import { expect, test } from "vitest";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import type { TaskView } from "../src/coordinator.ts";
import { ReportStore } from "../src/report-store.ts";
import { replyBatch, toolResult } from "../src/reports.ts";
import { renderReplies, taskToolRenderers } from "../src/views.ts";

test("tool results and automatic delivery show the same mixed task overview", ({
  onTestFinished,
}) => {
  const task = (
    status: TaskView["status"],
    description: string,
    response = "",
    error?: string,
  ) =>
    ({
      id: description,
      description,
      status,
      response,
      error,
      execution: { provider: "p", model: "m", thinking: "off" },
    }) as TaskView;
  const active = task("active", "Explore", "Working draft");
  const tasks = [
    task("ready", "Research", "A real reply"),
    task("failed", "Verify", "", "A real error"),
    active,
    task("accepted", "Review"),
    task("stopped", "Compare", "Interrupted draft"),
    ...Array.from({ length: 20 }, (_, i) =>
      task("paused", `Paused ${i}`, "x".repeat(512)),
    ),
  ];
  const store = new ReportStore();
  onTestFinished(() => store.dispose());
  const theme = {
    bold: (text: string) => text,
    fg: (_color: string, text: string) => text,
  } as Parameters<MessageRenderer>[2];
  const hint = () => "";
  const options = {
    expanded: false,
    outputPad: 0,
    keyText: hint,
    keyHint: hint,
  };
  const renderResult = taskToolRenderers("sub_result").renderResult!;
  const render = (result: ReturnType<typeof toolResult>) =>
    renderResult(result, { expanded: false, isPartial: false }, theme, {
      outputPad: 0,
      isError: false,
    } as Parameters<typeof renderResult>[3]).render(160);
  const result = toolResult(tasks, store);
  const batch = replyBatch(tasks, store);
  const rows = render(result);
  const delivered = renderReplies(
    { ...batch, role: "custom", timestamp: 0 },
    options,
    theme,
  )!.render(160);
  expect(rows.slice(0, -1)).toEqual(delivered.slice(0, -1));
  expect(rows.at(-1)).toContain(result.details.report!.id);
  expect(delivered.at(-1)).toContain(batch.details.report!.id);
  expect(rows[0]).toMatch(/^25 tasks · .*20 paused/);
  expect(rows).toContain("Showing 8 of 25 tasks");
  const overview = rows.join("\n");
  expect(overview).toContain("Ready · Research\nA real reply");
  expect(overview).toContain("Failed · Verify\nA real error");
  expect(overview).toContain("Accepted · Review\nStopped · Compare\n");
  expect(overview).not.toMatch(/Working draft|Interrupted draft/);
  expect(render(toolResult(active, store))).toEqual(["Active · Explore"]);
});
