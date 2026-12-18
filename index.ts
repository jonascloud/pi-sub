import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineTool,
  type AgentBeforeSettleEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Coordinator, type TaskView } from "./src/coordinator.ts";
import { modelGuidance, resolveModel } from "./src/models.ts";
import {
  errorResult,
  readReport,
  replyBatch,
  sanitize,
  stopNotice,
  prepareToolResult,
} from "./src/reports.ts";
import { REPORT_READ_BYTES } from "./src/report-store.ts";
import { renderReplies, taskToolRenderers } from "./src/views.ts";
import { mountWidget } from "./src/widget.ts";

const MAX_STARTS_PER_TURN = 8;

const taskIds = Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1,
  uniqueItems: true,
});

/** One stable instruction section; replies carry observations, not a manual. */
const guidance = `Keep the user's goals, cross-cutting decisions and synthesis here. Preserve quality first. Delegate to keep bulky working context out of this conversation or reduce total inference cost, including verification and rework. Use direct tools for cheap checks. Choose an allowed model and thinking level suited to the judgment required: use lower cost and effort when extraction suffices, stronger reasoning for ambiguous decisions. Give each child a coherent area, the question to resolve, constraints and success criteria. Children share files and native instructions, not your conversation or UI. Share paths and relevant decisions. Use one writer per area.
Of the subagent tools, only sub_task and sub_report work in codemode. Return task IDs from scripts; started tasks survive script failure.
Work independently, then wait together on the IDs you need. Replies arrive automatically. Integrate supported findings; check gaps, conflicts and high-impact assumptions rather than repeating the investigation. Use sub_message on the same ID for related questions or changes: the child resumes its own Pi session. Resolve blockers before waiting again. Take over after a repeated failure.
Escape leaves children running. /sub:stop pauses them. Resume selected tasks with sub_control or send corrections directly with sub_message. Keep material conclusions here before session changes. No acknowledgement or cleanup call is required.`;

