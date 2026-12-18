import { expect, onTestFinished, test, vi } from "vitest";
import { contentText } from "@earendil-works/pi-ai";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  RpcClient,
  getPackageDir,
  type JsonAgentSessionEvent,
  type RpcExtensionUIRequest,
} from "@earendil-works/pi-coding-agent";
import { assistantTokens } from "./fixtures/journal.ts";

// Real parent and child Pi processes. Only the provider is scripted.
async function host({
  enabledModels,
  codemode = false,
  trusted = true,
  env = {},
}: {
  enabledModels?: string[];
  codemode?: boolean;
  trusted?: boolean;
  env?: Record<string, string>;
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-sub-extension-"));
  const agentDir = join(cwd, "agent");
  const marker = join(cwd, "child-called");
  const starts = join(cwd, "child-starts");
  const gate = join(cwd, "release-child");
  const client = new RpcClient({
    cliPath: join(getPackageDir(), "dist/cli.js"),
    cwd,
    provider: "worker-test",
    model: "fake",
    args: ["--thinking", "off", trusted ? "--approve" : "--no-approve"],
    env: {
      PI_CODING_AGENT_DIR: agentDir,
      PI_SUB_CHILD: "",
      WORKER_TEST_CHILD_MARKER: marker,
      WORKER_TEST_CHILD_STARTS: starts,
      ...env,
    },
  });
  onTestFinished(async () => {
    try {
      await client.stop();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  await mkdir(agentDir);
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [resolve("test/fixtures/provider.js"), resolve("index.ts")],
      ...(enabledModels ? { enabledModels } : {}),
      ...(codemode ? { defaultTools: ["+codemode"] } : {}),
    }),
  );
  await client.start();
  const ask = (scenario: string) =>
    client.promptAndWait(`integration:${scenario}`, undefined, 15000);
  const askAtTool = async (
    scenario: string,
    name: string,
    unblock: () => Promise<void>,
  ) => {
    const started = nextToolCall(client, name);
    const settled = ask(scenario);
    try {
      await Promise.race([started, settled]);
      await unblock();
    } finally {
      await settled;
    }
    return settled;
  };
  const lastTool = async (name: string) => {
    const m = (await client.getMessages()).findLast(
      (m) => m.role === "toolResult" && m.toolName === name,
    );
    if (m?.role !== "toolResult") throw Error(`Missing ${name} result`);
    return m;
  };
  const toolJson = async (name: string) => {
    const m = await lastTool(name);
    expect(m.isError).toBe(false);
    return JSON.parse(m.content.find((p) => p.type === "text")!.text);
  };
  const journal = async () =>
    (
      (await lastTool("sub_task")).details as {
        tasks: { sessionFile: string }[];
      }
    ).tasks[0]!.sessionFile;
  const replies = async () =>
    (await client.getMessages()).filter(
      (m) => m.role === "custom" && m.customType === "pi-sub:response",
    );
  const pid = () =>
    vi.waitFor(async () => {
      const n = Number(await readFile(marker, "utf8"));
      expect(n).toBeGreaterThan(0);
      return n;
    }, 10000);
  return {
    client,
    cwd,
    marker,
    release: () => writeFile(gate, ""),
    ask,
    askAtTool,
    script: async (code: string, isError = false) => {
      await ask(`codemode:${code}`);
      const result = await lastTool("codemode");
      const output = contentText(result.content);
      expect(result.isError, output).toBe(isError);
      return output;
    },
    lastTool,
    toolJson,
    workerStarts: () => readFile(starts, "utf8"),
    control: async (action: string, target: object) => {
      await ask(`control:${JSON.stringify({ action, ...target })}`);
      return lastTool("sub_control");
    },
    wait: () => toolJson("sub_wait"),
    inspect: () => toolJson("sub_inspect"),
    start: async (scenario = "start") => {
      await ask(scenario);
      return (await toolJson("sub_task")) as { id: string; status: string };
    },
    waitWithRelease: async (ids: string[], file: string) => {
      await askAtTool(`wait:${ids.join(",")}`, "sub_wait", () =>
        writeFile(join(cwd, file), ""),
      );
      return toolJson("sub_wait");
    },
    journal,
    replies,
    pid,
  };
}
function nextEvent(
  client: RpcClient,
  matches: (e: JsonAgentSessionEvent) => boolean,
) {
  return new Promise<void>((resolve) => {
    const off = client.onEvent((e) => {
      if (matches(e)) {
        off();
        resolve();
      }
    });
    onTestFinished(off);
  });
}

function nextToolCall(client: RpcClient, name: string) {
  return nextEvent(
    client,
    (e) => e.type === "tool_execution_start" && e.toolName === name,
  );
}

test("codemode can fan out a shared prompt and page reports, but only the parent can take delivery", async () => {
  const h = await host({
    codemode: true,
    enabledModels: ["worker-test/fake", "worker-test/other"],
    env: { WORKER_TEST_MODEL_TRACE: "1" },
  });
  await writeFile(join(h.cwd, "probe"), "integration:large-response");
  const output = await h.script(`
    const names = ALL_TOOLS.map(t => t.name).filter(n => n.startsWith("sub_")).sort();
    const prompt = await tools.read({ path: "probe" });
    const tasks = await Promise.all(["fake", "other"].map(model =>
      tools.sub_task({ model: "worker-test/" + model, thinking: "off", prompt })
    ));
    return "tools=" + names.join(",") + " " + tasks.map(t => t.id).join(",");
  `);
  const match = output.match(/tools=sub_report,sub_task (t\d+),(t\d+)/);
  expect(match, output).not.toBeNull();
  const ids = match!.slice(1);
  const { states, updates } = await h.waitWithRelease(ids, "release-child");
  expect(states).toEqual(["ready", "ready"]);
  expect(updates.map((u: { id: string }) => u.id)).toEqual(ids);
  expect(
    (await readFile(join(h.cwd, "model-requests"), "utf8"))
      .trim()
      .split("\n")
      .sort(),
  ).toEqual(["worker-test/fake:off", "worker-test/other:off"]);
  expect(await h.replies()).toHaveLength(0);
  const report = updates[0].report;
  const summary = await h.script(`
    const report = ${JSON.stringify(report.id)};
    const first = await tools.sub_report({ report });
    const last = await tools.sub_report({ report, offset: first.next });
    const task = JSON.parse(first.text + last.text);
    return [task.id, task.response.length, last.bytes, last.next === undefined].join(":");
  `);
  expect(summary).toContain(
    `${ids[0]}:${"oversized response ".repeat(300).length}:${report.bytes}:true`,
  );
}, 30000);

test("a failed script cannot swallow a started child's automatic reply", async () => {
  const h = await host({ codemode: true });
  const output = await h.script(
    `
    await tools.sub_task({ model: "worker-test/fake", thinking: "off", prompt: "integration:gated" });
    throw new Error("probe interrupted");
  `,
    true,
  );
  expect(output).toContain("probe interrupted");
  await h.release();
  await vi.waitFor(async () => {
    expect(await h.replies()).toMatchObject([
      {
        details: {
          tasks: [{ id: expect.any(String), preview: "fake response" }],
        },
      },
    ]);
  }, 10000);
}, 20000);

test("a script cannot enqueue unbounded work in one turn", async () => {
  const h = await host({ codemode: true });
  const output = await h.script(`
    const results = await Promise.allSettled(Array.from({ length: 9 }, () =>
      tools.sub_task({ model: "worker-test/fake", thinking: "off", prompt: "integration:gated" })
    ));
    return results.map(r => r.status === "fulfilled" ? r.value.status : r.reason.message).sort().join("|");
  `);
  expect(output).toContain("Already started 8 tasks this turn");
  expect(output).toContain(
    "active|active|active|active|queued|queued|queued|queued",
  );
  expect(await h.start("start-gated")).toMatchObject({ status: "queued" });
}, 20000);

test("switching the session model affects only new tasks, not continuations", async () => {
  const h = await host({ env: { WORKER_TEST_MODEL_TRACE: "1" } });
  const first = await h.start();
  await h.ask(`wait:${first.id}`);
  const original = await h.journal();

  await h.client.setModel("worker-test", "other");
  await h.ask(`refine-task:${first.id}`);
  expect(await h.toolJson("sub_message")).toMatchObject({ id: first.id });
  await h.ask(`wait:${first.id}`);
  const originalTokens = await assistantTokens(original);
  expect(originalTokens).toBeGreaterThan(0);
  await h.ask(`stop:${first.id}`);
  expect(await h.toolJson("sub_control")).toMatchObject([
    { id: first.id, status: "stopped" },
  ]);
  await expect(access(original)).rejects.toMatchObject({ code: "ENOENT" });

  // Without a session scope, the previous model is no longer allowed for new tasks.
  await h.ask("start");
  expect(await h.lastTool("sub_task")).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/not allowed/) }],
  });

  const fresh = await h.start(
    `start-model:${JSON.stringify({ model: "worker-test/other", thinking: "high" })}`,
  );
  expect(fresh.id).not.toBe(first.id);
  await h.ask(`wait:${fresh.id}`);
  const freshJournal = await h.journal();
  const freshTokens = await assistantTokens(freshJournal);
  expect(freshTokens).toBeGreaterThan(0);
  await h.ask(`stop:${fresh.id}`);
  expect(await h.toolJson("sub_control")).toMatchObject([
    { id: fresh.id, status: "stopped" },
  ]);
  await expect(access(freshJournal)).rejects.toMatchObject({ code: "ENOENT" });

  expect(
    (await readFile(join(h.cwd, "model-requests"), "utf8")).trim().split("\n"),
  ).toEqual([
    "worker-test/fake:off",
    "worker-test/fake:off",
    "worker-test/other:high",
  ]);
  const guidance = (await readFile(join(h.cwd, "parent-guidance"), "utf8"))
    .trim()
    .split("\n");
  expect(guidance[0]).toContain("worker-test/fake");
  expect(guidance[0]).not.toContain("worker-test/other");
  expect(guidance.at(-1)).toContain("worker-test/other");
  expect(guidance.at(-1)).not.toContain("worker-test/fake");

  // Count actual journal usage once across two tasks and a continuation.
  const childTokens = originalTokens + freshTokens;
  const parentTokens = (await h.client.getMessages()).reduce(
    (sum, m) => sum + (m.role === "assistant" ? m.usage.totalTokens : 0),
    0,
  );
  expect((await h.client.getSessionStats()).tokens.total).toBe(
    parentTokens + childTokens,
  );
}, 30000);

