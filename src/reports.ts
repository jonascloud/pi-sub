import { Type } from "typebox";
import { Check } from "typebox/value";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { interrupts, isUpdate } from "./outcome.ts";
import type { TaskView } from "./coordinator.ts";
import { ReportStore, type ReportRef } from "./report-store.ts";

/** Storage and context have separate budgets. Limits include the serialized envelope. */
export const INLINE_BYTES = 2 * 1024;
export const PREVIEW_BYTES = 512;
export const ENVELOPE_BYTES = 8 * 1024;
const MAX_DIAGNOSTICS = 8;
const HEAD_BYTES = 128;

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

/** Link to evidence for failures and any reply shortened at either boundary. */
function update(task: TaskView, response = task.response, error = task.error) {
  const { id, unsent, report } = task;
  return {
    id,
    response: response || (error === undefined ? "" : undefined),
    error,
    unsent: unsent || undefined,
    report:
      report &&
      (report.bytes > INLINE_BYTES ||
        error !== undefined ||
        response !== task.response)
        ? { id: report.id, bytes: report.bytes }
        : undefined,
  };
}

function commandResult(task: TaskView) {
  const { id, status } = task;
  const operatorPaused = task.operatorPaused || undefined;
  if (isUpdate(task)) return { ...update(task), status, operatorPaused };
  if (status === "paused")
    return {
      id,
      status,
      unsent: task.unsent || undefined,
      error: task.error,
      report: task.report,
      operatorPaused,
    };
  return { id, status, operatorPaused };
}

function taskReport(task: TaskView) {
  const { id, status, report } = task;
  const operatorPaused = task.operatorPaused || undefined;
  if (status === "accepted") return { id, status, operatorPaused };
  if (status === "stopped")
    return { id, status, report, error: task.error, operatorPaused };
  return {
    ...snapshot(task),
    report,
    delivered: task.delivered || undefined,
    operatorPaused,
  };
}

