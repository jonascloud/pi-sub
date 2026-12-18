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
const task = (
  prompt = "Return a test response.",
  description = "Test task",
  model = "worker-test/fake",
  thinking = "off",
) => fauxToolCall("sub_task", { prompt, description, model, thinking });
const parentGate = () =>
  fauxToolCall("bash", {
    command: "while [ ! -f parent-release ]; do sleep 0.05; done",
    timeout: 20,
  });
const messageTask = (id, message = "Check the production schema.") =>
  fauxToolCall("sub_message", { id, message });
const correction = "Return the corrected assignment.";
async function respond({ messages }, { signal } = {}) {
  const user = messages.findLastIndex((m) => m.role === "user");
  const prompt = contentText(messages[user]?.content ?? "", "");
  if (child && process.env.WORKER_TEST_CHILD_MARKER)
    appendFileSync(process.env.WORKER_TEST_CHILD_MARKER, process.pid + "\n");
  if (child) {
    const gate = process.env.WORKER_TEST_GATE
      ? "release-child"
      : {
          "integration:gated": "release-child",
          "integration:large-response": "release-child",
          "integration:question": "release-question",
          "integration:large-error": "release-failure",
        }[prompt];
    while (gate && !existsSync(gate)) {
      // A rejected faux callback is a provider failure, not a native abort.
      if (signal?.aborted)
        return fauxAssistantMessage("", { stopReason: "aborted" });
      await delay(20);
    }
  }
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
    if (prompt.includes(correction))
      return fauxAssistantMessage("corrected response");
    if (prompt === "integration:question") {
      if (
        !messages.some(
          (m) =>
            m.role === "system" && m.sections?.pi_sub?.includes("NEEDS_INPUT:"),
        )
      )
        throw new Error("Missing child instructions");
      return fauxAssistantMessage("NEEDS_INPUT: Which API?");
    }
    if (prompt === "integration:large-error") {
      throw new Error(
        "failure evidence ".repeat(500) + "END_OF_FAILURE_REPORT",
      );
    }
    if (prompt === "integration:large-response")
      return fauxAssistantMessage("oversized response ".repeat(300));
    if (prompt === "integration:permission")
      return last
        ? fauxAssistantMessage("Permission denied")
        : call(fauxToolCall("protected_action", {}));
  } else if (prompt.startsWith("integration:")) {
    const [, scenario, arg, offset] = prompt.split(":");
    if (!last) {
      if (scenario.startsWith("start") && process.env.WORKER_TEST_MODEL_TRACE) {
        const system = messages.findLast(
          (m) => m.role === "system" && m.sections?.pi_sub,
        );
        appendFileSync(
          "parent-guidance",
          JSON.stringify(system?.sections.pi_sub) + "\n",
        );
      }
      switch (scenario) {
        case "codemode":
          return call(
            fauxToolCall("codemode", {
              code: prompt.slice("integration:codemode:".length),
            }),
          );
        case "batch":
          return call(
            task(undefined, "First review"),
            task(undefined, "Second review"),
            parentGate(),
          );
        case "report":
          return call(
            fauxToolCall("sub_report", {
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
          return call(
            fauxToolCall("sub_inspect", {
              ids: arg?.split(",") ?? [taskId()],
            }),
          );
        case "wait":
          return call(
            fauxToolCall("sub_wait", {
              ids: arg?.split(",") ?? [taskId()],
              ...(offset === undefined ? {} : { timeout: Number(offset) }),
            }),
          );
        case "stop":
          return call(
            fauxToolCall("sub_control", {
              ids: arg?.split(",") ?? [taskId()],
              action: "stop",
            }),
          );
        case "wait-then-stop": {
          const ids = arg.split(",");
          return call(
            fauxToolCall("sub_wait", { ids }),
            fauxToolCall("sub_control", { ids, action: "stop" }),
          );
        }
        case "delayed-message":
          return call(parentGate(), messageTask(arg));
        case "refine-task":
          return call(messageTask(arg ?? taskId()));
        case "correct-task":
          return call(messageTask(arg, correction));
        case "failure":
          return call(task("integration:large-error"));
        case "start-model": {
          const { model, thinking } = JSON.parse(
            prompt.slice("integration:start-model:".length),
          );
          return call(
            fauxToolCall("sub_task", {
              prompt: "Return a test response.",
              model,
              thinking,
            }),
          );
        }
        case "read-via-wait":
        case "start":
          return call(task());
        case "question":
          return call(task("integration:question"));
        case "start-gated":
          return call(task("integration:gated"));
        case "start-large":
          return call(task("integration:large-response"));
        default:
          throw new Error(`Unknown test scenario: ${scenario}`);
      }
    }
    if (
      last.toolName === "sub_task" &&
      !last.isError &&
      scenario === "read-via-wait"
    )
      return call(fauxToolCall("sub_wait", { ids: [taskId()] }));
  }
  return fauxAssistantMessage("fake response");
}

export default function (pi) {
  if (!child && process.env.WORKER_TEST_DELAY_ABORT) {
    // Keep the aborted wait in flight until the next prompt enters Pi.
    const correction = Promise.withResolvers();
    pi.on("tool_result", async (event) => {
      if (event.toolName !== "sub_wait") return;
      writeFileSync("abort-in-flight", "");
      await correction.promise;
    });
    pi.on("input", (event) => {
      if (event.text.startsWith("integration:correct-task:"))
        correction.resolve();
    });
  }
  if (child && process.env.WORKER_TEST_CHILD_STARTS)
    appendFileSync(process.env.WORKER_TEST_CHILD_STARTS, process.pid + "\n");
  const faux = createFauxCore({
    provider: "worker-test",
    models: (process.env.WORKER_TEST_MODEL_TRACE
      ? ["fake", "other", "extra"]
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
