import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, statSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import {
  fauxAssistantMessage,
  fauxProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  initTheme,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { errorCode } from "pi-hl-utils/errors";
import { createMenuTui } from "pi-hl-utils/testing/menu-ui";
import { it, expect, onTestFinished } from "vitest";

async function start(
  afterSeconds = 30,
  manager = SessionManager.inMemory(import.meta.dirname),
  maxJobs = 16,
  onWidget?: () => void,
) {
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
  const settings = {
    "pi-hl-background": {
      afterSeconds,
      ...(maxJobs === 16 ? {} : { maxJobs }),
    },
    retry: { enabled: false },
    compaction: { keepRecentTokens: 100, reserveTokens: 1000 },
  };
  const settingsManager = SettingsManager.inMemory(settings);
  const bashResults: unknown[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    extensionFactories: [
      (pi) => {
        pi.on("tool_result", (event) => {
          if (event.toolName === "bash") bashResults.push(event.structuredContent);
        });
      },
    ],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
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
    sessionManager: manager,
    tools: ["bash", "background"],
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    session.dispose();
  }
  onTestFinished(close);
  initTheme("dark");
  const ui = session.extensionRunner.getUIContext();
  const notices: string[] = [];
  const choices: string[] = [];
  let render: (width: number) => string[] = () => [];
  await session.bindExtensions({
    uiContext: {
      ...ui,
      notify(text) {
        notices.push(text);
      },
      select(_title, options) {
        return Promise.resolve(choices.shift() ?? options[0]);
      },
      confirm() {
        return Promise.resolve(choices.shift() === "yes");
      },
      setWidget(_key, content) {
        if (typeof content !== "function") {
          render = () => [];
          return;
        }
        onWidget?.();
        const component = content(createMenuTui().tui, ui.theme);
        render = (width) => component.render(width).map(stripTerminalSequences);
      },
    },
  });
  async function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
    const tool = fauxToolCall(name, args);
    faux.setResponses([fauxAssistantMessage(tool), fauxAssistantMessage("ok")]);
    await session.prompt("Run command");
    const result = session.messages.findLast(
      (message) => message.role === "toolResult" && message.toolCallId === tool.id,
    );
    if (result?.role !== "toolResult") throw new Error("Missing tool result");
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return {
    session,
    call,
    faux,
    notices,
    choices,
    bashResults,
    close,
    widget: (width: number) => render(width),
  };
}

async function interrupt(behavior: "steer" | "followUp") {
  const { session, faux, bashResults } = await start();
  const ready = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (
      event.type === "tool_execution_update" &&
      JSON.stringify(event.partialResult).includes("working")
    )
      ready.resolve();
  });
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("bash", {
        command: "echo working; sleep 1; echo finished",
      }),
    ),
    fauxAssistantMessage("ok"),
    fauxAssistantMessage("done"),
  ]);
  const run = session.prompt("run");
  await ready.promise;
  await session.prompt("new task", { streamingBehavior: behavior });
  await run;
  const result = session.messages.find((m) => m.role === "toolResult");
  if (result?.role !== "toolResult") throw new Error("Missing tool result");
  return { result, bashResults };
}
it("keeps foreground Bash synchronous for a follow-up", async () => {
  const { result } = await interrupt("followUp");
  expect(JSON.stringify(result.content)).toContain("finished");
  expect(JSON.stringify(result.content)).not.toContain("Background");
});
it("hands foreground Bash off immediately for a steer", async () => {
  const { result, bashResults } = await interrupt("steer");
  expect(bashResults[0]).toMatchObject({
    background: { id: 1, reason: "steer" },
  });
  expect(JSON.stringify(result.content)).toContain("working");
  expect(JSON.stringify(result.content)).not.toContain("finished");
});

it("returns fast failures without creating a job or another turn", async () => {
  const { call } = await start();
  const result = await call("bash", {
    command: "echo failed; exit 7",
    background: true,
  });
  expect(result).toContain("failed");
  expect(result).toContain("code 7");
  expect(await call("background", {})).toContain("No background jobs");
});

it("avoids a second notice for a result already inspected by the agent", async () => {
  const { session, call } = await start();
  await call("bash", { command: "sleep 0.6; echo result", background: true });
  await expect.poll(() => call("background", { id: 1 }), { interval: 20 }).toContain("exit 0");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(0);
});

