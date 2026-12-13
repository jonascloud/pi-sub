import type { TaskView } from "../../src/coordinator.ts";

export const first = "t123456789012001";
export const second = "t123456789012002";
export const task = (fields: Partial<TaskView> = {}): TaskView => ({
  id: first,
  description: "Research",
  execution: { provider: "p", model: "m", thinking: "off" },
  sessionFile: "session.jsonl",
  status: "ready",
  response: "A real reply",
  activity: "",
  turns: 2,
  toolUses: 3,
  tokens: 4,
  elapsedMs: 42,
  unsent: 0,
  delivered: false,
  ...fields,
});
