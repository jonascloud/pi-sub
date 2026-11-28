import type {
  MessageRenderer,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import {
  countStatuses,
  oneLine,
  reportLink,
  sanitize,
  type TaskDetails,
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
  message?: string;
  action?: string;
  wait?: boolean;
  finish?: boolean;
};
type Line = { text: string; style?: "title" | "error" | "muted" };
type Theme = Parameters<MessageRenderer>[2];

const labels: Record<string, string> = {
  queued: "Queued",
  active: "Active",
  paused: "Paused",
  ready: "Ready",
  failed: "Failed",
  accepted: "Accepted",
  stopped: "Stopped",
};

type TaskGroup = {
  tasks: TaskDetails[];
  count?: number;
  statusCounts?: ReturnType<typeof countStatuses>;
  report?: ReportRef;
};

function taskGroup(details: unknown): TaskGroup {
  const group = details as Partial<TaskGroup> | undefined;
  return {
    ...group,
    tasks: Array.isArray(group?.tasks)
      ? group.tasks.filter(
          (task) =>
            !!task &&
            typeof task.id === "string" &&
            typeof task.description === "string",
        )
      : [],
  };
}

/** Collapsed rows are single truncated lines; expanded text wraps. */
function rows(lines: () => Line[], theme: Theme, pad: number): Component {
  return {
    render(width) {
      const padding = " ".repeat(
        Math.max(0, Math.min(pad, Math.floor((width - 1) / 2))),
      );
      const room = Math.floor(width) - padding.length * 2;
      if (room < 1) return [];
      return lines().map(({ text, style }) => {
        const line = truncateToWidth(oneLine(text, 4096), room);
        return (
          padding +
          (style === "title"
            ? theme.bold(line)
            : style
              ? theme.fg(style, line)
              : line) +
          padding
        );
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

function mayHaveReply(status: TaskDetails["status"]): boolean {
  return status === "ready" || status === "failed" || status === "accepted";
}

function taskSummary(task: TaskDetails): Line[] {
  return [
    {
      text: `${labels[task.status] ?? "Task"} · ${task.description || task.id.slice(0, 8)}`,
      style: "title",
    },
    ...(typeof task.error === "string" && task.error
      ? [{ text: task.error, style: "error" as const }]
      : []),
    // A stopped or interrupted execution may contain text without a reply.
    ...(mayHaveReply(task.status) &&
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

function renderTaskGroup(
  { tasks, count, statusCounts, report }: TaskGroup,
  expanded: boolean,
  theme: Theme,
  pad: number,
): Component {
  const shown = tasks.length;
  const total = count ?? shown;
  const counts: Record<string, number | undefined> =
    statusCounts ?? countStatuses(tasks);
  const overview = Object.entries(labels).flatMap(([status, label]) =>
    counts[status] ? [`${counts[status]} ${label.toLowerCase()}`] : [],
  );
  // Older envelopes only have counts for the visible rows.
  const size = !statusCounts && shown < total ? `${shown} of ${total}` : total;
  const lines: Line[] = [
    ...(total > 1
      ? [
          {
            text: [`${size} tasks`, ...overview].join(" · "),
            style: "title" as const,
          },
        ]
      : []),
    ...tasks.flatMap(taskSummary),
    ...(statusCounts && shown < total
      ? [
          {
            text: `Showing ${shown} of ${total} tasks`,
            style: "muted" as const,
          },
        ]
      : []),
    ...(report ? [{ text: reportLink(report), style: "muted" as const }] : []),
  ];
  return expanded
    ? wrapped(lines.map((line) => line.text).join("\n"), pad)
    : rows(() => lines, theme, pad);
}

function details(task: TaskDetails): string {
  return [
    `Task: ${task.description}`,
    `ID: ${task.id}`,
    task.execution,
    `Session: ${task.sessionFile}`,
    ...(task.report ? [reportLink(task.report)] : []),
    `${task.elapsedMs} ms · ${task.turns} turns · ${task.toolUses} tools · ${task.tokens} tokens`,
  ].join("\n");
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
            ? args.finish
              ? "Wait and accept"
              : "Wait for"
            : args.finish
              ? "Accept"
              : "Read",
        sub_control:
          { pause: "Pause", continue: "Continue", stop: "Stop" }[
            args.action ?? ""
          ] ?? "Control",
      }[tool];
      const ids = Array.isArray(args.ids) ? args.ids : [];
      const selection =
        ids.length > 1 ? `${ids.length} tasks` : ids[0]?.slice(0, 8);
      const name = {
        sub_task: args.description || args.prompt,
        sub_message: args.id?.slice(0, 8),
        sub_result: args.report || selection,
        sub_control: selection || (args.all === true ? "all tasks" : undefined),
      }[tool];
      const head = `${action} · ${oneLine(name || "…", 80)}`;
      const body = {
        sub_task: args.prompt,
        sub_message: args.message,
        sub_result: args.report
          ? `Byte offset: ${args.offset ?? 0}`
          : ids.join("\n"),
        sub_control: ids.join("\n"),
      }[tool];
      return context.expanded && body
        ? wrapped(`${head}\n\n${body}`, context.outputPad)
        : rows(
            () => [{ text: head, style: "title" }],
            theme,
            context.outputPad,
          );
    },
    renderResult(result, { expanded }, theme, context) {
      const text = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      const group = taskGroup(result.details);
      const { tasks, report } = group;
      if (!context.isError && tasks.length && (!expanded || report))
        return renderTaskGroup(group, expanded, theme, context.outputPad);
      if (context.isError || !tasks.length)
        return expanded
          ? wrapped(text, context.outputPad)
          : rows(
              () => [
                context.isError
                  ? { text: oneLine(text), style: "error" }
                  : report
                    ? { text: reportLink(report), style: "title" }
                    : { text: "No tasks", style: "muted" },
              ],
              theme,
              context.outputPad,
            );
      // The reply itself is stored once, in the content the model read.
      let reports: { id?: string; response?: string; error?: string }[] = [];
      try {
        reports = [JSON.parse(text)].flat();
      } catch {
        /* Details alone still describe the tasks. */
      }
      return wrapped(
        tasks
          .map((task) => {
            const report = reports.find((item) => item?.id === task.id);
            return [
              `${labels[task.status] ?? "Task"} · ${details(task)}`,
              ...(report?.error ? [`Error:\n${report.error}`] : []),
              ...(mayHaveReply(task.status) && report?.response
                ? [
                    `${report.error ? "Last response" : "Response"}:\n${report.response}`,
                  ]
                : []),
            ].join("\n\n");
          })
          .join("\n\n"),
        context.outputPad,
      );
    },
  };
}

/** Replies and failures that reached the parent on their own. */
export const renderReplies: MessageRenderer = (message, options, theme) => {
  const group = taskGroup(message.details);
  const { tasks, report } = group;
  if (tasks.length && (!options.expanded || report))
    return renderTaskGroup(group, options.expanded, theme, options.outputPad);
  const content =
    typeof message.content === "string"
      ? message.content
      : message.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
  return wrapped(
    [content, ...tasks.map(details)].join("\n\n"),
    options.outputPad,
  );
};
