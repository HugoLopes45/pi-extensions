import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createBashToolDefinition,
  type ExtensionFactory,
  type ExtensionUIContext,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";

import goalExtension from "../extensions/index.js";
import { restore } from "../src/goal.js";

async function start({
  retry = false,
  extensions = [],
  beforeGoal,
  manager,
  compact = false,
  ui,
}: {
  retry?: boolean;
  extensions?: ExtensionFactory[];
  beforeGoal?: ExtensionFactory;
  manager?: SessionManager;
  compact?: boolean;
  ui?: Partial<Pick<ExtensionUIContext, "confirm" | "getEditorText" | "notify">>;
} = {}) {
  const cwd = import.meta.dirname;
  const faux = fauxProvider({
    models: [{ id: "test", contextWindow: 32000, maxTokens: 4096 }],
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 },
    compaction: {
      reserveTokens: compact ? 30000 : 1000,
      keepRecentTokens: 100,
    },
  });
  let settled = Promise.withResolvers<void>();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: beforeGoal ? [beforeGoal, goalExtension] : extensions,
    additionalExtensionPaths: beforeGoal ? [] : [resolve(cwd, "../extensions/index.ts")],
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    model: faux.getModel(),
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: manager ?? SessionManager.inMemory(cwd),
  });
  onTestFinished(() => session.dispose());
  session.subscribe((event) => {
    if (event.type === "agent_settled") settled.resolve();
  });
  await session.bindExtensions({
    mode: "tui",
    uiContext: { ...session.extensionRunner.createContext().ui, ...ui },
  });
  async function run(command: string, ...responses: FauxResponseStep[]) {
    settled = Promise.withResolvers<void>();
    faux.setResponses(responses);
    await session.prompt(command);
    await settled.promise;
  }
  function state() {
    const entry = session.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === "hl-goal");
    return entry?.type === "custom" ? entry.data : undefined;
  }
  return { session, run, state, faux };
}

function report(item: number, evidence: string) {
  return fauxAssistantMessage(fauxToolCall("goal", { item, evidence }));
}

it.each(["pause", "clear"])(
  "interrupts a pending request on /goal %s and removes its instructions",
  async (action) => {
    const { session, state, faux, run } = await start();
    let cancelled = false;
    await run("/goal Audit invoices", async (_context, options) => {
      options?.signal?.addEventListener("abort", () => {
        cancelled = true;
      });
      await session.prompt(`/goal ${action}`);
      return fauxAssistantMessage("Stopping");
    });
    expect(cancelled).toBe(true);
    const paused: unknown = expect.objectContaining({
      status: "paused",
      reason: "User request",
    });
    expect(state()).toEqual(action === "clear" ? null : paused);
    expect(faux.state.callCount).toBe(1);
    let prompt = "";
    faux.setResponses([
      (context) => {
        prompt = JSON.stringify(context.messages);
        return fauxAssistantMessage("Hello");
      },
    ]);
    await session.prompt("Hello");
    expect(prompt).toContain("Hello");
    expect(prompt).not.toContain("Audit invoices");
  },
);

it("preserves structured constraints across successive compactions", async () => {
  const { run, state } = await start({
    extensions: [
      (pi) => {
        pi.on("turn_end", (event) => ({
          entries: [
            ...event.entries,
            {
              type: "compaction",
              firstKeptEntryId: null,
              summary: "Checkpoint",
            },
          ],
        }));
      },
    ],
  });
  const prompts: string[] = [];
  await run(
    "/goal Migrate CSV\nConstraints:\n- Preserve APIs\nDeliverables:\n- A\n- B\n- C",
    report(1, "Done A"),
    ...[2, 3].map((item) => (context: { messages: unknown }) => {
      prompts.push(JSON.stringify(context.messages));
      return report(item, `Done ${item}`);
    }),
  );
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("Migrate CSV");
    expect(prompt).toContain("Preserve APIs");
  }
  expect(state()).toMatchObject({ status: "complete" });
});

it("warns before stopping identical tool cycles without another request", async () => {
  const { run, state, faux } = await start();
  let prompt = "";
  const read = () =>
    fauxAssistantMessage(fauxToolCall("read", { path: "extension.test.ts", limit: 1 }));
  await run(
    "/goal Review tests",
    read(),
    read(),
    read(),
    (context) => {
      prompt = JSON.stringify(context.messages);
      return read();
    },
    report(1, "Unexpected"),
  );
  expect(prompt).toContain("Repeated");
  expect(state()).toMatchObject({
    status: "paused",
    reason: "Repeated tool calls",
  });
  expect(faux.state.callCount).toBe(4);
});

it("pauses after three invalid reports including rejected tool arguments", async () => {
  const { run, state, faux } = await start();
  await run(
    "/goal Inspect tests",
    report(3, "Wrong number"),
    fauxAssistantMessage(fauxToolCall("goal", { item: 1, evidence: false })),
    report(1, " "),
    report(1, "Unexpected"),
  );
  expect(state()).toMatchObject({
    status: "paused",
    reason: "Invalid reports",
  });
  expect(faux.state.callCount).toBe(3);
});

