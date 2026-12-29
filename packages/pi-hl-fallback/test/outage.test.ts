import { join } from "node:path";

import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";

import { SharedCooldowns } from "../src/shared.ts";
import { failure, http, last, NAMES, start } from "./session.ts";

const RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 1 };
const MINUTE = 60_000;
const answer = (text: string) => fauxAssistantMessage(text);
const always = (step: FauxResponseStep) => Array.from({ length: 50 }, () => step);

const outages: [string, FauxResponseStep][] = [
  ["a 500", http(500, {}, "500 Internal server error")],
  ["a 502", http(502, {}, "502 Bad Gateway")],
  ["a refused connection", failure("connect ECONNREFUSED 127.0.0.1:443")],
  ["a dropped connection", failure("fetch failed: other side closed")],
  ["a truncated stream", failure("Anthropic stream ended before message_stop")],
];

function fakeDate() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
}

const settled = (session: AgentSession) =>
  new Promise<void>((resolve) => {
    session.subscribe((event) => {
      if (event.type === "agent_settled") resolve();
    });
  });

it.each(outages)("tries the same model once more after %s, then switches", async (_name, step) => {
  const { session, fauxes, served, notices } = await start({ retry: RETRY });
  fauxes.alpha.setResponses(always(step));
  fauxes.beta.setResponses([answer("from beta")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("from beta");
  expect(served()).toEqual([2, 1, 0]);
  expect(notices).toEqual([expect.stringContaining("alpha/m -> beta/m (server or network error")]);
});

it.each(outages)("switches at once after %s when Pi's retry is off", async (_name, step) => {
  const { session, fauxes, served } = await start();
  fauxes.alpha.setResponses(always(step));
  fauxes.beta.setResponses([answer("from beta")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("from beta");
  expect(served()).toEqual([1, 1, 0]);
});

it("stays silently on the model whose second attempt works", async () => {
  const { session, fauxes, served, notices } = await start({ retry: RETRY });
  fauxes.alpha.setResponses([failure("fetch failed"), answer("back")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("back");
  expect(served()).toEqual([2, 0, 0]);
  expect(notices).toEqual([]);
});

// The exact text of Pi's Anthropic provider.
const SCHEMA_BROKEN = failure(
  "Claude's output did not match a strict schema (schema_enforcement_failed); the request can be sent again",
);

it("leaves output that broke a tool's schema to Pi's own retry", async () => {
  const { session, fauxes, served, notices } = await start({ retry: RETRY });
  fauxes.alpha.setResponses([SCHEMA_BROKEN, SCHEMA_BROKEN, answer("fine")]);
  fauxes.beta.setResponses(always(answer("from beta")));
  await session.prompt("Work");
  expect(last(session)).toMatchObject({ provider: "alpha", text: "fine" });
  expect(served()).toEqual([3, 0, 0]);
  expect(notices).toEqual([]);
});

it("starts no cooldown after output that broke a tool's schema", async () => {
  const { session, fauxes, served } = await start();
  fauxes.alpha.setResponses([SCHEMA_BROKEN, answer("fine")]);
  fauxes.beta.setResponses(always(answer("from beta")));
  await session.prompt("Work");
  expect(last(session)).toMatchObject({ provider: "alpha", stop: "error" });
  await session.prompt("Again");
  expect(last(session)).toMatchObject({ provider: "alpha", text: "fine" });
  expect(served()).toEqual([2, 0, 0]);
});

it.each([
  ["an outage", failure("502 Bad Gateway"), [3, 2, 2]],
  ["an overload", failure("overloaded_error"), [2, 1, 1]],
])("recovers from %s of every model", async (_name, step, calls) => {
  const { session, fauxes, served } = await start({ retry: RETRY });
  for (const [index, name] of NAMES.entries())
    fauxes[name].setResponses([
      ...Array.from({ length: (calls[index] ?? 0) - (index === 0 ? 1 : 0) }, () => step),
      answer("recovered"),
    ]);
  await session.prompt("Work");
  expect(last(session)).toMatchObject({ provider: "alpha", text: "recovered" });
  expect(served()).toEqual(calls);
});

it.each([
  ["one overload", [failure("529 overloaded_error"), answer("fine")]],
  ["one outage", [http(500, {}, "500 Internal server error"), answer("fine")]],
  ["a lasting overload", always(failure("529 overloaded_error"))],
  ["a lasting outage", always(failure("fetch failed"))],
  ["a limit that Pi does not retry", always(failure("429 rate limit: check your billing"))],
])("behaves like plain Pi with a one-model chain on %s", async (_name, steps) => {
  const chain = ["alpha/m"];
  const plain = await start({ retry: RETRY, chain, select: false });
  plain.fauxes.alpha.setResponses(steps);
  await plain.session.prompt("Work");
  const ours = await start({ retry: RETRY, chain });
  ours.fauxes.alpha.setResponses(steps);
  await ours.session.prompt("Work");
  expect(last(ours.session)).toEqual(last(plain.session));
  expect(ours.served()).toEqual(plain.served());
});

it.each([
  ["Pi's retry allows two more", { ...RETRY, maxRetries: 2 }, {}, 3],
  ["Pi's retry is off", { enabled: false }, {}, 1],
  [
    "Pi's retry is off but the reset is announced",
    { enabled: false },
    { "retry-after-ms": "50" },
    2,
  ],
])("bounds the calls when every model stays down and %s", async (_name, retry, headers, calls) => {
  const { session, fauxes, served } = await start({ retry });
  for (const name of NAMES)
    fauxes[name].setResponses(always(http(529, headers, "overloaded_error")));
  await session.prompt("Work");
  expect(served()).toEqual([calls, calls, calls]);
  expect(last(session).stop).toBe("error");
  expect(last(session).error).toContain("no model left");
});

it("bounds the calls of a model that fails in different ways", async () => {
  const { session, fauxes, served } = await start({
    chain: ["alpha/m", "beta/m"],
    settings: { outageRetries: 9 },
    retry: { ...RETRY, maxRetries: 2 },
  });
  const outage = failure("fetch failed");
  fauxes.alpha.setResponses([failure("429 rate limit"), ...always(outage)]);
  fauxes.beta.setResponses(always(outage));
  await session.prompt("Work");
  expect(served()).toEqual([3, 3, 0]);
});

it.each([
  ["one model", ["alpha/m"]],
  ["every model", undefined],
])("waits for the reset the provider announced for %s", async (_name, chain) => {
  const { session, fauxes, statuses } = await start({
    retry: RETRY,
    ...(chain && { chain }),
  });
  const limited = http(429, { "retry-after-ms": "400" }, "rate limit");
  for (const name of NAMES) fauxes[name].setResponses([limited, answer("after the wait")]);
  const began = Date.now();
  await session.prompt("Work");
  expect(last(session).text).toBe("after the wait");
  expect(Date.now() - began).toBeGreaterThanOrEqual(380);
  expect(statuses[0]).toMatch(
    /no model can take the request yet, alpha\/m resets at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/,
  );
  expect(statuses.at(-1)).toBeUndefined();
});

it("keeps the total wait of a prompt within maxWaitSeconds", async () => {
  const { session, fauxes, served } = await start({
    retry: RETRY,
    chain: ["alpha/m"],
    settings: { maxWaitSeconds: 1 },
  });
  fauxes.alpha.setResponses(always(http(429, { "retry-after-ms": "600" }, "rate limit")));
  const began = Date.now();
  await session.prompt("Work");
  expect(served()).toEqual([2, 0, 0]);
  expect(last(session).error).toContain("no model left");
  expect(Date.now() - began).toBeLessThan(1500);
});

it("gives each limit its whole wait once a model has answered", async () => {
  const { session, fauxes, served } = await start({
    retry: RETRY,
    chain: ["alpha/m"],
    settings: { maxWaitSeconds: 1 },
  });
  const limited = http(429, { "retry-after-ms": "600" }, "rate limit");
  const step = fauxAssistantMessage(fauxToolCall("effect", {}));
  fauxes.alpha.setResponses([limited, step, limited, step, limited, answer("finished")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("finished");
  expect(served()).toEqual([6, 0, 0]);
});

it("never waits longer than 35 days in all, even for a usage reset", async () => {
  const { session, fauxes, served } = await start({
    retry: RETRY,
    chain: ["alpha/m"],
    settings: { waitForUsageReset: true },
  });
  const limited = (ms: number) => http(429, { "retry-after-ms": String(ms) }, "usage limit");
  fauxes.alpha.setResponses([limited(400), limited(35 * 24 * 60 * MINUTE - 100)]);
  await session.prompt("Work");
  expect(served()).toEqual([2, 0, 0]);
  expect(last(session).error).toContain("no model left");
});

it("waits for the reset that a ChatGPT limit gives in its text", async () => {
  const { session, fauxes, statuses } = await start({
    chain: ["alpha/m"],
    settings: { waitForUsageReset: true },
  });
  const text = "You have hit your ChatGPT usage limit (plus plan). Try again in ~5 min.";
  fauxes.alpha.setResponses([failure(text)]);
  const run = session.prompt("Work");
  await vi.waitFor(() => expect(statuses[0]).toContain("alpha/m resets at"));
  await session.abort();
  await run;
  expect(last(session).stop).toBe("aborted");
});

it("tries a model less often while each return to it fails", async () => {
  fakeDate();
  const { session, fauxes, served } = await start({
    retry: RETRY,
    settings: { cooldownMinutes: 3 },
  });
  fauxes.alpha.setResponses(always(failure("fetch failed")));
  fauxes.beta.setResponses(always(answer("from beta")));
  const calls: (number | undefined)[] = [];
  const later = async (seconds: number) => {
    vi.setSystemTime(Date.now() + seconds * 1000);
    await session.prompt("Work");
    calls.push(served()[0]);
  };
  await later(0);
  // One minute, then two, then three, which is the longest: cooldownMinutes.
  for (const seconds of [61, 61, 61, 121, 61, 181]) await later(seconds);
  expect(calls).toEqual([2, 3, 3, 4, 4, 5, 6]);
  fauxes.alpha.setResponses([answer("back"), ...always(failure("fetch failed"))]);
  await later(181);
  expect(last(session).text).toBe("back");
  await later(0);
  await later(61);
  expect(calls.slice(7)).toEqual([7, 9, 10]);
});

it("gives a prompt its whole wait after a manual compaction that waited", async () => {
  const { session, fauxes } = await start({
    chain: ["alpha/m"],
    settings: { maxWaitSeconds: 1 },
  });
  const limited = http(429, { "retry-after-ms": "700" }, "rate limit");
  fauxes.alpha.setResponses([
    answer("a".repeat(4000)),
    limited,
    limited,
    answer("summary"),
    limited,
    answer("after the wait"),
  ]);
  await session.prompt("One");
  await session.prompt("Two");
  expect(last(session).stop).toBe("error");
  await session.compact();
  await session.prompt("Three");
  expect(last(session).text).toBe("after the wait");
});

it("stops waiting as soon as the user aborts", async () => {
  const { session, fauxes, served, statuses } = await start({
    chain: ["alpha/m"],
  });
  fauxes.alpha.setResponses(always(http(429, { "retry-after": "60" }, "rate limit")));
  const run = session.prompt("Work");
  await vi.waitFor(() => expect(statuses).toHaveLength(1));
  await session.abort();
  await run;
  expect(last(session).stop).toBe("aborted");
  expect(served()).toEqual([1, 0, 0]);
  expect(statuses.at(-1)).toBeUndefined();
});

it("calls no model before its announced reset while another one can answer", async () => {
  const { session, fauxes, served } = await start({ retry: RETRY });
  fauxes.alpha.setResponses([http(429, { "retry-after": "120" }, "rate limit")]);
  fauxes.beta.setResponses([failure("overloaded_error"), answer("beta again")]);
  fauxes.gamma.setResponses([failure("overloaded_error")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("beta again");
  expect(served()).toEqual([1, 2, 1]);
});

it("returns to the preferred model at the next turn of a goal, not after a tool call", async () => {
  fakeDate();
  const { session, fauxes, served, effects } = await start({
    before: ["pi-goal"],
    retry: RETRY,
  });
  const now = Date.now();
  session.subscribe((event) => {
    if (event.type === "tool_execution_end") vi.setSystemTime(now + 2 * MINUTE);
  });
  const done = settled(session);
  fauxes.alpha.setResponses([
    failure("overloaded_error"),
    fauxAssistantMessage(fauxToolCall("goal", { item: 1, evidence: "Checked" })),
  ]);
  fauxes.beta.setResponses([fauxAssistantMessage(fauxToolCall("effect", {})), answer("half done")]);
  await session.prompt("/goal Audit invoices");
  await done;
  expect(served()).toEqual([2, 2, 0]);
  expect(effects()).toBe(1);
  expect(JSON.stringify(session.messages.at(-1))).toContain("Goal complete 1/1");
});

it("does not run a completed tool again after an outage", async () => {
  const { session, fauxes, served, effects } = await start({ retry: RETRY });
  fauxes.alpha.setResponses([
    fauxAssistantMessage(fauxToolCall("effect", {})),
    ...always(http(500, {}, "500 Internal server error")),
  ]);
  fauxes.beta.setResponses([answer("finished")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("finished");
  expect(served()).toEqual([3, 1, 0]);
  expect(effects()).toBe(1);
});

it("switches on a structured model-not-found error only", async () => {
  const missing = '404 {"type":"error","error":{"type":"not_found_error","message":"model: m"}}';
  const { session, fauxes, served } = await start();
  fauxes.alpha.setResponses([http(404, {}, missing)]);
  fauxes.beta.setResponses([http(404, {}, "404 page not found")]);
  await session.prompt("Work");
  expect(last(session)).toMatchObject({
    provider: "beta",
    error: "404 page not found",
  });
  expect(served()).toEqual([1, 1, 0]);
});

it.each([true, false])(
  "keeps a large session on its model through a brief overload, compaction %s",
  async (compaction) => {
    const { session, fauxes, served } = await start({
      compaction,
      retry: RETRY,
      windows: { alpha: 64_000, beta: 8_000 },
    });
    fauxes.alpha.setResponses([
      answer("a".repeat(48_000)),
      failure("overloaded_error"),
      answer("whole context"),
    ]);
    fauxes.beta.setResponses(always(answer("from beta")));
    for (const prompt of ["One", "Two"]) await session.prompt(prompt);
    expect(last(session)).toMatchObject({
      provider: "alpha",
      text: "whole context",
    });
    expect(served()).toEqual([3, 0, 0]);
  },
);

// Pi drops the provider's count once a failed response is removed, and counts the whole text again.
it("keeps a large session on its model when the provider counted fewer tokens than Pi", async () => {
  const { session, fauxes, served } = await start({
    compaction: true,
    retry: RETRY,
    windows: { alpha: 64_000, beta: 8_000 },
    counted: 2,
  });
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    failure("overloaded_error"),
    answer("whole context"),
  ]);
  fauxes.beta.setResponses(always(answer("from beta")));
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({
    provider: "alpha",
    text: "whole context",
  });
  expect(served()).toEqual([3, 0, 0]);
});

// Pi reads this setting under the selected model, which is the chain.
it.each([
  ["beta/m", "beta"],
  ["fallback/main", "alpha"],
])("sizes the next model as Pi does with tokens reserved for %s", async (key, provider) => {
  const { session, fauxes } = await start({
    compaction: true,
    retry: RETRY,
    windows: { alpha: 64_000 },
    modelOverrides: { [key]: { reserveTokens: 30_000 } },
  });
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    failure("overloaded_error"),
    answer("from alpha"),
  ]);
  fauxes.beta.setResponses(always(answer("from beta")));
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider, text: `from ${provider}` });
});

it("leaves a large session's model once Pi's retries are used up", async () => {
  const { session, fauxes, served } = await start({
    compaction: true,
    retry: RETRY,
    windows: { alpha: 64_000, beta: 8_000 },
  });
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    answer("b".repeat(400)),
    ...always(failure("overloaded_error")),
  ]);
  fauxes.beta.setResponses(always(answer("from beta")));
  for (const prompt of ["One", "Two", "Three"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider: "beta", text: "from beta" });
  expect(served()[0]).toBe(6);
});

it("does not summarize a session that fits the model in use once no model is left", async () => {
  const { session, fauxes } = await start({
    chain: ["alpha/m", "beta/m"],
    compaction: true,
    windows: { alpha: 8_000, beta: 64_000 },
  });
  let summaries = 0;
  session.subscribe((event) => {
    if (event.type === "compaction_start") summaries++;
  });
  const quota = failure("insufficient_quota");
  fauxes.alpha.setResponses(always(quota));
  fauxes.beta.setResponses([answer("a".repeat(48_000)), answer("b".repeat(400)), quota]);
  for (const prompt of ["One", "Two", "Three"]) await session.prompt(prompt);
  expect(last(session).error).toContain("no model left");
  expect(summaries).toBe(0);
});

it.each([
  ["the first model that fits", { alpha: 8_000, beta: 32_000, gamma: 64_000 }, [2, 2, 0]],
  ["the largest model when none fits", { alpha: 8_000, beta: 9_000, gamma: 12_900 }, [2, 0, 2]],
  // Pi asks for two summaries, because its cut falls inside the last turn.
])("summarizes with %s", async (_name, windows, calls) => {
  const { session, fauxes, served } = await start({ windows });
  const summarize: FauxResponseStep = (context, _options, _state, model) =>
    JSON.stringify(context.messages).length / 4 > model.contextWindow
      ? failure("prompt is too long")
      : answer("summary");
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    answer("b".repeat(4_000)),
    ...always(summarize),
  ]);
  fauxes.beta.setResponses(always(summarize));
  fauxes.gamma.setResponses(always(summarize));
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  await session.compact();
  expect(served()).toEqual(calls);
});

it("keeps the model in use when a smaller one is also on a brief cooldown", async () => {
  const { session, fauxes } = await start({
    chain: ["alpha/m", "beta/m"],
    compaction: true,
    retry: RETRY,
    windows: { alpha: 8_000, beta: 64_000 },
  });
  let summaries = 0;
  session.subscribe((event) => {
    if (event.type === "compaction_start") summaries++;
  });
  const overloaded = failure("overloaded_error");
  fauxes.alpha.setResponses(always(overloaded));
  fauxes.beta.setResponses([answer("a".repeat(48_000)), overloaded, answer("done")]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider: "beta", text: "done" });
  expect(summaries).toBe(0);
});

it("summarizes with a model that fits when every model is on a brief cooldown", async () => {
  fakeDate();
  const { session, fauxes, served } = await start({
    chain: ["alpha/m", "beta/m"],
    windows: { alpha: 8_000, beta: 64_000 },
  });
  const overloaded = failure("overloaded_error");
  fauxes.alpha.setResponses(always(overloaded));
  fauxes.beta.setResponses([
    answer("a".repeat(48_000)),
    answer("b".repeat(4_000)),
    overloaded,
    ...always(answer("summary")),
  ]);
  for (const prompt of ["One", "Two", "Three"]) await session.prompt(prompt);
  expect(served()).toEqual([2, 3, 0]);
  await session.compact();
  expect(served()[0]).toBe(2);
});

it("remembers the provider's count when it is larger than Pi's", async () => {
  const { session, fauxes, served } = await start({
    compaction: true,
    retry: RETRY,
    windows: { alpha: 64_000, beta: 18_000 },
    counted: 20_000,
  });
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    failure("overloaded_error"),
    answer("whole context"),
  ]);
  fauxes.beta.setResponses(always(answer("from beta")));
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({
    provider: "alpha",
    text: "whole context",
  });
  expect(served()).toEqual([3, 0, 0]);
});

