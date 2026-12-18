import { describe, expect, it, vi } from "vitest";
import type { Usage } from "@earendil-works/pi-ai";
import { Coordinator } from "../src/coordinator.ts";
import { REPORT_CACHE_BYTES } from "../src/report-store.ts";
import { prepareToolResult, replyBatch } from "../src/reports.ts";
import type {
  Worker,
  WorkerEvent,
  WorkerOptions,
  WorkerReport,
} from "../src/worker.ts";

const options: WorkerOptions = {
  cwd: "/",
  sessionDir: "/sessions",
  provider: "p",
  model: "m",
  thinking: "off",
  name: "test",
};
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const usage = (input: number, output = 0, cacheRead = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output + cacheRead,
  cost: {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    total: input + output + cacheRead,
  },
});

/** A report exists only once the process has ended, also when it was stopped. */
class Fake implements Worker {
  private report = Promise.withResolvers<WorkerReport>();
  private listener: (event: WorkerEvent) => void = () => {};
  constructor(
    readonly sessionFile: string,
    readonly continues: boolean,
  ) {}
  run = vi.fn((_input: string) => this.report.promise);
  stop = vi.fn(async () => {
    await this.report.promise;
  });
  onEvent(listener: (event: WorkerEvent) => void) {
    this.listener = listener;
    return () => {
      this.listener = () => {};
    };
  }
  emit(event: WorkerEvent) {
    this.listener(event);
  }
  close(report: Partial<WorkerReport> = {}) {
    this.report.resolve({
      text: "answer",
      interrupted: false,
      inputPersisted: true,
      saved: true,
      sessionLost: false,
      ...report,
    });
  }
}
function setup() {
  const workers: Fake[] = [];
  const c = new Coordinator({
    createWorker: (_options, sessionFile, continues) => {
      const worker = new Fake(sessionFile, continues ?? false);
      workers.push(worker);
      return worker;
    },
  });
  const start = (prompt = "brief") =>
    c.start({ prompt, description: prompt, worker: options });
  return { c, workers, start };
}

function receive(c: Coordinator) {
  c.markDelivered(c.inbox());
  c.beginTurn();
}

describe("parent decisions", () => {
  it.each([
    { text: "Done" },
    { text: "NEEDS_INPUT: Which API?" },
    { error: "No credentials" },
  ])(
    "preserves %o against the entire tool batch that receives it",
    async (report) => {
      const { c, workers, start } = setup();
      const a = start();
      const b = start();
      workers[0]!.close();
      await c.wait([a]);
      receive(c);
      workers[1]!.close(report);
      const snapshot = await c.wait([b]);
      for (const stage of ["before delivery", "same turn"]) {
        if (stage === "same turn") c.markDelivered(snapshot);
        await expect(c.message(b, "stale")).rejects.toThrow("later turn");
        await expect(c.control("stop", [a, b])).rejects.toThrow("later turn");
        expect(c.get(b)).toMatchObject({
          response: report.text ?? "answer",
          error: report.error,
          unsent: 0,
        });
        expect(c.get(a).status).toBe("ready");
      }
      c.beginTurn();
      c.markDelivered(c.getMany([a, b])); // Re-reading cannot renew the barrier.
      await c.message(b, "informed");
      expect(workers[2]!.run).toHaveBeenCalledExactlyOnceWith("informed");
      workers[2]!.close();
      await c.dispose();
    },
  );

  it("a parent stop cancels work but preserves outcomes that won the race", async () => {
    const { c, workers, start } = setup();
    const ids = ["interrupt", "reply", "failure", "finished", "queued"].map(
      start,
    );
    const stopping = c.control("stop", ids);
    await expect(c.control("pause", [ids[0]])).rejects.toThrow("stopping");
    workers[0].close({ interrupted: true });
    workers[1].close({ text: "NEEDS_INPUT: Which API?" });
    workers[2].close({ error: "failed" });
    workers[3].close();
    const views = await stopping;
    expect(views.map((t) => t.status)).toEqual([
      "stopped",
      "question",
      "failed",
      "ready",
      "stopped",
    ]);
    expect(c.inbox().map((t) => t.id)).toEqual(ids.slice(1, 4));
    c.markDelivered(views);
    expect(c.inbox()).toEqual([]);
    c.beginTurn();
    await c.message(ids[1], "answer");
    const discard = c.control("stop", ids.slice(1, 4));
    workers[4].close({ interrupted: true });
    expect((await discard).map((t) => t.status)).toEqual([
      "stopped",
      "stopped",
      "stopped",
    ]);
    expect(() => c.get(ids[1])).toThrow("Unknown task");
    await c.dispose();
  });

  it("preserves a completed reply even when its process is still winding down", async () => {
    const { c, workers, start } = setup();
    const id = start();
    const sending = c.message(id, "stale");
    workers[0]!.close({ text: "NEEDS_INPUT: Which API?" });
    await expect(sending).rejects.toThrow("not sent");
    expect(c.inbox()).toMatchObject([{ id, status: "question", unsent: 0 }]);
    expect(workers).toHaveLength(1);
    receive(c);
    await c.message(id, "v2");
    expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith("v2");
    workers[1]!.close();
    await c.dispose();
  });
});

