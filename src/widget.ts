import type {
  ExtensionUIContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { Coordinator, Summary, TaskView } from "./coordinator.ts";
import { taskLabel } from "./ids.ts";
import { oneLine } from "./reports.ts";
import { taskRow } from "./views.ts";

const maxRows = 8;
const activityCodes: Partial<Record<TaskView["status"], string>> = {
  question: "Question",
  failed: "err",
  ready: "rdy",
  paused: "pse",
  queued: "que",
};
const code = (task: TaskView) =>
  task.operatorPaused
    ? task.status === "paused"
      ? "User pause"
      : "Held"
    : task.status === "active"
      ? task.activity || "thk"
      : (activityCodes[task.status] ?? "");
const time = (ms: number) => {
  const s = Math.floor(Math.max(0, ms) / 1000);
  const minutes = `${Math.floor(s / 60) % 60}:${String(s % 60).padStart(2, "0")}`;
  return s < 3600
    ? minutes
    : `${Math.floor(s / 3600)}:${minutes.padStart(5, "0")}`;
};
// Pi's footer format, without depending on its private component module.
const tokens = (n: number) =>
  n < 1_000
    ? String(n)
    : n < 10_000
      ? `${(n / 1_000).toFixed(1)}k`
      : n < 1_000_000
        ? `${Math.round(n / 1_000)}k`
        : `${(n / 1_000_000).toFixed(1)}M`;
// What needs the user first when rows are scarce.
const urgency = (task: TaskView) =>
  ["question", "failed", "paused"].indexOf(task.status) + 1 ||
  (task.operatorPaused ? 3 : 4);

/**
 * Outstanding work: unfinished tasks and outcomes the parent has not been
 * handed. Delivered outcomes fold into a count unless the operator holds them.
 */
export function renderWidget(
  open: readonly TaskView[],
  width: number,
  theme: Pick<Theme, "fg" | "bold">,
  summary: Summary,
): string[] {
  width = Math.floor(width);
  const { delivered } = summary;
  if (
    width < 1 ||
    (!open.length &&
      !delivered &&
      !summary.inputTokens &&
      !summary.outputTokens)
  )
    return [];
  const shown =
    open.length > maxRows
      ? open
          .map((task, index) => ({ task, index }))
          .sort(
            (a, b) => urgency(a.task) - urgency(b.task) || a.index - b.index,
          )
          .slice(0, maxRows - 1)
          .sort((a, b) => a.index - b.index)
          .map((item) => item.task)
      : open;
  const lines = shown.map((task) => {
    const detail = oneLine(task.error ?? task.response, width);
    const state =
      task.status === "question"
        ? "accent"
        : task.status === "failed"
          ? "error"
          : "muted";
    const head = `  ${code(task).padEnd(3)} ${time(task.elapsedMs).padStart(5)} `;
    const title = oneLine(
      [taskLabel(task.id), task.description].filter(Boolean).join(" · "),
      60,
    );
    return taskRow(
      theme.fg(state, head) +
        theme.bold(title) +
        (detail ? theme.fg("muted", ` · ${detail}`) : ""),
      task.execution,
      width,
      theme,
      !!detail && (task.status === "question" || task.status === "failed"),
    );
  });
  if (open.length > shown.length)
    lines.push(
      truncateToWidth(
        theme.fg("muted", `  +${open.length - shown.length} more`),
        width,
      ),
    );
  lines.push(
    truncateToWidth(
      theme.fg(
        "accent",
        [
          "pi-sub",
          ...(delivered ? [`${delivered} delivered`] : []),
          `↑${tokens(summary.inputTokens)} ↓${tokens(summary.outputTokens)}`,
        ].join(" · "),
      ),
      width,
    ),
  );
  return lines;
}

export function mountWidget(
  ui: ExtensionUIContext,
  coordinator: Pick<
    Coordinator,
    "outstanding" | "running" | "summary" | "subscribe"
  >,
): () => void {
  let unmount = () => {};
  ui.setWidget(
    "pi-sub",
    (tui) => {
      // Elapsed time moves only while something runs.
      let clock: ReturnType<typeof setInterval> | undefined;
      const update = () => {
        if (coordinator.running)
          clock ??= setInterval(() => tui.requestRender(), 1000);
        else {
          clearInterval(clock);
          clock = undefined;
        }
        tui.requestRender();
      };
      const unsubscribe = coordinator.subscribe(update);
      update();
      unmount = () => {
        unsubscribe();
        clearInterval(clock);
      };
      return {
        render: (width) =>
          renderWidget(
            coordinator.outstanding(),
            width,
            ui.theme,
            coordinator.summary(),
          ),
        invalidate() {},
        dispose: unmount,
      };
    },
    { placement: "aboveEditor" },
  );
  return () => {
    unmount();
    ui.setWidget("pi-sub", undefined);
  };
}
