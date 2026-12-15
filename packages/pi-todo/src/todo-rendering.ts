import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { statusMark, type StatusKind } from "pi-hl-utils/ui";

import { openTasks, type Task } from "./todo-session.js";

const marks: Record<Task["status"], StatusKind> = {
  pending: "idle",
  active: "active",
  blocked: "warning",
  done: "done",
  cancelled: "stopped",
};

function label(task: Task) {
  return `${task.phase ? `[${task.phase}] ` : ""}${task.title}${task.reason ? ` (${task.reason})` : ""}`;
}

export function line(task: Task) {
  return `${task.id} ${task.status}: ${label(task)}`;
}

export function acknowledgement(tasks: Task[], action: string) {
  const [first, second] = tasks;
  const last = tasks.at(-1);
  if (action === "add" && first && second && last && tasks.length > 2)
    return `${line(first)}\n${second.id}-${last.id} pending`;
  const text = tasks.map(line).join("\n");
  if (text.length <= 2048) return text;
  const active = tasks.find((t) => t.status === "active");
  return `Updated ${tasks.length} tasks.` + (active ? "\n" + line(active) : "");
}

export function page(tasks: Task[], offset = 0, history = false) {
  let text = "";
  for (let i = offset; i < tasks.length; i++) {
    const task = tasks[i];
    if (!task) break;
    const row = (text ? "\n" : "") + line(task);
    const more = "\nMore: todo list offset=" + String(i) + (history ? " history=true" : "");
    if (text.length + row.length + more.length > 2048)
      return {
        text: text + more,
        data: { tasks: tasks.slice(offset, i), next_offset: i },
      };
    text += row;
  }
  return { text: text || "No tasks.", data: { tasks: tasks.slice(offset) } };
}

export function recoveryNote(tasks: ReadonlyMap<number, Task>) {
  const open = openTasks(tasks);
  const [active, next] = open;
  let text = open.slice(0, 2).map(line).join("\n");
  if (active?.status === "active" && next?.status === "pending") {
    text += `\nIf task ${active.id} is verified, pair todo {"action":"done","id":${active.id}} with the first real work tool for task ${next.id}. It activates automatically; no start call. Otherwise continue task ${active.id}.`;
  }
  return open.length > 2
    ? `${text}\n+${open.length - 2}: use todo list for current open work.`
    : text;
}

export function show(ctx: ExtensionContext, key: string, tasks: ReadonlyMap<number, Task>) {
  if (!ctx.hasUI) return;
  const open = openTasks(tasks);
  if (!open.length) {
    ctx.ui.setWidget(key, undefined);
    return;
  }
  const done = [...tasks.values()].filter((t) => t.status === "done").length;
  const count = `${done}/${done + open.length}`;
  const preview = open.slice(0, 3);
  ctx.ui.setWidget(key, (tui, theme) => ({
    invalidate() {},
    render(width) {
      const rows = width < 60 || tui.terminal.rows < 18 ? preview.slice(0, 1) : preview;
      return rows.map((task, i) =>
        truncateToWidth(
          `${i === 0 ? theme.fg("accent", count) : " ".repeat(count.length)}  ${statusMark(theme, marks[task.status])} ${label(task)}`,
          width,
        ),
      );
    },
  }));
}
