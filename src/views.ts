import type {
  MessageRenderer,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { TaskView } from "./coordinator.ts";
import { taskLabel } from "./ids.ts";
import { modelLabel } from "./models.ts";
import { isSettled } from "./outcome.ts";
import {
  countStatuses,
  oneLine,
  reportLink,
  deliveryText,
  sanitize,
  type TaskDetails as CurrentDetails,
} from "./reports.ts";
import type { ReportRef } from "./report-store.ts";

type Tool =
  | "sub_task"
  | "sub_message"
  | "sub_wait"
  | "sub_inspect"
  | "sub_report"
  | "sub_control";
type Args = {
  id?: string;
  ids?: string[];
  report?: string;
  offset?: number;
  description?: string;
  prompt?: string;
  model?: string;
  thinking?: string;
  message?: string;
  action?: string;
};
// Saved transcripts can also contain a preformatted provider/model:thinking label.
type TaskDetails = Omit<CurrentDetails, "execution"> & {
  execution?: CurrentDetails["execution"] | string;
};
type Line =
  { text: string; style?: "title" | "error" | "muted" } | { task: TaskDetails };
type Theme = Parameters<MessageRenderer>[2];

const activity = {
  queued: "queue",
  active: "run",
  paused: "pause",
  question: "ask",
  ready: "ready",
  failed: "error",
  stopped: "stop",
} satisfies Record<TaskView["status"], string>;

type TaskGroup = {
  tasks?: TaskDetails[];
  count?: number;
  statusCounts?: ReturnType<typeof countStatuses>;
  report?: ReportRef;
};

function taskGroup(details: unknown): TaskGroup {
  const group = details as TaskGroup | undefined;
  return {
    ...group,
    tasks: Array.isArray(group?.tasks)
      ? group.tasks.filter(
          (task) =>
            !!task &&
            Object.hasOwn(activity, task.status) &&
            typeof task.id === "string" &&
            typeof task.description === "string",
        )
      : undefined,
  };
}

// Five cells: seconds below one hour, minutes thereafter.
function clock(ms: number) {
  const minutes = Math.floor(ms / 60000);
  const two = (n: number) => String(n % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${two(Math.floor(ms / 1000))}`;
  const hours = Math.floor(minutes / 60);
  return hours < 100 ? `${hours}h${two(minutes)}` : `${hours}h`;
}

/** One compact row for a live task or a recorded snapshot. */
export function taskRow(
  task: TaskView | TaskDetails,
  width: number,
  theme: Pick<Theme, "fg" | "bold">,
): string {
  const { execution, status } = task;
  const model =
    typeof execution === "string"
      ? execution.replace(/^[^/]+\//, "").replace(/:[^:]+$/, "")
      : execution?.model;
  const live = "response" in task && typeof task.response === "string";
  const state =
    status === "active" && live
      ? oneLine(task.activity || "thk", 5)
      : activity[status];
  const color =
    status === "question" ? "accent" : status === "failed" ? "error" : "muted";
  const detail = live ? oneLine(task.error ?? task.response) : "";
  const title = oneLine(`${taskLabel(task.id)} ${task.description}`);
  return truncateToWidth(
    (width >= 38
      ? theme.fg(
          "muted",
          truncateToWidth(oneLine(model || "—"), 13, "…", true) + " ",
        )
      : "") +
      theme.fg(color, state.padEnd(5) + " ") +
      (width >= 24
        ? theme.fg("muted", clock(task.elapsedMs).padStart(5) + " ")
        : "") +
      theme.bold(title) +
      (detail ? theme.fg("muted", ` · ${detail}`) : ""),
    Math.min(width, 96),
    "…",
  );
}

/** Collapsed rows are single truncated lines; expanded text wraps. */
function rows(lines: Line[], theme: Theme, pad: number): Component {
  return {
    render(width) {
      const padding = " ".repeat(
        Math.max(0, Math.min(pad, Math.floor((width - 1) / 2))),
      );
      const room = Math.floor(width) - padding.length * 2;
      if (room < 1) return [];
      return lines.map((line) => {
        if ("task" in line)
          return padding + taskRow(line.task, room, theme) + padding;
        const text = truncateToWidth(oneLine(line.text, 4096), room);
        const row =
          line.style === "title"
            ? theme.bold(text)
            : line.style
              ? theme.fg(line.style, text)
              : text;
        return padding + row + padding;
      });
    },
    invalidate() {},
  };
}
function wrapped(text: string, pad: number): Component {
  const component = new Text(sanitize(text), pad, 0);
  return {
    render: (width) =>
      width < 1
        ? []
        : component.render(width).map((line) => truncateToWidth(line, width)),
    invalidate: () => component.invalidate(),
  };
}

function groupLines(
  { tasks = [], count = tasks.length, statusCounts, report }: TaskGroup,
  expanded: boolean,
): Line[] {
  const lines: Line[] = [];
  if (count > 1) {
    const overview = Object.entries(statusCounts ?? countStatuses(tasks)).map(
      ([status, n]) => `${n} ${status}`,
    );
    lines.push({
      text: [`${count} tasks`, ...overview].join(" · "),
      style: "title",
    });
  }
  for (const task of tasks) {
    lines.push({ task });
    if (expanded) continue;
    const { status, error, preview, unsent } = task;
    if (typeof error === "string" && error)
      lines.push({ text: error, style: "error" });
    // An interrupted execution can have draft text without a reply.
    if (isSettled(status) && typeof preview === "string" && preview)
      lines.push({
        text: error ? `Last response: ${preview}` : preview,
        style: "muted",
      });
    if (unsent && status !== "queued" && status !== "active")
      lines.push({ text: "Unsent instructions are kept.", style: "muted" });
  }
  if (tasks.length < count)
    lines.push({
      text: `Showing ${tasks.length} of ${count} tasks`,
      style: "muted",
    });
  if (report && !expanded)
    lines.push({ text: reportLink(report), style: "muted" });
  return lines;
}

function taskMetadata(task: TaskDetails) {
  const { execution, status } = task;
  const label =
    typeof execution === "string"
      ? execution
      : execution && modelLabel(execution);
  return [
    [
      status[0].toUpperCase() + status.slice(1),
      taskLabel(task.id),
      task.description,
    ]
      .filter(Boolean)
      .join(" · "),
    `ID: ${task.id}`,
    label,
    `Session: ${task.sessionFile}`,
    `${task.elapsedMs} ms · ${task.turns} turns · ${task.toolUses} tools · ${task.tokens} tokens`,
    task.unsent && `Unsent instructions: ${task.unsent}`,
    task.report && reportLink(task.report),
  ]
    .filter(Boolean)
    .join("\n");
}

type Content =
  string | readonly ({ type: "text"; text: string } | { type: "image" })[];

function renderDelivery(
  content: Content,
  details: unknown,
  { expanded, outputPad }: { expanded: boolean; outputPad: number },
  theme: Theme,
  isError = false,
): Component {
  const group = taskGroup(details);
  const lines = groupLines(group, expanded);
  if (!expanded && !isError && group.tasks)
    return rows(
      lines.length ? lines : [{ text: "No tasks", style: "muted" }],
      theme,
      outputPad,
    );

  const text =
    typeof content === "string"
      ? content
      : content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
  if (expanded) {
    const body = group.tasks || group.report ? deliveryText(text) : text;
    const metadata = lines
      .map((line) => ("task" in line ? taskMetadata(line.task) : line.text))
      .join("\n");
    return wrapped(
      [body, metadata].filter(Boolean).join("\n\n") || "No tasks",
      outputPad,
    );
  }
  return rows(
    [
      {
        text: oneLine(text) || "No tasks",
        style: isError ? "error" : "muted",
      },
      ...lines,
    ],
    theme,
    outputPad,
  );
}

function callPresentation(
  tool: Tool,
  args: Args,
  showModel: boolean,
): { action: string; name?: string; suffix?: string; body?: string } {
  const ids = Array.isArray(args.ids)
    ? args.ids.filter((id) => typeof id === "string")
    : [];
  const selection = ids.map(taskLabel).join(", ");
  const targets = ids.map((id) => `${taskLabel(id)} · ${id}`).join("\n");
  switch (tool) {
    case "sub_task": {
      const model =
        showModel && typeof args.model === "string" ? oneLine(args.model) : "";
      const thinking =
        model && typeof args.thinking === "string"
          ? oneLine(args.thinking)
          : "";
      return {
        action: "Delegate",
        name: args.description || args.prompt,
        suffix: model ? ` · ${model}${thinking ? `:${thinking}` : ""}` : "",
        body: args.prompt,
      };
    }
    case "sub_message":
      return {
        action: "Message",
        name: typeof args.id === "string" ? taskLabel(args.id) : undefined,
        body: args.message,
      };
    case "sub_wait":
      return { action: "Wait for", name: selection, body: targets };
    case "sub_inspect":
      return { action: "Inspect", name: selection, body: targets };
    case "sub_report":
      return {
        action: "Read report",
        name: args.report,
        body: `Byte offset: ${args.offset ?? 0}`,
      };
    case "sub_control":
      return {
        action:
          { pause: "Pause", continue: "Continue", stop: "Stop" }[
            args.action ?? ""
          ] ?? "Control",
        name: selection,
        body: targets,
      };
  }
}

/** Requests name the action; results name the confirmed state. */
export function taskToolRenderers(tool: Tool): ToolRenderers {
  return {
    renderCall(input, theme, context) {
      const { action, name, suffix, body } = callPresentation(
        tool,
        (input ?? {}) as Args,
        context.expanded || context.isError,
      );
      const head = `${action} · ${oneLine(name || "…", 80)}${suffix ?? ""}`;
      if (!context.expanded)
        return rows([{ text: head, style: "title" }], theme, context.outputPad);
      return wrapped(body ? `${head}\n\n${body}` : head, context.outputPad);
    },
    renderResult(result, { expanded }, theme, context) {
      return renderDelivery(
        result.content,
        result.details,
        { expanded, outputPad: context.outputPad },
        theme,
        context.isError,
      );
    },
  };
}

/** Replies and failures that reached the parent on their own. */
export const renderReplies: MessageRenderer = (message, options, theme) =>
  renderDelivery(message.content, message.details, options, theme);
