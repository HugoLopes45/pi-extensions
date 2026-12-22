import { lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { keys } from "pi-hl-utils/testing/menu-ui";
import { expect, it, onTestFinished, vi } from "vitest";

import { readLayer, saveLayer } from "../src/config.ts";
import { failure, HOUR, http, last, NAMES, start } from "./session.ts";

const MINUTE = 60_000;
const OVERLOADED = failure("overloaded_error");
const QUOTA = failure("insufficient_quota");
const CODEX = "You have hit your ChatGPT usage limit (plus plan). Try again in";
const OUTAGE = failure("fetch failed");
const RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 1 };
const answers = () => Array.from({ length: 5 }, () => fauxAssistantMessage("ok"));

type Started = Awaited<ReturnType<typeof start>>;

function fakeDate() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
}

/** One failure of the preferred model, then only good answers. */
function failOnce({ fauxes }: Started, step: FauxResponseStep) {
  fauxes.alpha.setResponses([step, ...answers()]);
  fauxes.beta.setResponses(answers());
}

const isOpen = ({ menu }: Started, text: string) =>
  vi.waitFor(() => expect(menu.screen()).toContain(text));

function readConfig(agentDir: string): unknown {
  return JSON.parse(readFileSync(join(agentDir, "hl-fallback.json"), "utf8"));
}

it.each([
  [undefined, QUOTA, [1, 1, 0]],
  [{ enabled: false }, QUOTA, [1, 0, 0]],
  [undefined, OVERLOADED, [1, 1, 0]],
  [{ fallbackOn: "usage-limit" }, OVERLOADED, [1, 0, 0]],
  [{ fallbackOn: "usage-limit" }, QUOTA, [1, 1, 0]],
  [{ fallbackOn: "except-usage-limit" }, OVERLOADED, [1, 1, 0]],
  [{ fallbackOn: "except-usage-limit" }, QUOTA, [1, 0, 0]],
])("switches as %j says", async (settings, step, calls) => {
  const started = await start({ settings });
  failOnce(started, step);
  await started.session.prompt("Work");
  expect(started.served()).toEqual(calls);
});

it.each([
  [undefined, OUTAGE, [2, 0, 0]],
  [{ outageRetries: 0 }, OUTAGE, [1, 1, 0]],
  [undefined, OVERLOADED, [1, 1, 0]],
  [{ rateLimitRetries: 1 }, OVERLOADED, [2, 0, 0]],
  [{ rateLimitRetries: 1 }, http(429, { "retry-after": "90" }, "rate limit"), [1, 1, 0]],
])("retries the same model as %j says", async (settings, step, calls) => {
  const started = await start({ settings, retry: RETRY });
  failOnce(started, step);
  await started.session.prompt("Work");
  expect(started.served()).toEqual(calls);
});

it("cannot retry the same model more often than Pi does", async () => {
  const { session, fauxes, served } = await start({
    settings: { outageRetries: 9 },
    retry: { ...RETRY, maxRetries: 2 },
  });
  fauxes.alpha.setResponses(Array.from({ length: 20 }, () => OUTAGE));
  fauxes.beta.setResponses(answers());
  await session.prompt("Work");
  expect(served()).toEqual([3, 1, 0]);
});

it.each([
  [undefined, QUOTA, 29 * MINUTE, "beta"],
  [undefined, QUOTA, 31 * MINUTE, "alpha"],
  [{ cooldownMinutes: 5 }, QUOTA, 6 * MINUTE, "alpha"],
  [undefined, failure(`${CODEX} ~5 min.`), 6 * MINUTE, "alpha"],
  [undefined, failure(`${CODEX} ~60 min.`), 31 * MINUTE, "beta"],
  [undefined, OVERLOADED, 0.5 * MINUTE, "beta"],
  [undefined, OVERLOADED, 1.5 * MINUTE, "alpha"],
  [{ briefCooldownSeconds: 600 }, OVERLOADED, 1.5 * MINUTE, "beta"],
  [{ revertPolicy: "never" }, OVERLOADED, 24 * HOUR, "beta"],
])("returns to the preferred model as %j says", async (settings, step, after, provider) => {
  fakeDate();
  const started = await start({ settings });
  failOnce(started, step);
  await started.session.prompt("Work");
  expect(last(started.session).provider).toBe("beta");
  vi.setSystemTime(Date.now() + after);
  await started.session.prompt("Later");
  expect(last(started.session).provider).toBe(provider);
});

