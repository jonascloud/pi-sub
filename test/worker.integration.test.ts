import { afterEach, expect, test } from "vitest";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Coordinator } from "../src/coordinator.ts";
import {
  createWorker,
  type Worker,
  type WorkerOptions,
} from "../src/worker.ts";

const dirs: string[] = [];
const workers: Worker[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "worker-native-"));
  dirs.push(dir);
  const session = join(dir, "sessions", "task.jsonl");
  const options: WorkerOptions = {
    cwd: dir,
    sessionDir: join(dir, "sessions"),
    provider: "worker-test",
    model: "fake",
    thinking: "off",
    name: "test",
    env: { PI_CODING_AGENT_DIR: join(dir, "agent") },
    args: ["--no-extensions", "-e", resolve("test/fixtures/provider.js")],
  };
  const make = (overrides: Partial<WorkerOptions> = {}) => {
    const worker = createWorker({ ...options, ...overrides }, session);
    workers.push(worker);
    return worker;
  };
  return { make, dir, options };
}
test.each(["missing", "empty", "truncated"])(
  "native continuation refuses a %s journal and keeps prior task usage",
  async (damage) => {
    const { options, dir } = await setup();
    const marker = join(dir, "called");
    const coordinator = new Coordinator();
    try {
      const id = coordinator.start({
        prompt: "Keep this original instruction.",
        description: "journal integrity",
        worker: {
          ...options,
          env: { ...options.env, WORKER_TEST_CHILD_MARKER: marker },
        },
      });
      const first = (await coordinator.wait([id], undefined, 15000))[0]!;
      expect(first.status).toBe("ready");
      expect(first.tokens).toBeGreaterThan(0);
      const calls = await readFile(marker, "utf8");
      const contents = damage === "empty" ? "" : '{"type":"session"';
      if (damage === "missing") await rm(first.sessionFile);
      else await writeFile(first.sessionFile, contents);
      coordinator.markDelivered(coordinator.inbox());
      coordinator.beginTurn();
      await coordinator.message(
        id,
        "Continue without losing the original instruction.",
      );
      expect(await coordinator.wait([id], undefined, 15000)).toMatchObject([
        { status: "failed", tokens: first.tokens, unsent: 1 },
      ]);
      coordinator.markDelivered(coordinator.inbox());
      coordinator.beginTurn();
      await expect(coordinator.message(id, "Again.")).rejects.toThrow(
        "session is lost",
      );
      expect(await readFile(marker, "utf8")).toBe(calls);
      if (damage === "missing")
        await expect(readFile(first.sessionFile)).rejects.toMatchObject({
          code: "ENOENT",
        });
      else expect(await readFile(first.sessionFile, "utf8")).toBe(contents);
    } finally {
      await coordinator.dispose();
    }
  },
  20000,
);

test("a crashed native child continues on its session once its failure is answered", async () => {
  const { options, dir } = await setup();
  const coordinator = new Coordinator();
  try {
    const id = coordinator.start({
      prompt: "Keep this original instruction.",
      description: "transient crash",
      worker: {
        ...options,
        env: { ...options.env, WORKER_TEST_CRASH_ONCE: join(dir, "crashed") },
      },
    });
    const failed = (await coordinator.wait([id], undefined, 15000))[0]!;
    expect(failed).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^Native process exited 42/),
      unsent: 0, // The session holds the instruction.
      delivered: false,
    });

    // A partial final write does not invalidate an intact session header or earlier entries.
    await appendFile(failed.sessionFile, '{"type":"message"');
    coordinator.markDelivered(coordinator.inbox());
    coordinator.beginTurn();
    await coordinator.message(id, "Continue.");
    expect(await coordinator.wait([id], undefined, 15000)).toMatchObject([
      {
        status: "ready",
        response: "fake response",
        sessionFile: failed.sessionFile,
      },
    ]);
    const journal = await readFile(failed.sessionFile, "utf8");
    for (const input of ["Keep this original instruction.", "Continue."])
      expect(journal.split(JSON.stringify(input))).toHaveLength(2);
  } finally {
    await coordinator.dispose();
  }
}, 30000);

test("thinking clamp is rejected before any provider call", async () => {
  const { make, dir } = await setup();
  const marker = join(dir, "called");
  const guard = make({
    thinking: "xhigh",
    env: {
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      WORKER_TEST_CHILD_MARKER: marker,
    },
  });
  const report = await guard.run("must never reach provider");
  expect(report.error).toMatch(/model mismatch/);
  expect(report.text).toBe("");
  // Native Pi may append the user while unwinding an aborted preparation.
  // The important safety property is that no provider call occurred.
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
}, 15000);

test("a trusted child cannot delegate or approve a protected action", async () => {
  const { make, dir, options } = await setup();
  const extension = join(dir, "permission.ts");
  const marker = join(dir, "protected-side-effect");
  const approval = join(dir, "approval.json");
  await writeFile(
    extension,
    `
import { writeFileSync } from 'node:fs';
import { Type } from 'typebox';
export default pi => {
  pi.registerTool({name:'protected_action',label:'Protected action',description:'Test permission boundary',parameters:Type.Object({}),
    async execute(_id,_args,_signal,_update,ctx) {
      const approved=await ctx.ui.confirm('Permission','Allow protected action?');
      writeFileSync(${JSON.stringify(approval)},JSON.stringify({approved, canDelegate:pi.getActiveTools().some(t => t.startsWith('sub_'))}));
      if(approved) writeFileSync(${JSON.stringify(marker)},'must not happen');
      return {content:[{type:'text',text:approved?'approved':'denied'}],details:{approved}};
    }
  });
};
`,
  );
  const worker = make({
    args: [
      ...options.args!,
      "--approve",
      "-e",
      resolve("index.ts"),
      "-e",
      extension,
    ],
  });
  const report = await worker.run("integration:permission");
  expect(report.error).toBeUndefined();
  expect(report.text).toBe("Permission denied");
  expect(JSON.parse(await readFile(approval, "utf8"))).toEqual({
    approved: false,
    canDelegate: false,
  });
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
}, 15000);