test("untrusted project prevents delegation", async () => {
  const h = await host({ trusted: false });
  await h.ask("start");
  expect(await h.lastTool("sub_task")).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringMatching(/trust/i) }],
  });
  await expect(readFile(h.marker)).rejects.toMatchObject({ code: "ENOENT" });
}, 20000);

test("scoped models allow pinned and unpinned assignments without changing the parent", async () => {
  const h = await host({
    enabledModels: ["worker-test/fake:off", "worker-test/other"],
    env: { WORKER_TEST_MODEL_TRACE: "1" },
  });
  const alternate = `start-model:${JSON.stringify({ model: "worker-test/other", thinking: "high" })}`;
  const { id } = await h.start(alternate);
  await h.ask(`wait:${id}`);

  // Pinned thinking level on fake rejects other levels; unscoped model is rejected.
  await h.ask(
    `start-model:${JSON.stringify({ model: "worker-test/fake", thinking: "high" })}`,
  );
  expect(await h.lastTool("sub_task")).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/Allowed: off/) }],
  });
  await h.ask(
    `start-model:${JSON.stringify({ model: "worker-test/extra", thinking: "medium" })}`,
  );
  expect(await h.lastTool("sub_task")).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/not allowed/) }],
  });

  const guidance = (await readFile(join(h.cwd, "parent-guidance"), "utf8"))
    .trim()
    .split("\n");
  expect(guidance[0]).toContain("worker-test/fake (off)");
  expect(guidance[0]).toContain("worker-test/other (off/");
  expect(guidance[0]).not.toContain("worker-test/extra");

  await h.ask(`refine-task:${id}`);
  await h.ask(`wait:${id}`);
  const fresh = await h.start();
  await h.ask(`wait:${fresh.id}`);
  expect(await h.client.getState()).toMatchObject({
    model: { id: "fake" },
    thinkingLevel: "off",
  });

  // Switching the parent to an out-of-scope model allows it alongside scoped models.
  await h.client.setModel("worker-test", "extra");
  const outOfScope = await h.start(
    `start-model:${JSON.stringify({ model: "worker-test/extra", thinking: "medium" })}`,
  );
  await h.ask(`wait:${outOfScope.id}`);

  expect(
    (await readFile(join(h.cwd, "model-requests"), "utf8")).trim().split("\n"),
  ).toEqual([
    "worker-test/other:high",
    "worker-test/other:high",
    "worker-test/fake:off",
    "worker-test/extra:medium",
  ]);
}, 30000);