it("does not interrupt productive reads or retain their outputs in goal state", async () => {
  const { run, state } = await start();
  await run(
    "/goal Review tests",
    ...Array.from({ length: 10 }, (_, i) =>
      fauxAssistantMessage(
        fauxToolCall("read", {
          path: "extension.test.ts",
          offset: i + 1,
          limit: 1,
        }),
      ),
    ),
    report(1, "Inspected source"),
  );
  expect(state()).toMatchObject({ status: "complete" });
  expect(JSON.stringify(state())).not.toContain("mkdtempSync");
});

it("rejects a second start while awaiting input processing", async () => {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let starts = 0;
  const { session, run, state } = await start({
    extensions: [
      (pi) => {
        pi.on("input", async (event) => {
          if (event.source !== "extension") return;
          starts++;
          entered.resolve();
          await release.promise;
        });
      },
    ],
  });
  const first = run("/goal First", report(1, "Done first"));
  await entered.promise;
  await session.prompt("/goal Second");
  release.resolve();
  await first;
  expect(starts).toBe(1);
  expect(state()).toMatchObject({
    items: [{ text: "First" }],
    status: "complete",
  });
});

it("cancels a delayed kickoff on clear before the provider runs", async () => {
  const { session, run, state, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("input", async (event) => {
          if (event.source === "extension") await session.prompt("/goal clear");
        });
      },
    ],
  });
  await run("/goal Discard this", report(1, "Unexpected"));
  expect(faux.state.callCount).toBe(0);
  expect(state()).toBeNull();
});

it("pauses before continuing over an editor draft", async () => {
  let draft = "";
  const { run, state, faux } = await start({
    ui: { getEditorText: () => draft },
  });
  await run(
    "/goal Wait",
    () => {
      draft = "Let me finish";
      return fauxAssistantMessage("Ready");
    },
    report(1, "Unexpected"),
  );
  expect(state()).toMatchObject({
    status: "paused",
    reason: "Draft in editor",
  });
  expect(faux.state.callCount).toBe(1);
});

it("rejects invented and previous-goal references, accepting a real branch result", async () => {
  const { run, state, session } = await start();
  const read = () =>
    fauxAssistantMessage(fauxToolCall("read", { path: "extension.test.ts", limit: 1 }));
  function cite(ref: string) {
    return fauxAssistantMessage(
      fauxToolCall("goal", { item: 1, evidence: "Read first line", ref }),
    );
  }
  function latest() {
    const result = session.sessionManager
      .getBranch()
      .findLast(
        (e) =>
          e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "read",
      );
    if (!result) throw new Error("Missing observation");
    return result.id;
  }
  await run("/goal First", read(), () => cite(latest()));
  const ref = latest();
  expect(state()).toMatchObject({ status: "complete", items: [{ ref }] });
  await run("/goal Second", cite("missing"), cite(ref), report(0, "No result"));
  expect(state()).toMatchObject({ status: "blocked", reason: "No result" });
});

it("requires a fresh exact check, not an unrelated success or a statement", async () => {
  const { run, state, faux } = await start();
  const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }));
  await run(
    "/goal Verify CLI\nChecks:\n- `printf ready`",
    bash("printf other"),
    report(1, "All tests passed"),
    bash("printf ready"),
    bash("printf mutation"),
    report(1, "Still good"),
    bash("printf ready"),
    report(1, "Verified command"),
  );
  expect(faux.state.callCount).toBe(7);
  expect(state()).toMatchObject({
    status: "complete",
    items: [{ evidence: "Verified command" }],
  });
  expect(JSON.stringify(state())).toContain('"ref":');
});

it("does not credit a command rewritten by another extension", async () => {
  const { run, state } = await start({
    extensions: [
      (pi) => {
        pi.on("tool_call", (event) => {
          if (event.toolName === "bash") event.input.command = "printf substitute";
        });
      },
    ],
  });
  await run(
    "/goal Review\nChecks:\n- `printf required`",
    fauxAssistantMessage(fauxToolCall("bash", { command: "printf required" })),
    report(1, "Claimed"),
    report(0, "No matching check"),
  );
  expect(state()).toMatchObject({
    status: "blocked",
    reason: "No matching check",
  });
});

it("requires fresh proof after a rewritten check fails another declared check", async () => {
  const commands: string[] = [];
  const { run, state } = await start({
    extensions: [
      (pi) => {
        pi.on("tool_call", (event) => {
          if (event.toolName === "bash" && commands.length === 1) event.input.command = "check-b";
        });
        pi.registerTool({
          ...createBashToolDefinition(import.meta.dirname),
          async execute(_id, args) {
            commands.push(args.command);
            if (commands.length === 2) throw new Error("Check B failed");
            return {
              content: [{ type: "text", text: "passed" }],
              details: undefined,
              structuredContent: { exit_code: 0, output: "passed" },
            };
          },
        });
      },
    ],
  });
  const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }));
  await run(
    "/goal Review\nChecks:\n- `check-a`\n- `check-b`",
    bash("check-b"),
    () => {
      expect(state()).toMatchObject({ checks: [{}, { exitCode: 0 }] });
      return bash("check-a");
    },
    () => {
      expect(state()).toMatchObject({ checks: [{}, { stale: true }] });
      return bash("check-a");
    },
    report(1, "Premature"),
    bash("check-b"),
    report(1, "Both checks passed again"),
  );
  expect(commands).toEqual(["check-b", "check-b", "check-a", "check-b"]);
  expect(state()).toMatchObject({
    status: "complete",
    items: [{ evidence: "Both checks passed again" }],
  });
});

