import { resolve } from "node:path";
import { idSequence } from "./ids.ts";
import type { Usage } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_WORKERS,
  isWorkerLimit,
  type ModelChoice,
} from "./settings.ts";
import {
  interrupts,
  isSettled,
  isUpdate,
  replyKind,
  type OutcomeKind,
} from "./outcome.ts";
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

export type TaskStatus = "queued" | "active" | "paused" | OutcomeKind;
// A delivery belongs to the exact outcome, even if storing its report failed.
// Keep that identity local: neither the wire format nor Pi details need a receipt.
const source = Symbol("outcome");
export interface TaskView {
  readonly [source]?: Readonly<Outcome>;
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
  status: "active";
  worker: Worker;
  input: string;
  intent?: Intent;
  done: Promise<void>;
  started: number;
  activity: string;
  draft: string;
};
type Outcome = {
  status: OutcomeKind | "paused" | "stopped";
  response: string;
  error?: string;
  report?: ReportRef;
  delivered: boolean;
};
type Task = {
  id: string;
  description: string;
  options: WorkerOptions;
  sessionFile: string;
  session: "new" | "saved" | "lost";
  pending: string[];
  state: { status: "queued" } | Execution | Outcome;
  stopping?: boolean;
  elapsed: number;
  turns: number;
  toolUses: number;
  usage?: Usage;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
};

function afterExit(
  intent: Intent | undefined,
  report: WorkerReport,
  hasPending: boolean,
) {
  if (intent === "stop") return "stopped";
  if (report.error) return "failed";
  if (report.interrupted || hasPending)
    return intent === "redirect" ? "queued" : "paused";
  return replyKind(report.text);
}

function workerLimit(limit: number): number {
  if (!isWorkerLimit(limit))
    throw new RangeError("Worker limit must be a positive safe integer");
  return limit;
}

