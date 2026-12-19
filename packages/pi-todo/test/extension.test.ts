import { resolve } from "node:path";

import {
  fauxAssistantMessage,
  fauxProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type ExtensionContext,
  createAgentSession,
  createWriteToolDefinition,
  createCodemodeExtension,
  initTheme,
  ToolExecutionComponent,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createMenuTui } from "pi-hl-utils/testing/menu-ui";
import { recordToolOutputs } from "pi-hl-utils/testing/tool-testing";
import { expectLinesFitWidth } from "pi-hl-utils/testing/ui-testing";
import { it, expect, onTestFinished, vi } from "vitest";

async function start() {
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
    retry: { enabled: false },
    compaction: { keepRecentTokens: 100, reserveTokens: 1000 },
  });
  const recorder = recordToolOutputs((name) => session.getToolDefinition(name));
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      createCodemodeExtension({ mode: "on" }),
      recorder.extension,
      (pi) =>
        pi.registerTool(
          createWriteToolDefinition(cwd, {
            operations: {
              mkdir: async () => {},
              writeFile: async (_path, content) => {
                if (!content) throw new Error("Write failed");
              },
            },
          }),
        ),
    ],
    additionalExtensionPaths: [resolve(import.meta.dirname, "../extensions/index.ts")],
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
    sessionManager: SessionManager.inMemory(cwd),
  });
  onTestFinished(() => session.dispose());
  onTestFinished(() => recorder.check());
  await session.bindExtensions({});
  async function call(args: Parameters<typeof fauxToolCall>[1]) {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("todo", args)),
      fauxAssistantMessage("ok"),
    ]);
    await session.prompt("Update work");
    const result = session.messages.at(-2);
    if (result?.role !== "toolResult") throw new Error("Missing tool result");
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return { session, call, faux, outputs: recorder.outputs };
}

it.each(["block", "fail", "cancel"])("rests after %s until explicit start", async (action) => {
  const agent = await start();
  const { call, session } = agent;
  await call({ action: "init", tasks: ["One", "Two"] });
  const point = session.sessionManager.getLeafId();
  if (!point) throw new Error("Missing branch point");
  await call({
    action,
    id: 1,
    ...(action === "cancel" ? {} : { reason: "Wait" }),
  });
  await session.reload();
  expect(await call({ action: "add", tasks: ["Three"] })).toBe("3 pending: Three");
  const idle = session.sessionManager.getLeafId();
  if (!idle) throw new Error("Missing branch point");
  expect(await call({ action: "done", id: 2 })).toContain("start");
  await session.reload();
  expect(await call({ action: "list" })).toContain("2 pending: Two");
  const requests = await work(agent, [writes(12)]);
  expect(requests.at(-1)?.join("")).not.toContain("Actionable tasks still open");
  expect(await call({ action: "start", id: 2 })).toContain("2 active");
  expect(await call({ action: "done", id: 2 })).toContain("3 active");
  await session.navigateTree(point);
  expect(await call({ action: "list" })).toContain("1 active");
  await session.navigateTree(idle);
  expect(await call({ action: "list" })).not.toContain(" active:");
  expect(await call({ action: "init", tasks: ["New"] })).toBe("1 active: New");
});

it("persists rest even if cancellation leaves no open tasks", async () => {
  const { call, session } = await start();
  await call({ action: "init", tasks: ["One"] });
  await call({ action: "cancel", id: 1 });
  await session.reload();
  expect(await call({ action: "add", tasks: ["Two"] })).toBe("2 pending: Two");
});

it("requires explicit start inside an atomic update", async () => {
  const { call, session } = await start();
  await call({ action: "init", tasks: ["One", "Two", "Three"] });
  const block = { action: "block", id: 1, reason: "Wait" };
  expect(
    await call({
      action: "update",
      updates: [block, { action: "done", id: 2 }],
    }),
  ).toContain("start");
  expect(await call({ action: "list" })).toContain("1 active");
  await call({
    action: "update",
    updates: [block, { action: "start", id: 2 }],
  });
  await session.reload();
  expect(await call({ action: "list" })).toContain("2 active");
});

it("returns only the completed task and its newly active successor", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["Read docs", "Run tests", "Report"] });
  expect(await call({ action: "done", id: 1 })).toBe("1 done: Read docs\n2 active: Run tests");
  expect(await call({ action: "list", history: true })).toBe(
    "1 done: Read docs\n2 active: Run tests\n3 pending: Report",
  );
});

it("replaces only the current objective and preserves its sibling branch", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Previous", "Old pending"] });
  const point = session.sessionManager.getLeafId();
  if (!point) throw new Error("Missing branch point");
  expect(await call({ action: "init", tasks: ["New"] })).toBe("1 active: New");
  await call({ action: "add", tasks: ["Check"] });
  await session.reload();
  expect(await call({ action: "list", history: true })).toBe("1 active: New\n2 pending: Check");
  expect(await call({ action: "init", tasks: [] })).toBe("Todo list cleared.");
  await session.reload();
  expect(await call({ action: "list", history: true })).toBe("No tasks.");
  await session.navigateTree(point);
  expect(await call({ action: "list" })).toBe("1 active: Previous\n2 pending: Old pending");
});

it("restores an initialized journal without treating corrupt entries as a reset", async () => {
  const { session, call } = await start();
  session.sessionManager.appendCustomEntry("hl-todo", {
    init: [{ id: 1, title: "Existing", status: "active" }],
  });
  await session.reload();
  expect(await call({ action: "list" })).toBe("1 active: Existing");
  session.sessionManager.appendCustomEntry("hl-todo", {
    init: [{ id: 1, title: "Forged", status: "done" }],
  });
  await session.reload();
  expect(await call({ action: "init", tasks: [] })).toContain("Invalid todo journal");
});

it("restores only the selected branch after reload and tree navigation", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Check output"] });
  const point = session.sessionManager.getLeafId();
  if (!point) throw new Error("Missing branch point");
  await call({ action: "done", id: 1 });
  await session.reload();
  expect(await call({ action: "list", history: true })).toBe("1 done: Check output");
  await session.navigateTree(point);
  expect(await call({ action: "list" })).toBe("1 active: Check output");
});

