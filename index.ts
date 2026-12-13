import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineTool,
  type AgentBeforeSettleEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Coordinator, type TaskView } from "./src/coordinator.ts";
import {
  configureSettings,
  modelGuidance,
  resolveSettings,
} from "./src/settings.ts";
import {
  errorResult,
  readReport,
  replyBatch,
  sanitize,
  stoppedNotice,
  prepareToolResult,
} from "./src/reports.ts";
import { REPORT_READ_BYTES } from "./src/report-store.ts";
import { renderReplies, taskToolRenderers } from "./src/views.ts";
import { mountWidget } from "./src/widget.ts";

const taskIds = Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1,
  uniqueItems: true,
});

/** One stable instruction section; replies carry observations, not a manual. */
const guidance = `Keep the user's goals, cross-cutting decisions and synthesis here. Preserve quality first. Delegate to keep bulky working context out of this conversation or reduce total inference cost, including verification and rework. Use direct tools for cheap checks. Choose an approved model suited to the judgment required: ask for exact evidence when extraction suffices, stronger reasoning for ambiguous decisions. Give each child a coherent area, the question to resolve, constraints and success criteria. Children share files and native instructions, not your conversation or UI. Share paths and relevant decisions. Use one writer per area.
Work independently, then wait together on the IDs you need. Replies arrive automatically. Integrate supported findings; check gaps, conflicts and high-impact assumptions rather than repeating the investigation. Use sub_message on the same ID for related questions or changes: the child resumes its own Pi session. Resolve blockers before waiting again. Take over after a repeated failure.
Interrupting you leaves children running. Only the user can release a /sub:pause. Keep material conclusions here before session changes. No acknowledgement or cleanup call is required.`;