it("hands off once without replacing the shell deadline", async () => {
  const { call } = await start(0.1);
  expect(await call("bash", { command: "echo once; sleep 6", timeout: 0.7 })).toContain(
    "Background #1",
  );
  await expect.poll(() => call("background", { id: 1 }), { timeout: 3000 }).toContain("exit 124");
  expect((await call("background", { id: 1 })).match(/once/g)).toHaveLength(1);
});

it("recovers a running job on reload", async () => {
  const { session, call, notices } = await start();
  const gate = resolve(mkdtempSync("/tmp/hl-bg-gate-"), "release");
  await call("bash", {
    command: `until test -f '${gate}'; do sleep 0.05; done; echo resumed`,
    background: true,
    timeout: 5,
  });
  try {
    await session.reload();
    expect(await call("background", { id: 1 })).toContain("running");
    expect(notices.join(" ")).not.toContain("worker lost");
  } finally {
    writeFileSync(gate, "");
  }
  await expect.poll(() => call("background", { id: 1 }), { timeout: 2500 }).toContain("resumed");
});

it("stops the entire job even when it ignores TERM", async () => {
  const { call } = await start();
  await call("bash", {
    command: "trap '' TERM; echo active; sleep 6; echo unexpected",
    background: true,
  });
  await call("background", { id: 1, stop: true });
  await expect.poll(() => call("background", { id: 1 }), { timeout: 1500 }).toContain("stopped");
});
it("preserves shell quotes and multiline scripts", async () => {
  const { call } = await start();
  expect(await call("bash", { command: "x='a ; b'\nprintf '%s' \"$x\"" })).toBe("a ; b");
});
it("reserves the last job slot across parallel calls in one turn", async () => {
  const { session, faux, call } = await start(30, undefined, 1);
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("bash", { command: "sleep 2", background: true }),
      fauxToolCall("bash", { command: "sleep 3", background: true }),
    ]),
    fauxAssistantMessage("ok"),
  ]);
  await session.prompt("Run both commands");
  const results = session.messages.filter((message) => message.role === "toolResult");
  expect(results).toHaveLength(2);
  expect(results.filter((result) => result.isError)).toHaveLength(1);
  const error = results.find((result) => result.isError)?.content[0];
  expect(error?.type === "text" && error.text).toContain("Background job limit reached");
  expect(await call("background", {})).toContain("#1");
  await call("background", { id: 1, stop: true });
});

it("counts a promoted command once while handing it to the monitor", async () => {
  let second: Promise<unknown> | undefined;
  const { session, call } = await start(30, undefined, 2, () => {
    if (!bash) throw new Error("Missing Bash tool");
    second ??= bash
      .execute("parallel", {
        command: "printf admitted",
        background: true,
      })
      .catch((error: unknown) => error);
  });
  const bash = session.agent.state.tools.find((tool) => tool.name === "bash");
  await call("bash", { command: "sleep 2", background: true });
  await expect(second).resolves.toMatchObject({
    content: [{ type: "text", text: "admitted" }],
  });
  await call("background", { id: 1, stop: true });
});

it("limits explicit jobs before launch and frees capacity on exit", async () => {
  const { call } = await start(30, undefined, 1);
  await call("bash", { command: "sleep 3", background: true });
  const second = await call("bash", {
    command: "echo should-not-run",
    background: true,
  });
  expect(second).toContain("limit");
  expect(second).not.toContain("should-not-run");
  expect(await call("bash", { command: "echo foreground" })).toContain("foreground");
  await call("background", { id: 1, stop: true });
  await expect.poll(() => call("background", { id: 1 })).toContain("stopped");
  expect(await call("bash", { command: "sleep 0.6", background: true })).toContain("Background #2");
});

