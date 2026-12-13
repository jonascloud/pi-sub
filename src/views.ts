import type {
  MessageRenderer,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { taskLabel } from "./ids.ts";
import { modelLabel, type ModelChoice } from "./models.ts";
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

type Tool = "sub_task" | "sub_message" | "sub_result" | "sub_control";
type Args = {
  id?: string;
  ids?: string[];
  all?: boolean;
  report?: string;
  offset?: number;
  description?: string;
  prompt?: string;
  model?: string;
  message?: string;
  action?: string;
  wait?: boolean;
  finish?: boolean;
};
// Saved transcripts can also contain a preformatted provider/model:thinking label.
type Assignment = ModelChoice | string;
type TaskDetails = Omit<CurrentDetails, "execution"> & {
  execution?: Assignment;
};
type Line = {
  text: string;
  task?: TaskDetails;
  style?: "title" | "accent" | "error" | "muted";
};
type Theme = Parameters<MessageRenderer>[2];

const labels: Record<string, string> = {
  queued: "Queued",
  active: "Active",
  paused: "Paused",
  question: "Question",
  ready: "Ready",
  failed: "Failed",
  accepted: "Accepted",
  stopped: "Stopped",
};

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
            typeof task.id === "string" &&
            typeof task.description === "string",
        )
      : undefined,
  };
}

const time = (ms: number) => {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s >= 100 * 3600) return `${Math.floor(s / 3600)}h`;
  const minutes = `${Math.floor(s / 60) % 60}:${String(s % 60).padStart(2, "0")}`;
  return s < 3600
    ? minutes
    : `${Math.floor(s / 3600)}:${minutes.padStart(5, "0")}`;
};

type RowTask = Pick<TaskDetails, "execution" | "elapsedMs" | "status">;

/** Keep the task column still as the activity and clock change. */
export function taskRow(
  task: RowTask,
  activity: string,
  title: string,
  width: number,
  theme: Pick<Theme, "fg">,
): string {
  const { execution } = task;
  const model =
    typeof execution === "string"
      ? execution.replace(/^[^/]+\//, "").replace(/:[^:]+$/, "")
      : execution?.model;
  const color =
    task.status === "question"
      ? "accent"
      : task.status === "failed"
        ? "error"
        : "muted";
  const name =
    width >= 50
      ? truncateToWidth(oneLine(model || "—"), 16, "…", true) + " "
      : "";
  const clock = width >= 34 ? time(task.elapsedMs).padEnd(8) + " " : "";
  const state = truncateToWidth(activity, 10, "…", true) + " ";
  return truncateToWidth(
    theme.fg("muted", name) +
      theme.fg(color, state) +
      theme.fg("muted", clock) +
      title,
    Math.min(96, width),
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
      return lines.map(({ text, style, task }) => {
        const line = oneLine(text, 4096);
        const title =
          style === "title"
            ? theme.bold(line)
            : style
              ? theme.fg(style, line)
              : line;
        const row = task
          ? taskRow(task, labels[task.status] ?? "Task", title, room, theme)
          : truncateToWidth(title, room);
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

function taskName(task: TaskDetails) {
  return [
    taskLabel(task.id),
    task.operatorPaused ? "Held by operator" : undefined,
    task.description,
  ]
    .filter(Boolean)
    .join(" · ");
}

function taskSummary(task: TaskDetails): Line[] {
  return [
    { text: taskName(task), task, style: "title" },
    ...(typeof task.error === "string" && task.error
      ? [{ text: task.error, style: "error" as const }]
      : []),
    // A stopped or interrupted execution may contain text without a reply.
    ...(isSettled(task.status) &&
    typeof task.preview === "string" &&
    task.preview
      ? [
          {
            text: task.error ? `Last response: ${task.preview}` : task.preview,
            style: "muted" as const,
          },
        ]
      : []),
    ...(task.unsent && task.status !== "queued" && task.status !== "active"
      ? [{ text: "Unsent instructions are kept.", style: "muted" as const }]
      : []),
  ];
}

function groupLines(
  { tasks = [], count, statusCounts, report }: TaskGroup,
  expanded: boolean,
): Line[] {
  const shown = tasks.length;
  const total = count ?? shown;
  const counts: Record<string, number | undefined> =
    statusCounts ?? countStatuses(tasks);
  const overview = Object.entries(labels).flatMap(([status, label]) =>
    counts[status] ? [`${counts[status]} ${label.toLowerCase()}`] : [],
  );
  return [
    ...(total > 1
      ? [
          {
            text: [`${total} tasks`, ...overview].join(" · "),
            style: "title" as const,
          },
        ]
      : []),
    ...tasks.flatMap(expanded ? taskMetadata : taskSummary),
    ...(shown < total
      ? [
          {
            text: `Showing ${shown} of ${total} tasks`,
            style: "muted" as const,
          },
        ]
      : []),
    ...(report && !expanded
      ? [{ text: reportLink(report), style: "muted" as const }]
      : []),
  ];
}

function taskMetadata(task: TaskDetails): Line[] {
  const { execution } = task;
  const label =
    typeof execution === "string"
      ? execution
      : execution && modelLabel(execution);
  return [
    { text: `${labels[task.status] ?? "Task"} · ${taskName(task)}` },
    { text: `ID: ${task.id}` },
    ...(label ? [{ text: label }] : []),
    { text: `Session: ${task.sessionFile}` },
    {
      text: `${task.elapsedMs} ms · ${task.turns} turns · ${task.toolUses} tools · ${task.tokens} tokens`,
    },
    ...(task.unsent ? [{ text: `Unsent instructions: ${task.unsent}` }] : []),
    ...(task.report ? [{ text: reportLink(task.report) }] : []),
  ];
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
    const metadata = lines.map((line) => line.text).join("\n");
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

/** Requests name the action; results name the confirmed state. */
export function taskToolRenderers(tool: Tool): ToolRenderers {
  return {
    renderCall(input, theme, context) {
      const args = (input ?? {}) as Args;
      const action = {
        sub_task: "Delegate",
        sub_message: "Message",
        sub_result: args.report
          ? "Read report"
          : args.wait
            ? "Wait for"
            : args.finish
              ? "Accept"
              : "Read",
        sub_control:
          { pause: "Pause", continue: "Continue", stop: "Stop" }[
            args.action ?? ""
          ] ?? "Control",
      }[tool];
      const ids = Array.isArray(args.ids)
        ? args.ids.filter((id) => typeof id === "string")
        : [];
      const selection = ids.map(taskLabel).join(", ");
      const name = {
        sub_task: args.description || args.prompt,
        sub_message:
          typeof args.id === "string" ? taskLabel(args.id) : undefined,
        sub_result: args.report || selection,
        sub_control: selection || (args.all === true ? "all tasks" : undefined),
      }[tool];
      const model =
        (context.expanded || context.isError) &&
        tool === "sub_task" &&
        typeof args.model === "string"
          ? ` · ${oneLine(args.model)}`
          : "";
      const head = `${action} · ${oneLine(name || "…", 80)}${model}`;
      if (!context.expanded)
        return rows([{ text: head, style: "title" }], theme, context.outputPad);
      const targets = ids.map((id) => `${taskLabel(id)} · ${id}`).join("\n");
      const body = {
        sub_task: args.prompt,
        sub_message: args.message,
        sub_result: args.report ? `Byte offset: ${args.offset ?? 0}` : targets,
        sub_control: targets,
      }[tool];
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