/** Transcript diagnostics contain only previews, never another full report. */
function taskDetails(task: TaskView) {
  return {
    id: task.id,
    description: oneLine(task.description),
    execution: `${task.execution.provider}/${task.execution.model}:${task.execution.thinking}`,
    sessionFile: task.sessionFile,
    status: task.status,
    operatorPaused: task.operatorPaused || undefined,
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
    return { content: text, report: undefined };
  const references = new Set(
    tasks.flatMap((task) => (task.report ? [task.report.id] : [])),
  );
  const report = store.put(text, { references });
  return { content: JSON.stringify({ summary, report }), report };
}

/** Stable priority for previews only. Never reorder the underlying handoff. */
function previewRows(tasks: readonly TaskView[]) {
  const questions: TaskView[] = [],
    failures: TaskView[] = [],
    answers: TaskView[] = [],
    other: TaskView[] = [];
  for (const task of tasks) {
    if (interrupts(task))
      (task.status === "question" ? questions : failures).push(task);
    else if (isUpdate(task)) answers.push(task);
    else if (other.length < MAX_DIAGNOSTICS) other.push(task);
  }
  const fresh = questions.concat(failures, answers);
  const shown = fresh.slice(0, MAX_DIAGNOSTICS);
  shown.push(...other.slice(0, MAX_DIAGNOSTICS - shown.length));
  return { shown, fresh, attentionCount: questions.length + failures.length };
}

function preview(task: TaskView, depth: number) {
  return task.error === undefined
    ? update(task, excerpt(task.response, depth))
    : update(task, "", excerpt(task.error, Math.min(240, depth)));
}

const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function batchPreview(
  summary: string,
  report: ReportRef,
  { fresh, attentionCount }: ReturnType<typeof previewRows>,
  held: readonly string[],
) {
  const answerCount = fresh.length - attentionCount;
  const payload = (rows: ReturnType<typeof preview>[]) => ({
    summary,
    report,
    attentionCount: attentionCount || undefined,
    attention: attentionCount ? rows.slice(0, attentionCount) : undefined,
    answerCount: answerCount || undefined,
    answers: answerCount ? rows.slice(attentionCount) : undefined,
  });

  // Give each finding a head before spending the rest on detail. Charge
  // serialized bytes (including JSON escapes), not source characters.
  let left = ENVELOPE_BYTES - wireBytes(payload([]));
  const options = [];
  for (const task of fresh) {
    const head = preview(task, HEAD_BYTES);
    const full = preview(task, PREVIEW_BYTES);
    const headBytes = wireBytes(head);
    const fullBytes = wireBytes(full);
    // A short complete reply can cost less than a prefix plus a report ID.
    const min = Math.min(headBytes, fullBytes);
    if (min + 1 > left) break;
    left -= min + 1; // reserve a separator
    options.push({ head, full, extra: fullBytes - min });
  }

  // Adding a field to the existing object needs a comma instead of two braces.
  const holdBytes = held.length ? wireBytes({ operatorPaused: held }) - 1 : 0;
  const operatorPaused = holdBytes && holdBytes <= left ? held : undefined;
  if (operatorPaused) left -= holdBytes;
  const rows = options.map(({ head, full, extra }) => {
    if (extra > left) return head;
    left -= extra;
    return full;
  });
  return JSON.stringify({ ...payload(rows), operatorPaused });
}

function taskHandoff(
  text: string,
  tasks: readonly TaskView[],
  store: ReportStore,
  label: string,
  held = heldIds(tasks),
) {
  const statusCounts = countStatuses(tasks);
  const states = Object.entries(statusCounts).map(
    ([status, count]) => `${count} ${status}`,
  );
  const summary =
    [
      `${tasks.length} ${label}`,
      states.join(", "),
      held.length ? `${held.length} held by operator` : undefined,
    ]
      .filter(Boolean)
      .join("; ") + ".";
  const { content, report } = envelope(text, store, summary, tasks);
  const previews = previewRows(tasks);
  const { shown } = previews;
  return {
    content: report ? batchPreview(summary, report, previews, held) : content,
    details: {
      tasks: shown.map(taskDetails),
      ...(report ? { report } : {}),
      ...(shown.length < tasks.length
        ? { count: tasks.length, statusCounts }
        : {}),
    },
  };
}

function heldIds(tasks: readonly TaskView[]) {
  return tasks.filter((task) => task.operatorPaused).map((task) => task.id);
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
  const held = heldIds(tasks);
  const payload =
    mode === "wait"
      ? {
          states: shown.map((t) => t.status),
          updates: shown.filter(isUpdate).map((task) => update(task)),
          operatorPaused: held.length ? held : undefined,
        }
      : Array.isArray(value)
        ? shown.map(taskReport)
        : commandResult(value);
  const { content, details } = taskHandoff(
    JSON.stringify(payload),
    shown,
    store,
    "subagent task results",
    held,
  );
  return {
    result: { content: [{ type: "text" as const, text: content }], details },
    handoff: shown,
  };
}

export function reportLink(report: ReportRef): string {
  return `Report: ${report.id} (${report.bytes} bytes)${report.file ? ` · ${report.file}` : ""}`;
}

// Expansion reads persisted handoffs, including ones produced by other versions.
// Only render known shapes; never silently drop fields we don't understand.
const closed = { additionalProperties: false };
const reportRef = Type.Object(
  {
    id: Type.String(),
    bytes: Type.Number(),
    file: Type.Optional(Type.String()),
  },
  closed,
);
const row = Type.Object(
  {
    id: Type.String(),
    status: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    response: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    unsent: Type.Optional(Type.Number()),
    delivered: Type.Optional(Type.Boolean()),
    operatorPaused: Type.Optional(Type.Boolean()),
    report: Type.Optional(reportRef),
  },
  closed,
);
const rows = Type.Array(row);
const holds = Type.Optional(Type.Array(Type.String()));
const wait = Type.Object(
  {
    states: Type.Array(Type.String()),
    updates: rows,
    operatorPaused: holds,
  },
  closed,
);
const overview = Type.Object(
  {
    summary: Type.String(),
    report: reportRef,
    operatorPaused: holds,
    attentionCount: Type.Optional(Type.Number()),
    attention: Type.Optional(rows),
    answerCount: Type.Optional(Type.Number()),
    answers: Type.Optional(rows),
  },
  closed,
);

export function deliveryText(text: string): string {
  if (!text.startsWith("[") && !text.startsWith("{")) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  if (Check(row, value)) return replyText(value);
  if (Check(rows, value)) return value.map(replyText).join("\n\n");
  if (!Check(wait, value) && !Check(overview, value)) return text;

  const held = value.operatorPaused?.length
    ? `Held by operator: ${value.operatorPaused.join(", ")}`
    : undefined;
  const lines =
    "states" in value
      ? [
          `States (in request order): ${value.states.join(", ")}`,
          held,
          value.updates.length ? "Updates:" : "No new updates.",
          ...value.updates.map(replyText),
        ]
      : [
          value.summary,
          held,
          value.attentionCount &&
            `New questions and failures: ${value.attentionCount}`,
          ...(value.attention ?? []).map(replyText),
          value.answerCount && `New answers: ${value.answerCount}`,
          ...(value.answers ?? []).map(replyText),
          reportLink(value.report),
        ];
  return lines.filter(Boolean).join("\n\n");
}

/** Plain text for automatic messages and expanded tool results alike. */
function replyText(task: Type.Static<typeof row>) {
  const { id, response, error, report, unsent, description, status } = task;
  const header = `Subagent ${id}${description ? ` (${oneLine(description)})` : ""}${status ? ` · ${status}` : ""}`;
  const body =
    error === undefined
      ? response
        ? `${header}\n${response}`
        : header
      : `${header}${status ? "" : " failed"}\n${error}${response ? `\n\nLast response:\n${response}` : ""}`;
  return [
    body,
    task.delivered ? "Previously delivered" : "",
    task.operatorPaused ? `Subagent ${id} is held by the operator.` : "",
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
      tasks
        .map((task) =>
          replyText({
            ...update(task),
            description: task.description,
            operatorPaused: task.operatorPaused,
          }),
        )
        .join("\n\n"),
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