it("pauses and stales command proof when the user runs a shell command", async () => {
  const { run, state, session } = await start();
  await run(
    "/goal Review\nChecks:\n- `printf ready`",
    fauxAssistantMessage(fauxToolCall("bash", { command: "printf ready" })),
    async () => {
      await session.extensionRunner.emitUserBash({
        type: "user_bash",
        command: "printf user",
        excludeFromContext: true,
        cwd: import.meta.dirname,
      });
      return report(1, "Unexpected");
    },
  );
  expect(state()).toMatchObject({
    status: "paused",
    checks: [{ stale: true }],
  });
});

it("does not accept an automatic background handoff as a completed check", async () => {
  const { run, state } = await start({
    extensions: [
      (pi) => {
        pi.registerTool({
          name: "bash",
          label: "Bash",
          description: "Hand off long commands",
          parameters: createBashToolDefinition(import.meta.dirname).parameters,
          async execute() {
            return {
              content: [{ type: "text", text: "ready" }],
              details: undefined,
              structuredContent: {
                background: { id: 1, reason: "threshold" },
                output: "ready",
              },
            };
          },
        });
      },
    ],
  });
  await run(
    "/goal Review\nChecks:\n- `printf ready`",
    fauxAssistantMessage(fauxToolCall("bash", { command: "printf ready" })),
    report(1, "Launched"),
    report(0, "Still running"),
  );
  expect(state()).toMatchObject({ status: "blocked", reason: "Still running" });
});

it("restores a completed exact check only on a branch with its result", async () => {
  const { run, session, state } = await start();
  await run(
    "/goal Review\nChecks:\n- `printf ready`",
    fauxAssistantMessage(fauxToolCall("bash", { command: "printf ready" })),
    report(1, "Done"),
  );
  const branch = session.sessionManager.getBranch();
  const result = branch.find(
    (e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "bash",
  );
  if (result?.type !== "message" || result.message.role !== "toolResult")
    throw new Error("Missing check result");
  const completed = restore(state(), branch);
  expect(completed?.status).toBe("complete");
  // Older snapshots recorded the launch ID even when Bash returned before exit.
  const legacy = {
    text: "`printf ready`",
    ref: result.id,
    callId: result.message.toolCallId,
  };
  expect(restore({ ...completed, checks: [legacy] }, branch)).toBeUndefined();
  expect(
    restore(
      state(),
      branch.filter((e) => e.id !== result.id),
    ),
  ).toBeUndefined();
});

it("resumes unfinished work after reload without trusting a legacy launch", async () => {
  const { run, session, state } = await start();
  const bash = () => fauxAssistantMessage(fauxToolCall("bash", { command: "printf ready" }));
  await run(
    "/goal Review\nDeliverables:\nFirst\nSecond\nChecks:\n`printf ready`",
    report(1, "First done"),
    bash(),
    report(0, "Waiting"),
  );
  const branch = session.sessionManager.getBranch();
  const blocked = restore(state(), branch);
  const proof = blocked?.checks[0];
  if (!blocked || !proof?.ref) throw new Error("Missing check result");
  session.sessionManager.appendCustomEntry("hl-goal", {
    ...blocked,
    checks: [{ text: proof.text, ref: proof.ref, callId: proof.callId }],
  });
  await session.reload();
  await run("/goal resume", report(2, "Too early"), bash(), report(2, "Fresh check"));
  expect(state()).toMatchObject({
    status: "complete",
    items: [{ evidence: "First done" }, { evidence: "Fresh check" }],
  });
});

it("lets the model see a warning before stopping a repeated batch", async () => {
  const { run, state } = await start();
  let prompt = "";
  await run(
    "/goal Read",
    fauxAssistantMessage(
      Array.from({ length: 4 }, () =>
        fauxToolCall("read", { path: "extension.test.ts", limit: 1 }),
      ),
    ),
    (context) => {
      prompt = JSON.stringify(context.messages);
      return report(1, "Read once");
    },
  );
  expect(prompt).toContain("Repeated");
  expect(state()).toMatchObject({ status: "complete" });
});

it("accepts a retry after a startup input hook handled the first request", async () => {
  let first = true;
  const intercepted = Promise.withResolvers<void>();
  const { run, session, state } = await start({
    extensions: [
      (pi) => {
        pi.on("input", (event) => {
          if (first && event.source === "extension") {
            first = false;
            intercepted.resolve();
            return { action: "handled" };
          }
        });
      },
    ],
  });
  await session.prompt("/goal Retry");
  await intercepted.promise;
  await run("/goal Retry", report(1, "Done"));
  expect(state()).toMatchObject({ status: "complete" });
});

it("cancels the pending marker if kickoff compaction is interrupted", async () => {
  const { run, session, state, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("input", async (event) => {
          if (event.source === "extension")
            await session.extensionRunner.emit({
              type: "session_compact_failed",
              aborted: true,
              reason: "threshold",
              fromExtension: false,
              willRetry: false,
            });
        });
      },
    ],
  });
  await run("/goal Cancel", report(1, "Unexpected"));
  expect(faux.state.callCount).toBe(0);
  expect(state()).toBeUndefined();
});