it("gives the model only open work after compaction even if the summary omits it", async () => {
  const { session, call, faux } = await start();
  await call({ action: "add", tasks: ["Finished step", "Verify migrations"] });
  await call({ action: "done", id: 1 });
  let next = "";
  faux.setResponses([
    fauxAssistantMessage("log ".repeat(1000)),
    fauxAssistantMessage("Summary without a plan."),
    fauxAssistantMessage("Log reviewed."),
  ]);
  await session.prompt("Review logs");
  await session.compact();
  faux.setResponses([
    (context) => {
      next = JSON.stringify(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("Continue");
  expect(next).toContain("2 active: Verify migrations");
  expect(next).not.toContain("Finished step");
});

async function compactWithStalePlan({ session, faux }: Awaited<ReturnType<typeof start>>) {
  faux.setResponses([
    fauxAssistantMessage("log ".repeat(1000)),
    fauxAssistantMessage("Task 1 is active: Check migrations."),
    fauxAssistantMessage("Reviewed."),
  ]);
  await session.prompt("Review logs");
  const result = await session.compact();
  expect(result.summary).toContain("Task 1 is active: Check migrations.");
  const branch = session.sessionManager.getBranch();
  const compacted = branch.findLastIndex((entry) => entry.type === "compaction");
  expect(compacted).toBeGreaterThanOrEqual(0);
  const note = branch
    .slice(compacted + 1)
    .find((entry) => entry.type === "custom_message" && entry.customType === "hl-todo");
  return note?.type === "custom_message" ? note.content : undefined;
}

it("keeps a stopped automatic successor idle through reload, menu and compaction", async () => {
  const agent = await start();
  const { call, session } = agent;
  await call({ action: "init", tasks: ["One", "Two", "Three"] });
  await call({
    action: "update",
    updates: [
      { action: "done", id: 1 },
      { action: "cancel", id: 2 },
    ],
  });
  await session.reload();
  const select = vi
    .fn<ExtensionContext["ui"]["select"]>()
    .mockResolvedValueOnce("3 pending: Three");
  await session.bindExtensions({
    uiContext: { ...session.extensionRunner.getUIContext(), select },
  });
  await session.prompt("/todo");
  expect(select.mock.calls[1]?.[1]).toContain("Start");
  expect(select.mock.calls[1]?.[1]).not.toContain("Mark done");
  await session.prompt("/todo done 3");
  expect(await call({ action: "list" })).toBe("3 pending: Three");
  const note = await compactWithStalePlan(agent);
  expect(note).toContain("No active task");
  expect(note).not.toContain("starts automatically");
});

it.each([true, false])("preserves the legacy active requirement (active: %s)", async (active) => {
  const { session, call } = await start();
  await call({ action: "init", tasks: ["One", "Two"] });
  session.sessionManager.appendCustomEntry("hl-todo", [
    { id: 1, title: "One", status: "blocked", reason: "Wait" },
    ...(active ? [{ id: 2, title: "Two", status: "active" }] : []),
  ]);
  await session.reload();
  expect(await call({ action: "list" })).toContain(
    active ? "2 active: Two" : "Invalid todo journal",
  );
});

it("corrects a stale summary after an explicit clear and reload", async () => {
  const runtime = await start();
  await runtime.call({ action: "init", tasks: ["Check migrations"] });
  await runtime.call({ action: "init", tasks: [] });
  await runtime.session.reload();
  expect(await compactWithStalePlan(runtime)).toContain(
    "No open tasks. Task status is not proof of delivery.",
  );
});

it("keeps the first snapshot intact and corrects stale task status after another compaction", async () => {
  const runtime = await start();
  const { call, session } = runtime;
  await call({
    action: "add",
    tasks: ["Check migrations", "Review output", "Report"],
  });
  await call({ action: "rename", id: 1, title: "Check schema" });
  const snapshot = await compactWithStalePlan(runtime);
  expect(snapshot).toContain("1 active: Check schema");
  expect(snapshot).toContain("2 pending: Review output");
  expect(snapshot).toContain("todo list");
  expect(snapshot).not.toContain("Otherwise continue task 1");
  expect(snapshot).toContain("at compaction");
  expect(snapshot).toContain("Later updates take precedence");
  expect(await call({ action: "list" })).toContain("3 pending: Report");
  await call({ action: "done", id: 1 });
  await session.prompt("/todo done 2");
  expect(await call({ action: "list" })).toBe("3 active: Report");
  expect(session.messages.some((m) => m.role === "custom" && m.content === snapshot)).toBe(true);
  await call({ action: "cancel", id: 3 });
  expect(await compactWithStalePlan(runtime)).toContain("No open tasks");
});

it("keeps blocked and failed tasks open until cancelled, even without an active task", async () => {
  const runtime = await start();
  const { call } = runtime;
  await call({ action: "add", tasks: ["Build", "Test", "Report"] });
  await call({ action: "block", id: 1, reason: "Missing fixture" });
  await call({ action: "fail", id: 2, reason: "Timeout" });
  await call({ action: "cancel", id: 3 });
  const snapshot = await compactWithStalePlan(runtime);
  expect(snapshot).toContain("1 blocked: Build (Missing fixture)");
  expect(snapshot).toContain("2 failed: Test (Timeout)");
  expect(snapshot).not.toContain("No open tasks");
  expect(snapshot).not.toContain('"done"');
  await call({ action: "cancel", id: 1 });
  await call({ action: "cancel", id: 2 });
  expect(await compactWithStalePlan(runtime)).toContain(
    "No open tasks. Task status is not proof of delivery.",
  );
});

it("warns the model when a journal becomes invalid after a closed snapshot", async () => {
  const runtime = await start();
  const { call, session, faux } = runtime;
  await call({ action: "add", tasks: ["Review"] });
  await call({ action: "cancel", id: 1 });
  expect(await compactWithStalePlan(runtime)).toContain("No open tasks");
  const clean = session.sessionManager.getLeafId();
  if (!clean) throw new Error("Missing snapshot");
  session.sessionManager.appendCustomEntry("hl-todo", [{ id: 1, status: "unknown" }]);
  await session.reload();
  async function request() {
    let payload = "";
    faux.setResponses([
      (context) => {
        payload = JSON.stringify(context.messages);
        return fauxAssistantMessage("Received.");
      },
    ]);
    await session.prompt("Continue");
    return payload;
  }
  const invalid = await request();
  expect(invalid).toContain("No open tasks");
  expect(invalid).toContain("invalid journal");
  expect(invalid).toContain("Current Todo status is unknown");
  expect(JSON.stringify(session.messages)).not.toContain("Current Todo status is unknown");
  await session.navigateTree(clean);
  const restored = await request();
  expect(restored).toContain("Continue");
  expect(restored).not.toContain("Current Todo status is unknown");
  expect(await call({ action: "list", history: true })).toBe("1 cancelled: Review");
});

it("does not report a closed plan for an absent or invalid journal", async () => {
  const runtime = await start();
  expect(await compactWithStalePlan(runtime)).toBeUndefined();
  runtime.session.sessionManager.appendCustomEntry("hl-todo", [{ id: 1, status: "unknown" }]);
  await runtime.session.reload();
  expect(await runtime.call({ action: "list" })).toContain("Invalid todo journal");
  expect(await compactWithStalePlan(runtime)).toBeUndefined();
});

it("shows a blocker with a reason, then resumes the same task", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["Test import"] });
  expect(await call({ action: "block", id: 1, reason: "Missing fixture" })).toBe(
    "1 blocked: Test import (Missing fixture)",
  );
  expect(await call({ action: "start", id: 1 })).toBe("1 active: Test import");
});

it("keeps todo parameters and results compatible with Codex and Fable", async () => {
  const { session } = await start();
  const tool = session.getToolDefinition("todo");
  if (!tool) throw new Error("Missing todo");
  const schemas = JSON.stringify([tool.parameters, tool.outputSchema]);
  expect(schemas).not.toMatch(/"pattern":"[^"]*\(\?<?[=!]/);
  expect(schemas).not.toMatch(/"pattern":"[^"]*\\[pP]\{/);
});

it("rejects a malformed batch without adding its valid prefix", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["Read docs", "   "] });
  expect(await call({ action: "list" })).toBe("No tasks.");
});

