import { afterEach, expect, test } from "vitest";
import type { TaskView } from "../src/coordinator.ts";
import { task } from "./fixtures/task.ts";
import { REPORT_CACHE_BYTES, ReportStore } from "../src/report-store.ts";
import {
  captureReport,
  deliveryText,
  ENVELOPE_BYTES,
  INLINE_BYTES,
  PREVIEW_BYTES,
  excerpt,
  oneLine,
  readReport,
  replyBatch,
  sanitize,
  errorResult,
  prepareToolResult,
} from "../src/reports.ts";

let store = new ReportStore();
afterEach(() => {
  store.dispose();
  store = new ReportStore();
});
const capture = (fields: Partial<TaskView>) => {
  const value = task(fields);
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

test("the model envelope includes JSON escape expansion and preserves the full batch", () => {
  const tasks = Array.from({ length: 60 }, (_, i) =>
    capture({
      id: `task-${i}`,
      description: "label".repeat(500),
      response: "\x00".repeat(2000),
      error: '"\\\n'.repeat(2000),
      status: "failed",
    }),
  );
  const { result } = prepareToolResult(tasks, store);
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

test("oversized handoffs lead with new questions, then failures, without reordering the full report", () => {
  const tasks = [
    capture({
      id: "seen",
      status: "question",
      delivered: true,
      response: "NEEDS_INPUT: Already delivered",
    }),
    ...Array.from({ length: 30 }, (_, i) =>
      capture({
        id: "failure-" + i,
        status: "failed",
        error: "\0".repeat(512),
      }),
    ),
    capture({
      id: "ask",
      status: "question",
      response: "NEEDS_INPUT: Which API?",
    }),
  ];
  const { result: tool } = prepareToolResult(tasks, store);
  const batch = replyBatch(tasks, store);
  for (const text of [tool.content[0]!.text, batch.content]) {
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ENVELOPE_BYTES);
    const { attentionCount, attention, report } = JSON.parse(text);
    expect(attentionCount).toBe(31);
    expect(attention[0]).toEqual({
      id: "ask",
      response: "NEEDS_INPUT: Which API?",
    });
    expect(attention[1].id).toBe("failure-0");
    expect(attention.length).toBeLessThan(attentionCount);
    expect(attention[1].report.id).toBe(tasks[1].report.id);
    const all = complete(report.id);
    expect(all).toMatch(/failure-0.*Which API\?/s);
  }
  for (const { details } of [tool, batch])
    expect(details.tasks[0]!.id).toBe("ask");
});

test("paging preserves which question was new beyond the preview", () => {
  const questions = Array.from({ length: 60 }, (_, i) =>
    capture({
      id: String(i),
      status: "question",
      response: "NEEDS_INPUT: " + "x".repeat(950),
    }),
  );
  for (const seen of [58, 59]) {
    const tasks = questions.map((q, i) => ({ ...q, delivered: i === seen }));
    const { result: wait } = prepareToolResult(tasks, store, "wait");
    const { attentionCount, attention, report } = JSON.parse(
      wait.content[0]!.text,
    );
    expect(attentionCount).toBe(questions.length - 1);
    expect(attention.length).toBeLessThan(seen);
    expect(attention.map((item: TaskView) => item.id)).toEqual(
      questions.slice(0, attention.length).map((t) => t.id),
    );
    const { states, updates } = JSON.parse(complete(report.id));
    expect(states).toEqual(tasks.map((t) => t.status));
    expect(updates.map((u: { id: string }) => u.id)).toEqual(
      tasks.filter((t) => !t.delivered).map((t) => t.id),
    );
    const { result: inspect } = prepareToolResult(tasks, store);
    const rows = JSON.parse(complete(inspect.details.report!.id));
    expect(
      rows.filter((r: TaskView) => r.delivered).map((r: TaskView) => r.id),
    ).toEqual([String(seen)]);
  }
});

test("inspection retains the working answer independently of report size and expiry", () => {
  const response = "✓".repeat(630);
  const items = ["short", "long ".repeat(32)].map((description, i) =>
    capture({ id: String(i), description, response }),
  );
  expect(items[0].report.bytes).toBeLessThan(INLINE_BYTES);
  expect(items[1].report.bytes).toBeGreaterThan(INLINE_BYTES);
  const long = capture({ id: "long", response: response.repeat(2) });
  const wait = prepareToolResult([...items, long], store, "wait");
  expect(JSON.parse(wait.result.content[0].text).updates).toEqual([
    { id: "0", response },
    { id: "1", response },
    {
      id: "long",
      response: excerpt(long.response, PREVIEW_BYTES),
      report: long.report,
    },
  ]);
  for (const t of [...items, long]) store.releaseAfterDecision(t.report.id);
  store.beginTurn();
  store.beginTurn();
  store.put("x".repeat(REPORT_CACHE_BYTES));
  for (const t of [...items, long]) {
    expect(() => store.read(t.report.id)).toThrow(/no longer available/);
    const { result } = prepareToolResult([{ ...t, delivered: true }], store);
    expect(JSON.parse(result.content[0].text)[0].response).toBe(
      t === long ? excerpt(response.repeat(2), INLINE_BYTES) : response,
    );
  }
});

test("a spilled group of inline replies exposes each finding and its individual report", () => {
  const tasks = Array.from({ length: 6 }, (_, i) =>
    capture({
      id: "result-" + i,
      response: `Finding ${i}: ` + "✓".repeat(490) + ` end ${i}`,
    }),
  );
  expect(tasks.every((t) => t.report.bytes <= INLINE_BYTES)).toBe(true);
  for (const text of [
    prepareToolResult(tasks, store, "wait").result.content[0].text,
    prepareToolResult(tasks, store).result.content[0].text,
    replyBatch(tasks, store).content,
  ]) {
    const { answers, answerCount, report } = JSON.parse(text);
    expect(answerCount).toBe(tasks.length);
    expect(answers.map((a: TaskView) => a.id)).toEqual(tasks.map((t) => t.id));
    expect(complete(report.id)).toContain("end 5");
    for (const [i, t] of tasks.entries()) {
      const a = answers[i];
      expect(a.response).toBe(excerpt(t.response, PREVIEW_BYTES));
      expect(a.report.id).toBe(t.report.id);
      expect(JSON.parse(complete(a.report.id)).response).toBe(t.response);
    }
  }
});

test("an explicit group inspection can revisit results without turning them into updates", () => {
  const tasks = Array.from({ length: 6 }, (_, i) =>
    capture({
      id: String(i),
      delivered: true,
      response: "Seen " + "x".repeat(1500),
    }),
  );
  const { result } = prepareToolResult(tasks, store);
  const text = result.content[0].text;
  const payload = JSON.parse(text);
  expect(payload.previousCount).toBe(tasks.length);
  expect(payload.previous.map((t: TaskView) => t.id)).toEqual(
    tasks.map((t) => t.id),
  );
  expect(deliveryText(text)).toContain("Seen ");
  expect(payload.answers).toBeUndefined();
  expect(
    JSON.parse(prepareToolResult(tasks, store, "wait").result.content[0].text)
      .updates,
  ).toEqual([]);
});

test("complete answers win over more expensive previews with links", () => {
  const response = "v".repeat(509) + "PASS";
  const tasks = Array.from({ length: 13 }, (_, i) =>
    capture({ id: "t123456789012" + String(100 + i), response }),
  );
  tasks.push(capture({ id: "long", response: "w".repeat(1450) }));
  const { result } = prepareToolResult(tasks, store, "wait");
  const text = result.content[0].text;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ENVELOPE_BYTES);
  expect(JSON.parse(text).answers.slice(0, 13)).toEqual(
    tasks.slice(0, 13).map(({ id }) => ({ id, response })),
  );
});

test("holds and short findings survive pressure from expensive previews", () => {
  const tasks = Array.from({ length: 35 }, (_, i) =>
    capture({
      id: "t123456789012" + String(100 + i),
      response: "x".repeat(900),
      operatorPaused: i < 4 || undefined,
    }),
  );
  const held = tasks.slice(0, 4).map((t) => t.id);
  tasks.push(capture({ id: "expensive", response: "\0".repeat(250) }));
  tasks.push(capture({ id: "short", response: "Ready." }));
  const { result } = prepareToolResult(tasks, store, "wait");
  const text = result.content[0].text;
  const payload = JSON.parse(text);
  expect(payload.operatorPaused).toEqual(held);
  expect(payload.answers).toHaveLength(tasks.length - 1);
  expect(payload.answers.at(-1)).toEqual({ id: "short", response: "Ready." });
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ENVELOPE_BYTES);
});