it.each([
  ["on a brief cooldown", ["alpha/m", "beta/m"]],
  ["available", ["beta/m", "alpha/m"]],
])(
  "waits for the only model that can hold the session when a small one is %s",
  async (_name, chain) => {
    const { session, fauxes, statuses } = await start({
      chain,
      compaction: true,
      retry: RETRY,
      windows: { alpha: 8_000, beta: 64_000 },
    });
    let summaries = 0;
    session.subscribe((event) => {
      if (event.type === "compaction_start") summaries++;
    });
    const blocked = chain[0] === "alpha/m" ? [failure("overloaded_error")] : [];
    fauxes.alpha.setResponses([...blocked, ...always(failure("prompt is too long"))]);
    fauxes.beta.setResponses([
      answer("a".repeat(48_000)),
      http(429, { "retry-after": "1" }, "rate limit"),
      answer("done"),
    ]);
    for (const prompt of ["One", "Two"]) await session.prompt(prompt);
    expect(last(session)).toMatchObject({ provider: "beta", text: "done" });
    expect(statuses[0]).toContain("beta/m resets at");
    expect(summaries).toBe(0);
  },
);

it("summarizes with a model on a brief cooldown when the available one is too small", async () => {
  const { session, fauxes, served } = await start({
    chain: ["alpha/m", "beta/m"],
    windows: { alpha: 64_000, beta: 8_000 },
  });
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    answer("b".repeat(4_000)),
    failure("overloaded_error"),
    ...always(answer("summary")),
  ]);
  fauxes.beta.setResponses([answer("from beta"), ...always(failure("prompt is too long"))]);
  for (const prompt of ["One", "Two", "Three"]) await session.prompt(prompt);
  expect(served()).toEqual([3, 1, 0]);
  await session.compact();
  expect(served()[1]).toBe(1);
});

