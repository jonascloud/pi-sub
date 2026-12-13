import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { interrupts, isUpdate } from "./outcome.ts";
import type { TaskView } from "./coordinator.ts";
import { ReportStore, type ReportRef } from "./report-store.ts";

/** Storage and context have separate budgets. Limits include the serialized envelope. */
export const INLINE_BYTES = 2 * 1024;
export const PREVIEW_BYTES = 512;
export const ENVELOPE_BYTES = 8 * 1024;
const MAX_PREVIEWS = 8;

/** A UTF-8 prefix including its omission marker, without splitting a character. */
export function excerpt(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const buffer = Buffer.from(text.slice(0, maxBytes));
  let end = maxBytes - Buffer.byteLength("…");
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8") + "…";
}

/** Terminal commands and control characters never reach the screen. */
export const sanitize = (text: string) =>
  stripTerminalSequences(text)
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
/** A bounded single line; rows cut it to their actual width. */
export function oneLine(text: string, length = 160): string {
  const line = sanitize(text.slice(0, 4096)).replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}

type Snapshot = Pick<
  TaskView,
  "id" | "description" | "status" | "response" | "error" | "unsent"
>;

function snapshot(task: Snapshot) {
  return {
    id: task.id,
    description: oneLine(task.description),
    status: task.status,
    response: task.response,
    error: task.error,
    unsent: task.unsent || undefined,
  };
}

export function captureReport(task: Snapshot, store: ReportStore) {
  const report = store.put(JSON.stringify(snapshot(task), null, 2), {
    pending: true,
  });
  const { response, error } = task;
  if (report.bytes <= INLINE_BYTES) return { response, error, report };
  return {
    response: excerpt(response, PREVIEW_BYTES),
    error: error === undefined ? undefined : excerpt(error, 240),
    report,
  };
}

/** A small complete reply needs no lookup. Failures can carry separate evidence. */
function update(task: TaskView) {
  const { id, response, error, unsent, report } = task;
  return {
    id,
    response: response || (error === undefined ? "" : undefined),
    error,
    unsent: unsent || undefined,
    report:
      report && (report.bytes > INLINE_BYTES || error !== undefined)
        ? { id: report.id, bytes: report.bytes }
        : undefined,
  };
}

function commandResult(task: TaskView) {
  const { id, status } = task;
  if (isUpdate(task)) return { ...update(task), status };
  if (status === "paused")
    return {
      id,
      status,
      unsent: task.unsent || undefined,
      error: task.error,
      report: task.report,
    };
  return { id, status };
}

function taskReport(task: TaskView) {
  const { id, status, report } = task;
  if (status === "accepted") return { id, status };
  if (status === "stopped") return { id, status, report, error: task.error };
  return { ...snapshot(task), report, delivered: task.delivered || undefined };
}

/** Transcript diagnostics contain only previews, never another full report. */
function taskDetails(task: TaskView) {
  return {
    id: task.id,
    description: oneLine(task.description),
    execution: `${task.execution.provider}/${task.execution.model}:${task.execution.thinking}`,
    sessionFile: task.sessionFile,
    status: task.status,
    turns: task.turns,
    toolUses: task.toolUses,
    tokens: task.tokens,
    elapsedMs: task.elapsedMs,
    preview: oneLine(task.response),
    error: task.error === undefined ? undefined : oneLine(task.error, 240),
    unsent: task.unsent,
    report: task.report,
  };
}
export type TaskDetails = ReturnType<typeof taskDetails>;

