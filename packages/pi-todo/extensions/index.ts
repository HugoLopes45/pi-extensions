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
  isOpen,
  openTasks,
  outputSchema,
  parameters,
  replay,
  update,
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

async function chooseAction(task: Task, ctx: ExtensionContext): Promise<Args | undefined> {
  const { id, title } = task;
  const choice = await ctx.ui.select(title, ["Start", "Mark done", "Rename", "Cancel task"]);
  switch (choice) {
    case undefined:
      return;
    case "Start":
      return { action: "start", id };
    case "Mark done":
      return { action: "done", id };
    case "Cancel task":
      return { action: "cancel", id };
    case "Rename": {
      const name = await ctx.ui.editor("Rename task", title);
      if (name !== undefined) return { action: "rename", id, title: name };
    }
  }
}

export default function todo(pi: ExtensionAPI) {
  const tasks = new Map<number, Task>();
  let valid = true;
  function restore(_event: unknown, ctx: ExtensionContext) {
    tasks.clear();
    valid =
      ctx.sessionManager
        .getBranch()
        .every(
          (entry) =>
            entry.type !== "custom" || entry.customType !== key || replay(tasks, entry.data),
        ) && [...tasks.values()].filter((task) => task.status === "active").length <= 1;
    if (!valid) {
      tasks.clear();
      if (ctx.hasUI) ctx.ui.notify(invalidJournal, "error");
    }
    show(ctx, key, tasks);
  }
  pi.on("session_start", restore);
  pi.on("session_tree", restore);

  let cycle: { roundsLeft: number; mutations: number; nudges: number } | undefined;
  pi.on("before_agent_start", (event) => {
    cycle =
      event.messageType === "user" && valid
        ? {
            roundsLeft: [...tasks.values()].some(isOpen) ? 0 : 3,
            mutations: 0,
            nudges: 0,
          }
        : undefined;
  });
  pi.on("tool_result", (event) => {
    if (!cycle || event.isError) return;
    if (["bash", "edit", "write", "ast_edit", "eval"].includes(event.toolName)) cycle.mutations++;
  });
  pi.on("turn_end", (event, ctx) => {
    if (!cycle || event.outcome !== "completed" || !event.toolResults.length) return;
    if (cycle.roundsLeft) {
      if (!event.toolResults.some((result) => !result.isError)) return;
      if (--cycle.roundsLeft || !pi.getActiveTools().includes("todo")) return;
      if (
        ctx.sessionManager
          .getBranch()
          .some((entry) => entry.type === "custom_message" && entry.customType === hintKey)
      )
        return;
      return reminder(
        event,
        hintKey,
        "Track remaining steps with todo alongside your next call. Skip if nearly done.",
      );
    }
    return progressReminder(event, cycle);
  });
  function progressReminder(event: TurnEndEvent, budget: { mutations: number; nudges: number }) {
    if (budget.mutations < 12 || budget.nudges >= 2 || !pi.getActiveTools().includes("todo"))
      return;
    budget.mutations = 0;
    const work = openTasks(tasks).filter((task) => task.status !== "blocked");
    const [active] = work;
    if (!active) return;
    budget.nudges++;
    return reminder(
      event,
      "hl-todo-progress",
      `Tasks still open: ${work.length}. If verified, use todo {"action":"done","id":${active.id}} alongside your next action.\n${work.slice(0, 2).map(line).join("\n")}`,
    );
  }
  function inform(content: string) {
    pi.sendMessage({ customType: key, content, display: false }, { triggerTurn: false });
  }
  pi.on("session_compact", () => {
    if (!pi.getActiveTools().includes("todo")) return;
    const content = recoveryNote(tasks);
    if (content) inform(content);
  });
  function apply(args: Args, ctx: ExtensionContext) {
    if (cycle) {
      cycle.roundsLeft = 0;
      cycle.mutations = 0;
    }
    if (!valid) throw new Error(invalidJournal);
    const result = update(tasks, args);
    if (args.action === "list") return page(result, args.offset, args.history);
    pi.appendEntry(key, result);
    if (cycle) cycle.nudges = 0;
    for (const task of result) tasks.set(task.id, task);
    show(ctx, key, tasks);
    return {
      text: acknowledgement(result, args.action),
      data: { tasks: result },
    };
  }
  pi.registerCommand("todo", {
    description: "View tasks or change one: /todo start|done <id>",
    async handler(input, ctx) {
      if (!valid) {
        ctx.ui.notify(invalidJournal, "error");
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
    if (!tasks.size) {
      ctx.ui.notify("No tasks.");
      return;
    }
    const items = [...tasks.values()];
    const selected = await ctx.ui.select("Tasks", items.map(line));
    const task = items.find((t) => line(t) === selected);
    if (!task || !isOpen(task)) return;
    const args = await chooseAction(task, ctx);
    if (tasks.get(task.id) !== task) {
      ctx.ui.notify("Task changed. Open /todo again.", "warning");
      return;
    }
    return args;
  }
  const tool = defineTool({
    name: "todo",
    label: "Todo",
    promptSnippet: "Track multi-step work",
    promptGuidelines: [
      "Use todo for 3+ steps or requested checklists. Batch all items with the first work call. Mark verified tasks done by id. Never use a separate turn.",
    ],
    description:
      "add: tasks, optional phase; auto-advances. block needs reason, rename needs title. update batches edits. list: open unless history=true.",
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
        result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        0,
        0,
      );
    },
    async execute(_callId, args, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const { text, data } = apply(args, ctx);
      return {
        content: [{ type: "text", text }],
        details: {},
        structuredContent: structuredClone(data),
      };
    },
  });

  pi.registerTool(acceptNullForOptionalArguments(tool));
}