describe("pausing and redirecting", () => {
  it("does not replay a synthetic resume alongside a subsequent correction", async () => {
    const { c, workers, start } = setup();
    const id = start();
    const pause = async (inputPersisted: boolean) => {
      const pausing = c.pauseRunning();
      workers.at(-1)!.close({ interrupted: true, inputPersisted });
      await pausing;
    };
    await pause(true);
    await c.control("continue", [id]);
    expect(workers[1].run).toHaveBeenCalledExactlyOnceWith(
      "Continue the task.",
    );
    await pause(false);
    expect(c.get(id).unsent).toBe(0);
    await c.message(id, "New plan");
    expect(workers[2].run).toHaveBeenCalledExactlyOnceWith("New plan");
    workers[2].close();
    await c.dispose();
  });

  it("a discarded task cannot acknowledge a concurrent correction", async () => {
    const { c, workers, start } = setup();
    const id = start();
    const message = expect(c.message(id, "correction")).rejects.toThrow(
      "Message not sent",
    );
    const discard = c.control("stop", [id]);
    workers[0].close({ interrupted: true });
    await Promise.all([message, discard]);
    expect(workers).toHaveLength(1);
    await c.dispose();
  });

  it("pausing all preserves winning outcomes and resends only unsaved instructions", async () => {
    const { c, workers, start } = setup();
    const ids = ["reply", "question", "failure", "unsaved"].map(start);
    const pausing = c.pauseRunning();
    workers[0].close();
    workers[1].close({ text: "NEEDS_INPUT: Which API?" });
    workers[2].close({ error: "late failure" });
    workers[3].close({
      interrupted: true,
      inputPersisted: false,
      saved: false,
    });
    expect((await pausing).map((t) => t.status)).toEqual([
      "ready",
      "question",
      "failed",
      "paused",
    ]);
    expect(c.inbox().map((t) => t.status)).toEqual([
      "ready",
      "question",
      "failed",
    ]);
    await expect(c.message(ids[1], "stale")).rejects.toThrow(/undelivered/);
    receive(c);
    expect(c.outstanding().map((t) => t.id)).toEqual([ids[3]]);
    await c.message(ids[3], "read only");
    expect(workers).toHaveLength(5);
    expect(workers[4].run).toHaveBeenCalledExactlyOnceWith(
      "unsaved\n\nread only",
    );
    workers[4].close();
    await c.dispose();
  });

  it("pausing every task holds queued work too, and each continues on its own", async () => {
    const { c, workers, start } = setup();
    const briefs = ["a", "b", "c", "d", "queued"];
    const ids = briefs.map(start);
    const pausing = c.pauseRunning();
    expect(c.get(ids[4]).status).toBe("paused");
    for (const worker of workers) worker.close({ interrupted: true });
    await pausing;
    expect(workers).toHaveLength(4);
    for (const id of ids) expect(c.get(id).status).toBe("paused");
    const later = start("later"); // New work is not held back.
    expect(c.get(later).status).toBe("active");
    await expect(c.control("continue", [ids[0]!, later])).rejects.toThrow(
      "not paused",
    );
    expect(c.get(ids[0]!).status).toBe("paused");
    await c.control("continue", ids);
    workers[4].close();
    for (const [i, id] of ids.entries()) {
      await tick();
      const worker = workers[5 + i];
      expect(worker.sessionFile).toBe(c.get(id).sessionFile);
      expect(worker.run).toHaveBeenCalledExactlyOnceWith(
        i < 4 ? "Continue the task." : briefs[i],
      );
      worker.close();
    }
    await tick();
    await c.dispose();
  });

  it.each([false, true])(
    "a message to an active task ends its process and sends again what the session never saved (saved=%s)",
    async (inputPersisted) => {
      const { c, workers, start } = setup();
      const id = start("brief");
      const capture = vi.spyOn(c.reports, "put");
      const sending = c.message(id, "correction");
      expect(workers[0]!.stop).toHaveBeenCalledOnce();
      expect(workers).toHaveLength(1); // Never two processes on one session.
      workers[0]!.close({ interrupted: true, inputPersisted });
      await sending;
      expect(capture).not.toHaveBeenCalled();
      expect(c.get(id).status).toBe("active");
      expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith(
        inputPersisted ? "correction" : "brief\n\ncorrection",
      );
      workers[1]!.close();
      await tick();
      await c.dispose();
    },
  );

  it("keeps a failed execution's evidence separate from its unsent correction", async () => {
    const { c, workers, start } = setup();
    const id = start("A");
    const sending = c.message(id, "B");
    workers[0]!.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "partial A" }],
      },
    } as WorkerEvent);
    expect(c.get(id).response).toBe("");
    workers[0]!.close({ text: "partial A", error: "A failed" });
    await sending;
    const task = c.get(id);
    expect(task).toMatchObject({
      status: "failed",
      unsent: 1,
      response: "",
      error: expect.stringContaining("Follow-up not sent"),
    });
    const ref = task.report!.id;
    const handoff = replyBatch([task], c.reports).content;
    expect(handoff).toContain(ref);
    expect(handoff).not.toContain("partial A");
    expect(JSON.parse(c.reports.read(ref).text)).toMatchObject({
      response: "partial A",
      error: "A failed",
    });
    expect(workers).toHaveLength(1);
    receive(c);
    await c.message(id, "Retry");
    expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith("B\n\nRetry");
    workers[1]!.close();
    await c.dispose();
  });

  it("a pause during redirect holds the correction until explicitly continued", async () => {
    const { c, workers, start } = setup();
    const id = start();
    const sending = c.message(id, "correction");
    const pausing = c.control("pause", [id]);
    workers[0]!.close({ interrupted: true });
    await Promise.all([sending, pausing]);
    expect(c.get(id)).toMatchObject({
      status: "paused",
      response: "",
      unsent: 1,
    });
    await c.control("continue", [id]);
    expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith("correction");
    workers[1]!.close();
    await c.dispose();
  });
});

