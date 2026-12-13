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
function setup(maxWorkers = 1) {
  const workers: Fake[] = [];
  const c = new Coordinator({
    maxWorkers,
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
      const { c, workers, start } = setup(2);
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
        await expect(c.control("stop", "all")).rejects.toThrow("later turn");
        expect(() => c.acceptMany([a, b])).toThrow("later turn");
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
    const { c, workers, start } = setup(3);
    const ids = ["interrupt", "reply", "failure", "queued"].map(start);
    const stopping = c.control("stop", ids);
    await expect(c.control("pause", [ids[0]], "operator")).rejects.toThrow(
      "stopping",
    );
    workers[0].close({ interrupted: true });
    workers[1].close({ text: "NEEDS_INPUT: Which API?" });
    workers[2].close({ error: "failed" });
    const views = await stopping;
    expect(views.map((t) => t.status)).toEqual([
      "stopped",
      "question",
      "failed",
      "stopped",
    ]);
    expect(c.inbox().map((t) => t.id)).toEqual(ids.slice(1, 3));
    c.markDelivered(views);
    expect(c.inbox()).toEqual([]);
    c.beginTurn();
    await c.message(ids[1], "answer");
    const discard = c.control("stop", "all", "operator");
    workers[3].close();
    expect((await discard).map((t) => t.status)).toEqual([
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
  it.each([{ error: "late failure" }, { text: "NEEDS_INPUT: Scope?" }])(
    "a user hold survives %o during shutdown; release is not a retry",
    async (report) => {
      const { c, workers, start } = setup();
      const id = start();
      const pausing = c.control("pause", [id], "operator");
      await expect(c.message(id, "during shutdown")).rejects.toThrow(
        "/sub:continue",
      );
      workers[0]!.close(report);
      await pausing;
      receive(c);
      expect(c.get(id)).toMatchObject({
        response: report.text ?? "answer",
        error: report.error,
        operatorPaused: true,
        delivered: true,
      });
      await expect(c.message(id, "retry")).rejects.toThrow("/sub:continue");
      await expect(c.control("stop", "all")).rejects.toThrow("/sub:continue");
      expect(() => c.acceptMany([id])).toThrow("/sub:continue");
      await c.control("continue", "all", "operator");
      expect(c.get(id).operatorPaused).toBeUndefined();
      expect(workers).toHaveLength(1);
      await c.message(id, "ok");
      expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith("ok");
      workers[1]!.close();
      await c.dispose();
    },
  );

  it("checks holds before resuming any task and lets the user take over existing pauses", async () => {
    const { c, workers, start } = setup();
    const a = start(),
      b = start();
    const pause = c.control("pause", "all");
    workers[0]!.close({ interrupted: true });
    await pause;
    await c.control("pause", [b], "operator");
    await expect(c.control("continue", "all")).rejects.toThrow("/sub:continue");
    expect(c.get(a).status).toBe("paused");
    await c.control("pause", "all", "operator");
    await expect(c.message(a, "again")).rejects.toThrow("/sub:continue");
    await c.control("stop", "all", "operator");
    expect(workers).toHaveLength(1);
    await c.dispose();
  });

  it("pausing every task holds queued work too, and each continues on its own", async () => {
    const { c, workers, start } = setup();
    const ids = ["first", "second", "third"].map(start);
    const pausing = c.control("pause", "all");
    expect(c.get(ids[1]!).status).toBe("paused");
    workers[0]!.close({ interrupted: true });
    await pausing;
    expect(workers).toHaveLength(1); // The freed slot admits nothing paused with it.
    for (const id of ids) expect(c.get(id).status).toBe("paused");
    const later = start("later"); // New work is not held back.
    expect(c.get(later).status).toBe("active");
    await expect(c.control("continue", [ids[0]!, later])).rejects.toThrow(
      "not paused",
    );
    expect(c.get(ids[0]!).status).toBe("paused");
    await c.control("continue", ids);
    workers[1]!.close();
    for (let i = 0; i < ids.length; i++) {
      await tick();
      expect(workers[i + 2]!.sessionFile).toBe(c.get(ids[i]!).sessionFile);
      // Only the interrupted one had received its brief.
      expect(workers[i + 2]!.run).toHaveBeenCalledExactlyOnceWith(
        ["Continue the task.", "second", "third"][i],
      );
      workers[i + 2]!.close();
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
  start("blocker");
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

  workers[1]!.close();
  await tick();
  expect(workers[2]!.continues).toBe(false);
  expect(workers[2]!.run).toHaveBeenCalledExactlyOnceWith("brief\n\nAgain.");
  workers[2]!.close();
  await c.dispose();
});

describe("synchronous races", () => {
  it("preserves the worker limit when observers synchronously queue work", async () => {
    const { c, workers, start } = setup(2);
    const first = start("first");
    let added = false;
    c.subscribe(() => {
      if (
        !added &&
        c
          .outstanding()
          .some(
            (task) => task.description === "second" && task.status === "active",
          )
      ) {
        added = true;
        start("third");
      }
    });
    start("second");
    expect(workers).toHaveLength(2);
    expect(
      c.outstanding().find((task) => task.description === "third")?.status,
    ).toBe("queued");
    workers[0]!.close();
    await tick();
    expect(workers).toHaveLength(3);
    workers[1]!.close();
    workers[2]!.close();
    await tick();
    receive(c);
    await c.control("stop", [first]);
    await c.dispose();
  });
});

it("keeps first-delivery evidence through the next decision despite concurrent writes and removal", async () => {
  const count = 20;
  const { c, workers, start } = setup(count);
  try {
    const ids = Array.from({ length: count }, () => start());
    for (const [i, worker] of workers.entries())
      worker.close({
        text: "x".repeat(i === 0 ? 1500 : 2500) + i,
        error: i === 1 ? "failed" : undefined,
      });
    await tick(); // The failure alone would release a join before all workers settled.
    const tasks = c.getMany(ids);
    const store = c.reports;
    store.put(
      "f".repeat(
        REPORT_CACHE_BYTES - tasks.reduce((n, t) => n + t.report!.bytes, 0),
      ),
    );
    store.put("z"); // FIFO displaces the oldest report before anything has been delivered.
    const { result, handoff } = prepareToolResult(tasks, store, "wait");
    c.markDelivered(handoff);
    store.put("another worker finished");
    c.beginTurn();
    store.put("y".repeat(4000));
    c.acceptMany(ids);
    const {
      report: batch,
      answers,
      attention,
    } = JSON.parse(result.content[0]!.text);
    expect(attention[0].report.id).toBe(tasks[1]!.report!.id);
    expect(answers[0].report.id).toBe(tasks[0]!.report!.id);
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
    for (const id of [batch.id, answers[0].report.id, attention[0].report.id])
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

it("folds delivered sessions out of live work until a message or an operator hold", async () => {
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
  await c.control("pause", [a], "operator");
  await c.message(b, "follow up");
  expect(c.outstanding()).toMatchObject([
    { id: a, operatorPaused: true },
    { id: b, status: "active" },
  ]);
  expect(c.inbox()).toEqual([]);
  expect(c.summary().delivered).toBe(98);
  await c.control("continue", "all", "operator");
  workers.at(-1)!.close({ usage: usage(4, 5) });
  await c.wait([b]);
  receive(c);
  expect(c.outstanding()).toEqual([]);
  c.acceptMany([a, b]);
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
    workers[2]!.close({ usage: undefined, error: "unreadable" });
    await tick();
    expect(c.get(id).tokens).toBe(300); // The last confirmed snapshot stands.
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

it("a changed limit admits waiting work without preempting active workers", async () => {
  const { c, workers, start } = setup();
  start("first");
  start("second");
  const third = start("third");
  c.setMaxWorkers(2);
  expect(workers).toHaveLength(2);
  c.setMaxWorkers(1);
  for (const worker of workers) expect(worker.stop).not.toHaveBeenCalled();
  workers[0]!.close();
  await tick();
  expect(c.get(third).status).toBe("queued");
  workers[1]!.close();
  await tick();
  expect(c.get(third).status).toBe("active");
  workers[2]!.close();
  await c.dispose();
});

describe("task groups", () => {
  it("observes queued work in caller order, then accepts only the entire settled group", async () => {
    const { c, workers, start } = setup();
    const first = start("first");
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
    expect(() => c.acceptMany([second, first, third])).toThrow("Cannot accept");
    expect(notifications).not.toHaveBeenCalled();
    expect(c.getMany(ids)).toMatchObject([
      { id: third, status: "queued" },
      { id: first, status: "ready" },
      { id: second, status: "active" },
    ]);

    workers[1]!.close({ text: "Any questions?" });
    await tick();
    expect(observed).not.toHaveBeenCalled();
    workers[2]!.close();
    expect(await settled).toMatchObject([
      { id: third, status: "ready" },
      { id: first, status: "ready" },
      { id: second, status: "ready" },
    ]);

    c.markDelivered(c.getMany([first, third]));
    c.beginTurn();
    expect(() => c.acceptMany(ids)).toThrow(/undelivered/);
    c.markDelivered([c.get(second)]);
    c.beginTurn();
    notifications.mockClear();
    expect(c.acceptMany(ids)).toMatchObject(
      ids.map((id) => ({ id, status: "accepted" })),
    );
    expect(notifications.mock.results.map(({ value }) => value)).toEqual([[]]);
    unsubscribe();
    await c.dispose();
  });

  it.each([{ text: "NEEDS_INPUT: Which API?" }, { error: "No credentials" }])(
    "interrupts only once per delivered outcome: %o",
    async (outcome) => {
      const { c, workers, start } = setup(2);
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
      expect(() => c.acceptMany([a])).toThrow(/undelivered/);
      c.markDelivered(latest);
      c.beginTurn();
      expect(c.acceptMany([a])).toMatchObject([{ id: a, status: "accepted" }]);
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
    workers[0]!.close();
    await c.dispose();
  });

  it("invalid group membership cannot consume a valid result", async () => {
    const { c, workers, start } = setup();
    const id = start();
    workers[0]!.close();
    await c.wait([id]);
    expect(() => c.getMany([])).toThrow("must not be empty");
    await expect(c.wait([id, id])).rejects.toThrow("must be unique");
    expect(() => c.acceptMany([id, "missing"])).toThrow("Unknown task");
    expect(c.get(id).status).toBe("ready");
    await c.dispose();
  });
});
