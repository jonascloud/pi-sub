export const NEEDS_INPUT = "NEEDS_INPUT:";

/** Classify the saved reply once. A draft can never be a question. */
export function replyKind(text: string): "question" | "ready" {
  return text.startsWith(NEEDS_INPUT) ? "question" : "ready";
}

export type OutcomeKind = ReturnType<typeof replyKind> | "failed";

export function isSettled(status: string): status is OutcomeKind {
  return status === "ready" || status === "question" || status === "failed";
}

type Delivery = { status: string; delivered?: boolean | symbol };

export function isUpdate(task: Delivery): boolean {
  return isSettled(task.status) && task.delivered === false;
}

export function interrupts(task: Delivery): boolean {
  return isUpdate(task) && task.status !== "ready";
}
