import { expect, onTestFinished, test, vi } from "vitest";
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
  type RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import { assistantTokens } from "./fixtures/journal.ts";

// Real parent and child Pi processes. Only the provider is scripted.
async function host({
  configured = true,
  trusted = true,
  env = {},
}: {
  configured?: boolean;
  trusted?: boolean;
  env?: Record<string, string>;
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-sub-extension-"));
  const agentDir = join(cwd, "agent");
  const config = join(agentDir, "pi-sub-model.json");
  const limitConfig = join(agentDir, "pi-sub-limit.json");
  const marker = join(cwd, "child-called");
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
      enabledModels: ["worker-test/fake"],
    }),
  );
  if (configured)
    await writeFile(
      config,
      JSON.stringify({
        provider: "worker-test",
        model: "fake",
        thinking: "off",
      }),
    );
  await client.start();
  const ask = (scenario: string) =>
    client.promptAndWait(`integration:${scenario}`, undefined, 15000);
  const lastTool = async (name: string) => {
    const m = (await client.getMessages()).findLast(
      (m) => m.role === "toolResult" && m.toolName === name,
    );
    if (m?.role !== "toolResult") throw Error(`Missing ${name} result`);
    return m;
  };
  const result = async () => {
    const m = await lastTool("sub_result");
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
    config,
    limitConfig,
    marker,
    release: () => writeFile(gate, ""),
    ask,
    lastTool,
    result,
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

async function settings(
  client: RpcClient,
  args: string,
  select: (options: string[]) => string | undefined,
  input?: string,
) {
  // RpcClient exposes the UI requests but has no public method to answer them.
  const off = client.onEvent(
    (e: JsonAgentSessionEvent | RpcExtensionUIRequest) => {
      if (
        e.type !== "extension_ui_request" ||
        (e.method !== "select" && e.method !== "input")
      )
        return;
      const value = e.method === "input" ? input : select(e.options);
      const answer: RpcExtensionUIResponse = {
        type: "extension_ui_response",
        id: e.id,
        ...(value === undefined ? { cancelled: true } : { value }),
      };
      client["process"]!.stdin!.write(`${JSON.stringify(answer)}\n`);
    },
  );
  await client.prompt(`/sub:settings ${args}`.trim()).finally(off);
}

test("changing the subagent model affects only new tasks, not the parent or a continuation", async () => {
  const h = await host({ env: { WORKER_TEST_MODEL_TRACE: "1" } });
  await h.ask("read-via-wait");
  const [first] = await h.result();
  const original = await h.journal();
  const offered: string[][] = [];
  await settings(h.client, "WORKER-TEST/oth", (options) => {
    offered.push(options);
    return options.includes("high") ? "high" : options[0];
  });
  expect(offered[0]).toEqual(["worker-test/other"]);
  expect(JSON.parse(await readFile(h.config, "utf8"))).toEqual({
    provider: "worker-test",
    model: "other",
    thinking: "high",
  });
  await h.ask("refine-task");
  await h.ask("accept");
  expect(await h.result()).toMatchObject([
    { id: first.id, status: "accepted" },
  ]);
  await h.ask("delegate");
  const [fresh] = await h.result();
  expect(fresh.status).toBe("accepted");
  expect(fresh.id).not.toBe(first.id);
  expect(await h.client.getState()).toMatchObject({
    model: { id: "fake" },
    thinkingLevel: "off",
  });
  expect(
    (await readFile(join(h.cwd, "model-requests"), "utf8")).trim().split("\n"),
  ).toEqual([
    "worker-test/fake:off",
    "worker-test/fake:off",
    "worker-test/other:high",
  ]);
  // Count actual journal usage once across two tasks and a continuation.
  const childTokens =
    (await assistantTokens(original)) +
    (await assistantTokens(await h.journal()));
  const parentTokens = (await h.client.getMessages()).reduce(
    (sum, m) => sum + (m.role === "assistant" ? m.usage.totalTokens : 0),
    0,
  );
  expect(childTokens).toBeGreaterThan(0);
  expect((await h.client.getSessionStats()).tokens.total).toBe(
    parentTokens + childTokens,
  );
}, 30000);

test.each([
  ["no selected model", { configured: false }, /\/sub:settings/],
  ["untrusted project", { trusted: false }, /trust/i],
] as const)(
  "%s prevents delegation",
  async (_, options, diagnostic) => {
    const h = await host(options);
    await h.ask("start");
    expect(await h.lastTool("sub_task")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(diagnostic) }],
    });
    await expect(readFile(h.marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
  20000,
);

test("joined finish is all-or-nothing; a failed task's report survives acceptance but not a new session", async () => {
  const h = await host();
  await h.ask("start-gated");
  await h.ask("inspect");
  const [{ id: gated }] = await h.result();
  await h.ask("failure");
  const [failed] = await h.result();
  expect(failed.status).toBe("failed");
  expect(failed.error).not.toContain("END_OF_FAILURE_REPORT");

  // Reverse creation order and put the settled task first to catch partial removal.
  const finish = `finish:${failed.id},${gated}`;
  await h.ask(finish);
  expect((await h.lastTool("sub_result")).isError).toBe(true);
  await h.ask(`${finish}:0`);
  expect(await h.result()).toMatchObject([
    { id: failed.id, status: "failed" },
    { id: gated, status: "active" },
  ]);

  const waiting = nextEvent(
    h.client,
    (e) => e.type === "tool_execution_start" && e.toolName === "sub_result",
  );
  const settled = h.ask(`${finish}:15`);
  await Promise.race([waiting, settled]);
  await h.release();
  await settled;
  expect(await h.result()).toMatchObject([
    { id: failed.id, status: "accepted", report: { id: failed.report.id } },
    { id: gated, status: "accepted", response: "fake response" },
  ]);
  for (const id of [failed.id, gated]) {
    await h.ask(`inspect:${id}`);
    expect(await h.lastTool("sub_result")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: `Unknown task: ${id}` }],
    });
  }

  const page = `report:${failed.report.id}:${failed.report.bytes - 100}`;
  await h.ask(page);
  expect((await h.lastTool("sub_result")).content).toEqual([
    { type: "text", text: expect.stringContaining("END_OF_FAILURE_REPORT") },
  ]);
  await h.client.newSession();
  await h.ask(page);
  expect((await h.lastTool("sub_result")).isError).toBe(true);
}, 30000);