it("keeps the fallback model until a reset under the never policy", async () => {
  fakeDate();
  const settings = { revertPolicy: "never" };
  const first = await start({ settings, mode: "print" });
  failOnce(first, OVERLOADED);
  await first.session.prompt("Work");
  vi.setSystemTime(Date.now() + HOUR);
  const { sessionManager: manager } = first.session;
  const resumed = await start({
    settings,
    manager,
    agentDir: first.agentDir,
    mode: "print",
  });
  resumed.fauxes.alpha.setResponses(answers());
  resumed.fauxes.beta.setResponses(answers());
  await resumed.session.prompt("After resume");
  expect(last(resumed.session).provider).toBe("beta");
  await resumed.session.prompt("/fallback reset");
  await resumed.session.prompt("After reset");
  expect(last(resumed.session).provider).toBe("alpha");
});

it("announces no change when a resumed session keeps its fallback model", async () => {
  fakeDate();
  const settings = { revertPolicy: "never" };
  const first = await start({ settings });
  failOnce(first, OVERLOADED);
  await first.session.prompt("Work");
  vi.setSystemTime(Date.now() + HOUR);
  const { sessionManager: manager } = first.session;
  const resumed = await start({ settings, manager, agentDir: first.agentDir });
  resumed.fauxes.beta.setResponses(answers());
  await resumed.session.prompt("After resume");
  expect(last(resumed.session).provider).toBe("beta");
  expect(resumed.notices.filter((notice) => notice.includes("->"))).toEqual([]);
});

it("says that a kept model left the chain", async () => {
  fakeDate();
  const settings = { revertPolicy: "never" };
  const first = await start({ settings });
  failOnce(first, OVERLOADED);
  await first.session.prompt("Work");
  vi.setSystemTime(Date.now() + HOUR);
  const resumed = await start({
    settings,
    chain: ["alpha/m", "gamma/m"],
    manager: first.session.sessionManager,
    agentDir: first.agentDir,
  });
  resumed.fauxes.alpha.setResponses(answers());
  await resumed.session.prompt("After resume");
  expect(last(resumed.session).provider).toBe("alpha");
  expect(resumed.notices.at(-1)).toContain("beta/m -> alpha/m (no longer in the chain)");
});

it("follows a new order under the never policy when no model failed", async () => {
  const settings = { revertPolicy: "never" };
  const { session, fauxes, agentDir } = await start({
    settings,
    mode: "print",
  });
  fauxes.alpha.setResponses(answers());
  fauxes.beta.setResponses(answers());
  await session.prompt("Work");
  const reordered = file({ ...settings, ...chainOf("beta/m", "alpha/m") });
  writeFileSync(join(agentDir, "hl-fallback.json"), reordered);
  await session.prompt("/fallback");
  await session.prompt("Later");
  expect(last(session).provider).toBe("beta");
});

it.each([
  [undefined, "rate limit", 300, "stop"],
  [{ maxWaitSeconds: 0 }, "rate limit", 300, "error"],
  [{ maxWaitSeconds: 0.1 }, "rate limit", 300, "error"],
  [undefined, "insufficient_quota", 300, "error"],
  [{ waitForUsageReset: true }, "insufficient_quota", 300, "stop"],
  [{ waitForUsageReset: true, maxWaitSeconds: 0.1 }, "insufficient_quota", 300, "stop"],
])("waits as %j says for %s", async (settings, text, delay, stop) => {
  const { session, fauxes } = await start({ settings, chain: ["alpha/m"] });
  const blocked = http(429, { "retry-after-ms": String(delay) }, text);
  fauxes.alpha.setResponses([blocked, ...answers()]);
  await session.prompt("Work");
  expect(last(session).stop).toBe(stop);
});

const file = (values: unknown) => JSON.stringify(values);
const chainOf = (...models: string[]) => ({ chains: { main: models } });

it("lets a trusted project override keys and replace a whole chain", async () => {
  const started = await start({
    settings: { enabled: false },
    project: {
      trusted: true,
      config: file({ enabled: true, ...chainOf("beta/m", "gamma/m") }),
    },
  });
  started.fauxes.beta.setResponses([OVERLOADED]);
  started.fauxes.gamma.setResponses(answers());
  await started.session.prompt("Work");
  expect(started.served()).toEqual([0, 1, 1]);
});

