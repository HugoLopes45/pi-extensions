import { isDeepStrictEqual } from "node:util";

import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type TurnEndEvent,
  type TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { errorText } from "pi-hl-utils/errors";
import { acceptNullForOptionalArguments } from "pi-hl-utils/null-optional-arguments";
import { noticeText, toolHeader } from "pi-hl-utils/ui";

import { acknowledgement, line, page, recoveryNote, show } from "../src/todo-rendering.js";
import {
  invalidTitle,
  actionable,
  canComplete,
  isOpen,
  openTasks,
  outputSchema,
  parameters,
  replay,
  update,
  validTitle,
  isInit,
  Plan,
  type Args,
  type Task,
} from "../src/todo-session.js";

const key = "hl-todo";
const hintKey = "hl-todo-hint";
const invalidJournal = noticeText(
  "Todo",
  "Invalid todo journal. Select an earlier branch with /tree.",
);

function reminder(event: TurnEndEvent, customType: string, content: string): TurnEndEventResult {
  return {
    entries: [...event.entries, { type: "custom_message", customType, content, display: false }],
  };
}

function startLabel(task: Task) {
  if (task.status === "failed") return "Retry";
  return task.status === "blocked" ? "Resume" : "Start";
}

async function chooseAction(
  task: Task,
  ctx: ExtensionContext,
  resting: boolean,
): Promise<Args | undefined> {
  const { id, title } = task;
  const actions = ["Block", "Mark failed", "Rename", "Cancel task"];
  if (canComplete(task, resting)) actions.unshift("Mark done");
  if (task.status !== "active") actions.unshift(startLabel(task));
  const choice = await ctx.ui.select(title, actions);
  switch (choice) {
    case undefined:
      return;
    case startLabel(task):
      return { action: "start", id };
    case "Block":
      return explainIssue(id, "block", ctx);
    case "Mark failed":
      return explainIssue(id, "fail", ctx);
    case "Mark done":
      return { action: "done", id };
    case "Cancel task":
      return { action: "cancel", id };
    case "Rename":
      return renameTask(id, title, ctx);
  }
}

async function explainIssue(
  id: number,
  action: "block" | "fail",
  ctx: ExtensionContext,
): Promise<Args | undefined> {
  const reason = await ctx.ui.input(
    action === "block" ? "What is blocking this task?" : "What failed?",
  );
  if (reason !== undefined) return { action, id, reason };
}

async function renameTask(
  id: number,
  draft: string,
  ctx: ExtensionContext,
): Promise<Args | undefined> {
  for (;;) {
    const name = await ctx.ui.editor("Rename task", draft);
    if (name === undefined) return;
    if (validTitle(name)) return { action: "rename", id, title: name };
    ctx.ui.notify(noticeText("Todo", invalidTitle), "error");
    draft = name;
  }
}

function unfinished(tasks: Iterable<Task>) {
  let active: Task | undefined;
  let remaining = 0;
  let failed = 0;
  let blocked = 0;
  for (const task of tasks) {
    if (task.status === "active") active = task;
    if (actionable(task)) remaining++;
    else if (task.status === "failed") failed++;
    else if (task.status === "blocked") blocked++;
  }
  if (remaining + failed + blocked === 0) return;
  const counts = Object.entries({
    [active ? "actionable" : "pending"]: remaining,
    failed,
    blocked,
  })
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${count} ${label}`);
  const next = active ? ` Next: #${active.id} ${active.title}` : "";
  return {
    text: counts.join(", ") + "." + next,
    warning: remaining + failed > 0,
  };
}