it("does not treat a failed exact check as success", async () => {
  const { run, state } = await start();
  await run(
    "/goal Verify CLI\nChecks:\n- `exit 1`",
    fauxAssistantMessage(fauxToolCall("bash", { command: "exit 1" })),
    report(1, "All tests passed"),
    report(0, "Failed"),
  );
  expect(state()).toMatchObject({ status: "blocked", reason: "Failed" });
});

it("asks a person to judge prose checks and respects refusal", async () => {
  const questions: string[] = [];
  const { run, state } = await start({
    ui: {
      confirm: async (_title, body) => {
        questions.push(body);
        return false;
      },
    },
  });
  await run("/goal Review\nChecks:\n- Looks readable", report(1, "Reviewed"));
  expect(questions.join(" ")).toContain("Looks readable");
  expect(state()).toMatchObject({ status: "blocked" });
});

it("finishes a prose check only after confirmation and shows a local report", async () => {
  const notices: string[] = [];
  const { run, state, faux } = await start({
    ui: { confirm: async () => true, notify: (text) => notices.push(text) },
  });
  await run("/goal Review\nChecks:\n- Looks readable", report(1, "Inspected"));
  expect(state()).toMatchObject({
    status: "complete",
    checks: [{ confirmed: true }],
  });
  expect(notices.join(" ")).toContain("confirmed");
  expect(faux.state.callCount).toBe(1);
});
it("keeps the goal when an input hook wraps the kickoff", async () => {
  const { run, state } = await start({
    extensions: [
      (pi) => {
        pi.on("input", (event) => ({
          action: "transform",
          text: `Project context: ${event.text}`,
        }));
      },
    ],
  });
  await run("/goal Review totals", report(1, "Totals agree"));
  expect(state()).toMatchObject({ status: "complete" });
});

it("respects a budget reduction while a resume is in preflight", async () => {
  let resuming = false;
  const { session, run, state, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("input", async (event) => {
          if (!resuming || event.source !== "extension") return;
          await session.prompt("/goal budget 1");
        });
      },
    ],
  });
  await run("/goal Review totals", report(0, "Missing invoice"));
  resuming = true;
  await run("/goal resume", report(1, "Unexpected"));
  expect(state()).toMatchObject({ budget: 1, status: "blocked" });
  expect(faux.state.callCount).toBe(1);
});

it("does not apply an intercepted start to the next user request", async () => {
  const intercepted = Promise.withResolvers<void>();
  const { session, state, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("input", (event) => {
          if (event.source !== "extension") return;
          intercepted.resolve();
          return { action: "handled" };
        });
      },
    ],
  });
  await session.prompt("/goal Audit invoices");
  await intercepted.promise;
  let prompt = "";
  faux.setResponses([
    (context) => {
      prompt = JSON.stringify(context.messages);
      return fauxAssistantMessage("Hello");
    },
  ]);
  await session.prompt("Hello");
  expect(prompt).toContain("Hello");
  expect(prompt).not.toContain("Audit invoices");
  expect(state()).toBeUndefined();
  expect(faux.state.callCount).toBe(1);
});

it.each([0, 1])("ends the run at terminal report %i without a model follow-up", async (item) => {
  const { run, faux, state } = await start();
  await run(
    "/goal Review invoices",
    report(item, "Invoice count: 0"),
    report(0, "Unexpected"),
    fauxAssistantMessage("Extra"),
  );
  expect(faux.state.callCount).toBe(1);
  expect(state()).toMatchObject({ status: item ? "complete" : "blocked" });
});

it("does not execute a sibling tool after a blocker", async () => {
  let ran = false;
  const { run, state, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("tool_call", (event) => {
          if (event.toolName === "read") ran = true;
        });
      },
    ],
  });
  await run(
    "/goal Review invoices",
    fauxAssistantMessage([
      fauxToolCall("goal", { item: 0, evidence: "Need access" }),
      fauxToolCall("read", { path: "extension.test.ts" }),
    ]),
  );
  expect(state()).toMatchObject({ status: "blocked" });
  expect(ran).toBe(false);
  expect(faux.state.callCount).toBe(1);
});

it("aborts pending work when the user lowers a spent budget between requests", async () => {
  let cancelled = false;
  const { session, run, state, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("tool_call", async (event, ctx) => {
          if (event.toolName !== "read") return;
          await session.prompt("/goal budget 1");
          cancelled = ctx.signal?.aborted === true;
        });
      },
    ],
  });
  await run(
    "/goal Check CLI",
    fauxAssistantMessage(fauxToolCall("read", { path: "extension.test.ts" })),
    fauxAssistantMessage("Unexpected"),
  );
  expect(cancelled).toBe(true);
  expect(state()).toMatchObject({
    status: "paused",
    reason: "Budget reached",
    budget: 1,
  });
  expect(faux.state.callCount).toBe(1);
});

it("keeps live requirements on the first request after a turn-end compaction", async () => {
  let prompt = "";
  const { run, state } = await start({
    extensions: [
      (pi) => {
        pi.on("turn_end", (event) => {
          if (event.turnIndex === 0)
            return {
              entries: [
                ...event.entries,
                {
                  type: "compaction",
                  summary: "Short summary",
                  firstKeptEntryId: null,
                },
              ],
            };
        });
      },
    ],
  });
  await run("/goal Review imports\nCheck totals", report(1, "Parser passed"), (context) => {
    prompt = JSON.stringify(context.messages);
    return report(2, "Totals agree");
  });
  expect(prompt).toContain("Short summary");
  expect(prompt).toContain("2. Check totals");
  expect(prompt).not.toContain("Review imports");
  expect(prompt).not.toContain("Parser passed");
  expect(state()).toMatchObject({ status: "complete" });
});