it("summarizes with an available model that fits by the provider's count", async () => {
  const { session, fauxes, served } = await start({
    chain: ["alpha/m", "beta/m"],
    windows: { alpha: 64_000, beta: 8_000 },
    counted: 3_000,
  });
  const overloaded = failure("overloaded_error");
  fauxes.alpha.setResponses([answer("a".repeat(48_000)), ...always(overloaded)]);
  fauxes.beta.setResponses([answer("from beta"), ...always(answer("summary"))]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(served()).toEqual([2, 1, 0]);
  const { summary } = await session.compact();
  expect(summary).toContain("summary");
  expect(served()[0]).toBe(2);
});

it("summarizes with a model that also holds a message sent after the failure", async () => {
  fakeDate();
  const { session, fauxes, served } = await start({
    chain: ["beta/m", "alpha/m"],
    windows: { alpha: 64_000, beta: 22_000 },
    counted: 20_000,
  });
  let steered: Promise<unknown> | undefined;
  session.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "assistant") return;
    if (event.message.provider === "alpha" && event.message.stopReason === "error")
      steered ??= session.steer("s".repeat(16_000));
  });
  fauxes.beta.setResponses([
    http(429, { "retry-after": "60" }, "insufficient_quota"),
    ...always(answer("from beta")),
  ]);
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    failure("overloaded_error"),
    ...always(answer("from alpha")),
  ]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  await steered;
  expect(served()).toEqual([2, 1, 0]);
  vi.setSystemTime(Date.now() + 2 * MINUTE);
  const { summary } = await session.compact();
  expect(summary).toContain("from alpha");
  expect(served()[1]).toBe(1);
});

