import { Type } from "typebox";
import { Value } from "typebox/value";

// Fable rejects Unicode properties and Codex rejects look-ahead.
const spaces = "\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufeff";
const forbidden = "\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029";
const titleSchema = Type.String({
  pattern: `^[${spaces}]*[^${spaces}${forbidden}][^${forbidden}]*$`,
  maxLength: 160,
});
export const invalidTitle = "Provide a single-line title (1-160 characters).";

export function validTitle(title: string | undefined): title is string {
  return Value.Check(titleSchema, title);
}

const changes = Type.Array(
  Type.Object({
    id: Type.Integer({ minimum: 1 }),
    title: titleSchema,
    phase: Type.Optional(titleSchema),
    status: Type.Enum(["pending", "active", "blocked", "failed", "done", "cancelled"]),
    reason: Type.Optional(titleSchema),
  }),
);
export type Task = Type.Static<typeof changes>[number];

export const outputSchema = Type.Object({
  tasks: changes,
  next_offset: Type.Optional(Type.Integer({ minimum: 1 })),
});

const batchLimits = { minItems: 1, maxItems: 64 };
const editFields = {
  id: Type.Integer({ minimum: 1 }),
  title: Type.Optional(titleSchema),
  reason: Type.Optional(titleSchema),
};
const editSchema = Type.Object(
  {
    ...editFields,
    action: Type.Enum(["start", "block", "fail", "done", "rename", "cancel"], {
      type: "string",
    }),
  },
  { additionalProperties: false },
);
export const parameters = Type.Object({
  action: Type.Enum(
    ["init", "add", "list", "start", "block", "fail", "done", "rename", "cancel", "update"],
    {
      type: "string",
    },
  ),
  phase: Type.Optional(titleSchema),
  reason: editFields.reason,
  updates: Type.Optional(Type.Array(editSchema, batchLimits)),
  tasks: Type.Optional(Type.Array(titleSchema, { maxItems: batchLimits.maxItems })),
  id: Type.Optional(editFields.id),
  title: editFields.title,
  history: Type.Optional(Type.Boolean()),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type Args = Type.Static<typeof parameters>;

const initial = Type.Object(
  { init: Type.Array(changes.items, { maxItems: batchLimits.maxItems }) },
  { additionalProperties: false },
);

export function isInit(data: unknown): data is Type.Static<typeof initial> {
  return (
    Value.Check(initial, data) &&
    data.init.every(
      (task, index) =>
        task.id === index + 1 &&
        task.status === (index === 0 ? "active" : "pending") &&
        task.reason === undefined,
    )
  );
}

function isStopped(task: Task) {
  return task.status === "blocked" || task.status === "failed" || task.status === "cancelled";
}

export class Plan extends Map<number, Task> {
  resting = false;

  restsAfter(changed: Task[]) {
    if (changed.some((task) => task.status === "active")) return false;
    return (
      this.resting ||
      changed.some((task) => this.get(task.id)?.status === "active" && isStopped(task))
    );
  }
}

const restEntry = Type.Object(
  { rest: Type.Array(changes.items, { minItems: 1 }) },
  { additionalProperties: false },
);

function journalChanges(tasks: Plan, data: unknown) {
  if (Value.Check(changes, data)) return { items: data, resting: false };
  if (!Value.Check(restEntry, data)) return;
  const items = data.rest;
  // A batch can finish the original active task, then stop its successor.
  if (!tasks.resting) {
    const current = items.find((task) => tasks.get(task.id)?.status === "active");
    if (!current || !(isStopped(current) || (current.status === "done" && items.some(isStopped))))
      return;
  }
  return { items, resting: true };
}

export function replay(tasks: Plan) {
  tasks.resting = false;
  tasks.clear();
  let active = 0;
  let pending = 0;
  return (data: unknown) => {
    if (isInit(data)) {
      tasks.clear();
      active = pending = 0;
      data = data.init;
    }
    const entry = journalChanges(tasks, data);
    if (!entry) return false;
    const ids = new Set<number>();
    for (const task of entry.items) {
      const prior = tasks.get(task.id);
      if (task.id > tasks.size + 1 || ids.has(task.id) || !validChange(prior, task)) return false;
      const previous = prior?.status;
      active += Number(task.status === "active") - Number(previous === "active");
      pending += Number(task.status === "pending") - Number(previous === "pending");
      ids.add(task.id);
      tasks.set(task.id, task);
    }
    tasks.resting = entry.resting;
    return validFocus(tasks.resting, active, pending);
  };
}

function validFocus(resting: boolean, active: number, pending: number) {
  return resting ? active === 0 : active === 1 || (active === 0 && pending === 0);
}

function validChange(prior: Task | undefined, task: Task) {
  if (!prior && task.status !== "active" && task.status !== "pending") return false;
  if (prior && !isOpen(prior)) return false;
  const needsReason = task.status === "blocked" || task.status === "failed";
  return needsReason === (task.reason !== undefined);
}

function batch(tasks: Plan, { tasks: titles, phase }: Args): Task[] {
  if (!titles?.length) throw new Error("Provide tasks to add.");
  const start = !tasks.resting && !activeTask(tasks);
  return titles.map((title, i) => ({
    id: tasks.size + i + 1,
    title,
    status: start && i === 0 ? "active" : "pending",
    ...(phase ? { phase } : {}),
  }));
}

export function actionable(task: Task) {
  return task.status === "active" || task.status === "pending";
}

export function isOpen(task: Task) {
  return task.status !== "done" && task.status !== "cancelled";
}

function activeTask(tasks: ReadonlyMap<number, Task>) {
  for (const task of tasks.values()) {
    if (task.status === "active") return task;
  }
}

function nextPending(tasks: ReadonlyMap<number, Task>, active: Task) {
  let first: Task | undefined;
  for (const task of tasks.values()) {
    if (task.status !== "pending") continue;
    if (task.phase === active.phase) return task;
    first ??= task;
  }
  return first;
}

export function openTasks(tasks: ReadonlyMap<number, Task>) {
  const active = activeTask(tasks);
  const next = active && nextPending(tasks, active);
  const open: Task[] = [];
  if (active) open.push(active);
  if (next) open.push(next);
  for (const task of tasks.values()) {
    if (task !== active && task !== next && isOpen(task)) open.push(task);
  }
  return open;
}

const fields: Record<Args["action"], string[]> = {
  init: ["tasks", "phase"],
  add: ["tasks", "phase"],
  list: ["history", "offset"],
  update: ["updates"],
  start: ["id"],
  done: ["id"],
  cancel: ["id"],
  rename: ["id", "title"],
  block: ["id", "reason"],
  fail: ["id", "reason"],
};

function validateFields(args: Args) {
  for (const [key, value] of Object.entries(args)) {
    if (key !== "action" && value !== undefined && !fields[args.action].includes(key))
      throw new Error(`Unexpected ${key} for ${args.action}.`);
  }
}

export function update(tasks: Plan, args: Args) {
  validateFields(args);
  if (args.action === "update") return editBatch(tasks, args);
  const result = single(tasks, args);
  return {
    result,
    resting: args.action !== "init" && tasks.restsAfter(result),
  };
}

function single(tasks: Plan, args: Args) {
  if (args.action === "list") return args.history ? [...tasks.values()] : openTasks(tasks);
  if (args.action === "init") return args.tasks?.length === 0 ? [] : batch(new Plan(), args);
  if (args.action === "add") return batch(tasks, args);
  return edit(tasks, args);
}

function editBatch(tasks: Plan, { updates }: Args) {
  if (!updates?.length) throw new Error("Provide updates.");
  const draft = new Plan();
  draft.resting = tasks.resting;
  for (const task of tasks.values()) {
    if (isOpen(task)) draft.set(task.id, task);
  }
  const seen = new Set<number>();
  const changed = new Map<number, Task>();
  for (const change of updates) {
    validateFields(change);
    if (seen.has(change.id)) throw new Error("Duplicate task id.");
    seen.add(change.id);
    const edits = edit(draft, change);
    draft.resting = draft.restsAfter(edits);
    for (const task of edits) {
      draft.set(task.id, task);
      changed.set(task.id, task);
    }
  }
  return { result: [...changed.values()], resting: draft.resting };
}

export function canComplete(task: Task, resting: boolean) {
  return !resting && actionable(task);
}

function edit(tasks: Plan, args: Args): Task[] {
  const task = args.id && tasks.get(args.id);
  if (!task || !isOpen(task)) throw new Error("Choose an open task id from todo list.");
  if (args.action === "done" && !canComplete(task, tasks.resting))
    throw new Error("Use start before marking a pending, blocked or failed task done.");
  if (args.action === "rename") {
    if (!validTitle(args.title)) throw new Error(invalidTitle);
    return [{ ...task, title: args.title }];
  }
  return transition(tasks, task, args);
}

function transition(tasks: ReadonlyMap<number, Task>, task: Task, args: Args) {
  const { reason: _, ...item } = task;
  if (args.action === "start") return focusTask(tasks, item);
  const result = [finish(item, args)];
  if (task.status === "active" && args.action === "done") {
    const next = nextPending(tasks, task);
    if (next) result.push({ ...next, status: "active" });
  }
  return result;
}

function finish(item: Task, args: Args): Task {
  if (args.action === "block" || args.action === "fail") {
    if (!validTitle(args.reason))
      throw new Error("Provide a single-line reason (1-160 characters).");
    return {
      ...item,
      status: args.action === "block" ? "blocked" : "failed",
      reason: args.reason,
    };
  }
  return { ...item, status: args.action === "cancel" ? "cancelled" : "done" };
}

function focusTask(tasks: ReadonlyMap<number, Task>, task: Task): Task[] {
  const active = activeTask(tasks);
  const result: Task[] = [{ ...task, status: "active" }];
  if (active && active.id !== task.id) result.push({ ...active, status: "pending" });
  return result;
}
