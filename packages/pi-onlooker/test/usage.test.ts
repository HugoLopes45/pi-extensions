import { fileURLToPath } from "node:url";

import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { onTestFinished, expect, it, vi } from "vitest";

import type { OnlookerUsage } from "../src/onlooker-session.js";
import { onlookerSettings } from "../src/onlooker-settings.js";
import {
  activeFixture,
  createObserver,
  longSessionStream,
  type LongSessionOptions,
  type ObserverSettings,
  type PrivateRequest,
} from "./fixtures/observer-harness.js";

const extension = fileURLToPath(new URL("../extensions/index.ts", import.meta.url));
const ok = { result: (id: string) => `ok ${id}`, isError: () => false };

/** Usage told apart by its input tokens; each token costs $1. */
const used = (input: number): AssistantMessage["usage"] => ({
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input,
  cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input },
});

/** The session records that Pi's footer and `/session` add to the observed agent's own responses. */
const records = (session: AgentSession) =>
  session.sessionManager.getEntries().filter((entry) => entry.type === "usage");

/** An observed session with the real extension, whose private responses each cost $5 by default. */
async function observed(sessionManager?: SessionManager, onlooker: object = {}, cost = 5) {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    ...ok,
    usage: used(cost),
  });
  const session = await activeFixture(
    // The extension reads its own key from Pi's settings.
    Object.assign({ compaction: { enabled: false } }, { onlooker: { enabled: true, ...onlooker } }),
    [extension],
    sessionManager,
  );
  return { session, requests };
}

/** An observer with test limits, and what it reported to its owner. */
async function observe(
  config: Partial<ObserverSettings>,
  settings: Parameters<typeof activeFixture>[0] = {},
) {
  const session = await activeFixture(settings);
  const reported: OnlookerUsage[] = [];
  const observer = createObserver(
    session,
    {
      ...onlookerSettings.readSettings(session).settings,
      enabled: true,
      catchUpThreshold: 1,
      ...config,
    },
    "headless-root",
    { onUsage: (usage) => reported.push(usage) },
  );
  globalThis.onlookerObserverTest.settled = (aborted) => observer.settled(aborted);
  onTestFinished(() => observer.dispose());
  return { session, observer, reported };
}

/** Answer Review requests with one scripted response, optionally only once the request is aborted. */
function answerReviews(response: Partial<AssistantMessage>, { afterAbort = false } = {}) {
  const fixture = longSessionStream({}, [], ok);
  const started = Promise.withResolvers<void>();
  globalThis.onlookerObserverTest = {
    ...fixture,
    stream(model, context, streamOptions) {
      if (!context.tools?.some((tool) => tool.name === "onlooker_report"))
        return fixture.stream(model, context, streamOptions);
      const stream = createAssistantMessageEventStream();
      const error = {
        ...fauxAssistantMessage(""),
        model: model.id,
        provider: model.provider,
        api: model.api,
        ...response,
      };
      const reason = error.stopReason === "aborted" ? "aborted" : "error";
      const end = () => stream.push({ type: "error", reason, error });
      if (afterAbort)
        streamOptions?.signal?.addEventListener("abort", () => setTimeout(end, 10), { once: true });
      else queueMicrotask(end);
      started.resolve();
      return stream;
    },
  };
  return started.promise;
}

it("adds a Review and a consultation to Pi's session totals, one record per response", async () => {
  const { session, requests } = await observed(undefined, {
    model: "observer-fixture/priced",
  });
  await session.prompt("First");
  await vi.waitFor(() => expect(records(session)).toHaveLength(1));
  expect(requests).toHaveLength(1);
  expect(records(session)).toMatchObject([
    {
      kind: "onlooker",
      provider: "observer-fixture",
      model: "priced",
      usage: used(5),
    },
  ]);
  expect(session.getSessionStats()).toMatchObject({
    cost: 5,
    tokens: { input: 5 },
  });

  const ask = session.agent.state.tools.find((tool) => tool.name === "onlooker_ask");
  await ask?.execute("ask", { message: "Is this right?" });
  expect(requests).toHaveLength(2);
  expect(records(session)).toHaveLength(2);
  expect(session.getSessionStats().cost).toBe(10);
});