it("remembers the provider's count after a cancelled retry", async () => {
  fakeDate();
  const { session, fauxes, served } = await start({
    compaction: true,
    retry: { ...RETRY, baseDelayMs: 50 },
    windows: { alpha: 64_000, beta: 18_000 },
    counted: 20_000,
  });
  let cancelled = false;
  session.subscribe((event) => {
    if (event.type !== "auto_retry_start" || cancelled) return;
    cancelled = true;
    queueMicrotask(() => session.abortRetry());
  });
  const overloaded = failure("overloaded_error");
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    overloaded,
    overloaded,
    answer("whole context"),
  ]);
  fauxes.beta.setResponses(always(answer("from beta")));
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(cancelled).toBe(true);
  vi.setSystemTime(Date.now() + 2 * MINUTE);
  await session.prompt("Three");
  expect(last(session)).toMatchObject({
    provider: "alpha",
    text: "whole context",
  });
  expect(served()).toEqual([4, 0, 0]);
});

it("forgets the size of the session once it is summarized", async () => {
  const { session, fauxes, served } = await start({
    chain: ["alpha/m", "beta/m"],
    compaction: true,
    retry: RETRY,
    windows: { alpha: 64_000, beta: 8_000 },
  });
  let compacting = false;
  let calls = 0;
  session.subscribe((event) => {
    if (event.type === "compaction_start") compacting = true;
    if (event.type !== "compaction_end") return;
    compacting = false;
    calls = served()[0] ?? 0;
  });
  const overloaded = failure("overloaded_error");
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    answer("b".repeat(400)),
    overloaded,
    failure("prompt is too long"),
    ...always(() => (compacting ? answer("summary") : overloaded)),
  ]);
  fauxes.beta.setResponses([answer("from beta")]);
  for (const prompt of ["One", "Two", "Three"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider: "beta", text: "from beta" });
  expect(calls).toBeGreaterThan(4);
  expect(served()).toEqual([calls, 1, 0]);
});