it("removes a finished log only after confirmation and preserves job numbers", async () => {
  const { session, call, choices } = await start();
  await call("bash", { command: "sleep 0.45; echo done", background: true });
  await expect.poll(() => call("background", { id: 1 })).toContain("exit 0");
  const path = (await call("background", { id: 1 })).split("\n")[0]?.split(" ").at(-1);
  if (!path) throw new Error("Missing output path");
  choices.push("#1 exit 0", "Remove", "no");
  await session.prompt("/bg");
  expect(existsSync(path)).toBe(true);
  choices.push("#1 exit 0", "Remove", "yes");
  await session.prompt("/bg");
  expect(existsSync(path)).toBe(false);
  await session.reload();
  expect(await call("background", { id: 1 })).toContain("Unknown");
  expect(await call("bash", { command: "sleep 0.6", background: true })).toContain("Background #2");
});

it("bounds the job log without losing the final diagnostic or exit code", async () => {
  const { call } = await start();
  await call("bash", {
    command: "sleep 0.4; head -c 20000000 /dev/zero; echo end-of-log; exit 9",
    background: true,
  });
  await expect.poll(() => call("background", { id: 1 }), { timeout: 3500 }).toContain("exit 9");
  const final = await call("background", { id: 1 });
  expect(final).toContain("end-of-log");
  const path = final.split("\n")[0]?.split(" ").at(-1);
  if (!path) throw new Error("Missing log");
  expect(statSync(path).size).toBeLessThan(17_000_000);
  expect(final).toContain("truncated");
});

it("stops a selected job and rejects unknown ids", async () => {
  const { call } = await start();
  await call("bash", { command: "sleep 3; echo unwanted", background: true });
  expect(await call("background", { id: 2, stop: true })).toContain("Unknown");
  await call("background", { id: 1, stop: true });
  await expect.poll(() => call("background", { id: 1 }), { timeout: 1500 }).toContain("stopped");
});

function publishResult(dir: string, value: string) {
  writeFileSync(resolve(dir, "pending"), value);
  renameSync(resolve(dir, "pending"), resolve(dir, "result"));
}

function savedJobs(count: number) {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const hash = createHash("sha256").update(manager.getSessionId()).digest("hex").slice(0, 16);
  const dirs = Array.from({ length: count }, (_, index) => {
    const dir = mkdtempSync("/tmp/hl-bg-" + hash + "-");
    writeFileSync(resolve(dir, "output"), "output-" + (index + 1));
    manager.appendCustomEntry("pi-hl-background", dir);
    return dir;
  });
  return { manager, dirs };
}

it("keeps thirty completions out of chat and surfaces the failed job once", async () => {
  const { manager, dirs } = savedJobs(30);
  const { session, notices, call } = await start(30, manager);
  const signals = () => session.messages.filter((m) => m.role === "custom");
  const ids = () =>
    signals().flatMap((m) =>
      [...String(m.content).matchAll(/Background #(\d+):/g)].map((match) => Number(match[1])),
    );
  for (const end of [10, 20, 30]) {
    dirs.slice(end - 10, end).forEach((dir) => publishResult(dir, dir === dirs[14] ? "9" : "0"));
    const expected = new Set(Array.from({ length: end }, (_, i) => i + 1));
    await expect.poll(() => new Set(ids())).toEqual(expected);
    expect(ids()).toHaveLength(expected.size);
  }
  expect(signals().filter((m) => m.display)).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("#15: exit 9");
  expect(notices[0]).toMatch(/\/bg for details\.$/);
  expect(session.messages.some((m) => m.role === "assistant")).toBe(false);
  for (let id = 1; id <= 30; id++)
    expect(await call("background", { id })).toContain("output-" + id);
  expect(ids()).toHaveLength(30);
  expect(notices).toHaveLength(1);
});

it("keeps the agent signal when the user opens /bg before delivery", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, notices } = await start(30, manager);
  for (const dir of dirs) writeFileSync(resolve(dir, "result"), "0");
  await session.prompt("/bg");
  expect(notices.join(" ")).toContain("output-1");
  await expect.poll(() => session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
  expect(notices).toHaveLength(1);
});

it("recovers a result across reload before delivery without waking the model", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, notices } = await start(30, manager);
  for (const dir of dirs) writeFileSync(resolve(dir, "result"), "7");
  await session.reload();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("#1: exit 7");
  expect(session.messages).toHaveLength(0);
});