test("a new question interrupts a join but does not interrupt or repeat on later joins", async () => {
  const h = await host();
  const { id: slow } = await h.start("start-large");
  const { id: asking } = await h.start("question");
  const question = { id: asking, response: "NEEDS_INPUT: Which API?" };
  expect(
    await h.waitWithRelease([slow, asking], "release-question"),
  ).toMatchObject({
    states: ["active", "question"],
    updates: [question],
  });

  await h.ask(`inspect:${asking},${slow}`);
  expect(await h.inspect()).toMatchObject([
    { ...question, status: "question", delivered: true },
    { id: slow, status: "active" },
  ]);
  expect(
    await h.waitWithRelease([asking, slow], "release-child"),
  ).toMatchObject({
    states: ["question", "ready"],
    updates: [
      {
        id: slow,
        response: expect.stringContaining("oversized response"),
        report: { id: expect.any(String), bytes: expect.any(Number) },
      },
    ],
  });
  expect(await h.replies()).toHaveLength(0);

  await h.ask(`refine-task:${asking}`);
  expect(await h.toolJson("sub_message")).toMatchObject({ id: asking });
  await h.ask(`wait:${asking}`);
  await h.ask(`stop:${slow},${asking}`);
  expect(await h.toolJson("sub_control")).toMatchObject([
    { id: slow, status: "stopped" },
    { id: asking, status: "stopped" },
  ]);
}, 30000);