it("keeps a failed task distinct across reload and clears its reason on retry", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Build", "Review"] });
  await agent.call({ action: "fail", id: 1 });
  expect(await agent.call({ action: "list" })).toContain("1 active: Build");
  await agent.call({
    action: "update",
    updates: [{ action: "fail", id: 1, reason: "Tests failed" }],
  });
  await agent.session.reload();
  expect(await agent.call({ action: "list" })).toBe(
    "1 failed: Build (Tests failed)\n2 pending: Review",
  );
  await agent.call({ action: "start", id: 2 });
  await agent.call({ action: "done", id: 2 });
  await work(agent, [writes(12)]);
  expect(
    agent.session.messages.some((m) => m.role === "custom" && m.customType === "hl-todo-progress"),
  ).toBe(false);
  expect(await agent.call({ action: "start", id: 1 })).toBe("1 active: Build");
});

it.each(["block", "fail"])(
  "requires a restart after %s before completion, even in a batch",
  async (action) => {
    const { call } = await start();
    await call({ action: "add", tasks: ["Build", "Test"] });
    await call({ action, id: 1, reason: "Missing input" });
    const before = await call({ action: "list" });
    expect(
      await call({
        action: "update",
        updates: [
          { action: "done", id: 2 },
          { action: "done", id: 1 },
        ],
      }),
    ).toContain("start");
    expect(await call({ action: "list" })).toBe(before);
    await call({ action: "start", id: 1 });
    expect(await call({ action: "done", id: 1 })).toBe("1 done: Build\n2 active: Test");
  },
);

it.each([
  ["Block", "blocked", "Resume"],
  ["Mark failed", "failed", "Retry"],
])("lets the user %s with a reason and resume from the menu", async (choice, status, resume) => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Ship"] });
  let action = choice;
  const options: string[][] = [];
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      select: async (title, items) => {
        if (title === "Tasks") return items[0];
        options.push(items);
        return items.find((item) => item === action);
      },
      input: async () => "CI",
    },
  });
  await session.prompt("/todo");
  expect(await call({ action: "list" })).toBe("1 " + status + ": Ship (CI)");
  action = resume;
  await session.prompt("/todo");
  expect(options[1]).not.toContain("Mark done");
  expect(await call({ action: "list" })).toBe("1 active: Ship");
});

it("closes the last phase, not the last selected task's phase", async () => {
  const { call, render } = await widgetSession();
  await call({ action: "add", phase: "A", tasks: ["A1", "A2"] });
  await call({ action: "add", phase: "B", tasks: ["B1"] });
  await call({ action: "done", id: 1 });
  expect(render(80).slice(1)).toEqual([
    "├─ A 1/2",
    "│  └─ ● #2 A2",
    "├─ B 0/1",
    "│  └─ ○ #3 B1",
    "└─ A",
    "   └─ ✓ #1 A1",
  ]);
});

it("shows the phase inline only in compact mode and keeps the active ID first", async () => {
  const { call, render } = await widgetSession();
  await call({ action: "add", phase: "Build", tasks: ["Bundle"] });
  expect(render(40)).toEqual(["0/1 · ● #1 [Build] Bundle"]);
  expect(render(80).join("\n")).not.toContain("[Build]");
});

it("shows issues alongside the active ID on a narrow screen, then an issue summary", async () => {
  const { call, render } = await widgetSession();
  await call({
    action: "add",
    tasks: ["Lint", "Ship", "Verify 界".repeat(12)],
  });
  await call({ action: "fail", id: 1, reason: "Mismatch" });
  await call({ action: "block", id: 2, reason: "Waiting" });
  await call({ action: "start", id: 3 });
  expect(render(40)[0]).toContain("✗1 · !1 · ● #3");
  expectLinesFitWidth(render(40), 40);
  await call({ action: "done", id: 3 });
  expect(render(40)).toEqual(["✗1 · !1 · /todo"]);
});

it("does not allow a later journal entry to conceal an invalid transition", async () => {
  const { call, session } = await start();
  await call({ action: "add", tasks: ["A"] });
  for (const status of ["pending", "active"]) {
    session.sessionManager.appendCustomEntry("hl-todo", [{ id: 1, title: "A", status }]);
  }
  await session.reload();
  expect(await call({ action: "list" })).toContain("Invalid todo journal");
});

it("shows closed tasks by phase on demand without reopening them", async () => {
  const { session, call } = await start();
  await call({ action: "add", phase: "A", tasks: ["Build"] });
  await call({ action: "add", phase: "B", tasks: ["Ship"] });
  await call({ action: "add", phase: "A", tasks: ["Test"] });
  await call({ action: "done", id: 1 });
  await call({ action: "cancel", id: 3 });
  await call({ action: "start", id: 2 });
  const select = vi
    .fn<ExtensionContext["ui"]["select"]>()
    .mockImplementation(async (_, items) => items[0]);
  const notify = vi.fn<ExtensionContext["ui"]["notify"]>();
  await session.bindExtensions({
    uiContext: { ...session.extensionRunner.getUIContext(), select, notify },
  });
  await session.prompt("/todo expand");
  expect(select.mock.calls[0]?.[1]).toEqual([
    "1 done: [A] Build",
    "3 cancelled: [A] Test",
    "2 active: [B] Ship",
  ]);
  expect(notify.mock.calls[0]?.[0]).toContain("1 done: [A] Build");
  expect(await call({ action: "list" })).toBe("2 active: [B] Ship");
});

it.each(["done", "cancel"])("rejects a journal that reopens work after %s", async (action) => {
  const { call, session } = await start();
  await call({ action: "add", tasks: ["A"] });
  await call({ action, id: 1 });
  session.sessionManager.appendCustomEntry("hl-todo", [{ id: 1, title: "A", status: "active" }]);
  await session.reload();
  expect(await call({ action: "list" })).toContain("Invalid todo journal");
});

