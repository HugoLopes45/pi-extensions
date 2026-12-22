import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";

import { failure, HOUR, http, last, NAMES, start } from "./session.ts";

const failures: [string, FauxResponseStep, string][] = [
  ["rate limit", http(429), "rate limit"],
  ["exhausted quota", failure("Codex error: The usage limit has been reached"), "quota exhausted"],
  ["overload", failure("overloaded_error: Overloaded"), "overloaded"],
  ["auth failure", failure("401 invalid api key"), "authentication failed"],
];

it.each(failures)("switches before any output on %s", async (_name, step, reason) => {
  const { session, fauxes, notices, served } = await start();
  fauxes.alpha.setResponses([step]);
  fauxes.beta.setResponses([fauxAssistantMessage("from beta")]);
  await session.prompt("Work");
  expect(last(session)).toMatchObject({
    provider: "beta",
    text: "from beta",
  });
  expect(served()).toEqual([1, 1, 0]);
  expect(notices).toEqual([expect.stringContaining(`alpha/m -> beta/m (${reason}`)]);
});

it.each(failures)("keeps a completed tool call on %s", async (_name, step) => {
  const { session, fauxes, served, effects } = await start();
  let seen = "";
  fauxes.alpha.setResponses([fauxAssistantMessage(fauxToolCall("effect", {})), step]);
  fauxes.beta.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("finished");
    },
  ]);
  await session.prompt("Work");
  expect(last(session).text).toBe("finished");
  expect(effects()).toBe(1);
  expect(seen).toContain("done once");
  expect(served()).toEqual([2, 1, 0]);
});

it("drops the partial text of a failed stream", async () => {
  const { session, fauxes } = await start();
  let seen = "";
  fauxes.alpha.setResponses([
    fauxAssistantMessage("half an ans", {
      stopReason: "error",
      errorMessage: "overloaded_error",
    }),
  ]);
  fauxes.beta.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("whole answer");
    },
  ]);
  await session.prompt("Work");
  expect(seen).not.toContain("half an ans");
  expect(last(session).text).toBe("whole answer");
});

it("passes two exhausted quotas and stops listing every model when none is left", async () => {
  const { session, fauxes, served } = await start();
  const quota = failure("insufficient_quota");
  fauxes.alpha.setResponses([quota]);
  fauxes.beta.setResponses([quota]);
  fauxes.gamma.setResponses([quota]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 1, 1]);
  expect(last(session).stop).toBe("error");
  for (const name of NAMES)
    expect(last(session).error).toMatch(new RegExp(`${name}/m: quota exhausted, until .* UTC`));
});

it("does not loop when the cooldown is over before the next request", async () => {
  const { session, fauxes, served } = await start({
    config: JSON.stringify({
      briefCooldownSeconds: 1e-9,
      chains: { main: ["alpha/m", "beta/m"] },
    }),
  });
  fauxes.alpha.setResponses([failure("429 rate limit")]);
  fauxes.beta.setResponses([failure("429 rate limit")]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 1, 0]);
  for (const name of ["alpha", "beta"])
    expect(last(session).error).toContain(`${name}/m: failed again in this run`);
});

