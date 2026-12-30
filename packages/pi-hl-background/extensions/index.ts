import {
  createBashToolDefinition,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { errorCode, errorText } from "pi-hl-utils/errors";
import { defineLayeredSettings } from "pi-hl-utils/layered-settings";
import { acceptNullForOptionalArguments } from "pi-hl-utils/null-optional-arguments";
import { registerSteering, subscribeSteering, hasSteering } from "pi-hl-utils/steering";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import {
  supervisor,
  clean,
  expired,
  status,
  tail,
  foreground,
  owned,
  unusable,
  stop,
  type Options,
} from "../src/job.js";
import { key as namespace, monitor } from "../src/monitor.js";
const defaults = { afterSeconds: 30, maxJobs: 16 };
const config = defineLayeredSettings({
  namespace,
  label: "Background",
  defaults,
  schema: Type.Object(
    {
      maxJobs: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
      afterSeconds: Type.Optional(Type.Number({ minimum: 0.01, maximum: 86400 })),
    },
    { additionalProperties: false },
  ),
});

const labelOptions = {
  minLength: 1,
  maxLength: 64,
  description: "Short non-sensitive job name for /bg, such as Run tests. Omit arguments and paths.",
};
// Keep Unicode properties out of provider-facing schemas.
const labelSchema = Type.String({
  ...labelOptions,
  pattern: "^\\p{Zs}*[^\\p{Cc}\\p{Cf}\\p{Z}][^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]*$",
});
const savedJob = Type.Object({
  dir: Type.String(),
  label: Type.Optional(labelSchema),
});
function validateLabel(label?: string) {
  if (label !== undefined && (!Value.Check(labelSchema, label) || !visibleWidth(label.trim())))
    throw new Error("Provide a single-line job label (1-64 characters).");
}

const jobSchema = Type.Object({
  id: Type.Integer(),
  log_path: Type.String(),
  reason: Type.Union([
    Type.Literal("requested"),
    Type.Literal("threshold"),
    Type.Literal("shortcut"),
    Type.Literal("steer"),
  ]),
});
type Job = Static<typeof jobSchema>;
class Promoted extends Error {
  constructor(
    readonly job: Job,
    readonly output: string,
  ) {
    super(
      `Background #${job.id} running (${job.reason}). Do not poll. Continue independent work. Use background for output or to stop this job.`,
    );
  }
}
function shellOptions(commandPrefix: string | undefined, shellPath: string | undefined) {
  return {
    ...(commandPrefix ? { commandPrefix } : {}),
    ...(shellPath ? { shellPath } : {}),
  };
}
function message(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}
export default function background(pi: ExtensionAPI) {
  registerSteering(pi);
  const worker = supervisor();
  const jobs: (Static<typeof savedJob> | undefined)[] = [];
  let observer: ReturnType<typeof monitor> | undefined;
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user") observer?.invalidate();
  });
  pi.on("input", (event) => {
    if (event.streamingBehavior) observer?.invalidate();
  });
  pi.on("session_tree", () => observer?.invalidate());
  pi.on("agent_start", () => observer?.start());
  pi.on("agent_before_settle", (event) => observer?.beforeSettle(event));
  pi.on("agent_settled", (event) => observer?.settled(event.aborted));
  pi.on("session_shutdown", () => {
    worker.dispose();
    observer?.dispose();
    observer = undefined;
  });
  const pending = new Map<string, () => void>();
  async function wait(
    id: string,
    session: string,
    dir: string,
    opts: Options,
    background: boolean | undefined,
    after: number,
  ) {
    const move = Promise.withResolvers<void>();
    let reason: Job["reason"] = background ? "requested" : "threshold";
    function promote(cause: Job["reason"]) {
      reason = cause;
      move.resolve();
    }
    pending.set(id, () => promote("shortcut"));
    const unsubscribe = subscribeSteering(session, () => promote("steer"));
    if (hasSteering(session)) promote("steer");
    // Let immediate shell failures return as ordinary tool results.
    const timer =
      background === false ? undefined : setTimeout(move.resolve, background ? 150 : after * 1000);
    try {
      const code = await foreground(dir, opts, move.promise);
      return code ?? reason;
    } finally {
      unsubscribe();
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  const nested = new Set<string>();
  pi.on("tool_call", (event) => {
    if (event.toolName === "bash" && event.parentToolCallId) nested.add(event.toolCallId);
  });
  pi.on("tool_result", (event) => {
    nested.delete(event.toolCallId);
  });
  function moveForeground(ctx: ExtensionContext) {
    const move = pending.values().next().value;
    if (move) move();
    else ctx.ui.notify("No direct Bash call to move. Run long commands outside codemode.");
  }
  pi.registerShortcut("alt+g", {
    description: "Move foreground Bash to the background",
    handler: moveForeground,
  });
  function restoreJob(
    observer: ReturnType<typeof monitor>,
    session: string,
    id: number,
    job: Static<typeof savedJob>,
  ) {
    try {
      const reason = unusable(job.dir, session);
      if (reason) observer.unusable(job.dir, id, reason);
      if (!owned(job.dir, session)) return;
      jobs[id - 1] = job;
      observer.track(job.dir, id, undefined, job.label);
    } catch (error) {
      if (errorCode(error) === "ENOENT") observer.missingLog(job.dir, id);
      else observer.unavailable(id, errorText(error));
    }
  }
  function restore(ctx: ExtensionContext, session: string) {
    jobs.length = 0;
    const observer = monitor(pi, ctx);
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== namespace) continue;
      // Every saved job owns its session-wide number, even when its log cannot be opened.
      const data = typeof entry.data === "string" ? { dir: entry.data } : entry.data;
      const id = jobs.push(undefined);
      if (Value.Check(savedJob, data)) restoreJob(observer, session, id, data);
    }
    observer.finishRestore();
    return observer;
  }
  pi.on("session_start", (_event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    const current = restore(ctx, session);
    observer = current;
    const bash = pi.getAllTools().find((tool) => tool.name === "bash");
    if (!bash?.sourceInfo.path.startsWith("builtin:")) return;
    if (process.platform === "win32" || process.versions.bun) return;
    const native = createBashToolDefinition(ctx.cwd);
    if (!native.outputSchema)
      throw new Error("Background requires Pi's structured Bash output schema.");
    const reserved = new Set<symbol>();
    const wrapper = defineTool({
      ...native,
      promptGuidelines: [
        ...(native.promptGuidelines ?? []),
        "Use bash directly for long commands, not inside codemode. Set background: true for independent work, false with a timeout when you need the result next. Omit for automatic handoff.",
      ],
      outputSchema: Type.Union([
        native.outputSchema,
        Type.Object({ background: jobSchema, output: Type.String() }),
      ]),
      parameters: Type.Object({
        ...native.parameters.properties,
        label: Type.Optional(Type.String(labelOptions)),
        background: Type.Optional(
          Type.Boolean({
            description:
              "True requests early handoff; false disables timed handoff; omit for automatic handoff. Steering or /bg now can still move a managed command.",
          }),
        ),
      }),
      async execute(id, args, signal, update, context) {
        validateLabel(args.label);
        const settings = pi.getSettings();
        const { shellPath, shellCommandPrefix } = settings;
        const raw = namespace in settings ? settings[namespace] : {};
        const { afterSeconds: after, maxJobs } = {
          ...defaults,
          ...config.parseOptions(raw, "global"),
        };
        const direct = !nested.has(id);
        const full = direct && current.size() + reserved.size >= maxJobs;
        const managed = direct && !full;
        if (full && args.background)
          throw new Error("Background job limit reached. Wait for a job to finish or stop one.");
        // A steer can change the request while the command is still in the foreground.
        const started = current.revision();
        const slot = Symbol();
        const operations: BashOperations = {
          async exec(command, cwd, opts) {
            const dir = await worker.start(session, command, cwd, opts, shellPath);
            const result = await wait(id, session, dir, opts, args.background, after);
            if (typeof result === "number") return { exitCode: result };
            const saved = args.label ? { dir, label: args.label } : { dir };
            pi.appendEntry(namespace, args.label ? saved : dir);
            const job = {
              id: jobs.push(saved),
              reason: result,
              log_path: dir + "/output",
            };
            reserved.delete(slot);
            current.track(dir, job.id, started, args.label);
            throw new Promoted(job, tail(dir));
          },
        };
        const tool = createBashToolDefinition(context.cwd, {
          ...shellOptions(shellCommandPrefix, shellPath),
          ...(managed ? { operations } : {}),
        });
        if (!managed) return tool.execute(id, args, signal, update, context);
        // Reserve before the worker starts, not when it becomes eligible for promotion.
        reserved.add(slot);
        try {
          return await tool.execute(id, args, signal, update, context);
        } catch (error) {
          if (error instanceof Promoted)
            return {
              ...message([error.message, error.output].filter(Boolean).join("\n")),
              structuredContent: {
                background: error.job,
                output: error.output,
              },
            };
          throw error;
        } finally {
          reserved.delete(slot);
        }
      },
    });
    pi.registerTool(acceptNullForOptionalArguments(wrapper));
  });
  function readStatus(dir: string, id: number) {
    try {
      const state = status(dir);
      const problem = observer?.problem(id);
      const text =
        state === "running" && problem ? state + " · monitoring lost: " + problem : state;
      return { state, text };
    } catch (error) {
      return { state: undefined, text: "unavailable: " + errorText(error) };
    }
  }
  function list() {
    return jobs.map(
      (job, i) =>
        "#" +
        (i + 1) +
        " " +
        (job ? readStatus(job.dir, i + 1).text : "unavailable") +
        (job?.label ? " · " + job.label : ""),
    );
  }
  function details(dir: string, id: number, reader: "user" | "agent") {
    // Reading a finished job in the UI must not consume the agent's notification.
    if (reader === "user") observer?.refresh(id);
    const { state, text: result } = readStatus(dir, id);
    let output: string | undefined;
    try {
      output = tail(dir);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    if (reader === "agent" && state && state !== "running") observer?.seen(dir, id);
    if (output === undefined) return result + " (output unavailable)";
    return result + " " + dir + "/output\n" + output;
  }
  function remove(dir: string, index: number, ctx: ExtensionContext) {
    const session = ctx.sessionManager.getSessionId();
    const missing = unusable(dir, session) === "missing";
    if ((!missing && !owned(dir, session)) || status(dir) === "running") return;
    observer?.seen(dir, index + 1);
    if (!missing) clean(dir);
    jobs[index] = undefined;
  }
  pi.registerCommand("bg", {
    description: "View or stop jobs. Use /bg now to move foreground Bash to the background.",
    async handler(args, ctx) {
      if (args.trim() === "now") return moveForeground(ctx);
      await showJobs(ctx);
    },
  });
  function chooseAction(ctx: ExtensionContext, selected: string, state: string | undefined) {
    if (!state) return "Show output";
    if (state === expired) return ctx.ui.select(selected, ["Show output", "Stop", "Remove"]);
    return ctx.ui.select(selected, ["Show output", state === "running" ? "Stop" : "Remove"]);
  }
  async function showJobs(ctx: ExtensionContext) {
    const rows = list();
    if (!rows.length) {
      ctx.ui.notify("No background jobs");
      return;
    }
    const selected = await ctx.ui.select("Background", rows);
    if (!selected) return;
    const index = rows.indexOf(selected);
    const job = jobs[index];
    if (!job) return;
    const { dir } = job;
    const { state } = readStatus(dir, index + 1);
    const action = await chooseAction(ctx, selected, state);
    if (action === "Show output") ctx.ui.notify(details(dir, index + 1, "user"));
    if (action === "Stop" && (await ctx.ui.confirm("Stop job?", selected))) stop(dir);
    const question =
      state === expired
        ? "Remove job? Its command may still be running."
        : "Remove finished job and log?";
    if (action === "Remove" && (await ctx.ui.confirm(question, selected))) {
      remove(dir, index, ctx);
    }
  }
  const tool = defineTool({
    name: "background",
    label: "Background",
    description: "List jobs, get the output for an id, or stop that job with stop:true.",
    parameters: Type.Object({
      id: Type.Optional(Type.Integer({ minimum: 1 })),
      stop: Type.Optional(Type.Boolean()),
    }),
    execute(_id, { id, stop: cancel }) {
      if (!id && !cancel)
        return Promise.resolve(message(list().join("\n") || "No background jobs"));
      const dir = id ? jobs[id - 1]?.dir : undefined;
      if (!dir || !id) throw new Error("Unknown background job. List jobs before selecting an id.");
      if (cancel) stop(dir);
      return Promise.resolve(message(details(dir, id, "agent")));
    },
  });
  pi.registerTool(acceptNullForOptionalArguments(tool));
}