it("puts the active task first and signals edits outside the preview", async () => {
  const { call, render, tui } = await widgetSession();
  vi.spyOn(tui.terminal, "rows", "get").mockReturnValue(44);
  await call({
    action: "init",
    tasks: Array.from({ length: 22 }, (_, i) => `Step ${i + 1}`),
  });
  await call({ action: "start", id: 22 });
  const before = render(110);
  expect
    .soft(
      before
        .filter((row) => row.includes("#"))
        .slice(0, 2)
        .join(" "),
    )
    .toMatch(/● #22 .*○ #1 /);
  expect.soft(before.join(" ").match(/0\/22/g)).toHaveLength(1);
  await call({ action: "rename", id: 12, title: "Inspect" });
  expect.soft(render(110)[0]).toContain("#12");
  await call({ action: "rename", id: 12, title: "Review" });
  expect.soft(render(110)[0]).toContain("Review");
  await call({
    action: "update",
    updates: Array.from({ length: 20 }, (_, i) => ({
      action: "done",
      id: i + 1,
    })),
  });
  const rows = render(110);
  expect(rows.filter((row) => row.includes("✓"))).toHaveLength(1);
  expect(rows[0]).toContain("20/22 done");
  expect(rows.join(" ")).toMatch(/● #22 .*○ #21 /);
  expectLinesFitWidth(render(60), 60);
});

it("reuses unchanged frames but refreshes on invalidation, resize and task edits", async () => {
  const { call, frame, invalidate } = await widgetSession();
  await call({ action: "add", tasks: ["Check", "Report"] });
  const first = frame(90);
  expect(frame(90)).toBe(first);
  invalidate();
  expect(frame(90)).not.toBe(first);
  expect(frame(20)).toHaveLength(1);
  expect(frame(90)).toEqual(first);
  await call({ action: "done", id: 1 });
  expect(frame(90)).not.toEqual(first);
});

it("counts issues beyond the preview and includes them even after many pending tasks", async () => {
  const { call, render } = await widgetSession();
  await call({
    action: "add",
    phase: "Build",
    tasks: Array.from({ length: 50 }, (_, i) => "Step " + i),
  });
  await call({
    action: "update",
    updates: [
      { action: "fail", id: 45, reason: "Timeout" },
      { action: "block", id: 46, reason: "Approval" },
      { action: "block", id: 47, reason: "CI" },
      { action: "cancel", id: 48 },
      { action: "done", id: 49 },
    ],
  });
  const rows = render(100);
  expect(rows[0]).toContain("1/49 done · 1 failed · 2 blocked");
  expect(rows[1]).toBe("└─ Build");
  expect(rows.join(" ").match(/1\/49/g)).toHaveLength(1);
  expect(rows.join(" ")).toContain("✗ #45");
  expect(rows.join(" ")).toContain("! #46");
  expect(rows.join(" ")).toContain("✓ #49");
});

it("keeps the cross-phase successor ahead of completed work at 18 rows", async () => {
  const { call, render, tui } = await widgetSession();
  await call({ action: "add", phase: "Build", tasks: ["Compile", "Test"] });
  await call({ action: "add", phase: "Ship", tasks: ["Publish"] });
  await call({ action: "done", id: 1 });
  vi.spyOn(tui.terminal, "rows", "get").mockReturnValue(18);
  const rows = render(80);
  expect(rows.join(" ")).toContain("● #2 Test");
  expect(rows.join(" ")).toContain("○ #3 Publish");
  expect(rows.length).toBeLessThanOrEqual(5);
});

it("moves focus without losing the previous phase", async () => {
  const { call } = await start();
  await call({ action: "add", phase: "Build", tasks: ["Bundle"] });
  await call({ action: "add", phase: "Test", tasks: ["Smoke test"] });
  await call({ action: "start", id: 2 });
  await call({ action: "start", id: 1 });
  expect(await call({ action: "list" })).toBe(
    "1 active: [Build] Bundle\n2 pending: [Test] Smoke test",
  );
});

async function widgetSession() {
  const { session, call } = await start();
  initTheme("dark");
  const ui = session.extensionRunner.getUIContext();
  const { tui } = createMenuTui();
  let render: (width: number) => readonly string[] = () => [];
  let invalidate: () => void = () => {};
  await session.bindExtensions({
    uiContext: {
      ...ui,
      setWidget(_key, content) {
        if (typeof content === "function") {
          const widget = content(tui, ui.theme);
          render = (width) => widget.render(width);
          invalidate = () => widget.invalidate();
        } else render = () => content ?? [];
      },
    },
  });
  return {
    call,
    tui,
    invalidate: () => invalidate(),
    frame: (width: number) => render(width),
    render: (width: number) => render(width).map(stripTerminalSequences),
  };
}

it("groups task states under their phases without counting cancellations", async () => {
  const { call, render } = await widgetSession();
  await call({
    action: "add",
    phase: "Build",
    tasks: ["Compile", "Test", "Package"],
  });
  await call({
    action: "add",
    phase: "Release",
    tasks: ["Ship", "Notify", "Archive"],
  });
  await call({
    action: "update",
    updates: [
      { action: "done", id: 1 },
      { action: "block", id: 4, reason: "Approval" },
      { action: "fail", id: 5, reason: "Timeout" },
      { action: "cancel", id: 6 },
    ],
  });
  expect(render(100)).toEqual([
    "Todo 1/5 done · 1 failed · 1 blocked · /todo",
    "├─ Build 1/3",
    "│  ├─ ● #2 Test",
    "│  ├─ ○ #3 Package",
    "│  └─ ✓ #1 Compile",
    "└─ Release 0/2",
    "   ├─ ✗ #5 Notify · Timeout",
    "   ├─ ! #4 Ship · Approval",
    "   └─ ■ #6 Archive",
  ]);
});

it("keeps the active task and cross-phase successor visible after a long history and resize", async () => {
  const { call, render, tui } = await widgetSession();
  await call({
    action: "add",
    phase: "Build",
    tasks: Array.from({ length: 32 }, (_, i) => "Step " + i),
  });
  await call({ action: "add", phase: "Ship", tasks: ["Publish 界"] });
  await call({
    action: "update",
    updates: Array.from({ length: 31 }, (_, i) => ({
      action: "done",
      id: i + 1,
    })),
  });
  const height = vi.spyOn(tui.terminal, "rows", "get").mockReturnValue(20);
  const rows = render(80);
  expect(rows.length).toBeLessThanOrEqual(5);
  expect(rows.join(" ")).toContain("● #32 Step 31");
  expect(rows.join(" ")).toContain("○ #33 Publish 界");
  expect(rows[0]).toContain("+31");
  height.mockReturnValue(16);
  expect(render(80)).toHaveLength(1);
  expect(render(80)[0]).toContain("● #32");
  height.mockReturnValue(40);
  expect(render(80).join(" ")).toContain("✓ #31 Step 30");
  expectLinesFitWidth(render(14), 14);
});

it("previews the next work, fits narrow terminals and disappears when finished", async () => {
  const { call, render } = await widgetSession();
  await call({ action: "add", tasks: ["Read docs", "Verify migrations"] });
  await call({ action: "done", id: 1 });
  expect(render(80).join(" ")).toContain("1/2");
  expect(render(80).join(" ")).toContain("●");
  expect(render(80).join(" ")).toContain("Verify migrations");
  expectLinesFitWidth([render(12).join("")], 12);
  await call({ action: "done", id: 2 });
  expect(render(80)).toEqual([]);
});

it("lets the user correct a task without a model turn and informs the model on the next prompt", async () => {
  const { session, call, faux } = await start();
  await call({ action: "add", tasks: ["Check UI"] });
  let calls = 0;
  faux.setResponses([
    () => {
      calls++;
      return fauxAssistantMessage("Unexpected turn");
    },
  ]);
  await session.prompt("/todo done 1");
  await session.prompt("/todo start 1");
  expect(calls).toBe(0);
  let next = "";
  faux.setResponses([
    (context) => {
      next = JSON.stringify(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("Continue");
  expect(next).toContain("1 done: Check UI");
  expect(await call({ action: "list", history: true })).toBe("1 done: Check UI");
});

it("does not reopen completed work on a stale start request", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["Inspect code"] });
  await call({ action: "done", id: 1 });
  await call({ action: "start", id: 1 });
  expect(await call({ action: "list", history: true })).toBe("1 done: Inspect code");
});

it.each([
  ["failed without reason", [{ id: 1, title: "Original", status: "failed" }]],
  ["blocked without reason", [{ id: 1, title: "Original", status: "blocked" }]],
  ["stale reason", [{ id: 1, title: "Original", status: "active", reason: "Old" }]],
  ["pending without focus", [{ id: 1, title: "Original", status: "pending" }]],
  ["conflicting focus", [{ id: 2, title: "Second", status: "active" }]],
  [
    "duplicate ids",
    [
      { id: 1, title: "First", status: "done" },
      { id: 1, title: "Again", status: "active" },
    ],
  ],
  ["malformed", [{ id: 1, title: "Overwrite", status: "unknown" }]],
  ["missing predecessor", [{ id: 3, title: "Orphan", status: "pending" }]],
  ["completed on creation", [{ id: 2, title: "Never added", status: "done" }]],
])("prevents writes to a %s journal and recovers on a clean branch", async (_, data) => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Original"] });
  const point = session.sessionManager.getLeafId();
  if (!point) throw new Error("Missing branch point");
  session.sessionManager.appendCustomEntry("hl-todo", data);
  await session.reload();
  expect(await call({ action: "add", tasks: ["New"] })).toContain("Invalid todo journal");
  await session.navigateTree(point);
  expect(await call({ action: "list" })).toBe("1 active: Original");
});

it("accepts null for omitted optional tool arguments", async () => {
  const { call } = await start();
  expect(
    await call({
      action: "add",
      tasks: ["Check output"],
      phase: null,
      id: null,
      reason: null,
    }),
  ).toBe("1 active: Check output");
});

it("bounds the recovery note and keeps the active item visible on a long plan", async () => {
  const { session, call, faux } = await start();
  const titles = Array.from(
    { length: 30 },
    (_, i) => "Review " + String(i) + " " + "a".repeat(145),
  );
  await call({ action: "add", tasks: titles });
  await call({ action: "start", id: 30 });
  faux.setResponses([
    fauxAssistantMessage("log ".repeat(1000)),
    fauxAssistantMessage("Summary"),
    fauxAssistantMessage("Log reviewed."),
  ]);
  await session.prompt("Review logs");
  await session.compact();
  const note = session.messages.findLast(
    (message) => message.role === "custom" && message.customType === "hl-todo",
  );
  if (note?.role !== "custom") throw new Error("Missing recovery note");
  expect(note.content).toContain("30 active: Review 29");
  expect(note.content).toContain('{"action":"done","id":30}');
  expect(note.content).toContain("1 pending: Review 0 ");
  expect(note.content).not.toContain("2 pending:");
  expect(note.content).toContain("list");
  expect(note.content).not.toContain("offset=");
  await call({ action: "done", id: 30 });
  const page = await call({ action: "list" });
  expect(page).toContain("1 active: Review 0 ");
  expect(page).toContain("2 pending: Review 1 ");
  expect(note.content.length).toBeLessThanOrEqual(2048);
});

it("gives the model planning guidance without a user asking for todo", async () => {
  const { session } = await start();
  expect(session.getActiveToolNames()).toContain("todo");
  expect(session.systemPrompt).toMatch(/Use todo .*3\+/);
  session.setActiveToolsByName(["read"]);
  expect(session.systemPrompt).not.toContain("Use todo");
});

it("advances in the current phase and skips blocked work", async () => {
  const { call } = await start();
  await call({ action: "add", phase: "Other", tasks: ["Later"] });
  await call({ action: "add", phase: "Build", tasks: ["Bundle", "Verify"] });
  await call({ action: "start", id: 2 });
  expect(await call({ action: "block", id: 2, reason: "Waiting" })).toBe(
    "2 blocked: [Build] Bundle (Waiting)",
  );
  expect(await call({ action: "start", id: 3 })).toContain("3 active: [Build] Verify");
  expect(await call({ action: "done", id: 3 })).toContain("1 active: [Other] Later");
});

it("pages open tasks without repeating completed work", async () => {
  const { call } = await start();
  const tasks = Array.from({ length: 30 }, (_, i) => String(i) + " " + "b".repeat(145));
  await call({ action: "add", tasks });
  await call({ action: "done", id: 1 });
  let offset = 0;
  const ids: number[] = [];
  while (offset < 29) {
    const page = await call({ action: "list", offset });
    expect(page.length).toBeLessThanOrEqual(2048);
    const rows = page.split("\n").filter((row) => /^\d+ /.test(row));
    expect(rows.length).toBeGreaterThan(0);
    ids.push(...rows.map((row) => Number.parseInt(row, 10)));
    offset += rows.length;
    expect(/offset=(\d+)/.exec(page)?.[1]).toBe(offset < 29 ? String(offset) : undefined);
  }
  expect(ids).toEqual(tasks.slice(1).map((_, i) => i + 2));
});

it("renames and cancels work without counting it as done", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Wrong", "Keep"] });
  expect(await call({ action: "rename", id: 1, title: "Retest" })).toBe("1 active: Retest");
  expect(await call({ action: "cancel", id: 1 })).toBe("1 cancelled: Retest");
  await session.reload();
  expect(await call({ action: "list" })).toBe("2 pending: Keep");
  expect(await call({ action: "list", history: true })).toContain("1 cancelled: Retest");
});

it("applies the user's menu choice without calling the model", async () => {
  const { session, call, faux } = await start();
  await call({ action: "add", tasks: ["Check output"] });
  const ui = session.extensionRunner.getUIContext();
  await session.bindExtensions({
    uiContext: {
      ...ui,
      select: async (title, items) =>
        title === "Tasks" ? items[0] : items.find((item) => item === "Rename"),
      editor: async () => "Check JSON",
    },
  });
  let calls = 0;
  faux.setResponses([
    () => {
      calls++;
      return fauxAssistantMessage("Unexpected turn");
    },
  ]);
  await session.prompt("/todo");
  expect(calls).toBe(0);
  expect(await call({ action: "list" })).toBe("1 active: Check JSON");
});

it("keeps successful updates compact, with full details on expansion and visible errors", async () => {
  const { session } = await start();
  initTheme("dark");
  const card = new ToolExecutionComponent(
    "todo",
    "test",
    { action: "add", tasks: ["Inspect parser", "Run checks"] },
    undefined,
    session.getToolDefinition("todo"),
    createMenuTui().tui,
    import.meta.dirname,
  );
  card.setArgsComplete();
  const text = () => card.render(90).map(stripTerminalSequences).join("\n");
  card.updateResult({
    content: [{ type: "text", text: "1 active: Inspect parser\n2 pending: Run checks" }],
    isError: false,
  });
  expect(text()).not.toContain("Run checks");
  card.setExpanded(true);
  expect(text()).toContain("2 pending: Run checks");
  card.setExpanded(false);
  card.updateResult({
    content: [{ type: "text", text: "Missing id" }],
    isError: true,
  });
  expect(text()).toContain("Missing id");
});

it("expands the original batch after a later rename without changing the model reply", async () => {
  const { session, call } = await start();
  initTheme("dark");
  const args = { action: "add", tasks: ["Inspect", "Implement", "Test"] };
  expect(await call(args)).toBe("1 active: Inspect\n2-3 pending");
  const result = session.messages.at(-2);
  if (result?.role !== "toolResult") throw new Error("Missing tool result");
  await call({ action: "rename", id: 3, title: "Other" });
  const card = new ToolExecutionComponent(
    "todo",
    result.toolCallId,
    args,
    undefined,
    session.getToolDefinition("todo"),
    createMenuTui().tui,
    import.meta.dirname,
  );
  card.setArgsComplete();
  card.updateResult(result);
  card.setExpanded(true);
  const text = card.render(90).map(stripTerminalSequences).join("\n");
  expect(text).toContain("2 pending: Implement");
  expect(text).toContain("3 pending: Test");
});

it("offers only open tasks and skips the menu when all are closed", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["A", "B", "C"] });
  await call({ action: "done", id: 1 });
  await call({ action: "cancel", id: 2 });
  const select = vi.fn<ExtensionContext["ui"]["select"]>().mockResolvedValue(undefined);
  const notify = vi.fn<ExtensionContext["ui"]["notify"]>();
  await session.bindExtensions({
    uiContext: { ...session.extensionRunner.getUIContext(), select, notify },
  });
  await session.prompt("/todo");
  expect(select.mock.calls[0]?.[1]).toEqual(["3 pending: C"]);
  await call({ action: "start", id: 3 });
  await call({ action: "done", id: 3 });
  await session.prompt("/todo");
  expect(select).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith("No open tasks.");
});

