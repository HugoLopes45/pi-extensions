import {
  createBashToolDefinition,
  defineTool,
  type ExtensionAPI,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { defineLayeredSettings } from "pi-hl-utils/layered-settings";
import { acceptNullForOptionalArguments } from "pi-hl-utils/null-optional-arguments";
import { Type } from "typebox";

import { start, backend, status, tail, foreground, owned, stop } from "../src/job.js";
import { key as namespace, monitor } from "../src/monitor.js";
const defaults = { afterSeconds: 30 };
const config = defineLayeredSettings({
  namespace,
  label: "Background",
  defaults,
  schema: Type.Object(
    {
      afterSeconds: Type.Optional(Type.Number({ minimum: 0.01, maximum: 86400 })),
    },
    { additionalProperties: false },
  ),
});

class Promoted extends Error {}
function message(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}
export default function background(pi: ExtensionAPI) {
  const jobs: (string | undefined)[] = [];
  let observer: ReturnType<typeof monitor> | undefined;
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user") observer?.newPrompt();
  });
  pi.on("session_shutdown", () => {
    observer?.dispose();
    observer = undefined;
  });
  const pending = new Map<string, () => void>();
  const nested = new Set<string>();
  pi.on("tool_call", (event) => {
    if (event.toolName === "bash" && event.parentToolCallId) nested.add(event.toolCallId);
  });
  pi.on("tool_result", (event) => {
    nested.delete(event.toolCallId);
  });
  pi.registerShortcut("alt+g", {
    description: "Move foreground Bash to the background",
    handler: () => {
      pending.values().next().value?.();
    },
  });
  pi.on("session_start", (_event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    jobs.length = 0;
    observer = monitor(pi, ctx);
    for (const entry of ctx.sessionManager.getEntries()) {
      if (
        entry.type === "custom" &&
        entry.customType === namespace &&
        typeof entry.data === "string"
      ) {
        const dir = owned(entry.data, session) ? entry.data : undefined;
        jobs.push(dir);
        if (dir) observer.track(dir, jobs.length, true);
      }
    }
    const bash = pi.getAllTools().find((tool) => tool.name === "bash");
    if (!bash?.sourceInfo.path.startsWith("builtin:")) return;
    const timeout = backend();
    if (!timeout) {
      ctx.ui.notify(
        "Background disabled: install tmux and GNU coreutils (timeout or gtimeout). Bash is unchanged.",
        "warning",
      );
      return;
    }
    const native = createBashToolDefinition(ctx.cwd);
    const wrapper = defineTool({
      ...native,
      parameters: Type.Object({
        ...native.parameters.properties,
        background: Type.Optional(
          Type.Boolean({
            description:
              "Start a long command in the background immediately. Use background to inspect the job.",
          }),
        ),
      }),
      async execute(id, args, signal, update, context) {
        const settings = pi.getSettings();
        const { shellPath, shellCommandPrefix } = settings;
        const raw = namespace in settings ? settings[namespace] : {};
        const after = config.parseOptions(raw, "global").afterSeconds ?? defaults.afterSeconds;
        const operations: BashOperations = {
          async exec(command, cwd, opts) {
            const dir = start(session, command, cwd, opts, shellPath ?? "/bin/bash", timeout);
            if (!args.background) {
              const move = Promise.withResolvers<void>();
              pending.set(id, move.resolve);
              const timer = setTimeout(move.resolve, after * 1000);
              try {
                const exitCode = await foreground(dir, opts, move.promise);
                if (exitCode !== undefined) {
                  if (exitCode === 124 && opts.timeout) throw new Error("timeout:" + opts.timeout);
                  return { exitCode };
                }
              } finally {
                clearTimeout(timer);
                pending.delete(id);
              }
            }
            pi.appendEntry(namespace, dir);
            observer?.track(dir, jobs.push(dir));
            throw new Promoted("Background #" + jobs.length + " running");
          },
        };
        const tool = createBashToolDefinition(context.cwd, {
          ...(shellCommandPrefix ? { commandPrefix: shellCommandPrefix } : {}),
          ...(shellPath ? { shellPath } : {}),
          ...(nested.has(id) ? {} : { operations }),
        });
        try {
          return await tool.execute(id, args, signal, update, context);
        } catch (error) {
          if (error instanceof Promoted) return message(error.message);
          throw error;
        }
      },
    });
    pi.registerTool(acceptNullForOptionalArguments(wrapper));
  });
  function list() {
    return jobs.map((path, i) => "#" + (i + 1) + " " + (path ? status(path) : "unavailable"));
  }
  function details(dir: string) {
    return status(dir) + " " + dir + "/output\n" + tail(dir);
  }
  pi.registerCommand("bg", {
    description: "View background output or stop a running job",
    async handler(_args, ctx) {
      const rows = list();
      if (!rows.length) {
        ctx.ui.notify("No background jobs");
        return;
      }
      const selected = await ctx.ui.select("Background", rows);
      if (!selected) return;
      const dir = jobs[rows.indexOf(selected)];
      if (!dir) return;
      if (
        status(dir) === "running" &&
        (await ctx.ui.select(selected, ["Show output", "Stop"])) === "Stop"
      ) {
        if (await ctx.ui.confirm("Stop job?", selected)) stop(dir);
        return;
      }
      ctx.ui.notify(details(dir));
    },
  });
  const tool = defineTool({
    name: "background",
    label: "Background",
    description: "List jobs, get the output for an id, or stop that job with stop:true.",
    parameters: Type.Object({
      id: Type.Optional(Type.Integer({ minimum: 1 })),
      stop: Type.Optional(Type.Boolean()),
    }),
    execute(_id, { id, stop: cancel }) {
      const dir = id ? jobs[id - 1] : undefined;
      if (!dir && (id || cancel))
        throw new Error("Unknown background job. List jobs before selecting an id.");
      if (dir && cancel) stop(dir);
      const text = dir ? details(dir) : list().join("\n") || "No background jobs";
      return Promise.resolve(message(text));
    },
  });
  pi.registerTool(acceptNullForOptionalArguments(tool));
}