// Pi resumes on the last model that answered, which --model may also have named on purpose.
it.each([
  ["no --model", undefined, "beta"],
  ["--model naming the last model that answered", "beta", "beta"],
  ["--model naming another model", "gamma", "gamma"],
] as const)(
  "never replaces the model of a resumed session, with %s",
  async (_name, model, provider) => {
    const project = {
      config: JSON.stringify({ chains: { local: ["beta/m"] } }),
      trusted: true,
    };
    const first = await start({ project });
    const local = first.modelRuntime.getModel("fallback", "local");
    if (!local) throw new Error("fallback/local is not registered");
    await first.session.setModel(local);
    first.fauxes.beta.setResponses(answers());
    await first.session.prompt("Work");
    const { sessionManager: manager } = first.session;
    const { agentDir } = first;
    const resumed = await start({
      project,
      manager,
      agentDir,
      ...(model && { model }),
    });
    expect(resumed.session.model).toMatchObject({ provider, id: "m" });
    const notice =
      "This session used fallback/local and now uses beta/m. Select the chain again with /model.";
    expect(resumed.notices).toEqual(provider === "beta" ? [notice] : []);
  },
);

it.each([
  ["main", "fallback"],
  // Pi picks the first model of a session before it says whether the project is trusted.
  ["local", "alpha"],
])("starts a new session with the saved default fallback/%s on %s", async (saved, provider) => {
  const project = {
    config: JSON.stringify({ chains: { local: ["beta/m"] } }),
    trusted: true,
  };
  const { session } = await start({
    project,
    saved,
    manager: SessionManager.inMemory(),
  });
  expect(session.model).toMatchObject({ provider });
});

it("keeps a project chain selected across a reload", async () => {
  const project = {
    config: JSON.stringify({ chains: { local: ["beta/m"] } }),
    trusted: true,
  };
  const { session, modelRuntime, fauxes, served } = await start({ project });
  const local = modelRuntime.getModel("fallback", "local");
  if (!local) throw new Error("fallback/local is not registered");
  await session.setModel(local);
  fauxes.beta.setResponses(answers());
  await session.prompt("Work");
  await session.reload();
  expect(session.model).toMatchObject({ provider: "fallback", id: "local" });
  await session.prompt("After reload");
  expect(last(session).text).toBe("ok");
  expect(served()).toEqual([0, 2, 0]);
});

it("ignores the file of an untrusted project", async () => {
  const project = { trusted: false, config: file(chainOf("gamma/m")) };
  const started = await start({ project });
  failOnce(started, OVERLOADED);
  await started.session.prompt("Work");
  expect(started.served()).toEqual([1, 1, 0]);
  expect(started.notices).toHaveLength(1);
});

it("names the invalid project file and keeps the global chain", async () => {
  const project = { trusted: true, config: file({ typo: 1 }) };
  const started = await start({ project });
  expect(started.notices).toEqual([expect.stringContaining(join(".pi", "hl-fallback.json"))]);
  failOnce(started, OVERLOADED);
  await started.session.prompt("Work");
  expect(started.served()).toEqual([1, 1, 0]);
});

it("keeps the preceding model's id for a provider/* entry", async () => {
  const started = await start({ chain: ["alpha/m", "beta/*"] });
  failOnce(started, OVERLOADED);
  await started.session.prompt("Work");
  expect(last(started.session)).toMatchObject({ provider: "beta", model: "m" });
});

const written = (values: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), "hl-fallback-")), "hl-fallback.json");
  writeFileSync(path, file(values));
  return path;
};

it("still reads a file with only chains and cooldownMinutes", () => {
  const layer = readLayer(written({ cooldownMinutes: 10, ...chainOf("a/b:high") }));
  expect(layer.values).toMatchObject({ cooldownMinutes: 10 });
  expect(layer.chains.get("main")).toEqual([{ provider: "a", id: "b", thinkingLevel: "high" }]);
});

it.each([
  [{ enabled: "yes" }, '"enabled" must be true or false'],
  [{ fallbackOn: "quota" }, '"fallbackOn" must be "any" or "usage-limit" or "except-usage-limit"'],
  [{ outageRetries: 1.5 }, '"outageRetries" must be a whole number'],
  [{ maxWaitSeconds: -1 }, '"maxWaitSeconds" must be a number, 0 or more'],
  [{ cooldownMinutes: 0 }, '"cooldownMinutes" must be a positive number'],
  [{ cooldownMinutes: 50_401 }, "at most 50400 (35 days)"],
  [{ briefCooldownSeconds: 3_024_001 }, "at most 3024000 (35 days)"],
  [chainOf("beta/*"), '"chains", chain "main": "beta/*" needs a model before it'],
  [{ chains: { spare: ["beta"] } }, '"chains", chain "spare": "beta" is not a physical'],
  [{ chains: { spare: [] } }, '"chains", chain "spare": must be a non-empty array'],
])("rejects %j with the file and the accepted values", (values, message) => {
  const path = written(values);
  expect(() => readLayer(path)).toThrow(message);
  expect(() => readLayer(path)).toThrow(path);
});