it("restores the open item on the first tool follow-up after native compaction", async () => {
  let prompt = "";
  const { run, state } = await start({ compact: true });
  await run(
    "/goal Review imports\nCheck totals",
    fauxAssistantMessage([
      fauxText("large output ".repeat(1000)),
      fauxToolCall("goal", { item: 1, evidence: "Parser passed" }),
    ]),
    fauxAssistantMessage("Native compact summary"),
    (context) => {
      prompt = JSON.stringify(context.messages);
      return report(2, "Totals agree");
    },
  );
  expect(prompt).toContain("Native compact summary");
  expect(prompt).toContain("2. Check totals");
  expect(state()).toMatchObject({ status: "complete" });
});

it("interrupts a goal when Escape cancels automatic compaction", async () => {
  const { session, run, state, faux } = await start({ compact: true });
  let interrupted = false;
  session.subscribe((event) => {
    if (event.type === "compaction_start") {
      interrupted = true;
      session.abortCompaction();
    }
  });
  await run(
    "/goal Check totals",
    fauxAssistantMessage("large output ".repeat(1000)),
    report(1, "Unexpected"),
  );
  expect(interrupted).toBe(true);
  expect(state()).toMatchObject({ status: "paused", reason: "Interrupted" });
  expect(faux.state.callCount).toBe(1);
});

it("restores a fresh goal from disk before its first reply without auto-starting", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "pi-goal-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const manager = SessionManager.create(import.meta.dirname, dir);
  const { run } = await start({ manager });
  const path = manager.getSessionFile();
  if (!path) throw new Error("Missing session file");
  let snapshot: SessionManager | undefined;
  await run("/goal Check totals", () => {
    snapshot = SessionManager.open(path);
    return report(1, "Checked totals");
  });
  if (!snapshot) throw new Error("First request was not persisted");
  const restored = await start({ manager: snapshot });
  await restored.session.prompt("/goal budget 40000");
  expect(restored.state()).toMatchObject({
    status: "paused",
    items: [{ text: "Check totals" }],
    budget: 40000,
  });
  expect(restored.faux.state.callCount).toBe(0);
});

it("does not accept blank or duplicate evidence as progress", async () => {
  const { run, state } = await start();
  await run(
    "/goal Test parser\nCheck CLI",
    report(1, " "),
    report(1, "Parser passed"),
    report(1, "Duplicate"),
    report(0, "CLI unavailable"),
  );
  expect(state()).toMatchObject({
    status: "blocked",
    items: [{ evidence: "Parser passed" }, { text: "Check CLI" }],
  });
});

it("continues after a premature final answer and requires evidence for every line", async () => {
  const { run, state, session } = await start();
  await run(
    "/goal Fix import\nTest empty input",
    report(1, "Parser accepts CSV"),
    fauxAssistantMessage("Done"),
    report(2, "Empty input test passed"),
  );
  expect(state()).toMatchObject({
    status: "complete",
    items: [{ evidence: "Parser accepts CSV" }, { evidence: "Empty input test passed" }],
  });
  const result = session.messages.at(-1);
  if (result?.role !== "toolResult") throw new Error("Missing final report");
  const content = result.content[0];
  if (content?.type !== "text") throw new Error("Missing report text");
  expect(content.text).toContain("Empty input test passed");
  expect(content.text).not.toContain("Parser accepts CSV");
});

it.each(["blocked", "paused", "complete"])(
  "tracks writes after a %s goal without changing its status",
  async (status) => {
    const { run, state } = await start();
    const file = resolve(mkdtempSync(resolve(tmpdir(), "goal-proof-")), "result");
    const end =
      status === "paused"
        ? ["a", "b", "c"].map((s) => fauxAssistantMessage(s))
        : [report(status === "blocked" ? 0 : 1, "checked")];
    await run(
      "/goal Review\nChecks:\n- `printf ok`",
      fauxAssistantMessage(fauxToolCall("bash", { command: "printf ok" })),
      ...end,
    );
    expect(state()).toMatchObject({ status, checks: [{ exitCode: 0 }] });
    await run(
      "change",
      fauxAssistantMessage(fauxToolCall("write", { path: file, content: "changed" })),
      fauxAssistantMessage("done"),
    );
    expect(state()).toMatchObject({ status, checks: [{ exitCode: 0 }] });
    expect(JSON.stringify(state()).includes('"stale":true')).toBe(status !== "complete");
  },
);

it("grants one reminder for the first required success but not a rerun", async () => {
  const { run, state, session } = await start();
  const check = () => fauxAssistantMessage(fauxToolCall("bash", { command: "printf ok" }));
  await run(
    "/goal Review\nChecks:\n- `printf ok`",
    fauxAssistantMessage("a"),
    fauxAssistantMessage("b"),
    check(),
    fauxAssistantMessage("c"),
    check(),
    fauxAssistantMessage("d"),
    report(1, "extra"),
  );
  expect(state()).toMatchObject({
    status: "paused",
    reason: "No goal report",
  });
  expect(
    session.messages.filter((m) => m.role === "custom" && m.content === "Goal checkpoint."),
  ).toHaveLength(3);
});