test("stop cannot consume a question delivered by a wait in the same assistant message", async () => {
  const h = await host();
  const { id } = await h.start("question");
  const events = await h.askAtTool(`wait-then-stop:${id}`, "sub_wait", () =>
    writeFile(join(h.cwd, "release-question"), ""),
  );
  const results = events.filter((e) => e.type === "tool_execution_end");
  expect(
    results.map(({ toolName, isError }) => ({ toolName, isError })),
  ).toEqual([
    { toolName: "sub_wait", isError: false },
    { toolName: "sub_control", isError: true },
  ]);
  expect(JSON.parse(results[0]!.result.content[0].text)).toEqual({
    states: ["question"],
    updates: [{ id, response: "NEEDS_INPUT: Which API?" }],
  });
  expect(await h.replies()).toHaveLength(0);

  await h.ask(`refine-task:${id}`);
  expect(await h.toolJson("sub_message")).toMatchObject({ id });
  await h.ask(`wait:${id}`);
  expect(await h.wait()).toMatchObject({ states: ["ready"] });
  await h.ask(`stop:${id}`);
  expect(await h.toolJson("sub_control")).toMatchObject([
    { id, status: "stopped" },
  ]);
}, 30000);

test.each([
  {
    scenario: "question",
    status: "question",
    release: "release-question",
    evidence: { preview: "NEEDS_INPUT: Which API?" },
  },
  {
    scenario: "failure",
    status: "failed",
    release: "release-failure",
    evidence: { error: expect.stringContaining("failure evidence") },
  },
])(
  "a preplanned message cannot replace a fresh $status outcome before its boundary delivery",
  async ({ scenario, status, release, evidence }) => {
    const h = await host();
    const { id } = await h.start(scenario);
    const child = await h.pid();
    const events = await h.askAtTool(
      `delayed-message:${id}`,
      "bash",
      async () => {
        try {
          await writeFile(join(h.cwd, release), "");
          await vi.waitFor(
            () => expect(() => process.kill(child, 0)).toThrow(),
            10000,
          );
        } finally {
          await writeFile(join(h.cwd, "parent-release"), "");
        }
      },
    );
    const rejected = events.findIndex(
      (e) =>
        e.type === "tool_execution_end" &&
        e.toolName === "sub_message" &&
        e.isError,
    );
    const delivered = events.findIndex(
      (e) =>
        e.type === "entry_appended" &&
        e.entry.type === "custom_message" &&
        e.entry.customType === "pi-sub:response",
    );
    expect(rejected).toBeGreaterThanOrEqual(0);
    expect(delivered).toBeGreaterThan(rejected);
    expect(events.slice(delivered + 1)).toContainEqual(
      expect.objectContaining({
        type: "message_start",
        message: expect.objectContaining({ role: "assistant" }),
      }),
    );
    expect(await h.replies()).toMatchObject([
      { details: { tasks: [{ id, status, ...evidence }] } },
    ]);
    expect(await readFile(h.marker, "utf8")).toBe(`${child}\n`);
  },
  30000,
);