it("does not wait days for a large model while a small one is available", async () => {
  const { session, fauxes, served, statuses } = await start({
    chain: ["beta/m", "alpha/m"],
    compaction: true,
    settings: { waitForUsageReset: true },
    windows: { alpha: 8_000, beta: 64_000 },
  });
  fauxes.beta.setResponses([
    answer("a".repeat(48_000)),
    http(429, { "retry-after": "3600" }, "insufficient_quota"),
  ]);
  // The summary request is shorter than the session, so a small model may accept it.
  fauxes.alpha.setResponses(always(answer("from alpha")));
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({
    provider: "alpha",
    text: "from alpha",
  });
  expect(served()[1]).toBe(2);
  expect(statuses).toEqual([]);
});

it.each([
  ["fetch failed", false],
  ["fetch failed", true],
  ["overloaded_error", true],
])(
  "keeps the model that holds the session by the provider's count after %s, compaction %s",
  async (error, compaction) => {
    const { session, fauxes, served, statuses } = await start({
      chain: ["beta/m", "alpha/m"],
      compaction,
      retry: RETRY,
      windows: { alpha: 8_000, beta: 64_000 },
      counted: 3_000,
    });
    fauxes.beta.setResponses([
      http(429, { "retry-after": "3" }, "rate limit"),
      answer("from beta"),
    ]);
    fauxes.alpha.setResponses([
      answer("a".repeat(48_000)),
      failure(error),
      ...always(answer("from alpha")),
    ]);
    for (const prompt of ["One", "Two"]) await session.prompt(prompt);
    expect(last(session)).toMatchObject({
      provider: "alpha",
      text: "from alpha",
    });
    expect(served()[1]).toBe(1);
    expect(statuses).toEqual([]);
  },
);