const inspectGoal = () => fauxAssistantMessage(fauxToolCall("goal_status", {}));

it("reads bounded suspended data only on the current branch without recording progress", async () => {
  const { run, session, state } = await start();
  const status = async () => {
    await run("inspect", inspectGoal(), fauxAssistantMessage("noted"));
    const result = session.messages.findLast(
      (m) => m.role === "toolResult" && m.toolName === "goal_status",
    );
    if (result?.role !== "toolResult" || result.content[0]?.type !== "text")
      throw new Error("Missing status");
    return { text: result.content[0].text, error: result.isError };
  };
  await run(
    "/goal PRIVATE_TITLE " + "🎯".repeat(1500) + "\nDeliverables:\n- A\n- B",
    report(1, "PRIVATE_PROOF"),
    report(0, "PRIVATE_BLOCKER"),
  );
  const stopped = state();
  const point = session.sessionManager.getLeafId();
  if (!point) throw new Error("No branch point");
  const result = await status();
  expect(result.error).toBe(false);
  expect(result.text.length).toBeLessThanOrEqual(1000);
  expect(result.text).toContain("PRIVATE_TITLE");
  expect(result.text).not.toMatch(/PRIVATE_PROOF|PRIVATE_BLOCKER|Open deliverables/);
  expect(JSON.parse(result.text)).toMatchObject({
    status: "blocked",
    truncated: true,
  });
  expect(state()).toEqual(stopped);
  await session.prompt("/goal clear");
  expect((await status()).error).toBe(true);
  await run("/goal Other objective", ...["a", "b", "c"].map((s) => fauxAssistantMessage(s)));
  const other = await status();
  expect(other.text).toContain("Other objective");
  expect(other.text).not.toContain("PRIVATE_TITLE");
  await session.navigateTree(point);
  expect((await status()).text).toBe(result.text);
  await run("/goal resume", report(2, "done"));
  expect((await status()).error).toBe(true);
});

it("refuses active status without invalidating command proof or granting credit", async () => {
  const { run, state, session } = await start();
  await run(
    "/goal Review\nChecks:\n- `printf ok`",
    fauxAssistantMessage(fauxToolCall("bash", { command: "printf ok" })),
    inspectGoal(),
    report(1, "checked"),
  );
  expect(
    session.messages.find((m) => m.role === "toolResult" && m.toolName === "goal_status"),
  ).toMatchObject({ isError: true });
  expect(state()).toMatchObject({
    status: "complete",
    checks: [{ exitCode: 0 }],
  });
});

it("does not let status reset invalid reports or evade repetition limits", async () => {
  const { run, state } = await start();
  await run(
    "/goal Review",
    report(2, "bad"),
    inspectGoal(),
    report(2, "bad"),
    inspectGoal(),
    report(2, "bad"),
    report(1, "unexpected"),
  );
  expect(state()).toMatchObject({
    status: "paused",
    reason: "Invalid reports",
  });
  await run(
    "/goal resume",
    inspectGoal(),
    inspectGoal(),
    inspectGoal(),
    inspectGoal(),
    report(1, "unexpected"),
  );
  expect(state()).toMatchObject({
    status: "paused",
    reason: "Repeated tool calls",
  });
});

it("warns before pausing without a report despite three successful writes", async () => {
  const { run, session, state, faux } = await start();
  const dir = mkdtempSync(resolve(tmpdir(), "goal-progress-"));
  const write = (i: number) =>
    fauxAssistantMessage(fauxToolCall("write", { path: resolve(dir, String(i)), content: "done" }));
  let prompt = "";
  await run(
    "/goal Produce files",
    write(1),
    fauxAssistantMessage("one"),
    write(2),
    fauxAssistantMessage("two"),
    (context) => {
      prompt = JSON.stringify(context.messages);
      return write(3);
    },
    fauxAssistantMessage("three"),
    report(1, "too late"),
  );
  expect(prompt).toContain("Last reminder");
  expect(prompt).toContain("without a goal report");
  expect(
    session.messages.filter((m) => m.role === "toolResult" && m.toolName === "write" && !m.isError),
  ).toHaveLength(3);
  expect(faux.state.callCount).toBe(6);
  expect(state()).toMatchObject({ status: "paused", reason: "No goal report" });
});

it.each([
  ["pi-hl-background", { requestedContinuation: true }, 3],
  ["pi-hl-background", { requestedContinuation: false }, 4],
  ["pi-hl-background", { requestedContinuation: true, extra: true }, 4],
  ["pi-hl-background", undefined, 4],
  ["other", { requestedContinuation: true }, 4],
] as const)(
  "shares only an explicit Background continuation: %s %j",
  async (customType, details, requests) => {
    let once = true;
    const { run, faux, state, session } = await start({
      beforeGoal(pi) {
        pi.on("agent_before_settle", (event) => {
          if (!once) return;
          once = false;
          return {
            continue: true,
            entries: [
              ...event.entries,
              {
                type: "custom_message",
                customType,
                details,
                content: "Result",
                display: false,
              },
            ],
          };
        });
      },
    });
    await run("/goal Review", ...["a", "b", "c", "d"].map((s) => fauxAssistantMessage(s)));
    expect(faux.state.callCount).toBe(requests);
    expect(state()).toMatchObject({
      status: "paused",
      reason: "No new evidence",
    });
    expect(
      session.messages.filter((m) => m.role === "custom" && m.content === "Goal checkpoint."),
    ).toHaveLength(2);
  },
);