it("queueing a retry clears the failed outcome but preserves its report and unsaved input", async () => {
  const { c, workers, start } = setup();
  const id = start("brief");
  for (let i = 0; i < 4; i++) start("blocker");
  workers[0]!.close({
    text: "partial answer",
    error: "failed",
    saved: false,
    inputPersisted: false,
  });
  const old = (await c.wait([id]))[0]!;
  c.markDelivered([old]);
  c.beginTurn();
  await c.message(id, "Again.");
  const queued = c.get(id);
  expect(queued).toMatchObject({
    status: "queued",
    response: "",
    delivered: false,
    unsent: 2,
  });
  expect(queued.error).toBeUndefined();
  expect(queued.report).toBeUndefined();
  expect(JSON.parse(c.reports.read(old.report!.id).text)).toMatchObject({
    response: "partial answer",
    error: "failed",
  });

  for (const worker of workers.slice(1)) worker.close();
  await tick();
  const retry = workers.at(-1)!;
  expect(retry.continues).toBe(false);
  expect(retry.run).toHaveBeenCalledExactlyOnceWith("brief\n\nAgain.");
  retry.close();
  await c.dispose();
});

it("admits a fifth task queued by a synchronous observer only after a worker exits", async () => {
  const { c, workers, start } = setup();
  for (let i = 0; i < 3; i++) start();
  const unsubscribe = c.subscribe(() => {
    if (workers.length !== 4) return;
    unsubscribe();
    start("fifth");
  });
  start("fourth");
  expect(workers).toHaveLength(4);
  expect(c.outstanding().at(-1)).toMatchObject({
    description: "fifth",
    status: "queued",
  });
  workers[0].close();
  await tick();
  expect(workers).toHaveLength(5);
  expect(workers[4].run).toHaveBeenCalledExactlyOnceWith("fifth");
  for (const worker of workers.slice(1)) worker.close();
  await c.dispose();
});