test("questions and failures lead, then breadth takes precedence over detail", () => {
  const tasks = [
    capture({ id: "old", delivered: true, response: "Do not repeat" }),
    capture({ id: "short", response: "Done." }),
    ...Array.from({ length: 24 }, (_, i) =>
      capture({ id: "r" + i, response: `Finding ${i} ` + "x".repeat(900) }),
    ),
    capture({
      id: "failure",
      status: "failed",
      error: "Failure reason",
      unsent: 1,
    }),
    capture({
      id: "question",
      status: "question",
      response: "NEEDS_INPUT: Which API?",
    }),
  ];
  const { result } = prepareToolResult(tasks, store, "wait");
  const text = result.content[0].text;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ENVELOPE_BYTES);
  const payload = JSON.parse(text);
  expect(payload.attention).toMatchObject([
    { id: "question" },
    { id: "failure", unsent: 1 },
  ]);
  expect(payload.answerCount).toBe(25);
  expect(payload.answers).toHaveLength(25);
  expect(payload.answers[0]).toEqual({ id: "short", response: "Done." });
  expect(payload.answers[1].response.length).toBeGreaterThan(
    payload.answers.at(-1).response.length,
  );
  expect(payload.answers.at(-1).response).toMatch(/^Finding 23 .*…$/);
  expect(result.details.tasks).toHaveLength(8);
  expect(text).not.toContain("Do not repeat");
});