const reason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export default function piSub(pi: ExtensionAPI): void {
  // Children load normal Pi resources, but must not delegate further.
  if (process.env.PI_SUB_CHILD === "1") return;
  pi.registerMessageRenderer("pi-sub:response", renderReplies);
  let context: ExtensionContext | undefined;
  let widget: ReturnType<typeof mountWidget> | undefined;
  let closed = false;
  /** Child sessions are working data of this parent runtime, not an archive. */
  let sessions: string | undefined;
  // Aborting the parent stops the parent, not its children. Their replies
  // then wait for the user instead of waking what was just stopped.
  let suppressWake = false;
  let stopping: Promise<void> | undefined;
  const setSuppressWake = (value: boolean) => {
    if (suppressWake === value) return;
    suppressWake = value;
    widget?.refresh();
  };
  let dialogOpen = false;
  let idleDelivery: ReturnType<typeof setImmediate> | undefined;
  // Steering messages reach the parent only after its current tool calls, so
  // observing a child must not hold them back.
  let steers = 0;
  let steerWatch: ReturnType<typeof setInterval> | undefined;
  // Pi queues a steering message once every input handler has returned and
  // announces that to no extension: look while one is expected and a wait is open.
  const yieldToSteering = () => {
    if (steers && context?.hasPendingMessages()) coordinator.releaseWaits();
    const expected = steers > 0 && coordinator.hasWaits;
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
  const sendReplies = (triggerTurn: boolean) => {
    try {
      deliver((batch) => pi.sendMessage(batch, { triggerTurn }));
    } catch (error) {
      notify(`Could not deliver subagent replies: ${reason(error)}`, "error");
    }
  };
  /** An idle parent receives replies once per event-loop turn; after an abort they post silently. */
  const scheduleReplies = () => {
    if (idleDelivery || stopping || closed) return;
    idleDelivery = setImmediate(() => {
      idleDelivery = undefined;
      if (!context?.isIdle() || dialogOpen || stopping || closed) return;
      sendReplies(!suppressWake);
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
    const waiting = coordinator.wait(ids, signal, timeoutMs);
    yieldToSteering();
    try {
      return await waiting;
    } finally {
      yieldToSteering();
    }
  };

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    if (ctx.mode === "tui") {
      widget?.unmount();
      widget = mountWidget(
        ctx.ui,
        coordinator,
        () => suppressWake && !stopping,
      );
    }
  });
  pi.on("session_shutdown", async () => {
    closed = true;
    if (idleDelivery) clearImmediate(idleDelivery);
    clearInterval(steerWatch);
    widget?.unmount();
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
    if (event.messageType === "user" && !dialogOpen && !stopping)
      sendReplies(false);
  });
  const invalidStop = () =>
    notify(
      "No action taken. Send /sub:stop on its own to interrupt all subagents.",
      "error",
    );
  pi.on("input", async (event) => {
    if (event.source !== "interactive" && event.source !== "rpc") return;
    // Pi sends unknown and multi-line slash commands to the model as prompts.
    if (/^\/sub:(?:stop|pause|continue)(?:\s|$)/.test(event.text.trimStart())) {
      invalidStop();
      return { action: "handled" as const };
    }
    // Never steer a correction into the run we are aborting.
    if (stopping) await stopping;
    setSuppressWake(false);
    if (context?.isIdle() || event.streamingBehavior !== "steer") return;
    steers++;
    setImmediate(yieldToSteering);
  });
  pi.on("message_start", (event) => {
    if (event.message.role === "user" && steers) {
      steers--;
      if (!steers) yieldToSteering();
    }
  });
  pi.on("agent_settled", (event) => {
    steers = 0;
    yieldToSteering();
    if (event.aborted) setSuppressWake(true);
    scheduleReplies();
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
    if (
      event.outcome !== "completed" ||
      ctx.signal?.aborted ||
      dialogOpen ||
      stopping
    )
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
  let startsThisTurn = 0;
  pi.on("turn_start", () => {
    startsThisTurn = 0;
    coordinator.beginTurn();
  });
  pi.on("turn_end", deliverAtBoundary);
  pi.on("agent_before_settle", deliverAtBoundary);

  async function stopAll(ctx: ExtensionCommandContext) {
    setSuppressWake(true);
    let tasks: TaskView[];
    try {
      // Pause the entire selection before any exit can free a slot.
      const pausing = coordinator.pauseRunning();
      ctx.abort();
      [tasks] = await Promise.all([pausing, ctx.waitForIdle()]);
    } catch (error) {
      notify(`Could not stop subagents: ${reason(error)}`, "error");
      return;
    }
    if (closed) return;
    const paused = tasks.filter((task) => task.status === "paused");
    if (paused.length) {
      try {
        pi.sendMessage(stopNotice(paused, coordinator.reports), {
          triggerTurn: false,
        });
      } catch (error) {
        notify(`Could not record stop notice: ${reason(error)}`, "error");
      }
    }
    // Saved outcomes that won the race belong in the next decision too.
    sendReplies(false);
    notify(
      paused.length
        ? `Stopped ${paused.length} subagent${paused.length === 1 ? "" : "s"}. Sessions preserved.`
        : tasks.length
          ? `${tasks.length === 1 ? "Subagent" : "Running subagents"} finished before stopping.`
          : "No running or queued subagents.",
    );
  }

  pi.registerCommand("sub:stop", {
    description:
      "Interrupt the parent and stop all subagents without losing their sessions.",
    handler: async (args, ctx) => {
      if (args.trim()) return invalidStop();
      stopping ??= stopAll(ctx).finally(() => {
        stopping = undefined;
      });
      await stopping;
    },
  });

  pi.registerTool(
    defineTool({
      name: "sub_task",
      ...taskToolRenderers("sub_task"),
      label: "Subagent",
      exposure: "direct",
      executionMode: "sequential",
      description: `Start a background task and return its ID. Up to ${MAX_STARTS_PER_TURN} new tasks per assistant turn across all calls and scripts.`,
      outputSchema: Type.Object({
        id: Type.String(),
        status: Type.Enum(["active", "queued"], { type: "string" }),
      }),
      parameters: Type.Object(
        {
          prompt: Type.String({ minLength: 1 }),
          model: Type.String({
            minLength: 1,
            description:
              "Exact allowed provider/model for this task and follow-ups.",
          }),
          thinking: Type.String({
            minLength: 1,
            description:
              "Allowed thinking level for this model (e.g. off, low, medium, high).",
          }),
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
          if (startsThisTurn >= MAX_STARTS_PER_TURN)
            throw new Error(
              `Already started ${MAX_STARTS_PER_TURN} tasks this turn. Review existing work before starting more next turn.`,
            );
          const execution = resolveModel(ctx, args.model, args.thinking);
          const id = coordinator.start({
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
          startsThisTurn++;
          const task = coordinator.get(id);
          return {
            ...respond(task),
            structuredContent: { id, status: task.status },
          };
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
      name: "sub_wait",
      ...taskToolRenderers("sub_wait"),
      label: "Wait for subagents",
      exposure: "model-only",
      executionMode: "sequential",
      description:
        "Wait for selected tasks in ID order and return only new updates. A new question, failure, pause, timeout or steering releases the wait early.",
      parameters: Type.Object(
        {
          ids: taskIds,
          timeout: Type.Optional(
            Type.Number({
              minimum: 0,
              maximum: 3600,
              description: "Wait timeout in seconds; default 30.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          return respond(
            await observe(args.ids, signal, (args.timeout ?? 30) * 1000),
            "wait",
          );
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "sub_inspect",
      ...taskToolRenderers("sub_inspect"),
      label: "Inspect subagents",
      exposure: "model-only",
      executionMode: "sequential",
      description:
        "Inspect current task snapshots by ID without waiting or running a child, including previously delivered replies.",
      parameters: Type.Object(
        { ids: taskIds },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          return respond(coordinator.getMany(args.ids));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
  pi.registerTool(
    defineTool({
      name: "sub_report",
      ...taskToolRenderers("sub_report"),
      label: "Read subagent report",
      exposure: "direct",
      executionMode: "sequential",
      outputSchema: Type.Object({
        id: Type.String(),
        bytes: Type.Integer(),
        offset: Type.Integer(),
        next: Type.Optional(Type.Integer()),
        text: Type.String(),
      }),
      description:
        "Page a cached subagent report in plain text by UTF-8 byte offset.",
      parameters: Type.Object(
        {
          report: Type.String({ minLength: 1 }),
          offset: Type.Optional(
            Type.Integer({ minimum: 0, description: "UTF-8 byte offset." }),
          ),
          limit: Type.Optional(
            Type.Integer({ minimum: 4, maximum: REPORT_READ_BYTES }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          return charged(
            readReport(
              coordinator.reports,
              args.report,
              args.offset,
              args.limit,
            ),
          );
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
      label: "Control subagents",
      exposure: "model-only",
      executionMode: "sequential",
      description:
        "Pause, continue or stop selected tasks. Stop discards tasks without undoing work, except new outcomes that win the race.",
      parameters: Type.Object(
        {
          ids: taskIds,
          action: Type.Enum(["pause", "continue", "stop"], { type: "string" }),
        },
        { additionalProperties: false },
      ),
      async execute(_call, args, signal) {
        try {
          signal?.throwIfAborted();
          return respond(await coordinator.control(args.action, args.ids));
        } catch (error) {
          return failed(error);
        }
      },
    }),
  );
}