it("keeps first-delivery evidence through the next decision despite concurrent writes and removal", async () => {
  const count = 20;
  const { c, workers, start } = setup();
  try {
    // An interrupted execution has no inbox delivery, yet its report must follow
    // the same one-turn schedule without staying pinned until teardown.
    start();
    const pausing = c.pauseRunning();
    workers[0].close({ interrupted: true, text: "partial draft" });
    const [paused] = await pausing;
    const ids = Array.from({ length: count }, () => start());
    for (const [i, id] of ids.entries()) {
      workers[i + 1].close({
        text: "x".repeat(i === 0 ? 1500 : 2500) + i,
        error: i === 1 ? "failed" : undefined,
      });
      await c.wait([id]);
    }
    const tasks = c.getMany(ids);
    const store = c.reports;
    const retained = [paused, ...tasks].reduce(
      (n, t) => n + t.report!.bytes,
      0,
    );
    store.put("f".repeat(REPORT_CACHE_BYTES - retained));
    store.put("z".repeat(paused.report!.bytes + 1)); // FIFO displaces paused and oldest settled reports.
    const { result, handoff } = prepareToolResult(tasks, store, "wait");
    c.markDelivered(handoff);
    store.put("another worker finished");
    c.beginTurn();
    store.put("y".repeat(4000));
    await c.control("stop", ids);
    const {
      report: batch,
      answers,
      attention,
    } = JSON.parse(result.content[0]!.text);
    expect(attention[0].report.id).toBe(tasks[1]!.report!.id);
    expect(answers[0].report.id).toBe(tasks[0]!.report!.id);
    expect(store.read(paused.report!.id).text).toContain("partial draft");
    expect(store.read(answers[0].report.id).text).toContain("x".repeat(1500));
    expect(batch.file).toBeDefined(); // The envelope must not evict its own references.
    expect(store.read(batch.id).text).toContain(tasks[1]!.report!.id);
    for (const [i, task] of tasks.entries())
      expect(JSON.parse(store.read(task.report!.id).text).response).toBe(
        "x".repeat(i === 0 ? 1500 : 2500) + i,
      );

    c.markDelivered(handoff); // Re-observing cannot extend the decision window.
    c.beginTurn();
    expect(store.read(batch.id, 4096).text).not.toBe(""); // Paging alone does not evict.
    store.put("z");
    for (const id of [
      paused.report!.id,
      batch.id,
      answers[0].report.id,
      attention[0].report.id,
    ])
      expect(() => store.read(id)).toThrow(/no longer available/);
  } finally {
    await c.dispose();
  }
});

it("notifies only on visible activity changes, not repeated stream deltas", async () => {
  const { c, workers, start } = setup();
  const id = start();
  const changed = vi.fn();
  c.subscribe(changed);
  const event = {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta" },
  } as WorkerEvent;
  for (let i = 0; i < 1000; i++) workers[0]!.emit(event);
  expect(changed).toHaveBeenCalledOnce();
  expect(c.get(id).activity).toBe("txt");
  workers[0]!.close();
  await c.dispose();
});

it("folds delivered sessions out of live work until a follow-up", async () => {
  const { c, workers, start } = setup();
  const ids = Array.from({ length: 100 }, () => start());
  for (const [i, id] of ids.entries()) {
    workers[i]!.close({ usage: usage(1, 2) });
    await c.wait([id]);
    expect(c.inbox().map((t) => t.id)).toEqual([id]);
    receive(c);
  }
  expect(c.outstanding()).toEqual([]);
  expect(c.summary()).toEqual({
    delivered: 100,
    inputTokens: 100,
    outputTokens: 200,
  });
  const [a, b] = ids;
  await c.message(b, "follow up");
  expect(c.outstanding()).toMatchObject([{ id: b, status: "active" }]);
  expect(c.inbox()).toEqual([]);
  expect(c.summary().delivered).toBe(99);
  workers.at(-1)!.close({ usage: usage(4, 5) });
  await c.wait([b]);
  receive(c);
  expect(c.outstanding()).toEqual([]);
  await c.control("stop", [a, b]);
  expect(c.summary()).toEqual({
    delivered: 98,
    inputTokens: 103,
    outputTokens: 203,
  });
  await c.dispose();
});