test("small payloads keep all results on the wire but only eight prioritized diagnostics", () => {
  const source = Symbol("source");
  const seen = Object.assign(task({ status: "question", delivered: true }), {
    [source]: {},
  });
  const tasks = [
    seen,
    ...Array.from({ length: 10 }, (_, i) =>
      task({ id: `old-${i}`, status: "active" }),
    ),
    task({ id: "answer" }),
    task({ id: "failed", status: "failed", error: "Evidence" }),
    task({ id: "question", status: "question" }),
  ];
  const inspect = prepareToolResult(tasks, store);
  const wait = prepareToolResult(tasks, store, "wait");
  const automatic = replyBatch(tasks, store);
  for (const { details } of [inspect.result, wait.result, automatic]) {
    expect(details).toMatchObject({
      count: 14,
      statusCounts: { question: 2, active: 10, ready: 1, failed: 1 },
    });
    expect(details.report).toBeUndefined();
    expect(details.tasks).toHaveLength(8);
    expect(details.tasks.slice(0, 3).map((t) => t.id)).toEqual([
      "question",
      "failed",
      "answer",
    ]);
  }
  expect(
    JSON.parse(inspect.result.content[0]!.text).map((t: TaskView) => t.id),
  ).toEqual(tasks.map((t) => t.id));
  expect(JSON.parse(wait.result.content[0]!.text)).toEqual({
    states: tasks.map((t) => t.status),
    updates: [
      { id: "answer", response: "A real reply" },
      { id: "failed", response: "A real reply", error: "Evidence" },
      { id: "question", response: "A real reply" },
    ],
  });
  expect(Object.getOwnPropertyDescriptor(wait.handoff[0], source)?.value).toBe(
    seen[source],
  );
  expect(wait.handoff[0]!.response).toBe("");
  expect(wait.handoff.at(-1)).toBe(tasks.at(-1));
  expect(automatic.content).toContain("old-9");
});

test("a spilled wait counts delivered failures without repeating evidence or raising fresh attention", () => {
  const failed = task({
    id: "held-failure",
    status: "failed",
    delivered: true,
    error: "Stale evidence",
    operatorPaused: true,
  });
  const tasks = [
    failed,
    ...Array.from({ length: 1200 }, (_, i) =>
      task({ id: `done-${i}`, status: "failed", delivered: true }),
    ),
    task({ id: "ask", status: "question", response: "Which API?" }),
  ];
  const { result } = prepareToolResult(tasks, store, "wait");
  const payload = JSON.parse(result.content[0]!.text);
  expect(payload.summary).toContain("1201 failed");
  expect(payload.attentionCount).toBe(1);
  expect(payload.attention).toEqual([{ id: "ask", response: "Which API?" }]);
  expect(payload.operatorPaused).toEqual([failed.id]);
  expect(JSON.parse(complete(payload.report.id))).toEqual({
    states: tasks.map((t) => t.status),
    updates: [{ id: "ask", response: "Which API?" }],
    operatorPaused: [failed.id],
  });
  expect(
    result.details.tasks.find((t) => t.id === failed.id),
  ).not.toHaveProperty("error", failed.error);
});

test("operator holds are explicit independently of status and absent for model pauses", () => {
  const held = task({ id: "held", status: "question", operatorPaused: true });
  const paused = task({ id: "paused", status: "paused" });
  const wire = (value: TaskView | TaskView[]) =>
    JSON.parse(prepareToolResult(value, store).result.content[0]!.text);
  expect(wire(held)).toMatchObject({
    status: "question",
    operatorPaused: true,
  });
  expect(wire(paused)).toEqual({ id: "paused", status: "paused" });
  expect(wire([paused, held])).toMatchObject([
    { status: "paused" },
    { status: "question", operatorPaused: true },
  ]);
  expect(replyBatch([held], store).content).toContain(
    "Subagent held is held by the operator.",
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