test("a new failure interrupts a join; stopping removes tasks and retains the report until session replacement", async () => {
  const h = await host();
  const { id: gated } = await h.start("start-gated");
  const { id: failed } = await h.start("failure");
  const ids = `${failed},${gated}`;
  const failure = await h.waitWithRelease([failed, gated], "release-failure");
  expect(failure).toMatchObject({
    states: ["failed", "active"],
    updates: [
      {
        id: failed,
        error: expect.any(String),
        report: { id: expect.any(String), bytes: expect.any(Number) },
      },
    ],
  });
  const [{ error, report }] = failure.updates;
  expect(error).not.toContain("END_OF_FAILURE_REPORT");

  await h.ask(`wait:${ids}:0`);
  expect(await h.wait()).toEqual({
    states: ["failed", "active"],
    updates: [],
  });
  expect(
    await h.waitWithRelease([failed, gated], "release-child"),
  ).toMatchObject({
    states: ["failed", "ready"],
    updates: [{ id: gated, response: "fake response" }],
  });

  await h.ask(`stop:${ids}`);
  expect(await h.toolJson("sub_control")).toMatchObject([
    { id: failed, status: "stopped" },
    { id: gated, status: "stopped" },
  ]);
  for (const id of [failed, gated]) {
    await h.ask(`inspect:${id}`);
    expect(await h.lastTool("sub_inspect")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: `Unknown task: ${id}` }],
    });
  }

  const page = `report:${report.id}:${report.bytes - 100}`;
  await h.ask(page);
  expect((await h.lastTool("sub_report")).content).toEqual([
    { type: "text", text: expect.stringContaining("END_OF_FAILURE_REPORT") },
  ]);
  await h.client.newSession();
  await h.ask(page);
  expect((await h.lastTool("sub_report")).isError).toBe(true);
}, 30000);

test("concurrent replies arrive once in the parent's already scheduled turn", async () => {
  const h = await host();
  const settled = h.client.promptAndWait("integration:batch", undefined, 15000);
  try {
    await vi.waitFor(async () => {
      const pids = (await readFile(h.marker, "utf8"))
        .trim()
        .split("\n")
        .map(Number);
      expect(new Set(pids).size).toBe(2);
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    }, 10000);
  } finally {
    await writeFile(join(h.cwd, "parent-release"), "");
    await settled;
  }
  expect(await h.replies()).toMatchObject([
    {
      details: {
        tasks: [
          { description: "First review" },
          { description: "Second review" },
        ],
      },
    },
  ]);
  expect((await h.client.getSessionStats()).assistantMessages).toBe(2);
}, 20000);

test("steering releases a waiting parent; its child still delivers its reply once", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  const waiting = nextToolCall(h.client, "sub_wait");
  await h.client.prompt("integration:read-via-wait");
  await waiting;
  const idle = h.client.waitForIdle(8000);
  expect(await h.client.steer("One more thing.")).toBe("queued");
  await idle;
  expect(await h.wait()).toEqual({ states: ["active"], updates: [] });
  await h.release();
  await vi.waitFor(
    async () => expect(await h.replies()).toHaveLength(1),
    10000,
  );
}, 20000);

