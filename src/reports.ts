import { Type } from "typebox";
import { Check } from "typebox/value";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { interrupts, isSettled, isUpdate } from "./outcome.ts";
import type { TaskView } from "./coordinator.ts";
import { modelLabel } from "./settings.ts";
import { ReportStore, type ReportRef } from "./report-store.ts";

/** Raw UTF-8 result and preview limits; only the envelope counts JSON escapes. */
export const INLINE_BYTES = 2 * 1024;
export const PREVIEW_BYTES = 512;
export const ENVELOPE_BYTES = 8 * 1024;
const MAX_DIAGNOSTICS = 8;
const HEAD_BYTES = 128;
const ERROR_BYTES = 240;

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
  // The working result depends on the answer, not the serialized report.
  const response = excerpt(task.response, INLINE_BYTES);
  return {
    response,
    truncated: response !== task.response ? (true as const) : undefined,
    error:
      task.error === undefined ? undefined : excerpt(task.error, ERROR_BYTES),
    report,
  };
}

/** A longer result is available by inspection; full evidence lives in the report. */
function update(
  task: TaskView,
  response = task.truncated
    ? excerpt(task.response, PREVIEW_BYTES)
    : task.response,
  error = task.error,
) {
  const { id, unsent, report } = task;
  return {
    id,
    response: response || (error === undefined ? "" : undefined),
    error,
    unsent: unsent || undefined,
    report:
      report &&
      (task.truncated || error !== undefined || response !== task.response)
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
    execution: modelLabel(task.execution),
    sessionFile: task.sessionFile,
    status: task.status,
    operatorPaused: task.operatorPaused || undefined,
    turns: task.turns,
    toolUses: task.toolUses,
    tokens: task.tokens,
    elapsedMs: task.elapsedMs,
    preview: oneLine(task.response),
    error:
      task.error === undefined ? undefined : oneLine(task.error, ERROR_BYTES),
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
  const report = store.put(text, { references, pending: true });
  store.releaseAfterDecision(report.id);
  return { content: JSON.stringify({ summary, report }), report };
}

/** Stable priority for previews only. Never reorder the underlying handoff. */
function previewRows(tasks: readonly TaskView[], inspect: boolean) {
  const questions: TaskView[] = [],
    failures: TaskView[] = [],
    answers: TaskView[] = [],
    previous: TaskView[] = [],
    other: TaskView[] = [];
  for (const task of tasks) {
    if (interrupts(task))
      (task.status === "question" ? questions : failures).push(task);
    else if (isUpdate(task)) answers.push(task);
    else if (inspect && task.delivered && isSettled(task.status))
      previous.push(task);
    else if (other.length < MAX_DIAGNOSTICS) other.push(task);
  }
  const attention = questions.concat(failures);
  const shown = [attention, answers, previous, other]
    .flatMap((group) => group.slice(0, MAX_DIAGNOSTICS))
    .slice(0, MAX_DIAGNOSTICS);
  return { shown, attention, answers, previous };
}

function preview(task: TaskView, depth: number) {
  const row =
    task.error === undefined
      ? update(task, excerpt(task.response, depth))
      : update(task, "", excerpt(task.error, depth));
  return task.delivered
    ? { ...row, status: task.status, delivered: true }
    : row;
}

const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const MIN_ROW_BYTES = wireBytes({ id: "", error: "" });

function batchPreview(
  summary: string,
  report: ReportRef,
  { attention, answers, previous }: ReturnType<typeof previewRows>,
  held: readonly string[],
) {
  type Row = ReturnType<typeof preview>;
  const payload = {
    summary,
    report,
    attentionCount: attention.length || undefined,
    attention: attention.length ? ([] as Row[]) : undefined,
    answerCount: answers.length || undefined,
    answers: answers.length ? ([] as Row[]) : undefined,
    previousCount: previous.length || undefined,
    previous: previous.length ? ([] as Row[]) : undefined,
    operatorPaused: undefined as readonly string[] | undefined,
  };
  let left = ENVELOPE_BYTES - wireBytes(payload);
  const expand: { rows: Row[]; index: number; row: Row; cost: number }[] = [];
  function cover(tasks: TaskView[], rows?: Row[]) {
    if (!rows) return;
    for (const task of tasks) {
      if (left < MIN_ROW_BYTES) break;
      const head = preview(task, HEAD_BYTES);
      let detail = preview(task, PREVIEW_BYTES);
      // A complete reply can be cheaper than a prefix with a report link.
      if (detail.report && !task.truncated && task.error === undefined) {
        const complete = preview(task, INLINE_BYTES);
        if (wireBytes(complete) <= wireBytes(detail)) detail = complete;
      }
      const headBytes = wireBytes(head);
      const detailBytes = wireBytes(detail);
      const cost = Math.min(headBytes, detailBytes) + (rows.length ? 1 : 0);
      if (cost > left) continue;
      left -= cost;
      if (detailBytes > headBytes) {
        expand.push({
          rows,
          index: rows.length,
          row: detail,
          cost: detailBytes - headBytes,
        });
        rows.push(head);
      } else rows.push(detail);
    }
  }

  cover(attention, payload.attention);
  if (held.length) {
    const cost = wireBytes({ operatorPaused: held }) - 1;
    if (cost <= left) {
      payload.operatorPaused = held;
      left -= cost;
    }
  }
  cover(answers, payload.answers);
  cover(previous, payload.previous);
  for (const { rows, index, row, cost } of expand) {
    if (cost > left) continue;
    rows[index] = row;
    left -= cost;
  }
  return JSON.stringify(payload);
}

function taskHandoff(
  text: string,
  tasks: readonly TaskView[],
  store: ReportStore,
  label: string,
  held = heldIds(tasks),
  inspect = false,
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
  const previews = previewRows(tasks, inspect);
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
    mode === "inspect",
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
    previousCount: Type.Optional(Type.Number()),
    previous: Type.Optional(rows),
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
          value.previousCount &&
            `Previously delivered results: ${value.previousCount}`,
          ...(value.previous ?? []).map(replyText),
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