it("skips unknown models and missing credentials on the first request", async () => {
  const { session, fauxes, notices } = await start({
    chain: ["nobody/m", "locked/m", "beta/m"],
  });
  fauxes.beta.setResponses([fauxAssistantMessage("first")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("first");
  expect(notices).toEqual([expect.stringContaining("nobody/m -> beta/m (unknown model)")]);
});

it.each([
  ["a bad request", http(400, {}, "invalid_request_error: rate limit field")],
  ["a context overflow", failure("prompt is too long: 213462 tokens > 200000 maximum")],
  ["an abort", fauxAssistantMessage([], { stopReason: "aborted" })],
  ["an unrelated error", failure("something broke")],
])("never switches on %s", async (_name, step) => {
  const { session, fauxes, served, notices } = await start();
  fauxes.alpha.setResponses([step]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 0, 0]);
  expect(notices).toEqual([]);
});

const denied = (message: string) =>
  `403 {"type":"error","error":{"type":"permission_error","message":"${message}"}}`;

it.each([
  ["a 403 policy denial", 403, denied("Blocked by organization policy")],
  ["a 403 region denial", 403, denied("unauthorized: not available in your region")],
  ["a 403 with unknown text", 403, "request failed"],
  ["a textual 403 denial", undefined, denied("unauthorized by organization policy")],
  ["a schema message naming 401", undefined, "Tool schema rejected: field code 401 is not allowed"],
])("keeps the model and the original error on %s", async (_name, status, text) => {
  const { session, fauxes, served, notices } = await start();
  const step = status === undefined ? failure(text) : http(status, {}, text);
  fauxes.alpha.setResponses([step, fauxAssistantMessage("still alpha")]);
  await session.prompt("Work");
  expect(last(session)).toMatchObject({ stop: "error", error: text });
  expect(served()).toEqual([1, 0, 0]);
  expect(notices).toEqual([]);
  await session.prompt("Again");
  expect(last(session).text).toBe("still alpha");
});

it.each([
  ["a revoked OAuth token", denied("OAuth token has been revoked."), "authentication failed"],
  ["a spent quota", denied("Monthly quota exceeded"), "quota exhausted"],
])("switches on a 403 for %s", async (_name, text, reason) => {
  const { session, fauxes, notices } = await start();
  fauxes.alpha.setResponses([http(403, {}, text)]);
  fauxes.beta.setResponses([fauxAssistantMessage("from beta")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("from beta");
  expect(notices).toEqual([expect.stringContaining(`alpha/m -> beta/m (${reason}`)]);
});

it("lets Pi spend its retries on the next model when retry is enabled", async () => {
  const { session, fauxes, served } = await start({
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
  });
  fauxes.alpha.setResponses([failure("overloaded_error")]);
  fauxes.beta.setResponses([fauxAssistantMessage("retried")]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 1, 0]);
  expect(last(session).text).toBe("retried");
});

it("still switches once Pi has no retry left", async () => {
  const { session, fauxes, served } = await start({
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
  });
  fauxes.alpha.setResponses([failure("overloaded_error")]);
  fauxes.beta.setResponses([failure("overloaded_error")]);
  fauxes.gamma.setResponses([fauxAssistantMessage("third")]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 1, 1]);
  expect(last(session).text).toBe("third");
});

it("stays stopped when the user cancels the backoff", async () => {
  const { session, fauxes, served } = await start({
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
  });
  session.subscribe((event) => {
    if (event.type === "auto_retry_start") queueMicrotask(() => session.abortRetry());
  });
  fauxes.alpha.setResponses([failure("502 Bad Gateway")]);
  fauxes.beta.setResponses([fauxAssistantMessage("must not run")]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 0, 0]);
});

it("returns to the preferred model at the reset time, between runs only", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const { session, fauxes, served, notices } = await start();
  const now = Date.now();
  fauxes.alpha.setResponses([http(429, { "retry-after": "7200" })]);
  fauxes.beta.setResponses([
    fauxAssistantMessage(fauxToolCall("effect", {})),
    fauxAssistantMessage("same model"),
    fauxAssistantMessage("still cooling"),
  ]);
  session.subscribe((event) => {
    // The cooldown ends while the run is still going.
    if (event.type === "tool_execution_end") vi.setSystemTime(now + 3 * HOUR);
  });
  await session.prompt("Work");
  expect(served()).toEqual([1, 2, 0]);
  vi.setSystemTime(now + HOUR);
  await session.prompt("Sooner than the reset");
  expect(last(session).text).toBe("still cooling");
  vi.setSystemTime(now + 3 * HOUR);
  fauxes.alpha.setResponses([fauxAssistantMessage("back")]);
  await session.prompt("Later");
  expect(last(session)).toMatchObject({ provider: "alpha", text: "back" });
  expect(notices.at(-1)).toContain("beta/m -> alpha/m (preferred model available again)");
  expect(notices).toHaveLength(2);
});

