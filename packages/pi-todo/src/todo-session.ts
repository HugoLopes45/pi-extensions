import { Type } from "typebox";
import { Value } from "typebox/value";

const titleSchema = Type.String({
  pattern: "^(?=.*\\S)[^\\p{Cc}\\p{Zl}\\p{Zp}]+$",
  maxLength: 160,
});
const changes = Type.Array(
  Type.Object({
    id: Type.Integer({ minimum: 1 }),
    title: titleSchema,
    phase: Type.Optional(titleSchema),
    status: Type.Enum(["pending", "active", "blocked", "done", "cancelled"]),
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
    action: Type.Enum(["start", "block", "done", "rename", "cancel"], {
      type: "string",
    }),
  },
  { additionalProperties: false },
);
export const parameters = Type.Object({
  action: Type.Enum(["add", "list", "start", "block", "done", "rename", "cancel", "update"], {
    type: "string",
  }),
  phase: Type.Optional(titleSchema),
  reason: editFields.reason,
  updates: Type.Optional(Type.Array(editSchema, batchLimits)),
  tasks: Type.Optional(Type.Array(titleSchema, batchLimits)),
  id: Type.Optional(editFields.id),
  title: editFields.title,
  history: Type.Optional(Type.Boolean()),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type Args = Type.Static<typeof parameters>;

export function replay(tasks: Map<number, Task>, data: unknown) {
  if (!Value.Check(changes, data)) return false;
  const ids = new Set<number>();
  for (const task of data) {
    if (task.id > tasks.size + 1 || ids.has(task.id)) return false;
    ids.add(task.id);
    tasks.set(task.id, task);
  }
  return true;
}

function batch(tasks: ReadonlyMap<number, Task>, { tasks: titles, phase }: Args): Task[] {
  if (!titles?.length) throw new Error("Provide tasks to add.");
  const start = ![...tasks.values()].some((task) => task.status === "active");
  return titles.map((title, i) => ({
    id: tasks.size + i + 1,
    title,
    status: start && i === 0 ? "active" : "pending",
    ...(phase ? { phase } : {}),
  }));
}

export function isOpen(task: Task) {
  return task.status !== "done" && task.status !== "cancelled";
}

export function openTasks(tasks: ReadonlyMap<number, Task>) {
  const open = [...tasks.values()].filter(isOpen);
  const active = open.find((t) => t.status === "active");
  if (!active) return open;
  const pending = open.filter((task) => task.status === "pending");
  const next = pending.find((task) => task.phase === active.phase) ?? pending[0];
  const rest = open.filter((task) => task !== active && task !== next);
  return next ? [active, next, ...rest] : [active, ...rest];
}

export function update(tasks: ReadonlyMap<number, Task>, args: Args): Task[] {
  if (args.updates && args.action !== "update")
    throw new Error("Use action update for grouped changes.");
  if (args.action === "list") return args.history ? [...tasks.values()] : openTasks(tasks);
  if (args.action === "add") return batch(tasks, args);
  if (args.action === "update") return editBatch(tasks, args);
  return edit(tasks, args);
}

function editBatch(
  tasks: ReadonlyMap<number, Task>,
  { updates, id, title, reason, tasks: titles, phase }: Args,
) {
  if (!updates?.length || [id, title, reason, titles, phase].some((value) => value !== undefined))
    throw new Error("Provide updates without single-task fields.");
  const draft = new Map(tasks);
  const seen = new Set<number>();
  const changed = new Map<number, Task>();
  for (const change of updates) {
    if (seen.has(change.id)) throw new Error("Duplicate task id.");
    seen.add(change.id);
    for (const task of edit(draft, change)) {
      draft.set(task.id, task);
      changed.set(task.id, task);
    }
  }
  return [...changed.values()];
}

function edit(tasks: ReadonlyMap<number, Task>, args: Args): Task[] {
  const task = args.id && tasks.get(args.id);
  if (!task || !isOpen(task)) throw new Error("Choose an open task id from todo list.");
  if (args.title && args.action !== "rename") throw new Error("Use rename to change a title.");
  if (args.reason && args.action !== "block") throw new Error("Use block to give a reason.");
  if (args.action === "rename") {
    if (!Value.Check(titleSchema, args.title))
      throw new Error("Provide a single-line title (1-160 characters).");
    return [{ ...task, title: args.title }];
  }
  return transition(tasks, task, args);
}

function transition(tasks: ReadonlyMap<number, Task>, task: Task, args: Args) {
  const { reason: _, ...item } = task;
  if (args.action === "start") return focusTask(tasks, item);
  const result = [finish(item, args)];
  if (task.status === "active") {
    const next = openTasks(tasks)[1];
    if (next?.status === "pending") result.push({ ...next, status: "active" });
  }
  return result;
}

function finish(item: Task, args: Args): Task {
  if (args.action === "block") {
    if (!args.reason) throw new Error("Provide a reason for blocking the task.");
    return { ...item, status: "blocked", reason: args.reason };
  }
  return { ...item, status: args.action === "cancel" ? "cancelled" : "done" };
}

function focusTask(tasks: ReadonlyMap<number, Task>, task: Task): Task[] {
  const active = [...tasks.values()].find((t) => t.status === "active" && t.id !== task.id);
  const result: Task[] = [{ ...task, status: "active" }];
  if (active) result.push({ ...active, status: "pending" });
  return result;
}