describe("usage", () => {
  it("charges the growth of each session snapshot once and keeps totals of removed tasks", async () => {
    const { c, workers, start } = setup();
    const id = start();
    workers[0]!.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "streamed" }],
        stopReason: "stop",
        usage: usage(10, 2, 88),
      },
    } as unknown as WorkerEvent);
    expect(c.get(id)).toMatchObject({ response: "streamed", tokens: 100 });
    expect(c.summary()).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      delivered: 0,
    });
    expect(c.drainUsage()).toBeUndefined(); // Streamed counts are not confirmed.
    workers[0]!.close({ usage: usage(12, 3, 185) });
    await tick();
    expect(c.get(id).tokens).toBe(200);
    expect(c.drainUsage()).toEqual(usage(12, 3, 185));
    expect(c.drainUsage()).toBeUndefined();

    receive(c);
    await c.message(id, "next");
    workers[1]!.close({ usage: usage(20, 10, 270), error: "failed" });
    await tick();
    expect(c.drainUsage()).toEqual(usage(8, 7, 85)); // Failed work is charged too.
    receive(c);
    await c.message(id, "again");
    workers[2]!.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "tentative" }],
        stopReason: "stop",
        usage: usage(5, 4, 41),
      },
    } as unknown as WorkerEvent);
    expect(c.get(id).tokens).toBe(350);
    expect(c.summary()).toMatchObject({ inputTokens: 25, outputTokens: 14 });
    workers[2]!.close({ usage: undefined, error: "unreadable" });
    await tick();
    // Unreadable exit drops tentative streamed counts and keeps the confirmed snapshot.
    expect(c.get(id).tokens).toBe(300);
    expect(c.summary()).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(c.drainUsage()).toBeUndefined();
    receive(c);
    await c.control("stop", [id]);
    expect(c.summary()).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      delivered: 0,
    });
    await c.dispose();
  });
});

it("rejects a blank brief before starting a worker", async () => {
  const { c, workers, start } = setup();
  expect(() => start(" \t\n")).toThrow(/empty/);
  expect(workers).toHaveLength(0);
  await c.dispose();
});