it("keeps cooldowns across reload and resume, and clears them on reset", async () => {
  const first = await start();
  first.fauxes.alpha.setResponses([failure("usage limit reached")]);
  first.fauxes.beta.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
  await first.session.prompt("Work");
  await first.session.reload();
  await first.session.prompt("After reload");
  expect(first.served()).toEqual([1, 2, 0]);

  const resumed = await start({
    manager: first.session.sessionManager,
    agentDir: first.agentDir,
    mode: "print",
  });
  resumed.fauxes.beta.setResponses([fauxAssistantMessage("resumed")]);
  await resumed.session.prompt("After resume");
  expect(last(resumed.session)).toMatchObject({
    provider: "beta",
    text: "resumed",
  });
  await resumed.session.prompt("/fallback");
  expect(resumed.notices.at(-1)).toMatch(
    /fallback\/main \(selected\)\n {2}alpha\/m: quota exhausted, until .*\n {2}beta\/m: available \(last used\)/,
  );
  await resumed.session.prompt("/fallback reset");
  expect(resumed.notices.at(-1)).toContain("alpha/m: available");
});

it("compacts through a fallback model while the preferred one is cooling", async () => {
  const { session, fauxes, served } = await start();
  fauxes.alpha.setResponses([failure("429 rate limit")]);
  fauxes.beta.setResponses([
    fauxAssistantMessage("a".repeat(2000)),
    fauxAssistantMessage("b".repeat(2000)),
    fauxAssistantMessage("summary"),
    fauxAssistantMessage("summary"),
  ]);
  await session.prompt("Work");
  await session.prompt("More work");
  const result = await session.compact();
  expect(result.summary).toContain("summary");
  expect(served()[0]).toBe(1);
});

it.each([
  ["before", { before: ["pi-goal"] }],
  ["after", { after: ["pi-goal"] }],
])("continues an active goal with pi-goal loaded %s", async (_order, options) => {
  const { session, fauxes, served } = await start(options);
  const done = Promise.withResolvers<void>();
  session.subscribe((event) => {
    if (event.type === "agent_settled") done.resolve();
  });
  fauxes.alpha.setResponses([failure("429 rate limit")]);
  fauxes.beta.setResponses([
    fauxAssistantMessage(fauxToolCall("goal", { item: 1, evidence: "Checked" })),
  ]);
  await session.prompt("/goal Audit invoices");
  await done.promise;
  expect(served()).toEqual([1, 1, 0]);
  expect(JSON.stringify(session.messages.at(-1))).toContain("Goal complete 1/1");
});

it("works with pi-todo and pi-hl-background loaded", async () => {
  const { session, fauxes, served, effects } = await start({
    before: ["pi-todo", "pi-hl-background"],
  });
  fauxes.alpha.setResponses([
    fauxAssistantMessage(fauxToolCall("todo", { action: "init", tasks: ["One"] })),
    fauxAssistantMessage(fauxToolCall("effect", {})),
    failure("overloaded_error"),
  ]);
  fauxes.beta.setResponses([
    fauxAssistantMessage(
      fauxToolCall("todo", {
        action: "update",
        updates: [{ id: 1, action: "start" }],
      }),
    ),
    fauxAssistantMessage(fauxToolCall("todo", { action: "done", id: 1 })),
    fauxAssistantMessage("complete"),
  ]);
  await session.prompt("Work");
  expect(last(session).text).toBe("complete");
  expect(served()).toEqual([3, 3, 0]);
  expect(effects()).toBe(1);
});

