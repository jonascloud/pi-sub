import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_WORKERS,
  isWorkerLimit,
  type ModelChoice,
} from "./settings.ts";
import { addUsage, usageDelta } from "./usage.ts";
import { ReportStore, type ReportRef } from "./report-store.ts";
import { captureReport, excerpt, oneLine, PREVIEW_BYTES } from "./reports.ts";
import {
  createWorker,
  type Worker,
  type WorkerEvent,
  type WorkerOptions,
  type WorkerReport,
} from "./worker.ts";

/** Ready and failed tasks hold a reply or an error and no process; a message continues either. */
export type TaskStatus = "queued" | "active" | "paused" | "ready" | "failed";
export interface TaskView {
  id: string;
  description: string;
  execution: ModelChoice;
  sessionFile: string;
  /** Accepted and stopped describe a task at its removal. */
  status: TaskStatus | "accepted" | "stopped";
  activity: string;
  turns: number;
  toolUses: number;
  tokens: number;
  elapsedMs: number;
  response: string;
  error?: string;
  report?: ReportRef;
  /** Instructions its session has not received yet; the next execution sends them. */
  unsent: number;
  /** Its current reply or failure was handed to the parent. */
  delivered: boolean;
}
export interface Summary {
  inputTokens: number;
  outputTokens: number;
}
type Intent = "pause" | "redirect" | "stop";
type Execution = {
  worker: Worker;
  input: string;
  intent?: Intent;
  done: Promise<void>;
};
type Task = Omit<TaskView, "status" | "elapsedMs" | "unsent" | "execution"> & {
  status: TaskStatus;
  options: WorkerOptions;
  pending: string[];
  run?: Execution;
  stopping?: boolean;
  usage?: Usage;
  inputTokens: number;
  outputTokens: number;
  /** A lost session cannot be continued. */
  session: "new" | "saved" | "lost";
  elapsed: number;
  activeSince?: number;
};
export function isSettled(status: TaskView["status"]): boolean {
  return status === "ready" || status === "failed";
}

function workerLimit(limit: number): number {
  if (!isWorkerLimit(limit))
    throw new RangeError("Worker limit must be a positive safe integer");
  return limit;
}

/** A task owns a native session; each admitted execution owns a fresh process. */
export class Coordinator {
  readonly reports = new ReportStore();
  private tasks = new Map<string, Task>();
  private usage?: Usage;
  private totals: Summary = { inputTokens: 0, outputTokens: 0 };
  private listeners = new Set<() => void>();
  private disposed = false;
  private admitting = false;
  private max: number;
  private factory: typeof createWorker;
  private onSettled?: () => void;

