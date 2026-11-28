import { afterEach, expect, test } from "vitest";
import type { TaskView } from "../src/coordinator.ts";
import { REPORT_CACHE_BYTES, ReportStore } from "../src/report-store.ts";
import {
  captureReport,
  ENVELOPE_BYTES,
  excerpt,
  oneLine,
  readReport,
  replyBatch,
  sanitize,
  errorResult,
  toolResult,
} from "../src/reports.ts";

let store = new ReportStore();
afterEach(() => {
  store.dispose();
  store = new ReportStore();
});
const task: TaskView = {
  id: "task-1",
  description: "Review changes",
  execution: { provider: "p", model: "m", thinking: "off" },
  sessionFile: "native.jsonl",
  status: "ready",
  activity: "",
  turns: 1,
  toolUses: 0,
  tokens: 1,
  elapsedMs: 1,
  response: "Question?\nImportant detail.",
  unsent: 0,
  delivered: false,
};
const capture = (fields: Partial<TaskView> = {}) => {
  const value = { ...task, ...fields };
  return { ...value, ...captureReport(value, store) };
};
function complete(id: string) {
  let text = "",
    offset = 0;
  while (true) {
    const page = store.read(id, offset);
    text += page.text;
    if (page.next === undefined) return text;
    offset = page.next;
  }
}

test("one envelope budget bounds batches and metadata, including JSON escape expansion", () => {
  const tasks = Array.from({ length: 60 }, (_, i) =>
    capture({
      id: `task-${i}`,
      description: "label".repeat(500),
      response: "\x00".repeat(2000),
      error: '"\\\n'.repeat(2000),
      status: "failed",
    }),
  );
  const result = toolResult(tasks, store);
  const batch = replyBatch(tasks, store);
  for (const text of [result.content[0]!.text, batch.content]) {
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ENVELOPE_BYTES);
    const ref = JSON.parse(text);
    expect(ref.summary).toContain("60");
    const full = complete(ref.report.id);
    expect(full).toContain("task-59");
    expect(full).toContain(tasks[59]!.report.id);
  }
  expect(result.details.tasks).toHaveLength(8);
  expect(batch.details.tasks).toHaveLength(8);
  const all = JSON.parse(
    complete(JSON.parse(result.content[0]!.text).report.id),
  );
  expect(all).toHaveLength(60);
  const error = errorResult("e".repeat(100000), store);
  expect(Buffer.byteLength(error.content[0]!.text)).toBeLessThanOrEqual(
    ENVELOPE_BYTES,
  );
  expect(complete(JSON.parse(error.content[0]!.text).report.id)).toBe(
    "e".repeat(100000),
  );
});

test("packaging an oversized handoff cannot evict the reports needed to read it", () => {
  const tasks = Array.from({ length: 20 }, (_, i) =>
    capture({ id: `t-${i}`, response: "x".repeat(2500) + i }),
  );
  store.put(
    "f".repeat(
      REPORT_CACHE_BYTES - tasks.reduce((n, task) => n + task.report.bytes, 0),
    ),
  );
  for (const text of [
    toolResult(tasks, store).content[0]!.text,
    replyBatch(tasks, store).content,
  ]) {
    const ref = JSON.parse(text).report;
    expect(ref.file).toBeDefined();
    expect(complete(ref.id)).toContain(tasks[0]!.report.id);
    for (const [i, task] of tasks.entries())
      expect(JSON.parse(complete(task.report.id)).response).toBe(
        "x".repeat(2500) + i,
      );
  }
  store.put("z"); // The handoff did not pin or refresh its members.
  expect(() => store.read(tasks[0]!.report.id)).toThrow(
    "Report no longer available",
  );
});

test("pages stay small even for escaped controls and preserve character boundaries", () => {
  const text = '\0\\"\n😀漢'.repeat(3000);
  const ref = store.put(text);
  let offset = 0;
  do {
    const result = readReport(store, ref.id, offset);
    expect(Buffer.byteLength(result.content[0]!.text)).toBeLessThanOrEqual(
      ENVELOPE_BYTES,
    );
    expect(result.content[0]!.text).not.toContain("�");
    const next = result.details.report.next;
    if (next === undefined) break;
    offset = next;
  } while (true);
  expect(complete(ref.id)).toBe(text);
  expect(excerpt("a😀z", 5)).toBe("a…");
  expect(excerpt("exact", 5)).toBe("exact");
  expect(excerpt("a�".repeat(20), 7)).toBe("a�…");
});

test("text for the screen carries no terminal commands or control characters", () => {
  const unsafe =
    "\x1b[31mVisible\x1b[0m\x1b]8;;https://evil.test\x07link\x1b]8;;\x07\x1b_Gpayload\x1b\\\x07\b\r\nnext";
  expect(sanitize(unsafe)).toBe("Visiblelink\nnext");
  expect(oneLine(unsafe)).toBe("Visiblelink next");
  expect(oneLine("x".repeat(500))).toBe("x".repeat(159) + "…");
});