/** A task owns a native session; each admitted execution owns a fresh process. */
export class Coordinator {
  readonly reports = new ReportStore();
  private readonly nextId = idSequence("t");
  private tasks = new Map<string, Task>();
  private active = 0;
  private joins = new Set<() => void>();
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
      /** A task produced a new outcome on its own. */
      onSettled?: () => void;
    } = {},
  ) {
    this.max = workerLimit(options.maxWorkers ?? DEFAULT_MAX_WORKERS);
    this.factory = options.createWorker ?? createWorker;
    this.onSettled = options.onSettled;
  }
  get running(): boolean {
    return this.active !== 0;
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
  private emit(checkJoins = false) {
    if (checkJoins) for (const check of this.joins) check();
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
  private view(t: Task, status: TaskView["status"] = t.state.status): TaskView {
    const run = t.state.status === "active" ? t.state : undefined;
    const outcome = "response" in t.state ? t.state : undefined;
    return {
      [source]: outcome,
      id: t.id,
      description: t.description,
      execution: {
        provider: t.options.provider,
        model: t.options.model,
        thinking: t.options.thinking,
      },
      sessionFile: t.sessionFile,
      status,
      activity: run?.activity ?? "",
      turns: t.turns,
      toolUses: t.toolUses,
      tokens: t.tokens,
      elapsedMs: t.elapsed + (run ? Date.now() - run.started : 0),
      // A worker winding down cannot answer the input waiting behind it.
      response:
        outcome?.response ?? (t.pending.length ? "" : (run?.draft ?? "")),
      error: outcome?.error,
      report: outcome?.report && { ...outcome.report },
      unsent: t.pending.length,
      delivered: outcome?.delivered ?? false,
    };
  }
  private queue(t: Task) {
    // A follow-up supersedes the whole outcome, not its cached report.
    if ("report" in t.state && t.state.report)
      this.reports.release(t.state.report.id);
    t.state = { status: "queued" };
    this.emit();
  }
  /** New outcomes in creation order; do not materialize every old task at every boundary. */
  inbox(): TaskView[] {
    const tasks: TaskView[] = [];
    for (const t of this.tasks.values()) {
      if (isUpdate(t.state)) tasks.push(this.view(t));
    }
    return tasks;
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
    maxWorkers?: number;
  }): string {
    if (this.disposed) throw new Error("Coordinator disposed");
    if (!request.prompt.trim())
      throw new Error("Task prompt must not be empty");
    const limit = workerLimit(request.maxWorkers ?? this.max);
    const id = this.nextId();
    this.tasks.set(id, {
      id,
      description: oneLine(request.description),
      sessionFile: resolve(
        request.worker.cwd,
        request.worker.sessionDir,
        `${id}.jsonl`,
      ),
      state: { status: "queued" },
      turns: 0,
      toolUses: 0,
      tokens: 0,
      options: request.worker,
      pending: [request.prompt],
      inputTokens: 0,
      outputTokens: 0,
      session: "new",
      elapsed: 0,
    });
    this.max = limit;
    this.emit();
    this.admit();
    return id;
  }
  private nextQueued() {
    for (const task of this.tasks.values())
      if (task.state.status === "queued" && !task.stopping) return task;
  }
  private admit() {
    if (this.disposed || this.admitting) return;
    this.admitting = true;
    try {
      while (!this.disposed && this.active < this.max) {
        const t = this.nextQueued();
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
          status: "active",
          started: Date.now(),
          activity: "",
          draft: "",
          worker,
          input,
          done: worker.run(input).then((report) => {
            unsubscribe();
            this.ended(t, run, report);
          }),
        };
        t.pending = [];
        t.state = run;
        this.active++;
        this.emit();
      }
    } finally {
      this.admitting = false;
    }
  }
  private event(t: Task, run: Execution, event: WorkerEvent) {
    if (this.disposed || t.state !== run) return;
    const previous = run.activity;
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
      run.activity = names[event.toolName] ?? "wrk";
    } else if (event.type === "message_update") {
      run.activity = event.assistantMessageEvent.type.startsWith("thinking")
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
      const draft = text ? excerpt(text, PREVIEW_BYTES) : run.draft;
      const { usage } = event.message;
      t.tokens += usage?.totalTokens ?? 0;
      t.inputTokens += usage?.input ?? 0;
      t.outputTokens += usage?.output ?? 0;
      if (
        (!t.pending.length && draft !== run.draft) ||
        usage?.input ||
        usage?.output
      ) {
        run.draft = draft;
        this.emit();
      }
      return;
    }
    if (previous !== run.activity) this.emit();
  }
  private ended(t: Task, run: Execution, report: WorkerReport) {
    this.active--;
    t.elapsed += Date.now() - run.started;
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
    const status = afterExit(run.intent, report, t.pending.length > 0);
    try {
      const captured = captureReport(
        {
          id: t.id,
          description: t.description,
          status,
          unsent: t.pending.length,
          response: report.text,
          error: failure,
        },
        this.reports,
      );
      if (status === "queued") {
        this.reports.release(captured.report.id);
        t.state = { status };
      } else {
        t.state = {
          status,
          delivered: false,
          response: superseded ? "" : captured.response,
          error:
            superseded && failure
              ? `Follow-up not sent: ${t.session === "lost" ? "the session cannot continue" : "the previous execution failed"}. See the execution report.`
              : captured.error,
          report: captured.report,
        };
      }
    } catch (error) {
      t.state = {
        status: status === "paused" || status === "stopped" ? status : "failed",
        delivered: false,
        response: superseded ? "" : excerpt(report.text, PREVIEW_BYTES),
        error: excerpt(
          `${superseded ? "Follow-up not sent. " : ""}Report capture failed: ${String(error)}${failure ? `; ${failure}` : ""}`,
          240,
        ),
      };
    }
    if (t.state.status === "stopped") return; // Its stop removes it.
    this.emit(t.state.status !== "queued");
    if (isSettled(t.state.status)) {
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
    const run = t.state;
    if (run.status !== "active") return;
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
    if (t.stopping) throw new Error("Task is stopping");
    if (t.session === "lost")
      throw new Error(
        "Task cannot continue: its session is lost. Stop it and start a new task if the work is still needed.",
      );
    t.pending.push(text);
    if (t.state.status === "active") return this.end(t, "redirect");
    this.queue(t);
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
                ? t.state.status === "paused"
                : t.state.status === "active" || t.state.status === "queued"),
          )
        : this.group(target);
    if (action === "continue") {
      for (const t of tasks) {
        if (t.stopping) throw new Error(`Task is stopping: ${t.id}`);
        if (t.state.status !== "paused")
          throw new Error(`Task is not paused: ${t.id}`);
      }
      for (const t of tasks) {
        if (!t.pending.length) t.pending.push("Continue the task.");
        this.queue(t);
      }
      this.admit();
    } else if (action === "pause") {
      let paused = false;
      const pausing = tasks.map((t) => {
        if (t.state.status !== "queued") return this.end(t, "pause");
        t.state = { status: "paused", response: "", delivered: false };
        paused = true;
      });
      if (paused) this.emit(true);
      await Promise.all(pausing);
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
    this.emit(true);
    this.admit();
  }
  /** Removes the group only if every reply or failure needs no follow-up. */
  acceptMany(ids: readonly string[]): TaskView[] {
    const tasks = this.group(ids);
    for (const t of tasks) {
      if (t.stopping || !("delivered" in t.state) || !isSettled(t.state.status))
        throw new Error(
          `Cannot accept a ${t.stopping ? "stopping" : t.state.status} task; stop it instead`,
        );
      if (!t.state.delivered)
        throw new Error(
          `Cannot accept an undelivered result: ${t.id}. Read it first.`,
        );
    }
    const accepted = tasks.map((t) => this.view(t, "accepted"));
    this.remove(tasks);
    return accepted;
  }
  /** One handoff folds the exact outcomes it included, never their replacements. */
  markDelivered(views: readonly TaskView[]): void {
    let changed = false;
    for (const view of views) {
      if (view.report) this.reports.release(view.report.id);
      const outcome = view[source];
      const task = this.tasks.get(view.id);
      if (!outcome || task?.state !== outcome || !isUpdate(outcome)) continue;
      task.state = { ...outcome, delivered: true };
      changed = true;
    }
    if (changed) this.emit();
  }
  /** Join the group unless a new question, failure, pause or deadline intervenes. */
  async wait(
    ids: readonly string[],
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<TaskView[]> {
    const tasks = this.group(ids);
    return new Promise((resolve, reject) => {
      const finish = (act: () => void) => {
        this.joins.delete(check);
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
          tasks.some(
            ({ state }) => state.status === "paused" || interrupts(state),
          ) ||
          tasks.every((t) => isSettled(t.state.status))
        )
          finish(() => resolve(tasks.map((t) => this.view(t))));
      };
      const abort = () =>
        finish(() => reject(new DOMException("Wait aborted", "AbortError")));
      this.joins.add(check);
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
    this.emit(true);
  }
}