export function countStatuses(tasks: readonly Pick<TaskView, "status">[]) {
  const counts: Partial<Record<TaskView["status"], number>> = {};
  for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

/** Bound the whole handoff. Keep any report this envelope refers to readable on delivery. */
function envelope(
  text: string,
  store: ReportStore,
  summary: string,
  tasks: readonly TaskView[] = [],
) {
  if (Buffer.byteLength(text) <= ENVELOPE_BYTES)
    return { content: text, report: undefined, shown: tasks };
  const references = new Set(
    tasks.flatMap((task) => (task.report ? [task.report.id] : [])),
  );
  const report = store.put(text, { references });
  return batchPreview(summary, report, tasks);
}

/** Prioritize decisions in the preview without reordering the cached batch. */
function batchPreview(
  summary: string,
  report: ReportRef,
  tasks: readonly TaskView[],
) {
  const rows = {
    question: [] as TaskView[],
    failure: [] as TaskView[],
    other: [] as TaskView[],
  };
  let attentionCount = 0;
  for (const task of tasks) {
    const urgent = interrupts(task);
    if (urgent) attentionCount++;
    const bucket = !urgent
      ? rows.other
      : task.status === "question"
        ? rows.question
        : rows.failure;
    if (bucket.length < MAX_PREVIEWS) bucket.push(task);
  }
  const shown = [...rows.question, ...rows.failure, ...rows.other].slice(
    0,
    MAX_PREVIEWS,
  );
  const urgent = shown
    .slice(0, attentionCount)
    .map(({ id, response, error }) =>
      error === undefined
        ? { id, response: excerpt(response, PREVIEW_BYTES) }
        : { id, error: excerpt(error, 240) },
    );
  // Escapes count against the serialized budget, not the raw preview size.
  while (urgent.length) {
    const content = JSON.stringify({
      summary,
      report,
      attentionCount,
      attention: urgent,
    });
    if (Buffer.byteLength(content) <= ENVELOPE_BYTES)
      return { content, report, shown };
    urgent.pop();
  }
  return { content: JSON.stringify({ summary, report }), report, shown };
}

function taskHandoff(
  text: string,
  tasks: readonly TaskView[],
  store: ReportStore,
  label: string,
) {
  const failures = tasks.filter((task) => task.error !== undefined).length;
  const { content, report, shown } = envelope(
    text,
    store,
    `${tasks.length} ${label}; ${failures} with errors.`,
    tasks,
  );
  return {
    content,
    details: {
      tasks: shown.map(taskDetails),
      ...(report
        ? { report, count: tasks.length, statusCounts: countStatuses(tasks) }
        : {}),
    },
  };
}

/** A join always shows the whole selection, but delivers only unseen outcomes.
 * Freeze this projection before paging or acknowledging any of its entries. */
export function prepareToolResult(
  value: TaskView | TaskView[],
  store: ReportStore,
  mode: "inspect" | "wait" = "inspect",
) {
  const tasks = Array.isArray(value) ? value : [value];
  const shown = tasks.map((t) =>
    t.status === "accepted" || (mode === "wait" && !isUpdate(t))
      ? { ...t, response: "", error: undefined, report: undefined }
      : t,
  );
  const payload =
    mode === "wait"
      ? {
          states: shown.map((t) => t.status),
          updates: shown.filter(isUpdate).map(update),
        }
      : Array.isArray(value)
        ? shown.map(taskReport)
        : commandResult(value);
  const { content, details } = taskHandoff(
    JSON.stringify(payload),
    shown,
    store,
    "subagent task results",
  );
  return {
    result: { content: [{ type: "text" as const, text: content }], details },
    handoff: shown,
  };
}

export function reportLink(report: ReportRef): string {
  return `Report: ${report.id} (${report.bytes} bytes)${report.file ? ` · ${report.file}` : ""}`;
}

function replyText(task: TaskView) {
  const { id, response, error, report, unsent } = update(task);
  const header = `Subagent ${id} (${oneLine(task.description)})`;
  const body =
    error === undefined
      ? `${header}\n${response}`
      : `${header} failed\n${error}${response ? `\n\nLast response:\n${response}` : ""}`;
  return [
    body,
    unsent ? `Unsent instructions: ${unsent}` : "",
    report ? reportLink(report) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function replyBatch(tasks: readonly TaskView[], store: ReportStore) {
  return {
    customType: "pi-sub:response",
    display: true,
    ...taskHandoff(
      tasks.map(replyText).join("\n\n"),
      tasks,
      store,
      "subagent replies",
    ),
  };
}

export function stoppedNotice(tasks: readonly TaskView[], store: ReportStore) {
  const labels = tasks.map(
    (task) =>
      `${task.id} (${oneLine(task.description)})${task.report ? ` · report: ${task.report.id}` : ""}`,
  );
  const { content, report } = envelope(
    `The user stopped: ${labels.join("; ")}`,
    store,
    `The user stopped ${tasks.length} tasks.`,
    tasks,
  );
  return {
    customType: "pi-sub:stopped",
    display: true,
    content,
    details: report ? { report } : {},
  };
}

export function errorResult(message: string, store: ReportStore) {
  try {
    const { content, report } = envelope(message, store, oneLine(message, 240));
    return {
      content: [{ type: "text" as const, text: content }],
      details: report ? { report } : {},
      isError: true,
    };
  } catch {
    // A failed spill cannot prevent the tool from reporting its failure.
    return {
      content: [
        {
          type: "text" as const,
          text: `${excerpt(message, PREVIEW_BYTES)}\nFull error report could not be retained.`,
        },
      ],
      details: {},
      isError: true,
    };
  }
}

/** Raw text avoids JSON escaping multiplying a page's context cost. */
export function readReport(
  store: ReportStore,
  id: string,
  offset?: number,
  limit?: number,
) {
  const { text, ...page } = store.read(id, offset, limit);
  const next =
    page.next === undefined
      ? "End of report."
      : `Next: sub_result({ report: "${id}", offset: ${page.next} })`;
  return {
    content: [
      {
        type: "text" as const,
        text: `Report ${id} · byte ${page.offset} of ${page.bytes}\n${next}\n\n${text}`,
      },
    ],
    details: { report: page },
  };
}