describe("task groups", () => {
  it("observes queued work in caller order, then stops only the entire settled group after delivery", async () => {
    const { c, workers, start } = setup();
    const first = start("first");
    for (let i = 0; i < 3; i++) start();
    const second = start("second");
    const third = start("third");
    const ids = [third, first, second];
    const early = c.wait(ids);
    await c.control("pause", [third]);
    expect(await early).toMatchObject([
      { id: third, status: "paused" },
      { id: first, status: "active" },
      { id: second, status: "queued" },
    ]);

    await c.control("continue", [third]);
    const observed = vi.fn();
    const settled = c.wait(ids).then((tasks) => {
      observed();
      return tasks;
    });
    workers[0]!.close();
    await tick();
    expect(observed).not.toHaveBeenCalled();

    const notifications = vi.fn(() => c.outstanding());
    const unsubscribe = c.subscribe(notifications);
    expect(c.getMany(ids)).toMatchObject([
      { id: third, status: "queued" },
      { id: first, status: "ready" },
      { id: second, status: "active" },
    ]);

    for (const worker of workers.slice(1, 4)) worker.close();
    workers[4].close({ text: "Any questions?" });
    await tick();
    expect(observed).not.toHaveBeenCalled();
    workers[5].close();
    expect(await settled).toMatchObject([
      { id: third, status: "ready" },
      { id: first, status: "ready" },
      { id: second, status: "ready" },
    ]);

    c.markDelivered(c.inbox().filter((task) => task.id !== second));
    c.beginTurn();
    await expect(c.control("stop", ids)).rejects.toThrow(/undelivered/);
    c.markDelivered([c.get(second)]);
    c.beginTurn();
    notifications.mockClear();
    expect(await c.control("stop", ids)).toMatchObject(
      ids.map((id) => ({ id, status: "stopped" })),
    );
    expect(notifications.mock.results.map(({ value }) => value)).toEqual([[]]);
    unsubscribe();
    await c.dispose();
  });

  it.each([{ text: "NEEDS_INPUT: Which API?" }, { error: "No credentials" }])(
    "interrupts only once per delivered outcome: %o",
    async (outcome) => {
      const { c, workers, start } = setup();
      const a = start("A");
      const b = start("B");
      const ids = [b, a];
      const first = c.wait(ids);
      workers[0]!.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "NEEDS_INPUT: draft" }],
        },
      } as WorkerEvent);
      workers[0]!.close(outcome);
      const snapshot = await first;
      expect(snapshot).toMatchObject([
        { id: b, status: "active" },
        { id: a, status: outcome.error ? "failed" : "question" },
      ]);
      c.markDelivered(snapshot);
      c.beginTurn();

      const next = c.wait(ids);
      await c.message(a, "Try v2");
      workers[2]!.close({ text: "NEEDS_INPUT: Which version of v2?" });
      const latest = await next;
      expect(latest).toMatchObject([
        { id: b, status: "active" },
        {
          id: a,
          status: "question",
          response: "NEEDS_INPUT: Which version of v2?",
        },
      ]);
      c.markDelivered(snapshot); // An old handoff cannot consume a replacement.
      expect(c.inbox()).toMatchObject([{ id: a, status: "question" }]);
      await expect(c.control("stop", [a])).rejects.toThrow(/undelivered/);
      c.markDelivered(latest);
      c.beginTurn();
      expect(await c.control("stop", [a])).toMatchObject([
        { id: a, status: "stopped" },
      ]);
      workers[1]!.close();
      await c.dispose();
    },
  );

  it("a late delivery cannot consume a replacement when neither report was stored", async () => {
    const { c, workers, start } = setup();
    vi.spyOn(c.reports, "put").mockImplementation(() => {
      throw new Error("No space");
    });
    const id = start();
    workers[0]!.close();
    const previous = await c.wait([id]);
    receive(c);
    await c.message(id, "Retry");
    workers[1]!.close();
    const current = await c.wait([id]);
    c.markDelivered(previous);
    expect(c.inbox()).toMatchObject([
      { id, status: "failed", error: expect.stringContaining("No space") },
    ]);
    c.markDelivered(current);
    expect(c.inbox()).toEqual([]);
    await c.dispose();
  });

  it("returns an ordered timeout snapshot and rejects on abort or removal", async () => {
    const { c, workers, start } = setup();
    const active = start();
    for (let i = 0; i < 3; i++) start();
    const queued = start();
    const ids = [queued, active];
    expect(await c.wait(ids, undefined, 1)).toMatchObject([
      { id: queued, status: "queued" },
      { id: active, status: "active" },
    ]);
    const abort = new AbortController();
    const aborted = c.wait(ids, abort.signal);
    abort.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

    const removed = expect(c.wait(ids)).rejects.toThrow("Task was removed");
    await c.control("stop", [queued]);
    await removed;
    for (const worker of workers) worker.close();
    await c.dispose();
  });

  it("invalid group membership cannot consume a valid result", async () => {
    const { c, workers, start } = setup();
    const id = start();
    workers[0]!.close();
    await c.wait([id]);
    expect(() => c.getMany([])).toThrow("must not be empty");
    await expect(c.wait([id, id])).rejects.toThrow("must be unique");
    await expect(c.control("stop", [id, "missing"])).rejects.toThrow(
      "Unknown task",
    );
    expect(c.get(id).status).toBe("ready");
    await c.dispose();
  });

  it("releaseWaits resolves every open wait with current snapshots without stopping workers", async () => {
    const { c, workers, start } = setup();
    const a = start("A");
    const b = start("B");
    expect(c.hasWaits).toBe(false);
    const first = c.wait([a]);
    const second = c.wait([b, a]);
    expect(c.hasWaits).toBe(true);
    c.releaseWaits();
    expect(c.hasWaits).toBe(false);
    expect(await first).toMatchObject([{ id: a, status: "active" }]);
    expect(await second).toMatchObject([
      { id: b, status: "active" },
      { id: a, status: "active" },
    ]);
    workers[0]!.close();
    workers[1]!.close();
    await c.dispose();
  });
});