it("counts a message added after the failure", async () => {
  const { session, fauxes, served, statuses } = await start({
    chain: ["beta/m", "alpha/m"],
    retry: RETRY,
    windows: { alpha: 8_000, beta: 64_000 },
    counted: 3_000,
  });
  fauxes.beta.setResponses([http(429, { "retry-after": "3" }, "rate limit"), answer("from beta")]);
  fauxes.alpha.setResponses([
    answer("short"),
    () => {
      void session.steer("a".repeat(48_000));
      return failure("fetch failed");
    },
    ...always(answer("from alpha")),
  ]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider: "beta", text: "from beta" });
  expect(served()).toEqual([2, 2, 0]);
  expect(statuses[0]).toContain("beta/m resets at");
});

const SPENT = http(429, { "retry-after": "1" }, "insufficient_quota");
const BETA_FIRST = ["beta/m", "alpha/m"];
const ALPHA_FIRST = ["alpha/m", "beta/m"];

it.each<[string, string[], FauxResponseStep, FauxResponseStep[], number[], string]>([
  ["an outage", BETA_FIRST, failure("fetch failed"), [], [2, 2, 0], "preferred model"],
  ["a spent quota", BETA_FIRST, SPENT, [], [2, 2, 0], "preferred model"],
  [
    "an outage",
    ALPHA_FIRST,
    failure("fetch failed"),
    [failure("overloaded_error")],
    [3, 2, 0],
    "no longer fits",
  ],
])("uses the model it waited for after %s of a smaller one in %j", async (...given) => {
  const [, chain, step, first, calls, why] = given;
  const { session, fauxes, served, effects, notices } = await start({
    chain,
    retry: RETRY,
    settings: { briefCooldownSeconds: 1 },
    windows: { alpha: 8_000, beta: 64_000 },
    counted: 3_000,
  });
  fauxes.beta.setResponses([http(429, { "retry-after": "3" }, "rate limit"), answer("from beta")]);
  fauxes.alpha.setResponses([
    ...first,
    fauxAssistantMessage(fauxToolCall("effect", {})),
    (...call) => {
      void session.steer("a".repeat(48_000));
      return typeof step === "function" ? step(...call) : step;
    },
    ...always(answer("from alpha")),
  ]);
  await session.prompt("Work");
  expect(last(session)).toMatchObject({
    provider: "beta",
    text: "from beta",
  });
  expect(served()).toEqual(calls);
  expect(effects()).toBe(1);
  expect(notices.at(-1)).toContain(why);
});