it.each([{ cooldownMinutes: 50_400 }, { briefCooldownSeconds: 3_024_000 }])(
  "accepts the longest cooldown %j",
  (values) => {
    expect(readLayer(written(values)).values).toEqual(values);
  },
);

it("keeps the longest accepted cooldown across a resume", async () => {
  const settings = { cooldownMinutes: 50_400, shareCooldowns: false };
  const first = await start({ settings });
  failOnce(first, QUOTA);
  await first.session.prompt("Work");
  const { sessionManager: manager } = first.session;
  const resumed = await start({ settings, manager, agentDir: first.agentDir });
  resumed.fauxes.beta.setResponses(answers());
  await resumed.session.prompt("After resume");
  expect(resumed.served()).toEqual([0, 1, 0]);
});

it("declares the largest window and the first known output limit, even when a model appears later", async () => {
  const { session, modelRuntime, fauxes } = await start({
    chain: ["late/m", "beta/m"],
  });
  expect(session.model).toMatchObject({ id: "main", contextWindow: 32_000 });
  const late = fauxProvider({
    provider: "late",
    models: [{ id: "m", contextWindow: 16_000, maxTokens: 555 }],
  });
  modelRuntime.registerNativeProvider(late.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  late.setResponses(answers());
  fauxes.beta.setResponses(answers());
  await session.prompt("Work");
  expect(session.model).toMatchObject({
    id: "main",
    contextWindow: 32_000,
    maxTokens: 555,
  });
});

it("changes the file that a linked configuration points to", async () => {
  const target = written(chainOf("alpha/m"));
  const link = join(mkdtempSync(join(tmpdir(), "hl-fallback-")), "hl-fallback.json");
  symlinkSync(target, link);
  await saveLayer(link, { enabled: false });
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readLayer(target).values).toEqual({
    enabled: false,
    ...chainOf("alpha/m"),
  });
});

it("changes a setting in the menu, now and after a reload", async () => {
  const started = await start();
  const { session, menu, agentDir, served } = started;
  const command = session.prompt("/fallback");
  await isOpen(started, "fallback/main");
  menu.goTo("fallbackOn");
  menu.press(keys.enter);
  await isOpen(started, "usage-limit");
  menu.press(keys.escape);
  await command;
  expect(readConfig(agentDir)).toEqual({
    fallbackOn: "usage-limit",
    ...chainOf("alpha/m", "beta/m", "gamma/m"),
  });
  failOnce(started, OVERLOADED);
  await session.prompt("Work");
  expect(served()).toEqual([1, 0, 0]);
  await session.reload();
  started.fauxes.alpha.setResponses([OVERLOADED]);
  await session.prompt("Work");
  expect(served()).toEqual([2, 0, 0]);
});

it("corrects a refused number in the menu", async () => {
  const started = await start();
  const command = started.session.prompt("/fallback");
  await isOpen(started, "fallback/main");
  started.menu.goTo("cooldownMinutes");
  started.menu.press(keys.enter);
  await isOpen(started, "at most 50400");
  expect(started.menu.screen()).toContain("cooldownMinutes (now 30)");
  started.menu.type("0");
  started.menu.press(keys.enter);
  expect(started.menu.screen()).toContain('"cooldownMinutes" must be');
  started.menu.press(keys.backspace);
  started.menu.type("5");
  started.menu.press(keys.enter);
  await isOpen(started, "fallback/main");
  started.menu.press(keys.escape);
  await command;
  expect(readConfig(started.agentDir)).toMatchObject({ cooldownMinutes: 5 });
});