const reason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export default function piSub(pi: ExtensionAPI): void {
  // Children load normal Pi resources, but must not delegate further.
  if (process.env.PI_SUB_CHILD === "1") return;
  pi.registerMessageRenderer("pi-sub:response", renderReplies);
  let context: ExtensionContext | undefined;
  let unmount: (() => void) | undefined;
  let closed = false;
  /** Child sessions are working data of this parent runtime, not an archive. */
  let sessions: string | undefined;
  // Aborting the parent stops the parent, not its children. Their replies
  // then wait for the user instead of waking what was just stopped.
  let held = false;
  let dialogOpen = false;
  let idleDelivery: ReturnType<typeof setImmediate> | undefined;
  // Steering messages reach the parent only after its current tool calls, so
  // observing a child must not hold them back.
  let steers = 0;
  const waits = new Set<AbortController>();
  let steerWatch: ReturnType<typeof setInterval> | undefined;
  // Pi queues a steering message once every input handler has returned and
  // announces that to no extension: look while one is expected and a wait is open.
  const yieldToSteering = () => {
    if (steers && context?.hasPendingMessages())
      for (const wait of waits) wait.abort();
    const expected = steers > 0 && waits.size > 0;
    if (expected && !steerWatch) steerWatch = setInterval(yieldToSteering, 100);
    if (!expected && steerWatch) {
      clearInterval(steerWatch);
      steerWatch = undefined;
    }
  };

  const notify = (text: string, type: "info" | "error" = "info") => {
    if (closed) return;
    if (context?.hasUI) context.ui.notify(sanitize(text), type);
    else if (type === "error") console.error(sanitize(text));
  };
  /**
   * Every reply and failure not yet handed to the parent, as one message.
   * Handing it to Pi is delivery: nothing is announced twice.
   */
  const deliver = (hand: (batch: ReturnType<typeof replyBatch>) => void) => {
    const tasks = coordinator.inbox();
    if (!tasks.length) return;
    hand(replyBatch(tasks, coordinator.reports));
    coordinator.markDelivered(tasks);
  };
  /** An idle parent is woken once per event-loop turn, however many replies arrived in it. */
  const scheduleReplies = () => {
    if (idleDelivery || held || closed) return;
    idleDelivery = setImmediate(() => {
      idleDelivery = undefined;
      if (!context?.isIdle() || dialogOpen || held || closed) return;
      try {
        deliver((batch) => pi.sendMessage(batch, { triggerTurn: true }));
      } catch (error) {
        notify(`Could not deliver subagent replies: ${reason(error)}`, "error");
      }
    });
  };
  const coordinator = new Coordinator({ onSettled: scheduleReplies });

  /** Tool results carry confirmed child usage into the parent session's totals. */
  const charged = <T extends object>(result: T) => {
    const usage = coordinator.drainUsage();
    return usage ? { ...result, usage } : result;
  };
  const respond = (value: TaskView | TaskView[], mode?: "wait") => {
    const { result, handoff } = prepareToolResult(
      value,
      coordinator.reports,
      mode,
    );
    coordinator.markDelivered(handoff);
    return charged(result);
  };
  const failed = (error: unknown) =>
    charged(errorResult(reason(error), coordinator.reports));
  /** A steering message releases the whole join without stopping any child. */
  const observe = async (
    ids: readonly string[],
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ) => {
    if (steers && context?.hasPendingMessages())
      return coordinator.getMany(ids);
    const yielded = new AbortController();
    waits.add(yielded);
    yieldToSteering();
    try {
      return await coordinator.wait(
        ids,
        signal ? AbortSignal.any([signal, yielded.signal]) : yielded.signal,
        timeoutMs,
      );
    } catch (error) {
      if (yielded.signal.aborted && !signal?.aborted)
        return coordinator.getMany(ids);
      throw error;
    } finally {
      waits.delete(yielded);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    if (ctx.mode === "tui") {
      unmount?.();
      unmount = mountWidget(ctx.ui, coordinator);
    }
  });
  pi.on("session_shutdown", async () => {
    closed = true;
    if (idleDelivery) clearImmediate(idleDelivery);
    clearInterval(steerWatch);
    unmount?.();
    await coordinator.dispose();
    if (sessions) rmSync(sessions, { recursive: true, force: true });
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Task state never belongs in the cached prompt prefix.
    let section = guidance;
    try {
      section += `\n${modelGuidance(ctx)}`;
    } catch (error) {
      section += `\n\nCannot start new subagents: ${reason(error)}`;
    }
    event.systemPromptOptions.sections.pi_sub = section;
  });
  pi.on("input", (event) => {
    if (event.source !== "interactive" && event.source !== "rpc") return;
    held = false;
    if (event.streamingBehavior !== "steer") return;
    steers++;
    setImmediate(yieldToSteering);
  });
  pi.on("message_start", (event) => {
    if (event.message.role === "user" && steers) steers--;
  });
  pi.on("agent_settled", (event) => {
    steers = 0;
    if (event.aborted) held = true;
    else scheduleReplies(); // Replies that arrived after the last boundary.
  });
  pi.on("ui_prompt_start", () => {
    dialogOpen = true;
  });
  pi.on("ui_prompt_end", () => {
    dialogOpen = false;
    scheduleReplies();
  });
  /** A running parent receives replies with the request it makes anyway. */
  const deliverAtBoundary = (
    event: TurnEndEvent | AgentBeforeSettleEvent,
    ctx: ExtensionContext,
  ) => {
    if (event.outcome !== "completed" || ctx.signal?.aborted || dialogOpen)
      return;
    let entries: TurnEndEvent["entries"] | undefined;
    deliver((batch) => {
      entries = [
        ...event.entries,
        { type: "custom_message" as const, ...batch },
      ];
    });
    // Natural tool/queue continuation satisfies this request; Pi does not add
    // another turn on top of it.
    return entries ? { entries, continue: true } : undefined;
  };
  // All tool calls in one assistant response share a single decision.
  pi.on("turn_start", () => coordinator.beginTurn());
  pi.on("turn_end", deliverAtBoundary);
  pi.on("agent_before_settle", deliverAtBoundary);

  pi.registerCommand("sub:settings", {
    description:
      "Configure the default and other allowed models, and maximum parallel tasks.",
    handler: (args, ctx) =>
      configureSettings(args, ctx, coordinator.maxWorkers, (limit) =>
        coordinator.setMaxWorkers(limit),
      ),
  });
  pi.registerCommand("sub:pause", {
    description: "Pause one subagent by ID, or all of them and the parent.",
    handler: async (args, ctx) => {
      const id = args.trim();
      try {
        if (id) {
          await coordinator.control("pause", [id], "operator");
          return;
        }
        // The one command that stops everything: children, then the parent.
        held = true;
        const pausing = coordinator.control("pause", "all", "operator");
        ctx.abort();
        await pausing;
      } catch (error) {
        notify(reason(error), "error");
      }
    },
  });
  pi.registerCommand("sub:continue", {
    description:
      "Release a pause by ID or all pauses. Completed tasks stay idle.",
    handler: async (args) => {
      const id = args.trim();
      held = false;
      try {
        const resumed = await coordinator.control(
          "continue",
          id ? [id] : "all",
          "operator",
        );
        if (!resumed.length) notify("No paused tasks.");
      } catch (error) {
        notify(reason(error), "error");
      }
      scheduleReplies();
    },
  });
  pi.registerCommand("sub:stop", {
    description: "Stop one subagent by ID, or all of them.",
    handler: async (args) => {
      const id = args.trim();
      try {
        const stopped = await coordinator.control(
          "stop",
          id ? [id] : "all",
          "operator",
        );
        if (!stopped.length) return notify("No tasks to stop.");
        // The parent learns it without a turn of its own.
        pi.sendMessage(stoppedNotice(stopped, coordinator.reports), {
          triggerTurn: false,
        });
        coordinator.markDelivered(stopped);
      } catch (error) {
        notify(reason(error), "error");
      }
    },
  });

  pi.registerTool(
    defineTool({
      name: "sub_task",
      ...taskToolRenderers("sub_task"),
      label: "Subagent",
      exposure: "model-only",
      executionMode: "sequential",
      description: "Start a background task and return its ID.",
      parameters: Type.Object(
        {
          prompt: Type.String({ minLength: 1 }),
          model: Type.Optional(
            Type.String({
              minLength: 1,
              description:
                "Exact approved provider/model:thinking for this task and follow-ups. Omit for the user’s default.",
            }),
          ),
          description: Type.Optional(
            Type.String({
              description:
                "Short label naming the work, e.g. 'Check migration paths'.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal, _update, ctx) {
        try {
          signal?.throwIfAborted();
          if (!ctx.isProjectTrusted())
            throw new Error("Trust this project before starting subagents.");
          const { execution, maxWorkers } = resolveSettings(ctx, args.model);
          const id = coordinator.start({
            maxWorkers,
            prompt: args.prompt,
            description: args.description || args.prompt.slice(0, 80),
            worker: {
              ...execution,
              cwd: ctx.cwd,
              name: args.description || "Pi subagent",
              sessionDir: (sessions ??= mkdtempSync(join(tmpdir(), "pi-sub-"))),
              args: ["--approve"],
            },
          });
          return respond(coordinator.get(id));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "sub_message",
      ...taskToolRenderers("sub_message"),
      label: "Message subagent",
      exposure: "model-only",
      executionMode: "sequential",
      description:
        "Continue the same session with a follow-up, or redirect active work. New outcomes require a later turn. Failed tasks resend unsaved input unless the session is lost.",
      parameters: Type.Object(
        { id: Type.String(), message: Type.String({ minLength: 1 }) },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          await coordinator.message(args.id, args.message);
          return respond(coordinator.get(args.id));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "sub_result",
      ...taskToolRenderers("sub_result"),
      label: "Subagent response",
      exposure: "model-only",
      executionMode: "sequential",
      description:
        "Inspect current results by task ID without running a child, or page a report. wait joins in ID order with only new updates; a new question, failure, pause, timeout or steering releases it early. Optional finish gives up further contact with the group on a later turn after delivery.",
      parameters: Type.Object(
        {
          ids: Type.Optional(taskIds),
          report: Type.Optional(Type.String()),
          offset: Type.Optional(
            Type.Integer({ minimum: 0, description: "UTF-8 byte offset." }),
          ),
          limit: Type.Optional(
            Type.Integer({ minimum: 4, maximum: REPORT_READ_BYTES }),
          ),
          wait: Type.Optional(Type.Boolean()),
          timeout: Type.Optional(
            Type.Number({
              minimum: 0,
              maximum: 3600,
              description: "Wait timeout in seconds; default 30.",
            }),
          ),
          finish: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          if (args.report !== undefined) {
            if (
              args.ids !== undefined ||
              args.wait !== undefined ||
              args.finish !== undefined ||
              args.timeout !== undefined
            )
              throw new Error(
                "Report reads take report, offset and limit only.",
              );
            return charged(
              readReport(
                coordinator.reports,
                args.report,
                args.offset,
                args.limit,
              ),
            );
          }
          if (
            args.ids === undefined ||
            args.offset !== undefined ||
            args.limit !== undefined
          )
            throw new Error(
              "Provide task IDs in ids, or a report ID with optional offset and limit.",
            );
          if (args.finish && (args.wait || args.timeout !== undefined))
            throw new Error("Finish separately, without wait or timeout.");
          if (args.finish) return respond(coordinator.acceptMany(args.ids));
          if (args.wait)
            return respond(
              await observe(args.ids, signal, (args.timeout ?? 30) * 1000),
              "wait",
            );
          if (args.timeout !== undefined)
            throw new Error("Timeout requires wait.");
          return respond(coordinator.getMany(args.ids));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "sub_control",
      ...taskToolRenderers("sub_control"),
      label: "Control tasks",
      exposure: "model-only",
      executionMode: "sequential",
      description:
        "Pause, continue or stop selected tasks. Specify ids or all: true. Stop discards tasks without undoing work, except new outcomes that win the race.",
      parameters: Type.Object(
        {
          ids: Type.Optional(taskIds),
          all: Type.Optional(Type.Literal(true)),
          action: Type.Enum(["pause", "continue", "stop"], { type: "string" }),
        },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          const { ids, all } = args;
          const target =
            all === undefined
              ? ids
              : all === true && ids === undefined
                ? "all"
                : undefined;
          if (!target) throw new Error("Specify either ids or all: true.");
          return respond(await coordinator.control(args.action, target));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
}
