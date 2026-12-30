import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  statSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { errorCode } from "pi-hl-utils/errors";
import { createMenuTui } from "pi-hl-utils/testing/menu-ui";
import { it, expect, onTestFinished, vi } from "vitest";

// The extension keeps the `watch` it first loads, so this spy stays for the whole file.
const watching = vi.spyOn(fs, "watch");
syncBuiltinESMExports();

async function start(
  afterSeconds = 30,
  manager = SessionManager.inMemory(import.meta.dirname),
  maxJobs = 16,
  onWidget?: () => void,
  extra: ExtensionFactory[] = [],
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
      ...extra,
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
  const editor = { text: "" };
  const { tui } = createMenuTui();
  let render: (width: number) => string[] = () => [];
  await session.bindExtensions({
    uiContext: {
      ...ui,
      getEditorText: () => editor.text,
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
        const component = content(tui, ui.theme);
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
    editor,
    bashResults,
    close,
    tui,
    widget: (width: number) => render(width),
  };
}

async function interrupt(behavior: "steer" | "followUp", options = {}) {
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
        ...options,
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
  return { result, bashResults, session, faux };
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

function standalone(script: string) {
  // Vitest's own handles would mask an early exit when there is no handoff timer.
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import fs, { mkdtempSync, writeFileSync } from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import assert from "node:assert/strict";
        import { tmpdir } from "node:os";
        import { join } from "node:path";
        import { foreground } from "./src/job.ts";
        const dir = mkdtempSync(join(tmpdir(), "pi-foreground-"));
        writeFileSync(join(dir, "output"), "");
        const run = async () => foreground(dir, {}, new Promise(() => {}));
        ${script}
      `,
    ],
    {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      timeout: 5000,
    },
  );
  return output.trim();
}

it("keeps a standalone Node caller alive only until foreground completion", () => {
  const output = standalone(`
    setTimeout(() => writeFileSync(join(dir, "result"), "0"), 300).unref();
    console.log(await run());
  `);
  expect(output).toBe("0");
});

it("ends a foreground command whose completion event never arrives, leaving no timer", () => {
  const output = standalone(`
    await import("./test/silent-watch.mjs");
    const timers = new Set();
    const { setInterval, clearInterval } = globalThis;
    globalThis.setInterval = (...args) => {
      const timer = setInterval(...args);
      timers.add(timer);
      return timer;
    };
    globalThis.clearInterval = (timer) => {
      timers.delete(timer);
      clearInterval(timer);
    };
    setTimeout(() => writeFileSync(join(dir, "result"), "0"), 100).unref();
    console.log(await run(), timers.size);
  `);
  expect(output).toBe("0 0");
});

it("ends a foreground command whose watchers fail, without another reason to stay alive", () => {
  const output = standalone(`
    const watchers = [];
    const { watch } = fs;
    fs.watch = (...args) => {
      const watcher = watch(...args);
      watchers.push(watcher);
      return watcher;
    };
    syncBuiltinESMExports();
    const ended = run();
    assert.equal(watchers.length, 2);
    for (const watcher of watchers) {
      // Node closes a watcher before it reports its error.
      watcher.close();
      watcher.emit("error", new Error("watch failed"));
    }
    setTimeout(() => writeFileSync(join(dir, "result"), "0"), 300).unref();
    console.log(await ended);
  `);
  expect(output).toBe("0");
});

it("releases the directory watcher and file if the log disappears after open", () => {
  const output = standalone(`
    const open = fs.openSync;
    let fd;
    fs.openSync = (path, flags) => {
      fd = open(path, flags);
      fs.renameSync(path, join(dir, "moved"));
      return fd;
    };
    syncBuiltinESMExports();
    await assert.rejects(run, { code: "ENOENT" });
    assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
    console.log("closed");
  `);
  expect(output).toBe("closed");
});

it("keeps the original Bash result past the threshold only for explicit false", async () => {
  const { call, bashResults } = await start(0.05);
  const command = "sleep 0.3; echo finished";
  await call("bash", { command, background: false, timeout: 5 });
  expect(bashResults).toMatchObject([{ exit_code: 0, output: "finished\n" }]);
  await call("bash", { command, background: null });
  expect(bashResults[1]).toMatchObject({
    background: { id: 1, reason: "threshold" },
  });
});

it("lets steering override explicit foreground but not a follow-up", async () => {
  const queued = await interrupt("followUp", { background: false });
  expect(queued.bashResults[0]).toMatchObject({ exit_code: 0 });
  const steered = await interrupt("steer", { background: false });
  expect(steered.bashResults[0]).toMatchObject({
    background: { reason: "steer" },
  });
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

it("keeps a silent completion retractable between a running read and the next inspection", async () => {
  const { manager, dirs } = savedJobs(1);
  const dir = dirs[0];
  if (!dir) throw new Error("Missing saved job");
  const { session, call } = await start(30, manager, 16, undefined, [
    (pi) => {
      pi.on("tool_result", (event) => {
        if (event.toolName === "background" && !existsSync(resolve(dir, "result")))
          publishResult(dir, "0");
      });
    },
  ]);
  expect(await call("background", { id: 1 })).toContain("running");
  expect(await call("background", { id: 1 })).toContain("exit 0");
  await delay(200);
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

function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function publishResult(dir: string, value: string) {
  writeFileSync(resolve(dir, "pending"), value);
  renameSync(resolve(dir, "pending"), resolve(dir, "result"));
}

/** The folder that a real command uses, before and after its handoff. */
function jobFolder(manager: SessionManager) {
  const hash = createHash("sha256").update(manager.getSessionId()).digest("hex").slice(0, 16);
  const name = readdirSync("/tmp").find((file) => file.startsWith("hl-bg-" + hash + "-"));
  if (!name) throw new Error("Missing job folder");
  return resolve("/tmp", name);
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

it("recovers an immediate append without a manual refresh and delivers the result once", async () => {
  const { manager, dirs } = savedJobs(1);
  const dir = dirs.at(0);
  if (!dir) throw new Error("Missing job");
  const path = resolve(dir, "output");
  writeFileSync(path, "progress 30%");
  const { widget, session, notices } = await start(30, manager);
  expect(widget(80).join(" ")).toContain("30%");
  appendFileSync(path, "\nprogress 75%");
  await expect.poll(() => widget(80).join(" "), { timeout: 2000 }).toContain("75%");
  publishResult(dir, "7");
  await expect.poll(() => notices).toHaveLength(1);
  await delay(350);
  expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
  expect(notices).toHaveLength(1);
  expect(widget(80)).toEqual([]);
});

it("reports a background completion whose event never arrives, leaving no timer", async () => {
  const { dropped, restore } = await import("./silent-watch.mjs");
  onTestFinished(restore);
  const started = vi.spyOn(globalThis, "setInterval");
  const cleared = vi.spyOn(globalThis, "clearInterval");
  onTestFinished(() => {
    started.mockRestore();
    cleared.mockRestore();
  });
  const { manager, dirs } = savedJobs(2);
  const [ended, open] = dirs;
  if (!ended || !open) throw new Error("Missing job");
  let tickers = 0;
  const { session, notices, widget, close } = await start(30, manager, 16, () => tickers++);
  // Past the single check that follows the start of monitoring.
  await delay(300);
  // Prove the monitor's own watchers are silenced. Write again until one event is dropped, since macOS can lose some.
  await expect
    .poll(() => {
      appendFileSync(resolve(ended, "output"), "x");
      return dropped();
    })
    .toBeGreaterThan(0);
  publishResult(ended, "7");
  await expect.poll(() => notices, { timeout: 2500 }).toHaveLength(1);
  expect(notices[0]).toContain("#1: exit 7");
  expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
  expect(widget(80).join(" ")).toContain("1 running");
  await close();
  const everySecond = started.mock.results.filter((_, i) => started.mock.calls[i]?.[1] === 1000);
  // One recheck per job, besides the ticker each widget starts.
  expect(everySecond.length - tickers).toBe(2);
  const closed = new Set<unknown>(cleared.mock.calls.map(([timer]) => timer));
  expect(everySecond.filter(({ value }) => !closed.has(value))).toEqual([]);
});

it(
  "stops a job whose stop event never reaches the worker, then lets the worker exit",
  { timeout: 10000 },
  async () => {
    vi.stubEnv("NODE_OPTIONS", "--import=" + new URL("./silent-watch.mjs", import.meta.url).href);
    onTestFinished(() => void vi.unstubAllEnvs());
    const { call, close } = await start();
    const pid = Number(await call("bash", { command: "echo $PPID" }));
    expect(pid).toBeGreaterThan(1);
    await call("bash", { command: "sleep 20", background: true });
    await call("background", { id: 1, stop: true });
    await expect.poll(() => call("background", { id: 1 }), { timeout: 2500 }).toContain("stopped");
    await close();
    await expect.poll(() => gone(pid), { timeout: 3000 }).toBe(true);
  },
);

it("reports a job whose folder disappears and frees its slot", async () => {
  const { manager, dirs } = savedJobs(1);
  const [dir] = dirs;
  if (!dir) throw new Error("Missing job");
  const { notices, call, widget } = await start(30, manager, 1);
  expect(widget(80).join(" ")).toContain("1 running");
  renameSync(dir, dir + "-gone");
  await expect.poll(() => notices, { timeout: 3000 }).toHaveLength(1);
  expect(notices[0]).toContain("#1: monitoring lost: ENOENT");
  expect(widget(80)).toEqual([]);
  expect(await call("bash", { command: "sleep 0.6", background: true })).toContain("Background #2");
});

it.each(["folder", "log"])(
  "tells the agent once that the result is unknown when a running job loses its %s",
  { timeout: 15000 },
  async (part) => {
    const manager = SessionManager.inMemory(import.meta.dirname);
    const { session, call, faux, notices, close } = await start(30, manager);
    await call("bash", { command: "sleep 1.5", background: true });
    const dir = jobFolder(manager);
    let request = "";
    faux.setResponses([
      (context) => {
        request = JSON.stringify(context.messages);
        return fauxAssistantMessage("noted");
      },
    ]);
    if (part === "folder") rmSync(dir, { recursive: true });
    if (part === "log") rmSync(resolve(dir, "output"));
    await expect.poll(() => request, { timeout: 3000 }).toContain("Background #1: monitoring lost");
    expect(request).toContain("ENOENT");
    expect(request).toContain("Result unknown, the command may still be running");
    // The command ends in the meantime. That must not add a second message.
    await delay(2000);
    expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(faux.state.callCount).toBe(3);
    await close();
    const again = await start(30, manager);
    await delay(200);
    expect(again.notices).toEqual([]);
    expect(again.session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
    expect(again.faux.state.callCount).toBe(0);
  },
);

it("reports the real result once when both watchers of a running job fail", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, call, faux, notices, close } = await start(30, manager);
  await call("bash", { command: "sleep 1.5; exit 7", background: true });
  let request = "";
  faux.setResponses([
    (context) => {
      request = JSON.stringify(context.messages);
      return fauxAssistantMessage("noted");
    },
  ]);
  const latest = watching.mock.results
    .slice(-2)
    .flatMap((made) => (made.type === "return" ? [made.value] : []));
  expect(latest).toHaveLength(2);
  for (const watcher of latest) {
    // Node closes a watcher before it reports its error.
    watcher.close();
    watcher.emit("error", new Error("watch failed"));
  }
  await expect.poll(() => request, { timeout: 5000 }).toContain("Background #1: exit 7");
  await delay(1200);
  expect(notices).toEqual([expect.stringContaining("#1: exit 7")]);
  const told = [{ role: "custom", content: "Background #1: exit 7" }];
  expect(session.messages.filter((m) => m.role === "custom")).toMatchObject(told);
  await close();
  const again = await start(30, manager);
  await delay(200);
  expect(again.notices).toEqual([]);
  expect(again.session.messages.filter((m) => m.role === "custom")).toMatchObject(told);
}, 15_000);

it("adds nothing when the folder of a delivered job disappears", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, notices } = await start(30, manager);
  for (const dir of dirs) publishResult(dir, "7");
  await expect.poll(() => notices).toHaveLength(1);
  const told = [{ role: "custom", content: "Background #1: exit 7" }];
  expect(session.messages).toMatchObject(told);
  for (const dir of dirs) rmSync(dir, { recursive: true });
  await delay(1200);
  expect(session.messages).toMatchObject(told);
  expect(notices).toHaveLength(1);
});

it("adds no message when a foreground command loses its folder", { timeout: 15000 }, async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, call, notices } = await start(30, manager);
  const result = call("bash", { command: "sleep 3", background: false });
  const dir = await vi.waitFor(() => jobFolder(manager), { timeout: 5000 });
  const watched = () => watching.mock.calls.some(([path]) => path === resolve(dir, "output"));
  await expect.poll(watched, { timeout: 5000 }).toBe(true);
  rmSync(dir, { recursive: true });
  expect(await result).toContain("Job folder removed");
  await delay(1200);
  expect(session.messages.filter((m) => m.role === "custom")).toEqual([]);
  expect(notices).toEqual([]);
});

it("never tells the agent when a job asked to stop loses its folder", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, call, notices, close } = await start(30, manager);
  await call("background", { id: 1, stop: true });
  for (const dir of dirs) {
    expect(existsSync(resolve(dir, "stop"))).toBe(true);
    rmSync(dir, { recursive: true });
  }
  await expect.poll(() => notices).toHaveLength(1);
  expect(notices[0]).toContain("#1: monitoring lost");
  await delay(200);
  expect(session.messages.filter((m) => m.role === "custom")).toEqual([]);
  await close();
  const again = await start(30, manager);
  await delay(200);
  expect(again.notices).toEqual([]);
  expect(again.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("keeps Pi alive when it cannot save that a stopped job was lost", async () => {
  const { manager, dirs } = savedJobs(1);
  const { call, notices } = await start(30, manager);
  await call("background", { id: 1, stop: true });
  const save = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
    throw new Error("disk full");
  });
  for (const dir of dirs) rmSync(dir, { recursive: true });
  await expect.poll(() => notices).toHaveLength(1);
  expect(notices[0]).toContain("#1: monitoring lost");
  expect(save).toHaveBeenCalledWith("pi-hl-background-reported", dirs[0]);
  save.mockRestore();
  expect(await call("background", {})).toBe("#1 files deleted, result unknown");
});

it("tells the agent once, before it settles, about a job lost during its turn", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, faux, notices, widget } = await start(30, manager);
  let request = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 2", background: true })),
    async () => {
      rmSync(resolve(jobFolder(manager), "output"));
      await expect.poll(() => widget(80), { timeout: 3000 }).toEqual([]);
      return fauxAssistantMessage("Ready");
    },
    (context) => {
      request = JSON.stringify(context.messages);
      return fauxAssistantMessage("Noted");
    },
  ]);
  await session.prompt("Run the check");
  expect(request.match(/Background #1: monitoring lost/g)).toHaveLength(1);
  // The command ends in the meantime. That must not add a second message.
  await delay(2500);
  // Only a delivery before settling carries this detail.
  expect(session.messages.filter((m) => m.role === "custom")).toMatchObject([
    { details: { requestedContinuation: true } },
  ]);
  expect(notices).toHaveLength(1);
  expect(faux.state.callCount).toBe(3);
}, 15_000);

it("does not call a result unknown after the agent read it without its log", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, faux, widget } = await start(30, manager);
  faux.setResponses([
    async () => {
      for (const dir of dirs) rmSync(resolve(dir, "output"));
      await expect.poll(() => widget(80), { timeout: 3000 }).toEqual([]);
      for (const dir of dirs) publishResult(dir, "0");
      return fauxAssistantMessage(fauxToolCall("background", { id: 1 }));
    },
    fauxAssistantMessage("Done"),
  ]);
  await session.prompt("Check the job");
  await delay(300);
  expect(JSON.stringify(session.messages)).toContain("exit 0 (output unavailable)");
  expect(session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("tells the agent nothing about a lost job that it stops before the end of its turn", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, faux, widget } = await start(30, manager);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 5", background: true })),
    async () => {
      rmSync(resolve(jobFolder(manager), "output"));
      await expect.poll(() => widget(80), { timeout: 3000 }).toEqual([]);
      return fauxAssistantMessage(fauxToolCall("background", { id: 1, stop: true }));
    },
    fauxAssistantMessage("Stopped"),
    fauxAssistantMessage("Unexpected turn"),
  ]);
  await session.prompt("Run the check");
  await delay(300);
  expect(session.messages.filter((m) => m.role === "custom")).toEqual([]);
  expect(faux.state.callCount).toBe(3);
}, 15_000);

it("tells the agent the real result of a lost job that finished before the end of its turn", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, faux, widget } = await start(30, manager);
  let request = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 2", background: true })),
    async () => {
      const dir = jobFolder(manager);
      rmSync(resolve(dir, "output"));
      await expect.poll(() => widget(80), { timeout: 3000 }).toEqual([]);
      await expect.poll(() => existsSync(resolve(dir, "result")), { timeout: 5000 }).toBe(true);
      return fauxAssistantMessage("Ready");
    },
    (context) => {
      request = JSON.stringify(context.messages);
      return fauxAssistantMessage("Noted");
    },
  ]);
  await session.prompt("Run the check");
  await delay(300);
  expect(request).toContain('"Background #1: exit 0"');
  expect(JSON.stringify(session.messages)).not.toContain("Result unknown");
  expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
}, 15_000);

it("still lists and stops a running job on the first reopening after its log disappeared", async () => {
  const { manager, dirs } = savedJobs(1);
  for (const dir of dirs) {
    writeFileSync(resolve(dir, "worker"), String(process.pid));
    rmSync(resolve(dir, "output"));
  }
  const { call } = await start(30, manager);
  expect(await call("background", {})).toBe("#1 running · monitoring lost: log missing");
  await call("background", { id: 1, stop: true });
  for (const dir of dirs) expect(existsSync(resolve(dir, "stop"))).toBe(true);
});

it.each([
  { event: "ends", failing: ["appendCustomMessageEntry", "appendCustomEntry"] as const },
  { event: "loses its log", failing: ["appendCustomMessageEntry", "appendCustomEntry"] as const },
  { event: "ends", failing: ["appendCustomMessageEntry"] as const },
])(
  "warns once and keeps the result for reopening when a job $event and $failing cannot be saved",
  async ({ event, failing }) => {
    const { manager, dirs } = savedJobs(1);
    for (const dir of dirs) writeFileSync(resolve(dir, "worker"), String(process.pid));
    const { session, notices, close } = await start(30, manager);
    const spies = failing.map((name) =>
      vi.spyOn(manager, name).mockImplementation(() => {
        throw new Error("disk full");
      }),
    );
    for (const dir of dirs) {
      if (event === "ends") publishResult(dir, "7");
      else rmSync(resolve(dir, "output"));
    }
    const warnings = () => notices.filter((text) => text.includes("could not save"));
    await expect.poll(warnings, { timeout: 3000 }).toHaveLength(1);
    await delay(1200);
    expect(warnings()).toHaveLength(1);
    expect(session.messages).toEqual([]);
    for (const spy of spies) spy.mockRestore();
    await close();
    const again = await start(30, manager);
    expect(again.session.messages).toHaveLength(1);
    expect(JSON.stringify(again.session.messages)).toContain(
      event === "ends" ? "Background #1: exit 7" : "Background #1: monitoring lost",
    );
  },
);

/** Makes Pi refuse to save extension messages, as a full disk would. */
function refuseMessages(manager: SessionManager) {
  return vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation(() => {
    throw new Error("disk full");
  });
}
async function customMessages(manager: SessionManager) {
  const { session, close } = await start(30, manager);
  const messages = session.messages.filter((m) => m.role === "custom");
  await close();
  return messages.map((m) => m.content);
}

it("tells the agent on reopening when the message that wakes it cannot be saved", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { call, close } = await start(30, manager);
  await call("bash", { command: "sleep 0.6; exit 7", background: true });
  const refused = refuseMessages(manager);
  await expect.poll(() => refused.mock.calls.length, { timeout: 3000 }).toBe(1);
  await delay(300);
  refused.mockRestore();
  await close();
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
});

it("does not repeat on reopening a result whose waking message was saved", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { call, close, session } = await start(30, manager);
  await call("bash", { command: "sleep 0.6; exit 7", background: true });
  await expect
    .poll(() => session.messages.filter((m) => m.role === "custom"), { timeout: 3000 })
    .toHaveLength(1);
  await session.waitForIdle();
  await close();
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
});

it("does not repeat on reopening a result that an older version reported", async () => {
  const { manager, dirs } = savedJobs(1);
  for (const dir of dirs) {
    publishResult(dir, "7");
    manager.appendCustomEntry("pi-hl-background-reported", dir);
  }
  expect(await customMessages(manager)).toEqual([]);
});

it("tells the agent on reopening when Pi closes before the message that wakes it is saved", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const held = Promise.withResolvers<void>();
  const waking = Promise.withResolvers<void>();
  const { call, close } = await start(30, manager, 16, undefined, [
    (pi) => {
      pi.on("message_start", async (event) => {
        if (event.message.role !== "custom") return;
        waking.resolve();
        await held.promise;
      });
    },
  ]);
  await call("bash", { command: "sleep 0.6; exit 7", background: true });
  await waking.promise;
  // The next Pi process opens its own copy of what the session file holds now.
  const header = manager.getHeader();
  if (!header) throw new Error("Missing session header");
  const saved = structuredClone([header, ...manager.getEntries()]);
  const reopened = SessionManager.inMemory(import.meta.dirname, undefined, saved);
  held.resolve();
  await close();
  expect(ownEntries(reopened)).toMatchObject([{ type: "custom" }]);
  expect(await customMessages(reopened)).toEqual(["Background #1: exit 7"]);
  expect(await customMessages(reopened)).toEqual(["Background #1: exit 7"]);
});

/** Job 1 ends with code 7, Pi saves its report, then the session can no longer be written. */
async function reportThenRefuse(report: string) {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const pi = await start(30, manager);
  const inTurn = report === "summary";
  pi.faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("bash", {
        command: "echo kept; sleep " + (inTurn ? 0.3 : 0.6) + "; exit 7",
        background: true,
      }),
    ),
    async () => {
      if (inTurn) await delay(700);
      return fauxAssistantMessage("Done");
    },
    fauxAssistantMessage("Noted"),
  ]);
  await pi.session.prompt("Check");
  const messages = () => ownEntries(manager).filter((entry) => entry.type === "custom_message");
  await expect.poll(messages, { timeout: 3000 }).toHaveLength(1);
  await pi.session.waitForIdle();
  const refused = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
    throw new Error("disk full");
  });
  onTestFinished(() => refused.mockRestore());
  return { ...pi, dir: jobFolder(manager) };
}

it.each(["waking message", "summary"])(
  "reads a job whose %s was saved, even when the session can no longer be written",
  async (report) => {
    const { call } = await reportThenRefuse(report);
    expect(await call("background", { id: 1 })).toContain("kept");
  },
);

it.each(["waking message", "summary"])(
  "removes a job whose %s was saved, even when the session can no longer be written",
  async (report) => {
    const { choices, session, dir } = await reportThenRefuse(report);
    choices.push("#1 exit 7", "Remove", "yes");
    await session.prompt("/bg");
    expect(existsSync(dir)).toBe(false);
  },
);

it("tells the agent on reopening when a message held by another extension cannot be saved", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { faux, session, close } = await start(30, manager, 16, undefined, [
    (pi) => {
      pi.on("agent_settled", async () => delay(900));
    },
  ]);
  const refused = refuseMessages(manager);
  faux.setResponses([
    fauxAssistantMessage(launch(0.5, 7)),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage("Unexpected"),
  ]);
  await session.prompt("Check");
  await expect.poll(() => refused.mock.calls.length, { timeout: 3000 }).toBe(1);
  await delay(1200);
  refused.mockRestore();
  await close();
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
});

it("tells the agent on reopening when a message sent during a compaction cannot be saved", async () => {
  const { manager, dirs } = savedJobs(1);
  const { call, session, close } = await start(30, manager, 16, undefined, [
    (pi) => {
      pi.on("session_before_compact", async () => {
        for (const dir of dirs) publishResult(dir, "7");
        await delay(600);
        return { cancel: true };
      });
    },
  ]);
  for (let i = 0; i < 3; i++) await call("bash", { command: "seq 400" });
  const refused = refuseMessages(manager);
  await expect(session.compact()).rejects.toThrow("cancelled");
  expect(refused).toHaveBeenCalledOnce();
  refused.mockRestore();
  await close();
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
});

it("tells the agent on reopening when a message added before it settles cannot be saved", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { faux, session, close } = await start(30, manager);
  const refused = refuseMessages(manager);
  faux.setResponses([
    fauxAssistantMessage(launch(0.3, 7)),
    async () => {
      await delay(700);
      return fauxAssistantMessage("Done");
    },
    fauxAssistantMessage("Unexpected"),
  ]);
  await expect(session.prompt("Check")).rejects.toThrow("disk full");
  expect(refused).toHaveBeenCalledOnce();
  refused.mockRestore();
  await close();
  expect(await customMessages(manager)).toEqual(["Background #1: exit 7"]);
});

it.each(["read", "removed"])(
  "stays silent on reopening about a job %s after its message could not be saved",
  async (action) => {
    const manager = SessionManager.inMemory(import.meta.dirname);
    const { call, choices, session, close } = await start(30, manager);
    await call("bash", { command: "sleep 0.6; exit 7", background: true });
    const refused = refuseMessages(manager);
    await expect.poll(() => refused.mock.calls.length, { timeout: 3000 }).toBe(1);
    await delay(300);
    refused.mockRestore();
    if (action === "read") {
      await call("background", { id: 1 });
    } else {
      choices.push("#1 exit 7", "Remove", "yes");
      await session.prompt("/bg");
    }
    await close();
    expect(await customMessages(manager)).toEqual([]);
  },
);

it("never sends the folder of a reported job to the model", async () => {
  const { manager, dirs } = savedJobs(1);
  for (const dir of dirs) publishResult(dir, "7");
  const { session, faux } = await start(30, manager);
  let request = "";
  faux.setResponses([
    (context) => {
      request = JSON.stringify(context);
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("Continue");
  expect(request).toContain("Background #1: exit 7");
  for (const dir of dirs) expect(request).not.toContain(dir);
});

/** Entries this extension saved. Pi also saves its own when a session opens. */
function ownEntries(manager: SessionManager) {
  return manager
    .getEntries()
    .filter((entry) => "customType" in entry && entry.customType.startsWith("pi-hl-background"));
}

/** Reopens a session whose job was reported lost, after the job's worker died without any record. */
async function reopenAfterWorkerDeath({ manager, dirs }: ReturnType<typeof savedJobs>) {
  const dead = String(spawnSync("true").pid);
  dirs.forEach((dir) => writeFileSync(resolve(dir, "worker"), dead));
  const before = ownEntries(manager);
  const { session, call, choices, notices } = await start(30, manager);
  const list = await call("background", {});
  choices.push("#1 worker lost", "Remove", "yes");
  const told = [...notices];
  await session.prompt("/bg");
  return {
    list,
    told,
    saved: ownEntries(manager).length - before.length,
    left: dirs.filter((dir) => existsSync(dir)),
  };
}

it("frees a lost job already reported by a saved message when its worker dies, without telling it again", async () => {
  const saved = savedJobs(1);
  saved.dirs.forEach((dir) => writeFileSync(resolve(dir, "worker"), String(process.pid)));
  const { session, close } = await start(30, saved.manager);
  for (const dir of saved.dirs) rmSync(resolve(dir, "output"));
  await expect.poll(() => session.messages, { timeout: 3000 }).toHaveLength(1);
  await close();
  // Keep only the message: this is what a session holds when Pi saved the report itself.
  expect(ownEntries(saved.manager).map((entry) => entry.type)).toEqual([
    "custom",
    "custom_message",
  ]);
  const result = await reopenAfterWorkerDeath(saved);
  expect(result).toMatchObject({ list: "#1 worker lost", told: [], left: [] });
});

it("frees a lost job already reported by an older version when its worker dies, without telling it again", async () => {
  const saved = savedJobs(1);
  for (const dir of saved.dirs) saved.manager.appendCustomEntry("pi-hl-background-reported", dir);
  expect(await reopenAfterWorkerDeath(saved)).toEqual({
    list: "#1 worker lost",
    told: [],
    saved: 0,
    left: [],
  });
});

it("does not alert on each reopening when a reported loss cannot be written", async () => {
  const { manager, dirs } = savedJobs(1);
  const dead = String(spawnSync("true").pid);
  for (const dir of dirs) {
    writeFileSync(resolve(dir, "worker"), dead);
    manager.appendCustomEntry("pi-hl-background-reported", dir);
    chmodSync(dir, 0o500);
    onTestFinished(() => chmodSync(dir, 0o700));
  }
  const count = ownEntries(manager).length;
  const { call, notices } = await start(30, manager);
  expect(notices).toEqual([]);
  expect(ownEntries(manager)).toHaveLength(count);
  expect(await call("background", {})).toBe("#1 running · monitoring lost: reported earlier");
});

it("tells once on reopening that a job lost its log while Pi was closed", async () => {
  const { manager, dirs } = savedJobs(1);
  for (const dir of dirs) {
    writeFileSync(resolve(dir, "worker"), String(process.pid));
    rmSync(resolve(dir, "output"));
  }
  const { session, faux, notices, close } = await start(30, manager);
  expect(notices).toHaveLength(1);
  expect(session.messages).toMatchObject([{ role: "custom" }]);
  expect(JSON.stringify(session.messages)).toMatch(
    /Background #1: monitoring lost: log missing.*may still be running/,
  );
  expect(notices[0]).toContain("#1: monitoring lost: log missing");
  expect(faux.state.callCount).toBe(0);
  await close();
  const again = await start(30, manager);
  expect(again.notices).toEqual([]);
  expect(again.session.messages).toHaveLength(1);
});

it("never tells the agent that a stopped job lost its log while Pi was closed", async () => {
  const { manager, dirs } = savedJobs(1);
  const { call, close } = await start(30, manager);
  await call("background", { id: 1, stop: true });
  await close();
  for (const dir of dirs) rmSync(resolve(dir, "output"));
  const second = await start(30, manager);
  expect(second.notices).toHaveLength(1);
  await second.close();
  const third = await start(30, manager);
  expect(third.notices).toEqual([]);
  expect(third.session.messages.filter((m) => m.role === "custom")).toEqual([]);
});

it("still shows after reopening that a running job is no longer followed", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, faux, close } = await start(30, manager);
  for (const dir of dirs) {
    writeFileSync(resolve(dir, "worker"), String(process.pid));
    rmSync(resolve(dir, "output"));
  }
  await expect.poll(() => session.messages, { timeout: 3000 }).toHaveLength(1);
  expect(faux.state.callCount).toBe(0);
  await close();
  const again = await start(30, manager);
  expect(await again.call("background", {})).toBe("#1 running · monitoring lost: reported earlier");
  expect(again.notices).toEqual([]);
  for (const dir of dirs) publishResult(dir, "0");
  expect(await again.call("background", {})).toBe("#1 exit 0");
});

function empty(dir: string) {
  for (const name of readdirSync(dir)) rmSync(resolve(dir, name));
}
const expired = "#1 files deleted, result unknown";

it.each(["files", "folder"])(
  "does not call a finished job running once its %s disappeared, and lets /bg remove it",
  async (part) => {
    const manager = SessionManager.inMemory(import.meta.dirname);
    const { session, call, choices } = await start(30, manager);
    await call("bash", { command: "sleep 0.4", background: true });
    await expect.poll(() => call("background", { id: 1 })).toContain("exit 0");
    const dir = jobFolder(manager);
    empty(dir);
    if (part === "folder") rmSync(dir, { recursive: true });
    await expect.poll(() => call("background", {})).toBe(expired);
    expect(await call("background", { id: 1 })).toBe(
      "files deleted, result unknown (output unavailable)",
    );
    choices.push(expired, "Remove", "yes");
    await session.prompt("/bg");
    expect(existsSync(dir)).toBe(false);
    expect(await call("background", {})).toBe("#1 unavailable");
  },
);

it("tells once on reopening that the files of a job were deleted, without holding a slot", async () => {
  const { manager, dirs } = savedJobs(1);
  dirs.forEach(empty);
  const { session, faux, notices, widget, close } = await start(30, manager, 1);
  expect(notices).toEqual([expect.stringContaining(expired.replace("#1", "#1:"))]);
  expect(session.messages).toMatchObject([{ role: "custom" }]);
  expect(JSON.stringify(session.messages)).toMatch(
    /Background #1: files deleted\. Result unknown, the command may still be running/,
  );
  expect(widget(80)).toEqual([]);
  expect(faux.state.callCount).toBe(0);
  await close();
  const again = await start(30, manager, 1);
  expect(again.notices).toEqual([]);
  expect(again.session.messages).toHaveLength(1);
  expect(await again.call("background", {})).toBe(expired);
  expect(await again.call("bash", { command: "sleep 0.6", background: true })).toContain(
    "Background #2",
  );
});

it("says that a job whose folder disappeared cannot be stopped, and never calls it stopped", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, call, choices } = await start(30, manager);
  await call("bash", { command: "sleep 0.4", background: true });
  await expect.poll(() => call("background", { id: 1 })).toContain("exit 0");
  rmSync(jobFolder(manager), { recursive: true });
  expect(await call("background", { id: 1, stop: true })).toBe(
    "Cannot stop this job: its folder was deleted. Its command may still be running.",
  );
  choices.push(expired, "Stop", "yes");
  await session.prompt("/bg");
  expect(await call("background", {})).toBe(expired);
});

it("keeps a removed job without a folder unavailable and silent after reopening", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, call, choices, close } = await start(30, manager);
  await call("bash", { command: "sleep 0.4", background: true });
  await expect.poll(() => session.messages.some((m) => m.role === "toolResult")).toBe(true);
  await expect.poll(() => existsSync(resolve(jobFolder(manager), "result"))).toBe(true);
  rmSync(jobFolder(manager), { recursive: true });
  await expect.poll(() => call("background", {})).toBe(expired);
  choices.push(expired, "Remove", "yes");
  await session.prompt("/bg");
  expect(await call("background", {})).toBe("#1 unavailable");
  await close();
  const before = manager.getEntries().filter((entry) => entry.type === "custom_message").length;
  const again = await start(30, manager);
  expect(again.notices).toEqual([]);
  expect(await again.call("background", {})).toBe("#1 unavailable");
  expect(manager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(
    before,
  );
});

it("still stops a running job whose files were deleted while Pi was closed", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { call, close } = await start(30, manager);
  await call("bash", { command: "sleep 20", background: true });
  await close();
  empty(jobFolder(manager));
  const again = await start(30, manager);
  expect(await again.call("background", {})).toBe(expired);
  await again.call("background", { id: 1, stop: true });
  await expect.poll(() => again.call("background", {}), { timeout: 5000 }).toBe("#1 stopped");
}, 15_000);

it("keeps a job running while its own Pi runs it, even without any file", async () => {
  const manager = SessionManager.inMemory(import.meta.dirname);
  const { session, call, notices } = await start(30, manager);
  await call("bash", { command: "sleep 2.5", background: true });
  empty(jobFolder(manager));
  await expect.poll(() => notices, { timeout: 3000 }).toHaveLength(1);
  expect(notices[0]).toContain("#1: monitoring lost: ENOENT");
  expect(await call("background", {})).toContain("#1 running · monitoring lost: ENOENT");
  await expect.poll(() => call("background", {}), { timeout: 5000 }).toBe("#1 exit 0");
  expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
  expect(notices).toHaveLength(1);
}, 15_000);

it("keeps an older job with only its log, or in an unreadable folder, unconfirmed", async () => {
  const { manager, dirs } = savedJobs(2);
  const { call } = await start(30, manager);
  expect(await call("background", {})).toBe("#1 running\n#2 running");
  for (const dir of dirs.slice(1)) {
    chmodSync(dir, 0);
    onTestFinished(() => chmodSync(dir, 0o700));
  }
  const list = await call("background", {});
  expect(list).toContain("#1 running");
  expect(list).toContain("#2 running");
});

it("does not tell the agent about a lost job that was asked to stop", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, notices } = await start(30, manager);
  for (const dir of dirs) {
    writeFileSync(resolve(dir, "stop"), "");
    rmSync(resolve(dir, "output"));
  }
  await expect.poll(() => notices).toHaveLength(1);
  expect(notices[0]).toContain("#1: monitoring lost: ENOENT");
  await delay(200);
  expect(session.messages).toEqual([]);
});

it("keeps a silent job and the newest job identifiable in a short terminal", async () => {
  const { manager, dirs } = savedJobs(3);
  dirs.forEach((dir, index) => {
    const path = resolve(dir, "output");
    writeFileSync(path, "progress " + (index + 1) * 10 + "%");
    if (!index) utimesSync(path, new Date(), new Date(Date.now() - 601000));
  });
  const { widget, tui } = await start(30, manager);
  expect(widget(100).join(" ")).toMatch(/#1.*silent 10m\+.*#3.*30%/);
  vi.spyOn(tui.terminal, "rows", "get").mockReturnValue(16);
  expect(widget(100)).toHaveLength(1);
  expect(widget(100)[0]).toMatch(/#1.*10%.*silent 10m\+.*#3.*30%/);
  expect(widget(28)[0]).toContain("#1");
  expect(visibleWidth(widget(28)[0] ?? "")).toBeLessThanOrEqual(28);
});

it("estimates only explicit progress and never formats negative elapsed time", async () => {
  const { manager, dirs } = savedJobs(2);
  const labels = ["coverage", "progress"];
  dirs.forEach((dir, index) => {
    const path = resolve(dir, "output");
    writeFileSync(path, labels[index] + " 81%");
    utimesSync(path, new Date(), new Date(Date.now() - 2500));
  });
  const { widget } = await start(30, manager);
  dirs.forEach((dir, index) =>
    appendFileSync(resolve(dir, "output"), "\n" + labels[index] + " 92%"),
  );
  await expect.poll(() => widget(100)[2]).toContain("left");
  expect(widget(100)[1]).toContain("92%");
  expect(widget(100)[1]).not.toContain("left");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 5000);
  try {
    expect(widget(100).join(" ")).not.toMatch(/-\d+\.\ds/);
  } finally {
    clock.mockRestore();
  }
});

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
  const { session, notices, widget } = await start(30, manager);
  expect(widget(24).join(" ")).toContain("1 running");
  for (const dir of dirs) writeFileSync(resolve(dir, "result"), "0");
  await session.prompt("/bg");
  expect(notices.join(" ")).toContain("output-1");
  expect(widget(24)).toEqual([]);
  await expect.poll(() => session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
  expect(notices).toHaveLength(1);
});

it("recovers a result across reload before delivery without waking the model", async () => {
  const { manager, dirs } = savedJobs(1);
  const { session, notices, faux } = await start(30, manager);
  for (const dir of dirs) writeFileSync(resolve(dir, "result"), "7");
  await session.reload();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("#1: exit 7");
  expect(session.messages).toMatchObject([
    { role: "custom", content: "Background #1: exit 7", display: false },
  ]);
  expect(faux.state.callCount).toBe(0);
});

it.each(["0", "7", "worker lost"])(
  "tells the agent once about a job that ended as %s while Pi was closed",
  async (result) => {
    const { manager, dirs } = savedJobs(2);
    for (const dir of dirs) writeFileSync(resolve(dir, "result"), result);
    writeFileSync(resolve(dirs[1] ?? "", "result"), "stopped");
    const first = await start(30, manager);
    await delay(200);
    expect(first.faux.state.callCount).toBe(0);
    await first.close();
    const { session, faux } = await start(30, manager);
    await session.reload();
    await delay(200);
    expect(faux.state.callCount).toBe(0);
    let request = "";
    faux.setResponses([
      (context) => {
        request = JSON.stringify(context.messages);
        return fauxAssistantMessage("ok");
      },
    ]);
    await session.prompt("Continue");
    const text = result === "worker lost" ? result : "exit " + result;
    expect(request.split("Background #1: " + text)).toHaveLength(2);
    expect(request).not.toContain("Background #2");
    expect(faux.state.callCount).toBe(1);
  },
);

it("tells the user and the agent once when a job folder disappeared while Pi was closed", async () => {
  const { manager, dirs } = savedJobs(1);
  for (const dir of dirs) rmSync(dir, { recursive: true });
  const first = await start(30, manager);
  expect(first.notices).toHaveLength(1);
  expect(first.notices[0]).toContain("#1: job folder missing, status unknown");
  await delay(200);
  expect(first.faux.state.callCount).toBe(0);
  await first.close();
  const { session, faux, notices } = await start(30, manager);
  await session.reload();
  await delay(200);
  expect(notices).toEqual([]);
  expect(faux.state.callCount).toBe(0);
  let request = "";
  faux.setResponses([
    (context) => {
      request = JSON.stringify(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await session.prompt("Continue");
  expect(request.split("Background #1: job folder missing, status unknown")).toHaveLength(2);
  expect(request).toContain("Check command effects before retrying");
  expect(faux.state.callCount).toBe(1);
});

it.each(["from a parent session", "already delivered"])(
  "stays silent about a missing job folder %s",
  async (origin) => {
    const saved = savedJobs(1);
    let { manager } = saved;
    if (origin === "from a parent session") manager = SessionManager.inMemory(import.meta.dirname);
    for (const dir of saved.dirs) {
      if (manager === saved.manager) manager.appendCustomEntry("pi-hl-background-reported", dir);
      else manager.appendCustomEntry("pi-hl-background", dir);
      rmSync(dir, { recursive: true });
    }
    const { session, notices } = await start(30, manager);
    await delay(200);
    expect(notices).toEqual([]);
    expect(session.messages).toEqual([]);
  },
);

it("stays silent on resume about a job removed through /bg", async () => {
  const { manager, dirs } = savedJobs(1);
  const first = await start(30, manager);
  for (const dir of dirs) publishResult(dir, "0");
  first.choices.push("#1 exit 0", "Remove", "yes");
  await first.session.prompt("/bg");
  expect(dirs.some((dir) => existsSync(dir))).toBe(false);
  await first.close();
  const { session, notices } = await start(30, manager);
  await delay(200);
  expect(notices).toEqual([]);
  expect(JSON.stringify(session.messages)).not.toContain("job folder missing");
});

it("tells once about a job folder opened to other users, without reading it", async () => {
  const { manager, dirs } = savedJobs(1);
  for (const dir of dirs) {
    writeFileSync(resolve(dir, "result"), "0");
    chmodSync(dir, 0o755);
  }
  const told = "#1: job folder not trusted, status unknown";
  const first = await start(30, manager);
  expect(first.notices).toHaveLength(1);
  expect(first.notices[0]).toContain(told);
  expect(JSON.stringify(first.session.messages).split(told)).toHaveLength(2);
  expect(await first.call("background", { id: 1 })).not.toContain("output-1");
  await first.close();
  const { session, notices } = await start(30, manager);
  expect(notices).toEqual([]);
  expect(JSON.stringify(session.messages).split(told)).toHaveLength(2);
});

it.each(["message", "message and its marker"])(
  "warns the user and tells the agent later when Pi cannot save the resumed %s",
  async (failing) => {
    const { manager, dirs } = savedJobs(1);
    for (const dir of dirs) writeFileSync(resolve(dir, "result"), "7");
    const full = () => {
      throw new Error("disk full");
    };
    const entry = vi.spyOn(manager, "appendCustomEntry");
    if (failing !== "message") entry.mockImplementation(full);
    const message = vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation(full);
    const { notices, call, close } = await start(30, manager);
    entry.mockRestore();
    message.mockRestore();
    expect(notices.join("\n")).toContain(
      "could not save earlier results in the session: message not recorded",
    );
    expect(await call("bash", { command: "sleep 1", background: true })).toContain("Background #2");
    await close();
    const { session } = await start(30, manager);
    expect(JSON.stringify(session.messages)).toContain("Background #1: exit 7");
  },
);

it("summarizes unread results once on resume and retains uncertainty", async () => {
  const { manager, dirs } = savedJobs(30);
  dirs.forEach((dir, i) => writeFileSync(resolve(dir, "result"), i === 4 ? "worker lost" : "0"));
  const { session, notices, faux } = await start(30, manager);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("30");
  expect(notices[0]).toContain("#5: worker lost");
  expect(notices[0]).toContain("/bg");
  await session.reload();
  expect(notices).toHaveLength(1);
  expect(session.messages).toHaveLength(1);
  expect(JSON.stringify(session.messages).match(/Background #/g)).toHaveLength(30);
  expect(faux.state.callCount).toBe(0);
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

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function launch(seconds: number, code = 0) {
  return fauxToolCall("bash", {
    command: "sleep " + seconds + "; exit " + code,
    background: true,
    timeout: 5,
  });
}

it.each([
  { read: [], calls: 3, unread: [1, 2, 3] },
  { read: [1, 3], calls: 4, unread: [2] },
  { read: [1, 2, 3], calls: 3, unread: [] },
])(
  "delivers only unread completions once after inspecting $read",
  async ({ read, calls, unread }) => {
    const { session, faux, notices } = await start();
    faux.setResponses([
      fauxAssistantMessage([launch(0.35), launch(0.65, 9), launch(0.95)]),
      async () => {
        await delay(1200);
        return fauxAssistantMessage(
          read.length ? read.map((id) => fauxToolCall("background", { id })) : "Done",
        );
      },
      ...Array.from({ length: 5 }, () => fauxAssistantMessage("Reviewed")),
    ]);
    await session.prompt("Run three jobs");
    const messages = session.messages.filter((m) => m.role === "custom");
    expect(messages).toHaveLength(unread.length ? 1 : 0);
    for (const id of unread)
      expect(messages[0]?.content).toContain("Background #" + id + ": exit " + (id === 2 ? 9 : 0));
    for (const id of read)
      expect(JSON.stringify(messages)).not.toContain("Background #" + id + ":");
    expect(faux.state.callCount).toBe(calls);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("#2: exit 9");
  },
);

it("keeps the result without waking again for the job handed off by a steer", async () => {
  const { session, faux } = await interrupt("steer", { background: false });
  const calls = faux.state.callCount;
  await expect
    .poll(() => session.messages.filter((m) => m.role === "custom"), {
      timeout: 2500,
    })
    .toHaveLength(1);
  expect(faux.state.callCount).toBe(calls);
});

it("prioritizes a correction between two completions without losing either result", async () => {
  let nextRequest = "";
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { session, faux } = await start(30, undefined, 16, undefined, [
    (pi) => {
      pi.on("agent_before_settle", async (event) => {
        if (
          event.entries.some(
            (e) => e.type === "custom_message" && String(e.content).includes("#1:"),
          )
        ) {
          reached.resolve();
          await resume.promise;
        }
      });
    },
  ]);
  faux.setResponses([
    fauxAssistantMessage([launch(0.35), launch(1.2, 9)]),
    async () => {
      await delay(500);
      return fauxAssistantMessage("Ready");
    },
    (ctx) => {
      nextRequest = JSON.stringify(ctx.messages);
      return fauxAssistantMessage("Corrected");
    },
    fauxAssistantMessage("Unexpected"),
  ]);
  const run = session.prompt("Run two checks");
  await reached.promise;
  await session.prompt("Change course", { streamingBehavior: "steer" });
  await delay(900);
  resume.resolve();
  await run;
  await delay(200);
  expect(nextRequest).toContain("Change course");
  const messages = JSON.stringify(session.messages.filter((m) => m.role === "custom"));
  expect(messages.match(/Background #1: exit 0/g)).toHaveLength(1);
  expect(messages.match(/Background #2: exit 9/g)).toHaveLength(1);
  expect(faux.state.callCount).toBe(3);
});

it("groups three spaced failures into one alert that names all jobs", async () => {
  const { session, faux, notices } = await start();
  faux.setResponses([
    fauxAssistantMessage([launch(0.35, 9), launch(0.8, 9), launch(1.25, 9)]),
    async () => {
      await delay(1550);
      return fauxAssistantMessage("Ready");
    },
    fauxAssistantMessage("Reviewed"),
  ]);
  await session.prompt("Run three checks");
  expect(notices).toHaveLength(1);
  for (const id of [1, 2, 3]) expect(notices[0]).toContain("#" + id);
  expect(faux.state.callCount).toBe(3);
});

it("only continues a second time for a result absent from the first continuation", async () => {
  let first = true;
  const { session, faux, notices } = await start(30, undefined, 16, undefined, [
    (pi) => {
      pi.on("agent_before_settle", async () => {
        if (!first) return;
        first = false;
        await delay(1000);
      });
    },
  ]);
  const contexts: string[] = [];
  faux.setResponses([
    fauxAssistantMessage([launch(0.35, 9), launch(1.2, 9)]),
    async () => {
      await delay(500);
      return fauxAssistantMessage("Ready");
    },
    ...[1, 2].map(() => (ctx: { messages: unknown[] }) => {
      contexts.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage("Reviewed");
    }),
  ]);
  await session.prompt("Run both checks");
  expect(contexts).toHaveLength(2);
  expect(contexts[0]).toContain("Background #1: exit 9");
  expect(contexts[0]).not.toContain("Background #2: exit 9");
  expect(contexts[1]?.match(/Background #2: exit 9/g)).toHaveLength(1);
  expect(notices).toHaveLength(1);
});

it("keeps a late completion when the last settle handler is still running", async () => {
  let first = true;
  const { session, faux } = await start(30, undefined, 16, undefined, [
    (pi) => {
      pi.on("agent_before_settle", async () => {
        if (!first) return;
        first = false;
        await delay(900);
      });
    },
  ]);
  faux.setResponses([
    fauxAssistantMessage(launch(0.5)),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage("Late result"),
  ]);
  await session.prompt("Check");
  await expect.poll(() => faux.state.callCount, { timeout: 2000 }).toBe(3);
  expect(session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
});

it("preserves the error without waking after Escape during a later boundary handler", async () => {
  let interrupted = false;
  const { session, faux, notices } = await start(30, undefined, 16, undefined, [
    (pi) => {
      pi.on("agent_before_settle", (event, ctx) => {
        if (
          event.entries.some(
            (e) => e.type === "custom_message" && e.customType === "pi-hl-background",
          )
        ) {
          interrupted = true;
          ctx.abort();
        }
      });
    },
  ]);
  faux.setResponses([
    fauxAssistantMessage(launch(0.35, 9)),
    async () => {
      await delay(600);
      return fauxAssistantMessage("Done");
    },
    fauxAssistantMessage("Unexpected"),
  ]);
  await session.prompt("Check");
  await delay(200);
  expect(interrupted).toBe(true);
  expect(faux.state.callCount).toBe(2);
  expect(notices).toHaveLength(1);
  expect(JSON.stringify(session.messages.filter((m) => m.role === "custom"))).toContain("exit 9");
  await session.reload();
  expect(faux.state.callCount).toBe(2);
  expect(notices).toHaveLength(1);
});

it.each([
  ["wakes", "continued", true, 4],
  ["does not wake", "final", false, 2],
])("%s the agent after a %s error", async (_name, _kind, resume, calls) => {
  const { session, faux } = await start(30, undefined, 16, undefined, [
    (pi) => {
      let failed = "";
      pi.on("turn_end", (event) => {
        if (event.message.role === "assistant" && event.message.stopReason === "error")
          failed = event.messageEntryId;
      });
      pi.on("agent_before_settle", (event) => {
        if (event.outcome !== "error" || !resume) return undefined;
        const omission = {
          type: "context_edit" as const,
          targetId: failed,
          replacement: null,
        };
        return { continue: true, entries: [...event.entries, omission] };
      });
    },
  ]);
  faux.setResponses([
    fauxAssistantMessage(launch(0.6)),
    fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "insufficient_quota",
    }),
    fauxAssistantMessage("Waiting for the job"),
    fauxAssistantMessage("Job reviewed"),
  ]);
  await session.prompt("Check");
  await expect
    .poll(() => session.messages.filter((m) => m.role === "custom"), {
      timeout: 2000,
    })
    .toHaveLength(1);
  await delay(300);
  expect(faux.state.callCount).toBe(calls);
});

it("does not wake another branch for an older job", async () => {
  const { session, faux, call } = await start();
  const root = session.sessionManager.appendCustomEntry("branch-root", {});
  await call("bash", { command: "sleep 0.6; exit 9", background: true });
  await session.navigateTree(root);
  await expect
    .poll(() => session.messages.filter((m) => m.role === "custom"), {
      timeout: 2000,
    })
    .toHaveLength(1);
  expect(faux.state.callCount).toBe(2);
  expect(await call("background", { id: 1 })).toContain("exit 9");
});

it("preserves an unsent draft and reports a failure without requesting a turn", async () => {
  const { session, call, faux, editor, notices } = await start();
  await call("bash", { command: "sleep 0.6; exit 9", background: true });
  editor.text = "Wait for my review";
  await expect.poll(() => notices.length, { timeout: 2000 }).toBe(1);
  expect(notices[0]).toContain("exit 9");
  expect(JSON.stringify(session.messages.at(-1))).toContain("Background #1: exit 9");
  expect(editor.text).toBe("Wait for my review");
  expect(faux.state.callCount).toBe(2);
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
  writeFileSync(resolve(missing, "worker"), String(process.pid));
  session.sessionManager.appendCustomEntry("pi-hl-background", missing);
  await call("bash", { command: "echo healthy; sleep 1", background: true });
  await session.reload();
  expect(await call("background", {})).toContain("#1 running · monitoring lost: log missing");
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
  await expect.poll(() => gone(pid), { timeout: 3000 }).toBe(true);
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

it.each([
  ["shortcut", {}],
  ["/bg now", {}],
  ["/bg now", { background: false }],
] as const)("moves a running command with %s and %j", async (action, options) => {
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
  const result = call("bash", { command: "echo ready; sleep 2", ...options });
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