it("keeps the invalid rename draft for correction", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Check"] });
  const editor = vi
    .fn<ExtensionContext["ui"]["editor"]>()
    .mockResolvedValueOnce("Check\nJSON")
    .mockResolvedValue("Check JSON");
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      select: async (title, items) => (title === "Tasks" ? items[0] : "Rename"),
      editor,
    },
  });
  await session.prompt("/todo");
  expect(editor).toHaveBeenNthCalledWith(2, "Rename task", "Check\nJSON");
  expect(await call({ action: "list" })).toBe("1 active: Check JSON");
});

it("notifies on a blank menu edit without changing the title", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Check output"] });
  const notices: string[] = [];
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      select: async (title, items) => (title === "Tasks" ? items[0] : "Rename"),
      editor: vi
        .fn<ExtensionContext["ui"]["editor"]>()
        .mockResolvedValueOnce("  ")
        .mockResolvedValue(undefined),
      notify: (message) => notices.push(message),
    },
  });
  await session.prompt("/todo");
  expect(notices.join(" ")).toContain("title");
  expect(await call({ action: "list" })).toBe("1 active: Check output");
});

it("acknowledges batches without sending every title back to the model", async () => {
  const { call } = await start();
  const reply = await call({
    action: "add",
    tasks: ["Inspect", "Implement", "Test"],
  });
  expect(reply).toContain("1 active: Inspect");
  expect(reply).not.toContain("Implement");
  expect(reply).toContain("2-3");
});