/** The observed model's request after a Review that cost `cost`, without times and folder names. */
async function requestAfterReview(cost: number) {
  const { session, requests } = await observed(undefined, {}, cost);
  await session.prompt("First");
  await vi.waitFor(() => {
    expect(requests).toHaveLength(1);
    expect(records(session)).toHaveLength(cost ? 1 : 0);
  });
  const fixture = globalThis.onlookerObserverTest;
  const sent: string[] = [];
  globalThis.onlookerObserverTest = {
    ...fixture,
    stream(model, context, options) {
      if (context.tools?.some((tool) => tool.name === "onlooker_ask"))
        sent.push(
          JSON.stringify(context, (key, value: unknown) =>
            key === "timestamp" ? undefined : value,
          ).replaceAll(/onlooker-observer-\w{6}/g, "folder"),
        );
      return fixture.stream(model, context, options);
    },
  };
  await session.prompt("Second");
  return sent;
}

it("sends the observed model the same request with and without recorded usage", async () => {
  const recorded = await requestAfterReview(5);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toContain("Second");
  expect(await requestAfterReview(0)).toEqual(recorded);
});

it("records nothing twice after a reload, a resume or a fork", async () => {
  const { session } = await observed();
  await session.prompt("First");
  await vi.waitFor(() => expect(records(session)).toHaveLength(1));
  await session.reload();
  expect(records(session)).toHaveLength(1);
  await session.prompt("Second");
  await vi.waitFor(() => expect(records(session)).toHaveLength(2));
  expect(session.getSessionStats().cost).toBe(10);

  const file = session.sessionManager.getSessionFile();
  if (!file) throw new Error("Missing session file");
  const cwd = session.sessionManager.getCwd();
  for (const copy of [SessionManager.open(file), SessionManager.forkFrom(file, cwd)]) {
    const { session: again } = await observed(copy);
    expect(records(again)).toHaveLength(2);
    expect(again.getSessionStats().cost).toBe(10);
    await again.prompt("Third");
    await vi.waitFor(() => expect(records(again)).toHaveLength(3));
    expect(again.getSessionStats().cost).toBe(15);
  }
});

it("records a Review that a reload interrupts", async () => {
  const { session } = await observed();
  const started = answerReviews({ stopReason: "aborted", usage: used(3) }, { afterAbort: true });
  const prompt = session.prompt("First");
  await started;
  expect(records(session)).toEqual([]);
  await session.reload();
  expect(records(session)).toMatchObject([{ kind: "onlooker", usage: used(3) }]);
  await prompt;
});

it("records a failed Review under the model that answered", async () => {
  void answerReviews({
    stopReason: "error",
    errorMessage: "invalid request",
    responseModel: "served",
    usage: used(7),
  });
  const { session, observer, reported } = await observe({});
  await session.prompt("First");
  expect(observer.status.state).toBe("paused");
  expect(reported).toEqual([{ provider: "observer-fixture", model: "served", usage: used(7) }]);
});

it("records no response that used nothing", async () => {
  void answerReviews({ stopReason: "error", errorMessage: "invalid request" });
  const { session, observer, reported } = await observe({});
  await session.prompt("First");
  expect(observer.status.state).toBe("paused");
  expect(reported).toEqual([]);
});

it("records a Review that passed its deadline", async () => {
  void answerReviews({ stopReason: "aborted", usage: used(3) }, { afterAbort: true });
  const { session, reported } = await observe({ reviewTimeoutMs: 50 });
  await session.prompt("First");
  await vi.waitFor(() => expect(reported).toHaveLength(1));
  expect(reported).toMatchObject([{ model: "model", usage: used(3) }]);
});

it.each(["reset", "dispose"] as const)("records a Review invalidated by %s", async (action) => {
  const started = answerReviews({ stopReason: "aborted", usage: used(3) }, { afterAbort: true });
  const { session, observer, reported } = await observe({});
  const prompt = session.prompt("First");
  await started;
  expect(reported).toEqual([]);
  await observer[action]();
  await vi.waitFor(() => expect(reported).toHaveLength(1));
  expect(reported).toMatchObject([{ usage: used(3) }]);
  await prompt;
});