it("summarizes unread results once on resume and retains uncertainty", async () => {
  const { manager, dirs } = savedJobs(30);
  dirs.forEach((dir, i) => writeFileSync(resolve(dir, "result"), i === 4 ? "worker lost" : "0"));
  const { session, notices } = await start(30, manager);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("30");
  expect(notices[0]).toContain("#5: worker lost");
  expect(notices[0]).toContain("/bg");
  await session.reload();
  expect(notices).toHaveLength(1);
  expect(session.messages).toHaveLength(0);
});

it.each(["resume", "live"])(
  "keeps every lost monitor identifiable after a mixed %s batch",
  async (mode) => {
    const { manager, dirs } = savedJobs(3);
    const finish = () => dirs.forEach((dir, index) => publishResult(dir, index ? "invalid" : "9"));
    if (mode === "resume") finish();
    const { notices, call } = await start(30, manager);
    if (mode === "live") finish();
    await expect.poll(() => notices.length).toBe(1);
    // A transient status error can disappear without restoring the observer.
    for (const dir of dirs.slice(1)) renameSync(resolve(dir, "result"), resolve(dir, "old-result"));
    const list = await call("background", {});
    expect(list).toContain("#1 exit 9");
    for (const id of [2, 3]) {
      expect(list).toContain(
        "#" + id + " running · monitoring lost: Invalid background exit status",
      );
      expect(await call("background", { id })).toContain(
        "monitoring lost: Invalid background exit status",
      );
    }
    expect(notices).toHaveLength(1);
  },
);

it("reports bad status data without hiding healthy jobs", async () => {
  const { manager, dirs } = savedJobs(2);
  dirs.forEach((dir, i) => writeFileSync(resolve(dir, "result"), i ? "0" : "invalid"));
  const { notices, call, session } = await start(30, manager);
  expect(notices.join(" ")).toContain("Invalid background exit status");
  expect(await call("background", { id: 1 })).toContain("output-1");
  await session.prompt("/bg");
  expect(notices.at(-1)).toContain("output-1");
  expect(await call("background", {})).toContain("#1 unavailable: Invalid background exit status");
  expect(await call("background", { id: 2 })).toContain("output-2");
});

it("wakes idle Pi once with the actual result", async () => {
  const { session, call, faux } = await start();
  await call("bash", {
    command: "sleep 0.3; echo collected",
    background: true,
  });
  faux.setResponses([fauxAssistantMessage("acknowledged")]);
  await expect
    .poll(() => JSON.stringify(session.messages.at(-1)), { timeout: 1800 })
    .toContain("acknowledged");
  const notices = session.messages.filter((m) => m.role === "custom");
  expect(notices).toHaveLength(1);
  expect(JSON.stringify(notices)).toContain("exit 0");
  expect(notices[0]?.display).toBe(false);
});

it("never assigns a missing job's id to its neighbour after reload or branch navigation", async () => {
  const { session, call } = await start();
  const root = session.sessionManager.appendCustomEntry("pi-hl-background", {
    dir: "/tmp/not-owned",
    label: "Missing",
  });
  await session.reload();
  const second = await call("bash", {
    command: "sleep 0.6; echo second",
    background: true,
    label: "Checks",
  });
  expect(second).toContain("Background #2");
  await session.reload();
  await session.navigateTree(root);
  expect(await call("background", { id: 1 })).toContain("Unknown");
  expect(await call("background", {})).toContain("Checks");
  expect(await call("bash", { command: "sleep 0.6; echo third", background: true })).toContain(
    "Background #3",
  );
  await session.reload();
  await expect.poll(() => call("background", { id: 2 }), { timeout: 2500 }).toContain("second");
  await expect.poll(() => call("background", { id: 3 }), { timeout: 2500 }).toContain("third");
});

it.each(["unsafe\u001b[0m", "\ufe0f"])(
  "rejects unsafe or invisible job labels before starting the command: %j",
  async (label) => {
    const { call } = await start();
    const marker = resolve(mkdtempSync(resolve(tmpdir(), "hl-label-")), "launched");
    expect(
      await call("bash", {
        command: `touch '${marker}'`,
        background: true,
        label,
      }),
    ).toContain("single-line job label");
    expect(existsSync(marker)).toBe(false);
    expect(await call("background", {})).toBe("No background jobs");
  },
);

