import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { joinInline, widgetLines, statusMark, type StatusKind } from "pi-hl-utils/ui";

import { openTasks, type Plan, type Task } from "./todo-session.js";

const marks: Record<Task["status"], StatusKind> = {
  pending: "idle",
  active: "active",
  blocked: "warning",
  failed: "failed",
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
  const expanded = tasks.map(line).join("\n");
  if (action === "add" && first && second && last && tasks.length > 2)
    return {
      text: `${line(first)}\n${second.id}-${last.id} pending`,
      expanded,
    };
  if (expanded.length <= 2048) return { text: expanded };
  const active = tasks.find((t) => t.status === "active");
  return {
    text: `Updated ${tasks.length} tasks.` + (active ? "\n" + line(active) : ""),
    expanded,
  };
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

export function recoveryNote(tasks: Plan) {
  const open = openTasks(tasks);
  const [active, next] = open;
  let text =
    "Todo at compaction overrides task status in the summary. Later updates take precedence.\n";
  text +=
    open.slice(0, 2).map(line).join("\n") || "No open tasks. Task status is not proof of delivery.";
  if (tasks.resting) text += "\nNo active task. Pending tasks require explicit start.";
  if (active?.status === "active" && next?.status === "pending") {
    text += `\nExample after verification: todo {"action":"done","id":${active.id}}. The next task starts automatically.`;
  }
  return open.length > 2
    ? `${text}\n+${open.length - 2}: use todo list for current open work.`
    : text;
}

export function show(
  ctx: ExtensionContext,
  key: string,
  tasks: ReadonlyMap<number, Task>,
  changed: Task[] = [],
) {
  if (!ctx.hasUI) return;
  const open = openTasks(tasks);
  const focus = open[0];
  if (!focus) {
    ctx.ui.setWidget(key, undefined);
    return;
  }
  const size = tasks.size;
  const { totals, count, failed, blocked, candidates } = summarize(tasks, open);
  ctx.ui.setWidget(key, (tui, theme) => {
    let frame: { width: number; height: number; lines: string[] } | undefined;
    return {
      invalidate() {
        frame = undefined;
      },
      render(width) {
        const height = tui.terminal.rows;
        if (frame?.width !== width || frame.height !== height)
          frame = { width, height, lines: renderFrame(width, height, focus) };
        return frame.lines;
      },
    };

    function renderFrame(width: number, height: number, focus: Task) {
      const compact = width < 60 || height < 18;
      const row = (task: Task) => {
        const mark = statusMark(theme, marks[task.status]);
        const title = task.status === "active" ? theme.bold(task.title) : task.title;
        return (
          mark +
          " " +
          theme.fg("dim", "#" + task.id) +
          " " +
          (compact && task.phase ? `[${task.phase}] ` : "") +
          joinInline(theme, [title, task.reason])
        );
      };
      if (compact) {
        const issues = compactIssues(theme, failed, blocked);
        const current = focus.status === "active" ? row(focus) : "/todo";
        return [truncateToWidth(joinInline(theme, [issues || count, current]), width)];
      }
      // Two tasks in different phases need two headers and two task rows.
      const budget = Math.max(4, Math.min(10, Math.floor(height / 4)) - 1);
      const visible = preview(candidates, budget);
      const hidden = changed.find((task) => !visible.includes(task));
      const counts = joinInline(theme, [
        count + " done",
        failed ? theme.fg("error", failed + " failed") : undefined,
        blocked ? theme.fg("warning", blocked + " blocked") : undefined,
        size > visible.length ? "+" + (size - visible.length) + " hidden" : undefined,
        hidden ? `updated #${hidden.id} ${hidden.title}` : undefined,
        size > visible.length ? "/todo expand" : "/todo",
      ]);
      const rows = treeRows(theme, visible, totals, row);
      return widgetLines(theme, { title: "Todo", counts, rows }).map((line) =>
        truncateToWidth(line, width),
      );
    }
  });
}

function compactIssues(theme: Theme, failed: number, blocked: number) {
  return joinInline(theme, [
    failed ? statusMark(theme, "failed") + failed : undefined,
    blocked ? statusMark(theme, "warning") + blocked : undefined,
  ]);
}

function treeRows(
  theme: Theme,
  visible: Task[],
  totals: Map<Task["phase"], string>,
  row: (task: Task) => string,
) {
  const groups = Map.groupBy(visible, groupKey(visible));
  const seen = new Set<Task["phase"]>();
  let remaining = groups.size;
  const rows: string[] = [];
  for (const items of groups.values()) {
    const phase = items[0]?.phase;
    const last = --remaining === 0;
    const suffix = totals.size > 1 && !seen.has(phase) ? " " + totals.get(phase) : "";
    seen.add(phase);
    rows.push(theme.fg("muted", (last ? "└─ " : "├─ ") + (phase ?? "Tasks") + suffix));
    for (const task of items) {
      const indent = (last ? "   " : "│  ") + (task === items.at(-1) ? "└─ " : "├─ ");
      rows.push(theme.fg("dim", indent) + row(task));
    }
  }
  return rows;
}

// A cross-phase successor must precede any history from the active phase.
function groupKey(tasks: Task[]) {
  const split = tasks[0]?.phase !== tasks[1]?.phase;
  return (task: Task) => (split && task === tasks[0] ? task : task.phase);
}

function preview(candidates: Task[], budget: number) {
  const visible: Task[] = [];
  const key = groupKey(candidates);
  const phases = new Set<ReturnType<typeof key>>();
  for (const task of candidates) {
    const group = key(task);
    const cost = phases.has(group) ? 1 : 2;
    if (cost > budget) continue;
    phases.add(group);
    visible.push(task);
    budget -= cost;
    if (!budget) break;
  }
  return visible;
}

interface Progress {
  done: number;
  total: number;
}

function progress(counts: Progress | undefined) {
  return counts ? counts.done + "/" + counts.total : "";
}

function summarize(tasks: ReadonlyMap<number, Task>, open: Task[]) {
  const totals = new Map<Task["phase"], Progress>();
  const overall = { done: 0, total: 0 };
  let lastCancelled: Task | undefined;
  let lastDone: Task | undefined;
  const issues = { failed: 0, blocked: 0 };
  let failure: Task | undefined;
  let blocker: Task | undefined;
  for (const task of tasks.values()) {
    let phase = totals.get(task.phase);
    if (!phase) {
      phase = { done: 0, total: 0 };
      totals.set(task.phase, phase);
    }
    if (task.status === "cancelled") {
      lastCancelled = task;
      continue;
    }
    phase.total++;
    overall.total++;
    if (task.status === "done") {
      lastDone = task;
      phase.done++;
      overall.done++;
    }
    if (task.status === "failed") {
      issues.failed++;
      failure ??= task;
    }
    if (task.status === "blocked") {
      issues.blocked++;
      blocker ??= task;
    }
  }
  const candidates = new Set(
    [...open.slice(0, 2), failure, blocker, lastDone, ...open.slice(0, 9), lastCancelled].filter(
      (task) => task !== undefined,
    ),
  );
  const labels = new Map(Array.from(totals, ([phase, counts]) => [phase, progress(counts)]));
  return {
    totals: labels,
    count: progress(overall),
    ...issues,
    candidates: [...candidates],
  };
}
