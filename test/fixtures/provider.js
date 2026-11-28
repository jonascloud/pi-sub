import {
  contentText,
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const child = process.env.PI_SUB_CHILD === "1";
const call = (...tools) =>
  fauxAssistantMessage(tools, { stopReason: "toolUse" });
const task = (prompt = "Return a test response.", description = "Test task") =>
  fauxToolCall("sub_task", { prompt, description });

async function respond({ messages }, { signal } = {}) {
  const user = messages.findLastIndex((m) => m.role === "user");
  const prompt = contentText(messages[user]?.content ?? "", "");
  if (child && process.env.WORKER_TEST_CHILD_MARKER)
    appendFileSync(process.env.WORKER_TEST_CHILD_MARKER, process.pid + "\n");
  if (child && (process.env.WORKER_TEST_GATE || prompt === "integration:gated"))
    while (!existsSync("release-child")) await delay(20, undefined, { signal });
  const crashed = process.env.WORKER_TEST_CRASH_ONCE;
  if (crashed && !existsSync(crashed)) {
    writeFileSync(crashed, "crashed");
    process.exit(42);
  }

  const last = messages
    .slice(user + 1)
    .findLast((m) => m.role === "toolResult");
  const taskId = () =>
    JSON.parse(
      contentText(
        messages.findLast(
          (m) => m.role === "toolResult" && m.toolName === "sub_task",
        ).content,
      ),
    ).id;

  if (child) {
    if (prompt === "integration:large-error")
      throw new Error(
        "failure evidence ".repeat(500) + "END_OF_FAILURE_REPORT",
      );
    if (prompt === "integration:permission")
      return last
        ? fauxAssistantMessage("Permission denied")
        : call(fauxToolCall("protected_action", {}));
  } else if (prompt.startsWith("integration:")) {
    const [, scenario, arg, offset] = prompt.split(":");
    if (!last) {
      switch (scenario) {
        case "batch":
          return call(
            task(undefined, "First review"),
            task(undefined, "Second review"),
            fauxToolCall("bash", {
              command: "while [ ! -f parent-release ]; do sleep 0.05; done",
              timeout: 20,
            }),
          );
        case "report":
          return call(
            fauxToolCall("sub_result", {
              report: arg,
              offset: Number(offset),
              limit: 4096,
            }),
          );
        case "control":
          return call(
            fauxToolCall(
              "sub_control",
              JSON.parse(prompt.slice("integration:control:".length)),
            ),
          );
        case "inspect":
          return call(fauxToolCall("sub_result", { ids: [arg ?? taskId()] }));
        case "finish":
          return call(
            fauxToolCall("sub_result", {
              ids: arg.split(","),
              finish: true,
              ...(offset === undefined
                ? {}
                : { wait: true, timeout: Number(offset) }),
            }),
          );
        case "refine-task":
          return call(
            fauxToolCall("sub_message", {
              id: taskId(),
              message: "Check the production schema.",
            }),
          );
        case "accept":
          return call(
            fauxToolCall("sub_result", {
              ids: [taskId()],
              wait: true,
              timeout: 15,
              finish: true,
            }),
          );
        case "failure":
          return call(task("integration:large-error"));
        case "delegate":
        case "read-via-wait":
        case "start":
          return call(task());
        case "start-gated":
          return call(task("integration:gated"));
        default:
          throw new Error(`Unknown test scenario: ${scenario}`);
      }
    }
    if (last.toolName === "sub_task") {
      if (["delegate", "read-via-wait", "failure"].includes(scenario))
        return call(
          fauxToolCall("sub_result", {
            ids: [taskId()],
            wait: true,
            timeout: 15,
            finish: scenario === "delegate",
          }),
        );
    }
  }
  return fauxAssistantMessage("fake response");
}

export default function (pi) {
  const faux = createFauxCore({
    provider: "worker-test",
    models: (process.env.WORKER_TEST_MODEL_TRACE
      ? ["fake", "other"]
      : ["fake"]
    ).map((id) => ({ id, reasoning: true })),
    // Test large handoffs, not thousands of tiny streaming deltas.
    tokenSize: { min: 16384, max: 16384 },
  });
  pi.registerProvider("worker-test", {
    baseUrl: faux.models[0].baseUrl,
    apiKey: "test",
    api: faux.api,
    models: faux.models,
    streamSimple(model, context, options) {
      if (child && process.env.WORKER_TEST_MODEL_TRACE)
        appendFileSync(
          "model-requests",
          `${model.provider}/${model.id}:${options?.reasoning ?? "off"}\n`,
        );
      faux.appendResponses([respond]);
      return faux.streamSimple(model, context, options);
    },
  });
}