it("survives a session that no longer accepts records", async () => {
  globalThis.onlookerObserverTest = longSessionStream({}, [], {
    ...ok,
    usage: used(5),
  });
  const session = await activeFixture();
  const onUsage = vi.fn<(usage: OnlookerUsage) => void>(() => {
    throw new Error("This extension ctx is stale");
  });
  const observer = createObserver(
    session,
    {
      ...onlookerSettings.readSettings(session).settings,
      enabled: true,
      catchUpThreshold: 1,
    },
    "headless-root",
    { onUsage },
  );
  globalThis.onlookerObserverTest.settled = (aborted) => observer.settled(aborted);
  onTestFinished(() => observer.dispose());
  await session.prompt("First");
  expect(onUsage).toHaveBeenCalledOnce();
  expect(observer.status).toMatchObject({ state: "armed", lastError: null });
});

const longRequests = ["Request 1.", "Request 2.", "Request 3."];
const batches = Object.fromEntries(longRequests.map((request) => [request, 1]));

it.each(["completed", "failed"])("records a %s compaction once", async (outcome) => {
  const summaries: NonNullable<LongSessionOptions["summaries"]> = [];
  const fixture = longSessionStream(batches, [], {
    isError: () => false,
    summaries,
    usage: used(5),
    reportContextTokens: true,
  });
  globalThis.onlookerObserverTest = {
    ...fixture,
    stream(model, context, options) {
      const response = fixture.stream(model, context, options);
      if (context.tools?.length || outcome === "completed") return response;
      const stream = createAssistantMessageEventStream();
      const error = {
        ...fauxAssistantMessage(""),
        model: model.id,
        provider: model.provider,
        api: model.api,
        stopReason: "error" as const,
        errorMessage: "invalid request",
        usage: used(9),
      };
      queueMicrotask(() => stream.push({ type: "error", reason: "error", error }));
      return stream;
    },
  };
  const { session, observer, reported } = await observe(
    { reviewEvery: "request", maxSessionTokens: 4_000 },
    { compaction: { enabled: false, keepRecentTokens: 1_000 } },
  );
  for (const request of longRequests) await session.prompt(request);
  await vi.waitFor(() => expect(observer.status.spend.compactions.count).toBeGreaterThan(0));
  expect(summaries.length).toBeGreaterThan(0);
  const { reviews } = observer.status.spend;
  expect(reported).toHaveLength(reviews.calls + summaries.length);
  expect(reported.filter(({ usage }) => usage.input === 9)).toHaveLength(
    outcome === "failed" ? summaries.length : 0,
  );
});

it("records what Pi spends to keep the Onlooker's cache warm", async () => {
  const fixture = longSessionStream({}, [], { ...ok, usage: used(1_000_000) });
  let warmed = 0;
  globalThis.onlookerObserverTest = {
    ...fixture,
    stream(model, context, options) {
      if (options?.maxTokens !== 1) return fixture.stream(model, context, options);
      warmed++;
      const stream = createAssistantMessageEventStream();
      const message = {
        ...fauxAssistantMessage(""),
        model: model.id,
        provider: model.provider,
        api: model.api,
        usage: used(2),
      };
      queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
      return stream;
    },
  };
  const { session, observer, reported } = await observe({
    model: "observer-fixture/warmed",
  });
  await session.prompt("First");
  const refreshes = () => reported.filter(({ usage }) => usage.input === 2);
  await vi.waitFor(() => expect(refreshes().length).toBeGreaterThan(0));
  await observer.dispose();
  // Pi journals only completed refreshes: closing can interrupt the last one.
  const recorded = refreshes().length;
  expect([warmed, warmed - 1]).toContain(recorded);
  expect(refreshes()[0]).toEqual({
    provider: "observer-fixture",
    model: "warmed",
    usage: used(2),
  });
  expect(reported).toHaveLength(recorded + 1);
});