it.each([{ enabled: false }, { fallbackOn: "usage-limit" }])(
  "leaves the model alone after a failure that %j ignores",
  async (settings) => {
    const { session, fauxes, served } = await start({
      retry: RETRY,
      settings,
      windows: { alpha: 8_000, beta: 64_000 },
    });
    fauxes.alpha.setResponses([
      () => {
        void session.steer("a".repeat(48_000));
        return failure("fetch failed");
      },
      answer("from alpha"),
    ]);
    fauxes.beta.setResponses([answer("from beta")]);
    await session.prompt("Work");
    expect(last(session)).toMatchObject({
      provider: "alpha",
      text: "from alpha",
    });
    expect(served()).toEqual([2, 0, 0]);
  },
);

it("does not return to a model that failed before the last answer", async () => {
  const { session, fauxes, served } = await start({
    chain: ALPHA_FIRST,
    retry: RETRY,
    windows: { alpha: 64_000, beta: 20_500 },
    counted: 20_000,
  });
  fauxes.alpha.setResponses([failure("overloaded_error"), ...always(answer("from alpha"))]);
  fauxes.beta.setResponses([
    answer("short"),
    http(400, {}, "Provider returned error"),
    answer("from beta"),
  ]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider: "beta", text: "from beta" });
  expect(served()).toEqual([1, 3, 0]);
});