it("lets codemode consume task objects without parsing text", async () => {
  const { session, faux } = await start();
  session.setActiveToolsByName(["todo", "codemode"]);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        code: 'const result=await tools.todo({action:"add",tasks:["Inspect","Build","Check"]}); return result.tasks.map(t=>t.status).join("/");',
      }),
    ),
    fauxAssistantMessage("ok"),
  ]);
  await session.prompt("Plan");
  expect(JSON.stringify(session.messages.at(-2))).toContain("active/pending/pending");
});

it("rejects already cancelled writes before touching the journal", async () => {
  const { session, call } = await start();
  const tool = session.getToolDefinition("todo");
  if (!tool) throw new Error("Missing todo");
  const signal = AbortSignal.abort(new Error("Stopped"));
  await expect(
    tool.execute(
      "abort",
      { action: "add", tasks: ["Skip"] },
      signal,
      undefined,
      session.extensionRunner.createToolContext("abort", signal),
    ),
  ).rejects.toThrow("Stopped");
  expect(await call({ action: "list" })).toBe("No tasks.");
});

it("retains the last good state when Pi rejects a journal write", async () => {
  const { session, call } = await start();
  await call({ action: "add", tasks: ["Check"] });
  const append = vi
    .spyOn(session.sessionManager, "appendCustomEntry")
    .mockImplementationOnce(() => {
      throw new Error("Disk full");
    });
  expect(await call({ action: "done", id: 1 })).toContain("Disk full");
  append.mockRestore();
  expect(await call({ action: "list" })).toBe("1 active: Check");
});

it("exposes local journal permissions and returns only the listed page to scripts", async () => {
  const { session, call, outputs } = await start();
  await call({
    action: "add",
    tasks: Array.from({ length: 30 }, (_, i) => String(i) + "a".repeat(145)),
  });
  const text = await call({ action: "list" });
  const count = text.split("\n").length - 1;
  expect(outputs.at(-1)?.structuredContent).toMatchObject({
    next_offset: count,
  });
  expect(outputs.at(-1)?.structuredContent).toHaveProperty(`tasks.${count - 1}.id`, count);
  expect(outputs.at(-1)?.structuredContent).toHaveProperty("tasks.length", count);
  expect(session.getToolDefinition("todo")?.annotations).toMatchObject({
    openWorldHint: false,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  });
});

it("commits one final state per affected id for mixed updates", async () => {
  const { session, call, outputs } = await start();
  await call({ action: "add", tasks: ["A", "B", "C", "D"] });
  const entries = () =>
    session.sessionManager
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === "hl-todo");
  const count = entries().length;
  const reply = await call({
    action: "update",
    updates: [
      { action: "done", id: 1 },
      { action: "block", id: 2, reason: "Waiting" },
      { action: "start", id: 3 },
      { action: "rename", id: 4, title: "Review" },
    ],
  });
  expect(reply).toContain("3 active: C");
  expect(reply).not.toContain("2 active");
  expect(entries()).toHaveLength(count + 1);
  expect(outputs.at(-1)?.structuredContent).toMatchObject({
    tasks: [
      { id: 1, status: "done" },
      { id: 2, status: "blocked" },
      { id: 3, status: "active" },
      { id: 4, title: "Review" },
    ],
  });
  await session.reload();
  expect(await call({ action: "list" })).toBe(
    "3 active: C\n4 pending: Review\n2 blocked: B (Waiting)",
  );
});

it.each([
  [1, "Duplicate"],
  [99, "open task"],
])("rejects a bad second change to %i without partial progress", async (id, error) => {
  const { call } = await start();
  await call({ action: "add", tasks: ["A", "B"] });
  expect(
    await call({
      action: "update",
      updates: [
        { action: "done", id: 1 },
        { action: "cancel", id },
      ],
    }),
  ).toContain(error);
  expect(await call({ action: "list" })).toBe("1 active: A\n2 pending: B");
});

it("preserves the provider message prefix through grouped calls and an unchanged follow-up", async () => {
  const { session, faux } = await start();
  const requests: string[][] = [];
  const messages = [
    fauxAssistantMessage(
      fauxToolCall("todo", {
        action: "add",
        tasks: ["Read", "Build", "Check"],
      }),
    ),
    fauxAssistantMessage([
      fauxToolCall("todo", { action: "done", id: 1 }),
      fauxToolCall("todo", { action: "done", id: 2 }),
    ]),
    fauxAssistantMessage("Ready"),
    fauxAssistantMessage("ok"),
  ];
  faux.setResponses(
    messages.map((response) => (context) => {
      requests.push(context.messages.map((m) => JSON.stringify(m)));
      return response;
    }),
  );
  await session.prompt("Work");
  await session.prompt("Continue");
  expect(requests).toHaveLength(4);
  expectStablePrefix(requests);
  expect(requests.at(-1)?.join("")).toContain("3 active: Check");
});

