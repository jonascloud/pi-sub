import type {
  ExtensionUIContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { Coordinator, Summary, TaskView } from "./coordinator.ts";
import { taskRow } from "./views.ts";

const maxRows = 8;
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
  ["question", "failed", "paused"].indexOf(task.status) + 1 || 4;

/**
 * Outstanding work: unfinished tasks and outcomes the parent has not been
 * handed. Delivered outcomes fold into a count.
 */
export function renderWidget(
  open: readonly TaskView[],
  width: number,
  theme: Pick<Theme, "fg" | "bold">,
  summary: Summary,
  parentAborted = false,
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
  const lines = shown.map((task) => taskRow(task, width, theme));
  if (open.length > shown.length)
    lines.push(
      truncateToWidth(
        theme.fg("muted", `  +${open.length - shown.length} more`),
        width,
      ),
    );
  const running = open.some(
    (task) => task.status === "active" || task.status === "queued",
  );
  lines.push(
    truncateToWidth(
      theme.fg(
        "accent",
        [
          "pi-sub",
          ...(delivered ? [`${delivered} delivered`] : []),
          `↑${tokens(summary.inputTokens)} ↓${tokens(summary.outputTokens)}`,
          ...(parentAborted && running ? ["/sub:stop to pause"] : []),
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
  parentAborted: () => boolean = () => false,
): { refresh(): void; unmount(): void } {
  let unmount = () => {};
  let refresh = () => {};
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
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        unsubscribe();
        clearInterval(clock);
      };
      refresh = () => tui.requestRender();
      unmount = dispose;
      return {
        render: (width) =>
          renderWidget(
            coordinator.outstanding(),
            width,
            ui.theme,
            coordinator.summary(),
            parentAborted(),
          ),
        invalidate() {},
        dispose,
      };
    },
    { placement: "aboveEditor" },
  );
  return {
    refresh: () => refresh(),
    unmount: () => {
      unmount();
      ui.setWidget("pi-sub", undefined);
    },
  };
}