test("a saved slot limit gates new tasks; raising it admits queued work without another task call", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  const limit = (n: number) =>
    settings(
      h.client,
      "",
      (options) => options.find((s) => s.startsWith("Max. parallel tasks")),
      String(n),
    );
  await limit(1);
  await h.client.newSession();
  await h.ask("start");
  await h.ask("start");
  expect((await h.lastTool("sub_task")).details).toMatchObject({
    tasks: [{ status: "queued" }],
  });
  const externalLimit = JSON.stringify({ maxWorkers: 3 });
  await writeFile(h.limitConfig, externalLimit);
  const offered: string[][] = [];
  await settings(h.client, "", (options) => {
    offered.push(options);
    return options[1]; // Open the limit editor and cancel it.
  });
  expect(offered).toEqual([
    [
      "Model: worker-test/fake:off",
      "Max. parallel tasks: 1 (session), 3 (profile)",
    ],
  ]);
  expect(await readFile(h.limitConfig, "utf8")).toBe(externalLimit);
  await h.ask("inspect");
  expect(await h.result()).toMatchObject([{ status: "queued" }]);

  await limit(2);
  await vi.waitFor(async () => {
    const pids = (await readFile(h.marker, "utf8")).trim().split("\n");
    expect(new Set(pids).size).toBe(2);
  }, 10000);
}, 20000);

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
  const waiting = nextEvent(
    h.client,
    (e) => e.type === "tool_execution_start" && e.toolName === "sub_result",
  );
  await h.client.prompt("integration:read-via-wait");
  await waiting;
  const idle = h.client.waitForIdle(8000);
  expect(await h.client.steer("One more thing.")).toBe("queued");
  await idle;
  expect(await h.result()).toMatchObject([{ status: "active" }]);
  await h.release();
  await vi.waitFor(
    async () => expect(await h.replies()).toHaveLength(1),
    10000,
  );
}, 20000);

test("aborting the parent does not stop the child or let its reply restart the parent", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  const waiting = nextEvent(
    h.client,
    (e) => e.type === "tool_execution_start" && e.toolName === "sub_result",
  );
  await h.client.prompt("integration:read-via-wait");
  await waiting;
  const child = await h.pid();
  const idle = h.client.waitForIdle(8000);
  await h.client.abort();
  await idle;
  expect(() => process.kill(child, 0)).not.toThrow();
  await h.release();
  await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), 10000);
  expect(await h.replies()).toHaveLength(0);
  await h.ask("inspect");
  expect(await h.result()).toMatchObject([
    { status: "ready", response: "fake response" },
  ]);
}, 25000);

test("stop never widens or partially applies an invalid selection", async () => {
  const h = await host();
  const start = async () => {
    await h.ask("start-gated");
    const result = await h.lastTool("sub_task");
    return JSON.parse(result.content.find((p) => p.type === "text")!.text)
      .id as string;
  };
  const stop = async (target: object) => {
    await h.ask(`control:${JSON.stringify({ action: "stop", ...target })}`);
    return h.lastTool("sub_control");
  };
  const a = await start(),
    b = await start(),
    c = await start();
  for (const invalid of [
    { id: "" },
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
  expect((await stop({ all: true })).details).toMatchObject({
    tasks: [{ id: c, status: "stopped" }],
  });
}, 30000);

test("operator pause stops the child and session replacement cleans up a resumed execution", async () => {
  const h = await host({ env: { WORKER_TEST_GATE: "1" } });
  await h.ask("start");
  const child = await h.pid();
  const journal = await h.journal();
  await h.client.prompt("/sub:pause");
  expect(() => process.kill(child, 0)).toThrow();
  await h.ask("inspect");
  expect(await h.result()).toMatchObject([{ status: "paused" }]);
  await rm(h.marker);
  await h.client.prompt("/sub:continue");
  const resumed = await h.pid();
  expect(await h.client.newSession()).toMatchObject({ cancelled: false });
  expect(() => process.kill(resumed, 0)).toThrow();
  await expect(access(dirname(journal))).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 25000);