it("rejects fields belonging to another action without changing the plan", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["Fix"] });
  for (const args of [
    { action: "done", id: 1, tasks: ["Test"] },
    { action: "add", tasks: ["Ship"], reason: "Waiting" },
    { action: "list", id: 1 },
    { action: "update", updates: [{ action: "done", id: 1 }], history: false },
    { action: "start", id: 1, phase: "Build" },
    { action: "rename", id: 1, title: "Test", offset: 0 },
  ]) {
    expect(await call(args)).toContain("Unexpected");
  }
  expect(await call({ action: "list", history: true })).toBe("1 active: Fix");
});

it("does not silently drop extra changes on a single edit", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["A", "B"] });
  await call({ action: "done", id: 1, updates: [{ action: "cancel", id: 2 }] });
  expect(await call({ action: "list" })).toBe("1 active: A\n2 pending: B");
});

it("keeps batch-only data out of the model's tool reply", async () => {
  const { session, faux } = await start();
  const tasks = Array.from(
    { length: 30 },
    (_, i) => "Inspect " + String(i) + " " + "a".repeat(145),
  );
  let reply = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("todo", { action: "add", tasks })),
    (context) => {
      reply = JSON.stringify(context.messages.filter((m) => m.role === "toolResult"));
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("Inspect");
  expect(reply).toContain("2-30 pending");
  expect(reply).not.toContain("Inspect 29");
});

it("rejects oversized add and update requests rather than truncating a transaction", async () => {
  const { call } = await start();
  const tasks = Array.from({ length: 64 }, (_, i) => "Test " + String(i));
  await call({ action: "add", tasks: [...tasks, "Overflow"] });
  expect(await call({ action: "list" })).toBe("No tasks.");
  await call({ action: "add", tasks });
  await call({ action: "add", tasks: ["Last"] });
  await call({
    action: "update",
    updates: Array.from({ length: 65 }, (_, i) => ({
      id: i + 1,
      action: "done",
    })),
  });
  expect(await call({ action: "list" })).toContain("65 pending: Last");
});

it("rejects edits that would silently discard a title or a reason", async () => {
  const { call } = await start();
  await call({ action: "add", tasks: ["A", "B"] });
  await call({
    action: "update",
    updates: [
      { action: "done", id: 1 },
      { action: "done", id: 2, title: "Still needed" },
    ],
  });
  await call({ action: "done", id: 1, reason: "Blocked until Tuesday" });
  expect(await call({ action: "list" })).toBe("1 active: A\n2 pending: B");
});

function expectStablePrefix(requests: string[][]) {
  for (const [index, before] of requests.slice(0, -1).entries()) {
    expect(requests[index + 1]?.slice(0, before.length)).toEqual(before);
  }
}

function readCall() {
  return fauxToolCall("read", { path: import.meta.filename, limit: 1 });
}

function readStep() {
  return fauxAssistantMessage(readCall());
}

async function work(
  { session, faux }: Awaited<ReturnType<typeof start>>,
  steps: ReturnType<typeof fauxAssistantMessage>[],
) {
  const requests: string[][] = [];
  faux.setResponses(
    [...steps, fauxAssistantMessage("Finished")].map((response) => (context) => {
      requests.push(context.messages.map((m) => JSON.stringify(m)));
      return response;
    }),
  );
  await session.prompt("Investigate");
  expect(session.messages.at(-1)).toMatchObject({
    role: "assistant",
    stopReason: "stop",
  });
  return requests;
}

it("reports unfinished work once after a shell-only run without another model call", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Review", "Build", "Test"] });
  await agent.call({ action: "block", id: 1, reason: "Waiting" });
  await agent.call({ action: "start", id: 2 });
  const { session } = agent;
  const notify = vi.fn<ExtensionContext["ui"]["notify"]>();
  await session.bindExtensions({
    uiContext: { ...session.extensionRunner.getUIContext(), notify },
  });
  const requests = await work(agent, [
    fauxAssistantMessage(fauxToolCall("bash", { command: "true" })),
  ]);
  expect(requests).toHaveLength(2);
  expect(notify).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("2 actionable, 1 blocked. Next: #2 Build"),
    "warning",
  );
  notify.mockClear();
  await agent.call({
    action: "update",
    updates: [
      { action: "done", id: 3 },
      { action: "fail", id: 2, reason: "Mismatch" },
    ],
  });
  expect(notify).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("1 failed, 1 blocked"),
    "warning",
  );
  notify.mockClear();
  await agent.call({ action: "cancel", id: 2 });
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("1 blocked"), "info");
  notify.mockClear();
  await agent.call({ action: "cancel", id: 1 });
  expect(notify).not.toHaveBeenCalled();
});

it("adds one hidden planning hint after three successful tool rounds without a new turn or changing the prefix", async () => {
  const agent = await start();
  const requests = await work(agent, Array.from({ length: 7 }, readStep));
  expect(requests).toHaveLength(8);
  const hints = requests.map(
    (messages) => messages.filter((m) => m.includes("remaining steps")).length,
  );
  expect(hints).toEqual([0, 0, 0, 1, 1, 1, 1, 1]);
  expectStablePrefix(requests);
  expect(agent.session.messages.filter((m) => m.role === "custom")).toMatchObject([
    { display: false },
  ]);
});

it("nudges once after twelve successful work rounds, including bash and codemode", async () => {
  const agent = await start();
  await agent.call({ action: "init", tasks: ["Review"] });
  agent.session.setActiveToolsByName(["todo", "read", "bash", "codemode"]);
  const requests = await work(agent, [
    ...Array.from({ length: 10 }, readStep),
    fauxAssistantMessage(fauxToolCall("bash", { command: "true" })),
    fauxAssistantMessage(fauxToolCall("codemode", { code: "return 1" })),
    ...Array.from({ length: 12 }, readStep),
  ]);
  expect(requests).toHaveLength(25);
  expect(requests[11]?.join("")).not.toContain("still open");
  expect(requests[12]?.join("")).toContain("still open");
  expect(requests.at(-1)?.filter((m) => m.includes("still open"))).toHaveLength(1);
  expectStablePrefix(requests);
});

it("resets work rounds on list and shares the edit reminder budget", async () => {
  const agent = await start();
  await agent.call({ action: "init", tasks: ["Review"] });
  const requests = await work(agent, [
    ...Array.from({ length: 11 }, readStep),
    fauxAssistantMessage(fauxToolCall("todo", { action: "list" })),
    ...Array.from({ length: 11 }, readStep),
    writes(12),
    ...Array.from({ length: 12 }, readStep),
  ]);
  expect(requests[23]?.join("")).not.toContain("still open");
  expect(requests[24]?.filter((m) => m.includes("still open"))).toHaveLength(1);
  expect(requests.at(-1)?.filter((m) => m.includes("still open"))).toHaveLength(1);
});