test("aborting the parent does not stop the child or let its reply restart the parent", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  const waiting = nextToolCall(h.client, "sub_wait");
  await h.client.prompt("integration:read-via-wait");
  await waiting;
  const child = await h.pid();
  const idle = h.client.waitForIdle(8000);
  await h.client.abort();
  await idle;
  expect(() => process.kill(child, 0)).not.toThrow();
  let parentRuns = 0;
  const off = h.client.onEvent((e) => {
    if (e.type === "agent_start") parentRuns++;
  });
  try {
    await h.release();
    await vi.waitFor(
      () => expect(() => process.kill(child, 0)).toThrow(),
      10000,
    );
    // Replies post silently into the session without waking the aborted parent.
    await vi.waitFor(
      async () =>
        expect(await h.replies()).toMatchObject([
          {
            details: {
              tasks: [{ status: "ready", preview: "fake response" }],
            },
          },
        ]),
      10000,
    );
    expect((await h.client.getState()).isStreaming).toBe(false);
    expect(parentRuns).toBe(0);
    const { id } = await h.toolJson("sub_task");
    await h.ask(`stop:${id}`);
    expect(await h.toolJson("sub_control")).toMatchObject([
      { id, status: "stopped" },
    ]);
    expect(await h.replies()).toHaveLength(1);
    expect(parentRuns).toBe(1);
  } finally {
    off();
  }
}, 25000);

test("stop never widens or partially applies an invalid selection", async () => {
  const h = await host();
  const stop = (target: object) => h.control("stop", target);
  const { id: a } = await h.start("start-gated");
  const { id: b } = await h.start("start-gated");
  const { id: c } = await h.start("start-gated");
  for (const invalid of [
    { ids: [] },
    { all: true },
    { ids: [a], all: true },
    { ids: [a, "unknown"] },
  ])
    expect((await stop(invalid)).isError).toBe(true);
  expect((await stop({ ids: [b, a] })).details).toMatchObject({
    tasks: [
      { id: b, status: "stopped" },
      { id: a, status: "stopped" },
    ],
  });
  expect((await stop({ ids: [c] })).details).toMatchObject({
    tasks: [{ id: c, status: "stopped" }],
  });
}, 30000);

test("/sub:stop aborts a joining parent and pauses running and queued tasks without opening slots", async () => {
  const h = await host();
  const { id: ready } = await h.start();
  await h.ask(`wait:${ready}`);
  const { id: paused } = await h.start("start-gated");
  expect((await h.control("pause", { ids: [paused] })).isError).toBe(false);
  await rm(h.marker);

  const tasks = [];
  for (let i = 0; i < 5; i++) tasks.push(await h.start("start-gated"));
  expect(tasks.map(({ status }) => status)).toEqual([
    "active",
    "active",
    "active",
    "active",
    "queued",
  ]);
  const pids = await vi.waitFor(async () => {
    const pids = (await readFile(h.marker, "utf8"))
      .trim()
      .split("\n")
      .map(Number);
    expect(new Set(pids).size).toBe(4);
    return pids;
  }, 10000);
  const starts = await h.workerStarts();
  const affected = tasks.map(({ id }) => id);
  let parentRuns = 0;
  const off = h.client.onEvent((e) => {
    if (e.type === "agent_start") parentRuns++;
  });
  try {
    const waiting = await h.askAtTool(
      `wait:${affected.join(",")}`,
      "sub_wait",
      async () => {
        expect(await h.client.prompt("/sub:stop")).toBe("handled");
      },
    );
    expect(waiting).toContainEqual(
      expect.objectContaining({ type: "agent_settled", aborted: true }),
    );
    expect((await h.client.getState()).isStreaming).toBe(false);
    expect(parentRuns).toBe(1);
  } finally {
    off();
  }
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();

  const notices = () =>
    h.client
      .getMessages()
      .then((messages) =>
        messages.filter(
          (m) => m.role === "custom" && m.customType === "pi-sub:stop",
        ),
      );
  const [notice] = await notices();
  if (notice?.role !== "custom" || typeof notice.content !== "string")
    throw Error("Missing stop notice text");
  expect(notice.display).toBe(false);
  const [summary, ...items] = notice.content.split("\n");
  expect(summary).toContain(`${affected.length} tasks newly paused`);
  expect(items.map((item) => item.split(":")[0]).sort()).toEqual(
    affected.toSorted(),
  );

  await h.ask(`inspect:${[...affected, paused, ready].join(",")}`);
  expect(await h.inspect()).toMatchObject([
    ...[...affected, paused].map((id) => ({ id, status: "paused" })),
    { id: ready, status: "ready" },
  ]);
  expect(await h.workerStarts()).toBe(starts);
  expect(await notices()).toEqual([notice]);
}, 30000);