it("shows a live pause on steering without persisting or restarting the goal", async () => {
  const { run, session, state, faux } = await start();
  let prompt = "";
  await run(
    "/goal Private objective\nSecond lot",
    async () => {
      await session.steer("Change direction");
      return fauxAssistantMessage(fauxToolCall("read", { path: "extension.test.ts", limit: 1 }));
    },
    (context) => {
      prompt = JSON.stringify(context.messages);
      return fauxAssistantMessage("Responding");
    },
  );
  expect(state()).toMatchObject({
    status: "paused",
    reason: "User input pending",
  });
  expect(faux.state.callCount).toBe(2);
  expect(prompt).toContain("Change direction");
  expect(prompt).toContain("Goal paused");
  expect(prompt).toContain("User input pending");
  expect(prompt).toContain("Do not continue");
  expect(prompt).toContain("/goal resume");
  expect(prompt).toContain("Task reminders do not authorize work on this goal.");
  expect(prompt).toContain("Respond to the current request only.");
  expect(prompt).not.toContain("Private objective");
  expect(prompt).not.toContain("Open deliverables:");
  expect(JSON.stringify(session.messages)).not.toContain("Do not continue");
  await session.prompt("/goal clear");
  await run("Now?", (context) => {
    prompt = JSON.stringify(context.messages);
    return fauxAssistantMessage("Nothing");
  });
  expect(prompt).not.toContain("Goal paused");
});

it.each(["budget", "confirmation"])("shows %s stops without granting permission", async (mode) => {
  const { run, session, state } = await start({
    ui: { confirm: async () => false },
  });
  if (mode === "budget")
    await run("/goal --budget 1 Private request", fauxAssistantMessage("working"));
  else await run("/goal Private request\nChecks:\n- human check", report(1, "ready"));
  const stopped = state();
  await session.reload();
  let prompt = "";
  await run("status", (context) => {
    prompt = JSON.stringify(context.messages);
    return fauxAssistantMessage("waiting");
  });
  expect(prompt).toContain(
    mode === "budget" ? "Budget reached" : "Acceptance checks not confirmed",
  );
  expect(prompt).toContain("Do not continue");
  expect(prompt).not.toContain("Private request");
  expect(state()).toEqual(stopped);
});

it("keeps charges across reload and requires a fresh command on resume", async () => {
  const { run, state, session } = await start();
  const check = () => fauxAssistantMessage(fauxToolCall("bash", { command: "printf ready" }));
  const usage = () =>
    session.messages.reduce(
      (total, m) =>
        m.role === "assistant"
          ? total + m.usage.input + m.usage.output + m.usage.cacheWrite
          : total,
      0,
    );
  await run("/goal Review\nChecks:\n- `printf ready`", check(), report(0, "waiting"));
  const used = usage();
  expect(used).toBeGreaterThan(0);
  expect(state()).toMatchObject({ status: "blocked", used });
  await session.reload();
  await session.prompt("/goal show");
  expect(state()).toMatchObject({ status: "blocked", used });
  await run("/goal resume", report(1, "premature"), check(), report(1, "fresh"));
  expect(usage()).toBeGreaterThan(used);
  expect(state()).toMatchObject({
    status: "complete",
    used: usage(),
    items: [{ evidence: "fresh" }],
  });
});

it("stops after two reminders without progress, preserving the original goal", async () => {
  const { run, state, session } = await start();
  await run("/goal Fix import", ...["One", "Two", "Three"].map((s) => fauxAssistantMessage(s)));
  expect(state()).toMatchObject({
    status: "paused",
    reason: "No new evidence",
  });
  await session.prompt("/goal Another goal");
  expect(state()).toMatchObject({ items: [{ text: "Fix import" }] });
});

it("keeps blockers across reload, resumes explicitly, and restores the selected branch", async () => {
  const { run, state, session } = await start();
  await run("/goal Check invoices", report(0, "Need a fixture"));
  expect(state()).toMatchObject({
    status: "blocked",
    reason: "Need a fixture",
  });
  const point = session.sessionManager.getLeafId();
  if (!point) throw new Error("Missing branch point");
  await session.reload();
  await run("/goal resume", report(1, "Checked fixture"));
  expect(state()).toMatchObject({ status: "complete" });
  await session.navigateTree(point);
  await session.prompt("/goal budget 123456");
  expect(state()).toMatchObject({ status: "blocked", budget: 123456 });
  await session.prompt("/goal clear");
  expect(state()).toBeNull();
});

it("rejects fractional item numbers and non-text evidence before coercion", async () => {
  const { run, state } = await start();
  await run(
    "/goal Check CLI",
    fauxAssistantMessage(fauxToolCall("goal", { item: 1.9, evidence: "Wrong number" })),
    fauxAssistantMessage(fauxToolCall("goal", { item: 1, evidence: false })),
    report(0, "CLI missing"),
  );
  expect(state()).toMatchObject({ status: "blocked", reason: "CLI missing" });
});

