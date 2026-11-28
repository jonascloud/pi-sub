import { describe, expect, it, vi } from "vitest";
import type { Usage } from "@earendil-works/pi-ai";
import { Coordinator } from "../src/coordinator.ts";
import { REPORT_CACHE_BYTES } from "../src/report-store.ts";
import { toolResult } from "../src/reports.ts";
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

describe("pausing and redirecting", () => {
  it("pausing every task holds queued work too, and each continues on its own", async () => {
    const { c, workers, start } = setup();
    const ids = ["first", "second", "third"].map(start);
    const pausing = Promise.all(c.list().map((task) => c.pause(task.id)));
    expect(c.get(ids[1]!).status).toBe("paused");
    workers[0]!.close({ interrupted: true });
    await pausing;
    expect(workers).toHaveLength(1); // The freed slot admits nothing paused with it.
    for (const id of ids) expect(c.get(id).status).toBe("paused");
    const later = start("later"); // New work is not held back.
    expect(c.get(later).status).toBe("active");
    for (const id of ids) c.continue(id);
    expect(() => c.continue(later)).toThrow("not paused");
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
      const sending = c.message(id, "correction");
      expect(workers[0]!.stop).toHaveBeenCalledOnce();
      expect(workers).toHaveLength(1); // Never two processes on one session.
      workers[0]!.close({ interrupted: true, inputPersisted });
      await sending;
      expect(c.get(id).status).toBe("active");
      expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith(
        inputPersisted ? "correction" : "brief\n\ncorrection",
      );
      workers[1]!.close();
      await tick();
      await c.dispose();
    },
  );

  it("a pause during a redirect wins and keeps the correction for the continuation", async () => {
    const { c, workers, start } = setup();
    const id = start("brief");
    const sending = c.message(id, "correction");
    const pausing = c.pause(id);
    workers[0]!.close({ interrupted: true });
    await Promise.all([sending, pausing]);
    expect(workers).toHaveLength(1);
    expect(c.get(id)).toMatchObject({ status: "paused", unsent: 1 });
    c.continue(id);
    expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith("correction");
    workers[1]!.close();
    await tick();
    await c.dispose();
  });
});

describe("failures", () => {
  it("retries as a first start when no journal was saved", async () => {
    const { c, workers, start } = setup();
    const id = start();
    workers[0]!.close({
      error: "Spawn failed",
      saved: false,
      inputPersisted: false,
    });
    await tick();
    await c.message(id, "Again.");
    expect(workers[1]!.continues).toBe(false);
    expect(workers[1]!.run).toHaveBeenCalledExactlyOnceWith("brief\n\nAgain.");
    workers[1]!.close();
    await tick();
    await c.dispose();
  });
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
          .list()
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
    expect(c.list().find((task) => task.description === "third")?.status).toBe(
      "queued",
    );
    workers[0]!.close();
    await tick();
    expect(workers).toHaveLength(3);
    workers[1]!.close();
    workers[2]!.close();
    await tick();
    await c.stop(first);
    await c.dispose();
  });
});

it("keeps every report readable through its first handoff, even after FIFO displacement or task removal", async () => {
  const count = 20;
  const { c, workers, start } = setup(count);
  try {
    const tasks = await Promise.all(
      Array.from({ length: count }, (_, i) => {
        const id = start();
        workers[i]!.close({ text: "x".repeat(2500) + i });
        return c.wait(id);
      }),
    );
    const store = c.reports;
    store.put(
      "f".repeat(
        REPORT_CACHE_BYTES - tasks.reduce((n, t) => n + t.report!.bytes, 0),
      ),
    );
    store.put("z"); // FIFO displaces the oldest report before anything has been delivered.
    tasks[0] = c.accept(tasks[0]!.id);
    const result = toolResult(tasks, store);
    for (const task of tasks) c.markDelivered(task);
    const batch = JSON.parse(result.content[0]!.text).report;
    expect(batch.file).toBeDefined(); // The envelope must not evict its own references.
    expect(store.read(batch.id).text).toContain(tasks[0]!.report!.id);
    for (const [i, task] of tasks.entries())
      expect(JSON.parse(store.read(task.report!.id).text).response).toBe(
        "x".repeat(2500) + i,
      );

    store.put("z");
    expect(() => store.read(tasks[0]!.report!.id)).toThrow(
      /no longer available/,
    );
  } finally {
    await c.dispose();
  }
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
    expect(c.summary()).toEqual({ inputTokens: 10, outputTokens: 2 });
    expect(c.drainUsage()).toBeUndefined(); // Streamed counts are not confirmed.
    workers[0]!.close({ usage: usage(12, 3, 185) });
    await tick();
    expect(c.get(id).tokens).toBe(200);
    expect(c.drainUsage()).toEqual(usage(12, 3, 185));
    expect(c.drainUsage()).toBeUndefined();

    await c.message(id, "next");
    workers[1]!.close({ usage: usage(20, 10, 270), error: "failed" });
    await tick();
    expect(c.drainUsage()).toEqual(usage(8, 7, 85)); // Failed work is charged too.
    await c.message(id, "again");
    workers[2]!.close({ usage: undefined, error: "unreadable" });
    await tick();
    expect(c.get(id).tokens).toBe(300); // The last confirmed snapshot stands.
    expect(c.drainUsage()).toBeUndefined();
    await c.stop(id);
    expect(c.summary()).toEqual({ inputTokens: 20, outputTokens: 10 });
    await c.dispose();
  });
});

describe("waiting observes", () => {
  it("until the task settles, pauses or the timeout passes, and never changes it", async () => {
    const { c, workers, start } = setup();
    const id = start();
    expect(await c.wait(id, undefined, 1)).toMatchObject({ status: "active" });
    const abort = new AbortController();
    const aborted = c.wait(id, abort.signal);
    abort.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

    const paused = c.wait(id);
    const pausing = c.pause(id);
    workers[0]!.close({ interrupted: true });
    await pausing;
    expect(await paused).toMatchObject({ status: "paused" });
    c.continue(id);
    const settled = c.wait(id);
    workers[1]!.close({ error: "failed" });
    expect(await settled).toMatchObject({ status: "failed" });
    expect(await c.wait(id)).toMatchObject({ status: "failed" });

    await c.dispose();
  });
});