test("a correction during /sub:stop reaches the next turn before any restart", async () => {
  const h = await host({
    env: { WORKER_TEST_GATE: "1", WORKER_TEST_DELAY_ABORT: "1" },
  });
  const { id } = await h.start();
  await h.pid();
  await rm(h.marker);
  const corrected = nextEvent(
    h.client,
    (e) => e.type === "agent_settled" && !e.aborted,
  );
  await h.askAtTool(`wait:${id}`, "sub_wait", async () => {
    const stopping = h.client.prompt("/sub:stop");
    await vi.waitFor(() => access(join(h.cwd, "abort-in-flight")), 5000);
    expect(
      await h.client.prompt(
        `integration:correct-task:${id}`,
        undefined,
        "steer",
      ),
    ).toBe("started");
    await stopping;
  });
  await corrected;
  expect(await h.toolJson("sub_message")).toMatchObject({
    id,
    status: "active",
  });
  const fresh = await h.start();
  expect(fresh.status).toBe("active");
  expect(
    await h.waitWithRelease([id, fresh.id], "release-child"),
  ).toMatchObject({
    states: ["ready", "ready"],
    updates: [
      { id, response: "corrected response" },
      { id: fresh.id, response: "fake response" },
    ],
  });
  expect((await readFile(h.marker, "utf8")).trim().split("\n")).toHaveLength(2);
}, 25000);

test("only argument-free /sub:stop is accepted; malformed and legacy commands do not reach the model", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  const commands = (await h.client.getCommands()).map(({ name }) => name);
  expect(commands).toContain("sub:stop");
  expect(commands).not.toContain("sub:pause");
  expect(commands).not.toContain("sub:continue");
  const { id } = await h.start();
  const child = await h.pid();
  const before = await h.client.getMessages();
  const notices: RpcExtensionUIRequest[] = [];
  const off = h.client.onEvent(
    (e: JsonAgentSessionEvent | RpcExtensionUIRequest) => {
      if (e.type === "extension_ui_request" && e.method === "notify")
        notices.push(e);
    },
  );
  try {
    for (const command of [
      `/sub:stop ${id}`,
      "/sub:stop\nextra",
      "/sub:pause",
      "/sub:continue",
    ]) {
      expect(await h.client.prompt(command)).toBe("handled");
      expect(notices.splice(0)).toEqual([
        expect.objectContaining({ notifyType: "error" }),
      ]);
    }
  } finally {
    off();
  }
  expect(await h.client.getMessages()).toEqual(before);
  expect(() => process.kill(child, 0)).not.toThrow();
}, 20000);

test("session replacement stops a resumed worker and removes its journal directory", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  const { id } = await h.start();
  const child = await h.pid();
  const journal = await h.journal();
  const { id: other } = await h.start();
  await h.client.prompt("/sub:stop");
  await access(journal);
  await rm(h.marker);
  expect(await h.control("continue", { ids: [id] })).toMatchObject({
    isError: false,
    details: { tasks: [{ id, status: "active", sessionFile: journal }] },
  });
  const resumed = await h.pid();
  expect(resumed).not.toBe(child);
  await h.ask(`inspect:${other}`);
  expect(await h.inspect()).toMatchObject([{ id: other, status: "paused" }]);
  expect(await h.client.newSession()).toMatchObject({ cancelled: false });
  expect(() => process.kill(resumed, 0)).toThrow();
  await expect(access(dirname(journal))).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 25000);