it("keeps later jobs available after a saved directory loses its log", async () => {
  const { session, call } = await start();
  const hash = createHash("sha256")
    .update(session.sessionManager.getSessionId())
    .digest("hex")
    .slice(0, 16);
  const missing = mkdtempSync("/tmp/hl-bg-" + hash + "-");
  session.sessionManager.appendCustomEntry("pi-hl-background", missing);
  await call("bash", { command: "echo healthy; sleep 1", background: true });
  await session.reload();
  expect(await call("background", {})).toContain("#1 unavailable");
  expect(await call("background", { id: 2 })).toContain("healthy");
});

it("keeps a known exit status when the corresponding output is missing", async () => {
  const { session, call } = await start();
  const hash = createHash("sha256")
    .update(session.sessionManager.getSessionId())
    .digest("hex")
    .slice(0, 16);
  const dir = mkdtempSync("/tmp/hl-bg-" + hash + "-");
  writeFileSync(resolve(dir, "result"), "9");
  session.sessionManager.appendCustomEntry("pi-hl-background", dir);
  await session.reload();
  expect(await call("background", { id: 1 })).toBe("exit 9 (output unavailable)");
});

it("keeps ids stable when an earlier log is unavailable", async () => {
  const { session, call } = await start();
  session.sessionManager.appendCustomEntry("pi-hl-background", "/tmp/not-an-owned-job");
  await session.reload();
  expect(await call("bash", { command: "sleep 0.6; echo second", background: true })).toContain(
    "Background #2",
  );
  expect(await call("background", { id: 1 })).toContain("Unknown");
});

it("preserves the Pi session and terminal environment without starting tmux", async () => {
  const { session, call } = await start();
  const reply = await call("bash", {
    command: 'printf "%s:%s" "$PI_SESSION_ID" "$TMUX"',
  });
  expect(reply).toBe(session.sessionManager.getSessionId() + ":" + (process.env.TMUX ?? ""));
});
it("distinguishes a command returning 124 from a deadline", async () => {
  const { call } = await start();
  expect(await call("bash", { command: "exit 124", timeout: 3 })).toContain("exited with code 124");
});
it("rejects invalid timeouts before launching a job and releases the slot", async () => {
  const { call } = await start(30, undefined, 1);
  const reply = await call("bash", {
    command: "echo should-not-run",
    timeout: 0,
    background: true,
  });
  expect(reply).toContain("Invalid timeout");
  expect(reply).not.toContain("exited with code");
  expect(await call("background", {})).toBe("No background jobs");
  expect(await call("bash", { command: "echo ready", background: true })).toContain("ready");
});
it("recovers after the detached worker exits", async () => {
  const { call } = await start();
  const parent = Number(await call("bash", { command: "echo $PPID" }));
  if (!Number.isSafeInteger(parent) || parent <= 1 || parent === process.pid)
    throw new Error("Missing worker pid");
  const owner = execFileSync("ps", ["-o", "ppid=", "-p", String(parent)], {
    encoding: "utf8",
  });
  if (Number(owner) !== process.pid) throw new Error("Not our test worker");
  process.kill(parent, "SIGKILL");
  await expect
    .poll(() => call("bash", { command: "echo recovered" }), { timeout: 2500 })
    .toContain("recovered");
});
it("cleans foreground files after cancellation", async () => {
  const { session, faux } = await start();
  const ready = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (
      event.type === "tool_execution_update" &&
      JSON.stringify(event.partialResult).includes("running")
    )
      ready.resolve();
  });
  const key = createHash("sha256")
    .update(session.sessionManager.getSessionId())
    .digest("hex")
    .slice(0, 16);
  const dirs = () => readdirSync("/tmp").filter((name) => name.startsWith("hl-bg-" + key + "-"));
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "echo running; sleep 4" })),
    fauxAssistantMessage("ok"),
  ]);
  const run = session.prompt("Run command");
  await ready.promise;
  expect(dirs()).toHaveLength(1);
  await session.abort();
  await run;
  await expect.poll(dirs, { timeout: 1000 }).toEqual([]);
});

it("keeps the most recent decimal progress visible when the next line has no percentage", async () => {
  const { call, widget } = await start();
  await call("bash", {
    command: "echo '12% then 42,5 %'; echo next; sleep 3",
    background: true,
  });
  await expect.poll(() => widget(60).join(" ")).toContain("42.5%");
  expect(widget(24).join(" ")).toContain("1 running");
  await call("background", { id: 1, stop: true });
});