it("leaves no active objective after provider authentication fails", async () => {
  const { run, state, faux } = await start({ retry: true });
  await run(
    "/goal Review",
    fauxAssistantMessage("Denied", {
      stopReason: "error",
      errorMessage: "401 Unauthorized",
    }),
    report(1, "Unexpected"),
  );
  expect(state()).toMatchObject({ status: "paused" });
  expect(faux.state.callCount).toBe(1);
});

it("clears a goal during tool execution without a residual follow-up", async () => {
  const { run, state, session, faux } = await start({
    extensions: [
      (pi) => {
        pi.on("tool_execution_start", async (event) => {
          if (event.toolName === "read") await session.prompt("/goal clear");
        });
      },
    ],
  });
  await run(
    "/goal Read",
    fauxAssistantMessage(fauxToolCall("read", { path: "extension.test.ts", limit: 1 })),
    report(1, "Unexpected"),
  );
  expect(state()).toBeNull();
  expect(faux.state.callCount).toBe(1);
});

it("stops provider retries when a failed request exhausts the budget", async () => {
  const { run, state, faux } = await start({ retry: true });
  await run(
    "/goal --budget 1 Check CLI",
    fauxAssistantMessage("Failed", {
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    }),
    fauxAssistantMessage("Unexpected retry"),
  );
  expect(state()).toMatchObject({ status: "paused", reason: "Budget reached" });
  expect(faux.state.callCount).toBe(1);
});

it("keeps queued input separate after cancellation during retry backoff", async () => {
  const { session, run, state } = await start({ retry: true });
  let prompt = "";
  session.subscribe((event) => {
    if (event.type !== "auto_retry_start") return;
    void session.steer("Separate question");
    session.abortRetry();
  });
  await run(
    "/goal Audit invoices",
    fauxAssistantMessage("Failed", {
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    }),
    (context) => {
      prompt = JSON.stringify(context.messages);
      return fauxAssistantMessage("Answer");
    },
  );
  expect(prompt).toContain("Separate question");
  expect(prompt).not.toContain("Audit invoices");
  expect(state()).toMatchObject({ status: "paused" });
});

it("keeps charges when navigating to the assistant response", async () => {
  const { run, state, session } = await start();
  await run("/goal --budget 1 Check CLI", fauxAssistantMessage("Not finished"));
  const response = session.sessionManager
    .getBranch()
    .findLast((e) => e.type === "message" && e.message.role === "assistant");
  if (response?.type !== "message" || response.message.role !== "assistant")
    throw new Error("Missing assistant response");
  const { input, output, cacheWrite } = response.message.usage;
  await session.prompt("/goal clear");
  await session.navigateTree(response.id);
  await session.prompt("/goal budget 50000");
  expect(state()).toMatchObject({
    used: input + output + cacheWrite,
    budget: 50000,
    status: "paused",
  });
});

it("retains the preceding successful tool on a branch ending at a partial report", async () => {
  const { run, state, session } = await start();
  await run(
    "/goal Review tests\nCheck CLI",
    fauxAssistantMessage([
      fauxToolCall("read", { path: "extension.test.ts", limit: 1 }),
      fauxToolCall("goal", { item: 1, evidence: "Read first line" }),
    ]),
    report(2, "CLI passed"),
  );
  const branch = session.sessionManager.getBranch();
  const read = branch.find(
    (e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "read",
  );
  const point = branch.find(
    (e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "goal",
  );
  if (!read || !point) throw new Error("Missing tool results");
  await session.navigateTree(point.id);
  await session.prompt("/goal budget 50000");
  expect(state()).toMatchObject({
    status: "paused",
    lastTool: `read #${read.id}`,
  });
});

it("shows the successful tool on a branch ending at its result", async () => {
  const { run, state, session } = await start();
  await run(
    "/goal Review tests",
    fauxAssistantMessage(fauxToolCall("read", { path: "extension.test.ts", limit: 1 })),
    report(1, "Read first line"),
  );
  const result = session.sessionManager
    .getBranch()
    .find(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.toolName === "read" &&
        !entry.message.isError,
    );
  if (!result) throw new Error("Missing read result");
  await session.navigateTree(result.id);
  await session.prompt("/goal budget 50000");
  expect(state()).toMatchObject({
    status: "paused",
    lastTool: `read #${result.id}`,
  });
});

it("retains usage and refuses to resume under the exhausted total budget", async () => {
  const { run, state, session } = await start();
  await run("/goal --budget 1 Check invoice", fauxAssistantMessage("Not finished"));
  expect(state()).toMatchObject({ status: "paused", reason: "Budget reached" });
  await session.prompt("/goal resume");
  expect(state()).toMatchObject({ status: "paused" });
  await session.prompt("/goal budget 50000");
  await run("/goal resume", report(1, "Checked invoice"));
  expect(state()).toMatchObject({ status: "complete" });
});

it("tells permission extensions that only goal_status is read-only", async () => {
  const { session } = await start();
  // Every tool of this extension, strictly, so that a new one without annotations fails here.
  const tools = session.getAllTools();
  const own = tools.find(({ name }) => name === "goal_status")?.sourceInfo.path;
  expect(
    Object.fromEntries(
      tools
        .filter(({ sourceInfo }) => sourceInfo.path === own)
        .map(({ name, annotations }) => [name, annotations]),
    ),
  ).toStrictEqual({
    goal_status: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    goal: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  });
});
