import {
  getSelectListTheme,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  Input,
  SelectList,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

export interface MenuRow {
  value: string;
  label: string;
  description?: string;
  detail?: string;
}

/** Keep the search and focus when returning from a model's actions. */
export interface MenuPosition {
  query: string;
  selected?: string;
}

export async function modelMenu<T extends MenuRow>(
  ctx: ExtensionCommandContext,
  rows: T[],
  position: MenuPosition,
): Promise<T | undefined> {
  if (!rows.length) {
    ctx.ui.notify("No models available. Check your Pi providers.", "warning");
    return;
  }
  const search = (query: string) =>
    fuzzyFilter(rows, query, (row) => row.value);
  if (ctx.mode !== "tui") {
    const matches = search(position.query);
    if (!matches.length) {
      ctx.ui.notify("No matching models.", "info");
      return;
    }
    const value = await ctx.ui.select(
      "Subagent models",
      matches.map((row) => row.value),
    );
    return matches.find((row) => row.value === value);
  }
  return ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
    const input = new Input({
      prompt: "Search: ",
      placeholder: "model or provider",
    });
    input.setValue(position.query);
    const makeList = () => {
      const matches = search(input.getValue());
      const list = new SelectList(matches, 10, getSelectListTheme(), {
        minPrimaryColumnWidth: 18,
        maxPrimaryColumnWidth: 46,
      });
      list.setSelectedIndex(
        matches.findIndex((row) => row.value === position.selected),
      );
      list.onSelect = (item) => {
        position.query = input.getValue();
        position.selected = item.value;
        done(matches.find((row) => row.value === item.value));
      };
      list.onCancel = () => done(undefined);
      return list;
    };
    let list = makeList();
    return {
      capturesViewportInput: true,
      get focused() {
        return input.focused;
      },
      set focused(value: boolean) {
        input.focused = value;
      },
      invalidate() {
        input.invalidate();
        list.invalidate();
      },
      render(width) {
        const selected = list.getSelectedItem();
        const row = rows.find((item) => item.value === selected?.value);
        const hint = (key: "tui.select.confirm" | "tui.select.cancel") =>
          keys.getKeys(key).join("/");
        return [
          theme.fg("accent", theme.bold("Subagent models")) +
            theme.fg("muted", " · Changes save immediately"),
          ...input.render(width),
          "",
          ...(row
            ? list.render(width)
            : [theme.fg("muted", "No matching models")]),
          "",
          ...(row
            ? [
                ...wrapTextWithAnsi(row.value, Math.max(width, 1)),
                ...(row.detail ? [theme.fg("muted", row.detail)] : []),
              ]
            : []),
          theme.fg(
            "dim",
            `↑↓ select   ${hint("tui.select.confirm")} edit   ${hint("tui.select.cancel")} close`,
          ),
        ].map((line) => truncateToWidth(line, width));
      },
      handleInput(data) {
        if (
          keys.matches(data, "tui.select.up") ||
          keys.matches(data, "tui.select.down") ||
          keys.matches(data, "tui.select.pageUp") ||
          keys.matches(data, "tui.select.pageDown") ||
          keys.matches(data, "tui.select.confirm") ||
          keys.matches(data, "tui.select.cancel")
        ) {
          list.handleInput(data);
        } else {
          const before = input.getValue();
          input.handleInput(data);
          if (before !== input.getValue()) list = makeList();
        }
        tui.requestRender();
      },
    };
  });
}