it("stays silent with an existing plan", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Fix", "Test"] });
  await work(agent, Array.from({ length: 4 }, readStep));
  expect(agent.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("does not ask for a new plan after the model already used todo", async () => {
  const agent = await start();
  await work(agent, [
    fauxAssistantMessage(fauxToolCall("todo", { action: "list" })),
    ...Array.from({ length: 4 }, readStep),
  ]);
  expect(agent.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("does not advertise a disabled tool", async () => {
  const agent = await start();
  agent.session.setActiveToolsByName(["read"]);
  await work(agent, Array.from({ length: 3 }, readStep));
  expect(agent.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("does not accumulate parallel reads, failed tools or short requests", async () => {
  const agent = await start();
  const parallel = fauxAssistantMessage(Array.from({ length: 3 }, readCall));
  const failed = fauxAssistantMessage(
    fauxToolCall("read", {
      path: resolve(import.meta.dirname, "missing-file.txt"),
    }),
  );
  await work(agent, [parallel, failed, readStep()]);
  await work(agent, [readStep(), readStep()]);
  await work(agent, []);
  expect(agent.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("does not repeat an ignored hint on the same branch after reload", async () => {
  const agent = await start();
  await work(agent, Array.from({ length: 3 }, readStep));
  await agent.session.reload();
  await work(agent, Array.from({ length: 3 }, readStep));
  const hints = agent.session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "hl-todo-hint");
  expect(hints).toHaveLength(1);
});

function writes(count: number) {
  return fauxAssistantMessage(
    Array.from({ length: count }, () =>
      fauxToolCall("write", { path: "example.txt", content: "updated" }),
    ),
  );
}

it("nudges only twice at twelve successful writes with unfinished work, without forcing a turn", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Fix", "Test"] });
  const requests = await work(agent, [
    writes(11),
    readStep(),
    fauxAssistantMessage(fauxToolCall("bash", { command: "true" })),
    fauxAssistantMessage(fauxToolCall("write", { path: "example.txt", content: "" })),
    writes(1),
    writes(12),
    writes(12),
  ]);
  expect(
    requests.map((messages) => messages.filter((m) => m.includes("still open")).length),
  ).toEqual([0, 0, 0, 0, 0, 1, 2, 2]);
  expectStablePrefix(requests);
});

it("resets the interval on a list read but only restores the reminder budget on progress", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Fix", "Test"] });
  const list = () => fauxAssistantMessage(fauxToolCall("todo", { action: "list" }));
  const done = fauxAssistantMessage(fauxToolCall("todo", { action: "done", id: 1 }));
  const requests = await work(agent, [
    writes(11),
    list(),
    writes(1),
    writes(11),
    writes(12),
    list(),
    writes(12),
    done,
    writes(12),
  ]);
  expect(
    requests.map((messages) => messages.filter((m) => m.includes("still open")).length),
  ).toEqual([0, 0, 0, 0, 1, 2, 2, 2, 2, 3]);
  expect(requests.at(-1)?.join("")).toContain("still open: 1");
});

it("keeps the reminder interval and budget on rejected or unchanged edits", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Fix"] });
  const requests = await work(agent, [
    writes(11),
    fauxAssistantMessage(fauxToolCall("todo", { action: "done", id: 99 })),
    writes(1),
    writes(12),
    fauxAssistantMessage(fauxToolCall("todo", { action: "start", id: 1 })),
    writes(12),
  ]);
  expect(
    requests.map((messages) => messages.filter((m) => m.includes("still open")).length),
  ).toEqual([0, 0, 0, 1, 2, 2, 2]);
  expect(
    agent.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "hl-todo"),
  ).toHaveLength(1);
});

it("labels the reminder count as actionable when another task is blocked", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Review", "Build"] });
  await agent.call({ action: "block", id: 1, reason: "Waiting" });
  await agent.call({ action: "start", id: 2 });
  const requests = await work(agent, [writes(12)]);
  expect(requests.at(-1)?.join("")).toContain("Actionable tasks still open: 1");
});

it("does not nudge when only blocked tasks remain", async () => {
  const agent = await start();
  await agent.call({ action: "add", tasks: ["Review"] });
  await agent.call({ action: "block", id: 1, reason: "Waiting for feedback" });
  await work(agent, [writes(12)]);
  expect(agent.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("keeps the preview and grouped advances in sync across phases and blockers", async () => {
  const { call } = await start();
  await call({ action: "add", phase: "Release", tasks: ["Ship", "Notify"] });
  await call({
    action: "add",
    phase: "Build",
    tasks: ["Compile", "Lint", "Test"],
  });
  await call({ action: "block", id: 4, reason: "Waiting" });
  await call({ action: "start", id: 3 });
  expect(await call({ action: "list" })).toBe(
    "3 active: [Build] Compile\n5 pending: [Build] Test\n1 pending: [Release] Ship\n2 pending: [Release] Notify\n4 blocked: [Build] Lint (Waiting)",
  );
  await call({
    action: "update",
    updates: [
      { action: "done", id: 3 },
      { action: "done", id: 5 },
      { action: "cancel", id: 1 },
    ],
  });
  expect(await call({ action: "list" })).toBe(
    "2 pending: [Release] Notify\n4 blocked: [Build] Lint (Waiting)",
  );
});

it("lists the actual successor before earlier tasks from another phase", async () => {
  const { call } = await start();
  await call({ action: "add", phase: "Release", tasks: ["Publish"] });
  await call({ action: "add", phase: "Build", tasks: ["Compile", "Check"] });
  await call({ action: "start", id: 2 });
  expect(await call({ action: "list" })).toBe(
    "2 active: [Build] Compile\n3 pending: [Build] Check\n1 pending: [Release] Publish",
  );
  expect(await call({ action: "done", id: 2 })).toContain("3 active: [Build] Check");
});

it("gives a stale plan's active id and next action without a list call", async () => {
  const agent = await start();
  await agent.call({ action: "add", phase: "Docs", tasks: ["Publish"] });
  await agent.call({
    action: "add",
    phase: "CI",
    tasks: ["Fix lint", "Run tests"],
  });
  await agent.call({ action: "start", id: 2 });
  await work(agent, [writes(12)]);
  const hint = agent.session.messages.findLast((m) => m.role === "custom");
  if (hint?.role !== "custom") throw new Error("Missing progress reminder");
  expect(hint.content).toContain("2 active: [CI] Fix lint");
  expect(hint.content).toContain('{"action":"done","id":2}');
  expect(hint.content).toContain("3 pending: [CI] Run tests");
  expect(hint.content).not.toContain("Publish");
});

it("does not inject todo instructions on compaction while the tool is disabled", async () => {
  const { session, faux, call } = await start();
  await call({ action: "add", tasks: ["Build", "Verify"] });
  session.setActiveToolsByName(["read"]);
  faux.setResponses([
    fauxAssistantMessage("log ".repeat(1000)),
    fauxAssistantMessage("Summary"),
    fauxAssistantMessage("Ok"),
  ]);
  await session.prompt("Review logs");
  await session.compact();
  expect(session.messages.filter((m) => m.role === "custom" && m.customType === "hl-todo")).toEqual(
    [],
  );
});