it("creates, reorders and deletes a chain in the menu", async () => {
  const started = await start({ windows: { gamma: 48_000 } });
  const { session, menu, agentDir, modelRuntime } = started;
  const command = session.prompt("/fallback");
  await isOpen(started, "Add a chain");
  menu.goTo("Add a chain");
  menu.press(keys.enter);
  await isOpen(started, "Name of the new chain");
  menu.type("spare");
  menu.press(keys.enter);
  await isOpen(started, "Preferred model");
  menu.type("beta/m");
  menu.press(keys.enter);
  await isOpen(started, "Add a model");
  menu.goTo("Add a model");
  menu.press(keys.enter);
  await isOpen(started, "Add to fallback/spare");
  menu.type("gamma/m");
  menu.press(keys.enter);
  await isOpen(started, "2. gamma/m");
  expect(modelRuntime.getModel("fallback", "spare")?.contextWindow).toBe(48_000);
  menu.goTo("2. gamma/m");
  menu.press(keys.enter);
  await isOpen(started, "Move up");
  menu.press(keys.enter);
  await isOpen(started, "1. gamma/m");
  expect(readConfig(agentDir)).toMatchObject({
    chains: { spare: ["gamma/m", "beta/m"] },
  });
  expect(modelRuntime.getModel("fallback", "spare")?.contextWindow).toBe(48_000);
  menu.goTo("Delete this chain");
  menu.press(keys.enter);
  await isOpen(started, "Add a chain");
  expect(menu.screen()).not.toContain("spare");
  expect(modelRuntime.getModel("fallback", "spare")).toBeUndefined();
  menu.press(keys.escape);
  await command;
});

it("closes the menu when the file becomes invalid under it", async () => {
  const started = await start();
  const command = started.session.prompt("/fallback");
  await isOpen(started, "fallback/main");
  writeFileSync(join(started.agentDir, "hl-fallback.json"), "{");
  started.menu.goTo("fallbackOn");
  started.menu.press(keys.enter);
  await command;
  expect(started.notices.at(-1)).toContain("is invalid");
  expect(readFileSync(join(started.agentDir, "hl-fallback.json"), "utf8")).toBe("{");
});

it("never overwrites an invalid file", async () => {
  const { session, agentDir, notices } = await start({
    config: "{",
    select: false,
  });
  await session.prompt("/fallback");
  expect(notices.at(-1)).toContain("is invalid");
  expect(readFileSync(join(agentDir, "hl-fallback.json"), "utf8")).toBe("{");
});

it("keeps the chain in use when its file becomes invalid", async () => {
  const started = await start();
  writeFileSync(join(started.agentDir, "hl-fallback.json"), "{");
  await started.session.prompt("/fallback");
  expect(started.notices.at(-1)).toContain("is invalid");
  failOnce(started, OVERLOADED);
  await started.session.prompt("Work");
  expect(started.served()).toEqual([1, 1, 0]);
});

it("reports each wrong entry of a file and uses the rest", async () => {
  const started = await start({
    config: file({
      typo: 1,
      outageRetries: "many",
      fallbackOn: "usage-limit",
      chains: { main: ["alpha/m", "beta/m"], broken: ["no-slash"] },
    }),
  });
  expect(started.notices).toEqual([
    expect.stringContaining('unknown key "typo"'),
    expect.stringContaining('"outageRetries" must be'),
    expect.stringContaining('"no-slash" is not a physical'),
  ]);
  expect(started.modelRuntime.getModel("fallback", "broken")).toBeUndefined();
  failOnce(started, QUOTA);
  await started.session.prompt("Work");
  expect(started.served()).toEqual([1, 1, 0]);
});

it("keeps the last valid version of a chain that becomes wrong", async () => {
  const started = await start();
  const edited = file({
    fallbackOn: "usage-limit",
    chains: { main: ["no-slash"] },
  });
  writeFileSync(join(started.agentDir, "hl-fallback.json"), edited);
  await started.session.prompt("/fallback");
  expect(started.notices.at(-1)).toContain('"no-slash" is not a physical');
  failOnce(started, QUOTA);
  await started.session.prompt("Work");
  expect(started.served()).toEqual([1, 1, 0]);
});

it("writes problems and the state to stderr when there is no user interface", async () => {
  const errors: unknown[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => errors.push(text) > 0);
  onTestFinished(() => void vi.restoreAllMocks());
  const config = file({ typo: 1, ...chainOf("alpha/m") });
  const { session } = await start({ config, mode: "print", ui: false });
  expect(errors).toEqual([expect.stringContaining('unknown key "typo"')]);
  await session.prompt("/fallback");
  expect(errors.at(-1)).toContain("alpha/m: available");
});

it("marks a chain that the project replaces in the menu", async () => {
  const project = { trusted: true, config: file(chainOf("gamma/m")) };
  const started = await start({ project });
  const command = started.session.prompt("/fallback");
  await isOpen(started, "Add a chain");
  expect(started.menu.screen()).toContain("(replaced by this project)");
  started.menu.press(keys.escape);
  await command;
});

it("explains how to use a chain when there is no menu", async () => {
  const { session, notices } = await start({ mode: "print", select: false });
  await session.prompt("/fallback");
  for (const name of NAMES) expect(notices.at(-1)).toContain(`${name}/m: available`);
  expect(notices.at(-1)).toContain("open /model");
});
