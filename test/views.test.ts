import { expect, test } from "vitest";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { renderReplies } from "../src/views.ts";

test("collapsed persisted rows sanitize text before styling", () => {
  const theme = {
    bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
    fg: (_color: string, text: string) => text,
  } as unknown as Parameters<MessageRenderer>[2];
  const component = renderReplies(
    {
      content: "",
      details: {
        tasks: [
          {
            id: "id",
            status: "ready",
            description: "Name\x1b[31m\nnext",
            error: "Bad\x07\nerror",
            preview: "Reply\x1b]8;;url\x07link",
          },
        ],
      },
    } as Parameters<MessageRenderer>[0],
    { expanded: false, outputPad: 0 } as Parameters<MessageRenderer>[1],
    theme,
  );
  expect(component!.render(80)).toEqual([
    "\x1b[1mResponse · Name next\x1b[0m",
    "Bad error",
    "Replylink",
  ]);
});