export default function todo(pi: ExtensionAPI) {
  const tasks = new Plan();
  let valid = true;
  function restore(_event: unknown, ctx: ExtensionContext) {
    const restoreEntry = replay(tasks);
    valid = ctx.sessionManager
      .getBranch()
      .every(
        (entry) => entry.type !== "custom" || entry.customType !== key || restoreEntry(entry.data),
      );
    if (!valid) {
      tasks.clear();
      if (ctx.hasUI) ctx.ui.notify(invalidJournal, "error");
    }
    show(ctx, key, tasks);
  }
  pi.on("session_start", restore);
  pi.on("session_tree", restore);

  let cycle: { roundsLeft: number; workRounds: number; edits: number; nudges: number } | undefined;
  let completed = false;
  pi.on("before_agent_start", (event) => {
    completed = false;
    cycle =
      event.messageType === "user" && valid
        ? {
            roundsLeft: tasks.resting || [...tasks.values()].some(isOpen) ? 0 : 3,
            workRounds: 0,
            edits: 0,
            nudges: 0,
          }
        : undefined;
  });
  pi.on("context_with_system", (event) => {
    // Pi renders details locally but also includes them in provider requests.
    for (const [index, message] of event.messages.entries()) {
      if (message.role !== "toolResult" || message.toolName !== "todo") continue;
      const details = message.details;
      if (details && typeof details === "object" && "expanded" in details) {
        const { expanded: _, ...rest } = details;
        event.messages[index] = { ...message, details: rest };
      }
    }
    if (!valid) {
      event.messages.push({
        role: "custom",
        customType: "hl-todo-invalid",
        content:
          "Current Todo status is unknown: invalid journal. Do not rely on earlier Todo snapshots for current status.",
        display: false,
        timestamp: Date.now(),
      });
    }
    return { messages: event.messages };
  });
  pi.on("tool_result", (event) => {
    if (cycle && !event.isError && ["edit", "write", "ast_edit"].includes(event.toolName))
      cycle.edits++;
  });
  pi.on("turn_end", (event, ctx) => {
    completed = event.outcome === "completed";
    if (!cycle || !completed || !event.toolResults.some((result) => !result.isError)) return;
    if (cycle.roundsLeft) {
      if (--cycle.roundsLeft) return;
      return planningReminder(event, ctx);
    }
    return progressReminder(event);
  });
  function progressReminder(event: TurnEndEvent) {
    if (!cycle || cycle.nudges >= 2 || !pi.getActiveTools().includes("todo")) return;
    if (event.toolResults.some((result) => !result.isError && result.toolName !== "todo"))
      cycle.workRounds++;
    if (cycle.edits < 12 && (cycle.nudges || cycle.workRounds < 12)) return;
    cycle.edits = 0;
    const work = openTasks(tasks).filter(actionable);
    const [active] = work;
    if (active?.status !== "active") return;
    cycle.nudges++;
    return reminder(
      event,
      "hl-todo-progress",
      `Actionable tasks still open: ${work.length}. If verified, use todo {"action":"done","id":${active.id}} alongside your next action.\n${work.slice(0, 2).map(line).join("\n")}`,
    );
  }
  pi.on("agent_settled", (event, ctx) => {
    if (
      !cycle ||
      !completed ||
      event.aborted ||
      !ctx.hasUI ||
      !pi.getActiveTools().includes("todo")
    )
      return;
    const summary = unfinished(tasks.values());
    if (summary)
      ctx.ui.notify(noticeText("Todo", summary.text), summary.warning ? "warning" : "info");
  });
  function planningReminder(event: TurnEndEvent, ctx: ExtensionContext) {
    if (!pi.getActiveTools().includes("todo")) return;
    const hinted = ctx.sessionManager
      .getBranch()
      .some((entry) => entry.type === "custom_message" && entry.customType === hintKey);
    if (!hinted)
      return reminder(
        event,
        hintKey,
        "Track remaining steps with todo alongside your next call. Skip if nearly done.",
      );
  }
  function inform(content: string) {
    pi.sendMessage({ customType: key, content, display: false }, { triggerTurn: false });
  }
  pi.on("session_compact", (_event, ctx) => {
    if (!valid || !pi.getActiveTools().includes("todo")) return;
    if (
      tasks.size ||
      ctx.sessionManager
        .getBranch()
        .some((entry) => entry.type === "custom" && entry.customType === key && isInit(entry.data))
    )
      inform(recoveryNote(tasks));
  });
  function apply(args: Args, ctx: ExtensionContext) {
    if (!valid) throw new Error(invalidJournal);
    const { result, resting } = update(tasks, args);
    if (cycle) cycle.roundsLeft = 0;
    if (args.action === "list") {
      if (cycle) cycle.edits = cycle.workRounds = 0;
      return {
        ...page(result, args.offset, args.history),
        expanded: undefined,
      };
    }
    record(result, args.action === "init", resting, ctx);
    return {
      ...(result.length ? acknowledgement(result, args.action) : { text: "Todo list cleared." }),
      data: { tasks: result },
    };
  }
  function record(result: Task[], init: boolean, resting: boolean, ctx: ExtensionContext) {
    const changed = init
      ? result
      : result.filter((task) => !isDeepStrictEqual(tasks.get(task.id), task));
    if (!init && !changed.length) return;
    pi.appendEntry(key, init ? { init: changed } : resting ? { rest: changed } : changed);
    tasks.resting = resting;
    if (cycle) cycle = { roundsLeft: 0, workRounds: 0, edits: 0, nudges: 0 };
    if (init) tasks.clear();
    for (const task of changed) tasks.set(task.id, task);
    show(ctx, key, tasks, init ? [] : changed);
  }
  pi.registerCommand("todo", {
    description: "Manage open tasks, view /todo expand or use /todo start|done <id>",
    async handler(input, ctx) {
      if (!valid) {
        ctx.ui.notify(invalidJournal, "error");
        return;
      }
      if (input === "expand") {
        const phases = Map.groupBy(tasks.values(), (task) => task.phase);
        if (!phases.size) return ctx.ui.notify("No tasks.");
        const detail = await ctx.ui.select(
          "All tasks by phase",
          [...phases.values()].flat().map(line),
        );
        if (detail) ctx.ui.notify(detail);
        return;
      }
      const args = input ? shortcut(input, ctx) : await menu(ctx);
      if (!args) return;
      try {
        inform("User updated tasks:\n" + apply(args, ctx).text);
      } catch (error) {
        ctx.ui.notify(noticeText("Todo", errorText(error)), "error");
      }
    },
  });

  function shortcut(input: string, ctx: ExtensionContext): Args | undefined {
    const match = /^(start|done) (\d+)$/.exec(input);
    const task = match && tasks.get(Number(match[2]));
    if (!match || !task || !isOpen(task)) {
      ctx.ui.notify("Use /todo start <id> or /todo done <id> with an open task.", "error");
      return;
    }
    return { action: match[1] === "start" ? "start" : "done", id: task.id };
  }
  async function menu(ctx: ExtensionContext): Promise<Args | undefined> {
    const items = openTasks(tasks);
    if (!items.length) {
      ctx.ui.notify("No open tasks.");
      return;
    }
    const selected = await ctx.ui.select("Tasks", items.map(line));
    const task = items.find((t) => line(t) === selected);
    if (!task) return;
    const args = await chooseAction(task, ctx, tasks.resting);
    if (tasks.get(task.id) !== task) {
      ctx.ui.notify("Task changed. Open /todo again.", "warning");
      return;
    }
    return args;
  }
  const tool = defineTool<typeof parameters, { expanded?: string }>({
    name: "todo",
    label: "Todo",
    promptSnippet: "Track multi-step work",
    promptGuidelines: [
      "Use todo for 3+ steps or requested checklists. Batch all items with the first work call. Mark verified tasks done by id. Never use a separate turn.",
    ],
    description:
      "init: replace the current objective with tasks ([] clears). add: append only within this objective. Both accept phase. block (waiting) and fail (attempt failed) need reason. Use start before done for either. Stopping the active task with block, fail or cancel leaves work idle until start. rename needs title. update batches edits. list: open unless history=true.",
    parameters,
    outputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    executionMode: "sequential",
    renderCall(args, theme) {
      return new Text(
        toolHeader(theme, "todo", args.action, args.id ? String(args.id) : undefined),
        0,
        0,
      );
    },
    renderResult(result, options, _theme, ctx) {
      if (!options.expanded && !ctx.isError) return new Container();
      return new Text(
        (!ctx.isError && result.details?.expanded) ||
          result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        0,
        0,
      );
    },
    async execute(_callId, args, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const { text, data, expanded } = apply(args, ctx);
      return {
        content: [{ type: "text", text }],
        details: expanded ? { expanded } : {},
        structuredContent: structuredClone(data),
      };
    },
  });

  pi.registerTool(acceptNullForOptionalArguments(tool));
}