it("summarizes by the provider's count after a failure that the settings ignore", async () => {
  fakeDate();
  const { session, fauxes, served } = await start({
    chain: BETA_FIRST,
    retry: { ...RETRY, baseDelayMs: 50 },
    settings: { fallbackOn: "usage-limit" },
    windows: { alpha: 64_000, beta: 18_000 },
    counted: 20_000,
  });
  session.subscribe((event) => {
    if (event.type === "auto_retry_start") queueMicrotask(() => session.abortRetry());
  });
  fauxes.beta.setResponses([
    http(429, { "retry-after": "60" }, "insufficient_quota"),
    ...always(answer("from beta")),
  ]);
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    failure("overloaded_error"),
    ...always(answer("summary")),
  ]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(served()).toEqual([2, 1, 0]);
  vi.setSystemTime(Date.now() + 2 * MINUTE);
  await session.compact();
  expect(served()[1]).toBe(1);
});

it.each<[string, Record<string, unknown>, FauxResponseStep]>([
  ["the settings ignore", { fallbackOn: "usage-limit" }, failure("fetch failed")],
  ["only Pi retries", {}, http(400, {}, "Provider returned error")],
])("remembers the provider's count after a failure that %s", async (_name, settings, step) => {
  const { session, fauxes, served, statuses } = await start({
    chain: ["beta/m", "alpha/m"],
    retry: RETRY,
    settings: { ...settings, waitForUsageReset: true },
    windows: { alpha: 8_000, beta: 64_000 },
    counted: 3_000,
  });
  fauxes.beta.setResponses([
    http(429, { "retry-after": "3" }, "insufficient_quota"),
    answer("from beta"),
  ]);
  fauxes.alpha.setResponses([answer("a".repeat(48_000)), step, answer("from alpha")]);
  for (const prompt of ["One", "Two"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({
    provider: "alpha",
    text: "from alpha",
  });
  expect(served()).toEqual([3, 1, 0]);
  expect(statuses).toEqual([]);
});

it("forgets the size of the session once a model outside the chain has answered", async () => {
  const { session, fauxes, served, statuses, modelRuntime } = await start({
    chain: ["alpha/m", "beta/m"],
    windows: { alpha: 8_000, beta: 64_000, gamma: 64_000 },
    counted: 3_000,
  });
  const chain = modelRuntime.getModel("fallback", "main");
  if (!chain) throw new Error("fallback/main is not registered");
  fauxes.gamma.setResponses([answer("a".repeat(48_000)), answer("short")]);
  fauxes.alpha.setResponses([failure("overloaded_error"), answer("from alpha")]);
  fauxes.beta.setResponses([http(429, { "retry-after": "3" }, "rate limit"), answer("from beta")]);
  await session.setModel(fauxes.gamma.getModel());
  await session.prompt("One");
  await session.setModel(chain);
  const run = session.prompt("Two");
  await vi.waitFor(() => expect(statuses[0]).toContain("beta/m resets at"));
  await session.abort();
  await run;
  await session.setModel(fauxes.gamma.getModel());
  await session.prompt("Three");
  await session.setModel(chain);
  await session.prompt("Four");
  expect(last(session)).toMatchObject({
    provider: "alpha",
    text: "from alpha",
  });
  expect(served()).toEqual([2, 1, 2]);
});

it("notices during a long wait that another session cleared the cooldown", async () => {
  const { session, fauxes, statuses, agentDir } = await start({
    chain: ["alpha/m"],
    settings: { waitForUsageReset: true },
  });
  fauxes.alpha.setResponses([
    http(429, { "retry-after": "3600" }, "insufficient_quota"),
    answer("after the reset"),
  ]);
  const run = session.prompt("Work");
  await vi.waitFor(() => expect(statuses[0]).toContain("alpha/m resets at"));
  new SharedCooldowns(join(agentDir, "hl-fallback-cooldowns")).clear();
  await run;
  expect(last(session).text).toBe("after the reset");
}, 15_000);

it("summarizes the session for a next model with a smaller window", async () => {
  const { session, fauxes } = await start({
    compaction: true,
    windows: { alpha: 64_000, beta: 8_000 },
  });
  fauxes.alpha.setResponses([
    answer("a".repeat(48_000)),
    answer("b".repeat(400)),
    failure("overloaded_error"),
  ]);
  let size = 0;
  fauxes.gamma.setResponses(always(answer("summary")));
  fauxes.beta.setResponses([
    (context) => {
      size = JSON.stringify(context.messages).length;
      return answer("fits");
    },
    answer("fits"),
  ]);
  for (const prompt of ["One", "Two", "Three"]) await session.prompt(prompt);
  expect(last(session)).toMatchObject({ provider: "beta", text: "fits" });
  expect(size).toBeLessThan(48_000);
});