it("shows progress and opens the selected output from /bg", async () => {
  const { call, session, widget, notices } = await start();
  await call("bash", {
    command: "echo 'progress 35%'; sleep 3",
    label: "Tests " + "x".repeat(58),
    background: true,
  });
  await expect.poll(() => widget(60).join(" ")).toContain("35%");
  expect(widget(60).join(" ")).toContain("Tests");
  expect(widget(30).join(" ")).toContain("Tests");
  expect(widget(10).every((row) => visibleWidth(row) <= 10)).toBe(true);
  await session.prompt("/bg");
  expect(notices.join(" ")).toContain("progress 35%");
  await call("background", { id: 1, stop: true });
  await expect.poll(() => widget(60)).toEqual([]);
});

it("releases a lost worker's slot when resuming without an exit record", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "hl-background-test-"));
  const manager = SessionManager.create(import.meta.dirname, dir);
  const first = await start(30, manager);
  const pid = Number(await first.call("bash", { command: "echo $PPID" }));
  expect(pid).toBeGreaterThan(1);
  await first.call("bash", {
    command: "echo retained; sleep 0.5",
    background: true,
  });
  const entry = manager
    .getEntries()
    .find((item) => item.type === "custom" && item.customType === "pi-hl-background");
  if (entry?.type !== "custom" || typeof entry.data !== "string") throw new Error("Missing job");
  const file = manager.getSessionFile();
  if (!file) throw new Error("Missing session file");
  await first.close();
  await expect
    .poll(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return errorCode(error) === "ESRCH";
        }
      },
      { timeout: 3000 },
    )
    .toBe(true);
  // Recreate the on-disk state after a crash with no Pi process to record the loss.
  renameSync(resolve(entry.data, "result"), resolve(entry.data, "pending"));
  const next = await start(30, SessionManager.open(file, dir), 1);
  expect(next.notices.join(" ")).toContain("Background #1: worker lost");
  expect(existsSync(resolve(entry.data, "result"))).toBe(false);
  expect(await next.call("background", {})).toContain("#1 worker lost");
  expect(await next.call("background", { id: 1 })).toContain("retained");
  expect(await next.call("bash", { command: "printf fresh", background: true })).toContain("fresh");
});

it("reports jobs completed while Pi was closed on resume", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "hl-background-test-"));
  const manager = SessionManager.create(import.meta.dirname, dir);
  const first = await start(30, manager);
  await first.call("bash", {
    command: "sleep 0.3; echo offline",
    background: true,
  });
  const file = manager.getSessionFile();
  if (!file) throw new Error("Missing session file");
  await first.close();
  await new Promise((resolve) => setTimeout(resolve, 650));
  const next = await start(30, SessionManager.open(file, dir));
  expect(next.notices.join(" ")).toContain("Background #1: exit 0");
  expect(await next.call("background", { id: 1 })).toContain("offline");
});

it.each(["shortcut", "/bg now"])("moves a running command with %s", async (action) => {
  const { session, call } = await start();
  const runner = session.extensionRunner;
  const keys = runner.getShortcuts({});
  expect(keys.has("alt+b")).toBe(false);
  const shortcut = keys.get("alt+g");
  if (!shortcut) throw new Error("Missing shortcut");
  const ready = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (
      event.type === "tool_execution_update" &&
      JSON.stringify(event.partialResult).includes("ready")
    )
      ready.resolve();
  });
  const result = call("bash", { command: "echo ready; sleep 2" });
  await ready.promise;
  if (action === "shortcut") await shortcut.handler(runner.createContext());
  else await session.prompt(action);
  expect(await result).toContain("Background #1");
  await call("background", { id: 1, stop: true });
});

it("returns a job before a command finishes and retrieves its real exit status", async () => {
  const { call } = await start();
  const reply = await call("bash", {
    command: "sleep 0.6; echo finished; exit 7",
    background: true,
  });
  expect(reply).toContain("Background #1");
  expect(await call("background", {})).toContain("running");
  await expect.poll(() => call("background", { id: 1 }), { timeout: 4000 }).toContain("exit 7");
  expect(await call("background", { id: 1 })).toContain("finished");
});