it.each([
  ["{", "is invalid"],
  [JSON.stringify({ chains: { main: ["no-slash"] } }), '"no-slash" is not a physical'],
  [JSON.stringify({ chains: {} }), "at least one chain"],
  [JSON.stringify({ chains: { main: ["a/b"] }, typo: 1 }), 'unknown key "typo"'],
])("reports the invalid config %s without breaking startup", async (config, message) => {
  const { session, notices, fauxes } = await start({ config, select: false });
  expect(notices).toEqual([expect.stringContaining(message)]);
  fauxes.alpha.setResponses([fauxAssistantMessage("works")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("works");
});

it("stops an exhausted chain without Pi retrying its own error", async () => {
  const { session, fauxes, served } = await start({
    retry: { enabled: true, maxRetries: 10, baseDelayMs: 1 },
  });
  let retries = 0;
  session.subscribe((event) => {
    if (event.type === "auto_retry_start") retries++;
  });
  const quota = failure("insufficient_quota");
  for (const name of NAMES) fauxes[name].setResponses([quota, quota]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 1, 1]);
  expect(last(session).error).toContain("no model left");
  expect(retries).toBe(0);
  await session.prompt("Still cooling");
  expect(served()).toEqual([2, 1, 1]);
  expect(last(session).error).toContain("no model left");
  expect(retries).toBe(0);
});

it("can return to a model that failed earlier in a run once another answered", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const { session, fauxes, served } = await start({
    chain: ["alpha/m", "beta/m"],
  });
  const now = Date.now();
  fauxes.alpha.setResponses([failure("overloaded_error"), fauxAssistantMessage("alpha again")]);
  fauxes.beta.setResponses([
    fauxAssistantMessage(fauxToolCall("effect", {})),
    failure("overloaded_error"),
  ]);
  session.subscribe((event) => {
    if (event.type === "tool_execution_end") vi.setSystemTime(now + HOUR);
  });
  await session.prompt("Work");
  expect(last(session).text).toBe("alpha again");
  expect(served()).toEqual([2, 2, 0]);
});

it("switches when a subscription token cannot be refreshed", async () => {
  const { session, fauxes } = await start({
    chain: ["expired/m", "beta/m"],
    async setup(runtime, credentials) {
      const stale = {
        type: "oauth" as const,
        access: "a",
        refresh: "r",
        expires: 0,
      };
      await credentials.modify("expired", async () => stale);
      runtime.registerNativeProvider({
        ...fauxProvider({ provider: "expired", models: [{ id: "m" }] }).provider,
        auth: {
          oauth: {
            name: "Expired subscription",
            login: async () => stale,
            refresh: async () => {
              throw new Error("status=400; invalid_grant");
            },
            toAuth: async () => ({ apiKey: "a" }),
          },
        },
      });
    },
  });
  fauxes.beta.setResponses([fauxAssistantMessage("from beta")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("from beta");
});

it("uses a model whose credentials appear after the startup check", async () => {
  let ready = false;
  const late = fauxProvider({ provider: "late", models: [{ id: "m" }] });
  const { session } = await start({
    chain: ["late/m", "beta/m"],
    setup: (runtime) =>
      runtime.registerNativeProvider({
        ...late.provider,
        auth: {
          apiKey: {
            name: "Late key",
            resolve: async () => (ready ? { auth: { apiKey: "k" } } : undefined),
          },
        },
      }),
  });
  ready = true;
  late.setResponses([fauxAssistantMessage("late")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("late");
});

it("forgets a chain removed by a reload", async () => {
  let models: ModelRuntime | undefined;
  const { session, agentDir } = await start({
    setup: (runtime) => (models = runtime),
  });
  writeFileSync(
    join(agentDir, "hl-fallback.json"),
    JSON.stringify({ chains: { other: ["beta/m"] } }),
  );
  await session.reload();
  expect(models?.getModel("fallback", "other")).toBeDefined();
  expect(models?.getModel("fallback", "main")).toBeUndefined();
});