  constructor(
    options: {
      maxWorkers?: number;
      createWorker?: typeof createWorker;
      /** A task became ready or failed on its own. */
      onSettled?: () => void;
    } = {},
  ) {
    this.max = workerLimit(options.maxWorkers ?? DEFAULT_MAX_WORKERS);
    this.factory = options.createWorker ?? createWorker;
    this.onSettled = options.onSettled;
  }
  get maxWorkers(): number {
    return this.max;
  }
  /** Changes admission only; existing executions keep their slots until exit. */
  setMaxWorkers(limit: number): void {
    const previous = this.max;
    this.max = workerLimit(limit);
    if (limit > previous) this.admit();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* observer */
      }
    }
  }
  private task(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown task: ${id}`);
    return task;
  }
  private group(ids: readonly string[]): Task[] {
    if (!ids.length) throw new Error("Task IDs must not be empty");
    if (new Set(ids).size !== ids.length)
      throw new Error("Task IDs must be unique");
    return ids.map((id) => this.task(id));
  }
  private view(t: Task, status: TaskView["status"] = t.status): TaskView {
    return {
      id: t.id,
      description: t.description,
      execution: {
        provider: t.options.provider,
        model: t.options.model,
        thinking: t.options.thinking,
      },
      sessionFile: t.sessionFile,
      status,
      activity: t.activity,
      turns: t.turns,
      toolUses: t.toolUses,
      tokens: t.tokens,
      elapsedMs:
        t.elapsed +
        (t.activeSince === undefined ? 0 : Date.now() - t.activeSince),
      // A worker winding down cannot answer the input waiting behind it.
      response: t.run && t.pending.length ? "" : t.response,
      ...(t.error === undefined ? {} : { error: t.error }),
      ...(t.report === undefined ? {} : { report: { ...t.report } }),
      unsent: t.pending.length,
      delivered: t.delivered,
    };
  }
  private status(t: Task, status: TaskStatus) {
    if (status !== "active" && t.activeSince !== undefined) {
      t.elapsed += Date.now() - t.activeSince;
      t.activeSince = undefined;
    }
    if (status === "active") t.activeSince ??= Date.now();
    if (status === "queued") {
      // A new execution supersedes the current outcome, but not its cached report.
      if (t.report) this.reports.release(t.report.id);
      t.response = "";
      t.error = undefined;
      t.report = undefined;
      t.delivered = false;
    }
    t.status = status;
    this.emit();
  }
  /** Tasks in creation order. */
  list(): TaskView[] {
    return [...this.tasks.values()].map((t) => this.view(t));
  }
  get(id: string): TaskView {
    return this.view(this.task(id));
  }
  getMany(ids: readonly string[]): TaskView[] {
    return this.group(ids).map((t) => this.view(t));
  }
  summary(): Summary {
    const summary = { ...this.totals };
    for (const t of this.tasks.values()) {
      summary.inputTokens += t.inputTokens;
      summary.outputTokens += t.outputTokens;
    }
    return summary;
  }
  start(request: {
    prompt: string;
    description: string;
    worker: WorkerOptions;
  }): string {
    if (this.disposed) throw new Error("Coordinator disposed");
    if (!request.prompt.trim())
      throw new Error("Task prompt must not be empty");
    const id = randomUUID();
    this.tasks.set(id, {
      id,
      description: oneLine(request.description),
      sessionFile: resolve(
        request.worker.cwd,
        request.worker.sessionDir,
        `${id}.jsonl`,
      ),
      status: "queued",
      activity: "",
      turns: 0,
      toolUses: 0,
      tokens: 0,
      response: "",
      delivered: false,
      options: request.worker,
      pending: [request.prompt],
      inputTokens: 0,
      outputTokens: 0,
      session: "new",
      elapsed: 0,
    });
    this.emit();
    this.admit();
    return id;
  }
  private admit() {
    if (this.disposed || this.admitting) return;
    this.admitting = true;
    try {
      while (!this.disposed) {
        const tasks = [...this.tasks.values()];
        if (tasks.filter((t) => t.run).length >= this.max) return;
        const t = tasks.find(
          (task) => task.status === "queued" && !task.stopping,
        );
        if (!t) return;
        const worker = this.factory(
          t.options,
          t.sessionFile,
          t.session === "saved",
        );
        const unsubscribe = worker.onEvent((event) =>
          this.event(t, run, event),
        );
        const input = t.pending.join("\n\n");
        const run: Execution = {
          worker,
          input,
          done: worker.run(input).then((report) => {
            unsubscribe();
            this.ended(t, run, report);
          }),
        };
        t.pending = [];
        t.run = run;
        t.activity = "";
        this.status(t, "active");
      }
    } finally {
      this.admitting = false;
    }
  }
  private event(t: Task, run: Execution, event: WorkerEvent) {
    if (this.disposed || t.run !== run) return;
    if (event.type === "turn_end") t.turns++;
    else if (event.type === "tool_execution_end") t.toolUses++;
    else if (event.type === "tool_execution_start") {
      const names: Record<string, string> = {
        read: "rd",
        bash: "cmd",
        edit: "edt",
        write: "wrt",
        find: "fnd",
        ls: "lst",
        grep: "fnd",
      };
      t.activity = names[event.toolName] ?? "wrk";
    } else if (event.type === "message_update") {
      t.activity = event.assistantMessageEvent.type.startsWith("thinking")
        ? "thk"
        : "txt";
    } else if (
      event.type === "message_end" &&
      event.message.role === "assistant"
    ) {
      const text = event.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (text) t.response = excerpt(text, PREVIEW_BYTES);
      t.tokens += event.message.usage?.totalTokens ?? 0;
      t.inputTokens += event.message.usage?.input ?? 0;
      t.outputTokens += event.message.usage?.output ?? 0;
    }
    this.emit();
  }
  private ended(t: Task, run: Execution, report: WorkerReport) {
    t.run = undefined;
    t.activity = "";
    // Only new input supersedes this run, not replay of its own unsaved input.
    const superseded = t.pending.length > 0;
    if (report.sessionLost) t.session = "lost";
    else if (report.saved && t.session !== "lost") t.session = "saved";
    if (report.usage) {
      // Whole-session snapshots replace the streamed counts; only their growth
      // is charged, as soon as it is confirmed.
      this.usage = addUsage(this.usage, usageDelta(report.usage, t.usage));
      t.usage = report.usage;
      t.tokens = report.usage.totalTokens;
      t.inputTokens = report.usage.input;
      t.outputTokens = report.usage.output;
    }
    // An interrupted or failed execution sends again what its session never saved.
    if (!report.inputPersisted && (report.interrupted || report.error))
      t.pending.unshift(run.input);
    const failure =
      report.error &&
      report.error +
        (t.session === "lost" ? "; the session cannot continue" : "");
    if (this.disposed) return;
    const stopping = run.intent === "stop";
    let finalStatus: TaskStatus = report.error
      ? "failed"
      : report.interrupted || t.pending.length
        ? run.intent === "redirect"
          ? "queued"
          : "paused"
        : "ready";
    try {
      const captured = captureReport(
        {
          ...this.view(t, stopping ? "stopped" : finalStatus),
          response: report.text,
          error: failure,
        },
        this.reports,
      );
      t.response = superseded ? "" : captured.response;
      t.error =
        superseded && failure
          ? `Follow-up not sent: ${t.session === "lost" ? "the session cannot continue" : "the previous execution failed"}. See the execution report.`
          : captured.error;
      t.report = captured.report;
    } catch (error) {
      t.response = superseded ? "" : excerpt(report.text, PREVIEW_BYTES);
      t.error = excerpt(
        `${superseded ? "Follow-up not sent. " : ""}Report capture failed: ${String(error)}${failure ? `; ${failure}` : ""}`,
        240,
      );
      t.report = undefined;
      if (finalStatus === "ready" || finalStatus === "queued")
        finalStatus = "failed";
    }
    if (stopping) return; // Its stop removes it.
    this.status(t, finalStatus);
    if (isSettled(t.status)) {
      try {
        this.onSettled?.();
      } catch {
        /* observer */
      }
    }
    this.admit();
  }
  /** Ends the exact execution; the intent decides what its task becomes. */
  private async end(t: Task, intent: Intent): Promise<void> {
    const run = t.run;
    if (!run) return;
    if (
      run.intent !== "stop" &&
      (intent !== "redirect" || run.intent !== "pause")
    )
      run.intent = intent;
    await run.worker.stop();
    await run.done;
  }
  /** Answers, corrects or retries: the same session continues with the message. */
  async message(id: string, text: string): Promise<void> {
    if (!text.trim()) throw new Error("Message must not be empty");
    const t = this.task(id);
    if (t.stopping || t.run?.intent === "stop")
      throw new Error("Task is stopping");
    if (t.session === "lost")
      throw new Error(
        "Task cannot continue: its session is lost. Stop it and start a new task if the work is still needed.",
      );
    t.pending.push(text);
    if (t.run) return this.end(t, "redirect");
    this.status(t, "queued");
    this.admit();
  }
  /** Resolve the whole selection before an action can change any task. */
  async control(
    action: "pause" | "continue" | "stop",
    target: readonly string[] | "all",
  ): Promise<TaskView[]> {
    const tasks =
      target === "all"
        ? [...this.tasks.values()].filter(
            (t) =>
              action === "stop" ||
              (action === "continue"
                ? t.status === "paused"
                : t.status === "active" || t.status === "queued"),
          )
        : this.group(target);
    if (action === "continue") {
      for (const t of tasks) {
        if (t.stopping) throw new Error(`Task is stopping: ${t.id}`);
        if (t.status !== "paused")
          throw new Error(`Task is not paused: ${t.id}`);
      }
      for (const t of tasks) {
        if (!t.pending.length) t.pending.push("Continue the task.");
        this.status(t, "queued");
      }
      this.admit();
    } else if (action === "pause") {
      await Promise.all(
        tasks.map((t) =>
          t.status === "queued"
            ? this.status(t, "paused")
            : this.end(t, "pause"),
        ),
      );
    } else {
      for (const t of tasks) t.stopping = true;
      await Promise.all(tasks.map((t) => this.end(t, "stop")));
      this.remove(tasks);
      return tasks.map((t) => this.view(t, "stopped"));
    }
    return tasks.map((t) => this.view(t));
  }
  private remove(tasks: readonly Task[]) {
    let removed = false;
    for (const t of tasks) {
      if (!this.tasks.delete(t.id)) continue;
      removed = true;
      this.totals.inputTokens += t.inputTokens;
      this.totals.outputTokens += t.outputTokens;
    }
    if (!removed) return;
    this.emit();
    this.admit();
  }
  /** Removes the group only if every reply or failure needs no follow-up. */
  acceptMany(ids: readonly string[]): TaskView[] {
    const tasks = this.group(ids);
    const unsettled = tasks.find((t) => !isSettled(t.status));
    if (unsettled)
      throw new Error(
        `Cannot accept a ${unsettled.status} task; stop it instead`,
      );
    const accepted = tasks.map((t) => this.view(t, "accepted"));
    this.remove(tasks);
    return accepted;
  }
  markDelivered(view: TaskView): void {
    if (view.report) this.reports.release(view.report.id);
    const t = this.tasks.get(view.id);
    if (
      !t ||
      !isSettled(view.status) ||
      !isSettled(t.status) ||
      t.delivered ||
      t.report?.id !== view.report?.id
    )
      return;
    t.delivered = true;
    this.emit();
  }
  /** Observes until all tasks settle, any task pauses, or the timeout. */
  async wait(
    ids: readonly string[],
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<TaskView[]> {
    const tasks = this.group(ids);
    return new Promise((resolve, reject) => {
      const finish = (act: () => void) => {
        unsubscribe();
        signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        act();
      };
      const check = (timedOut = false) => {
        const removed = tasks.find((t) => !this.tasks.has(t.id));
        if (removed)
          finish(() => reject(new Error(`Task was removed: ${removed.id}`)));
        else if (
          timedOut ||
          tasks.some((t) => t.status === "paused") ||
          tasks.every((t) => isSettled(t.status))
        )
          finish(() => resolve(tasks.map((t) => this.view(t))));
      };
      const abort = () =>
        finish(() => reject(new DOMException("Wait aborted", "AbortError")));
      const unsubscribe = this.subscribe(() => check());
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => check(true), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else check();
    });
  }
  /** Confirmed usage not yet charged to the parent session. */
  drainUsage(): Usage | undefined {
    const usage = this.usage;
    this.usage = undefined;
    return usage;
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.tasks.values()].map((t) => this.end(t, "stop")));
    this.tasks.clear();
    this.reports.dispose();
    this.usage = undefined;
    this.emit();
  }
}
