import { fauxAssistantMessage, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

import { failure, last, NAMES, start } from "./session.ts";

/** Long enough to fail these tests if Pi waits before a model change. */
const SLOW = { enabled: true, maxRetries: 3, baseDelayMs: 60_000 };
const FAST = { ...SLOW, baseDelayMs: 1 };
const answer = (text: string) => fauxAssistantMessage(text);
const overloaded = failure("overloaded_error");

const errors = (session: AgentSession) =>
  session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? (entry.message.errorMessage ?? [])
        : [],
    );

const texts = (session: AgentSession) =>
  session.messages.flatMap((message) =>
    message.role === "user" || message.role === "assistant"
      ? [
          typeof message.content === "string"
            ? message.content
            : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        ]
      : [],
  );

it.each([
  ["with a user interface", {}],
  ["without one", { mode: "print", ui: false }],
] as const)("changes model without Pi's retry delay %s", async (_name, options) => {
  const { session, fauxes, served } = await start({
    retry: SLOW,
    ...options,
  });
  fauxes.alpha.setResponses([overloaded]);
  fauxes.beta.setResponses([answer("from beta")]);
  await session.prompt("Work");
  expect(last(session)).toMatchObject({
    provider: "beta",
    stop: "stop",
    text: "from beta",
  });
  expect(served()).toEqual([1, 1, 0]);
  expect(errors(session)).toEqual([
    "overloaded_error\nFallback: alpha/m is out of budget for retries, the run continues",
  ]);
});

it("waits only before the second attempt on the same model", async () => {
  const { session, fauxes, served } = await start({ retry: FAST });
  let retries = 0;
  session.subscribe((event) => {
    if (event.type === "auto_retry_start") retries++;
  });
  const outage = failure("502 Bad Gateway");
  fauxes.alpha.setResponses([outage, outage]);
  fauxes.beta.setResponses([answer("from beta")]);
  await session.prompt("Work");
  expect(served()).toEqual([2, 1, 0]);
  expect(retries).toBe(1);
  expect(last(session).text).toBe("from beta");
});

it("changes model at once between a tool and its follow-up, without running it again", async () => {
  const { session, fauxes, served, effects } = await start({ retry: SLOW });
  fauxes.alpha.setResponses([fauxAssistantMessage(fauxToolCall("effect", {})), overloaded]);
  fauxes.beta.setResponses([answer("from beta")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("from beta");
  expect(served()).toEqual([2, 1, 0]);
  expect(effects()).toBe(1);
});

it.each([
  ["steer", ["Work", "More", "one", "two"]],
  ["followUp", ["Work", "one", "More", "two"]],
] as const)("delivers a %s message queued while the model fails", async (deliverAs, expected) => {
  const { session, fauxes } = await start({ retry: FAST });
  fauxes.alpha.setResponses([
    async () => {
      await session.sendUserMessage("More", { deliverAs });
      return overloaded;
    },
  ]);
  fauxes.beta.setResponses([answer("one"), answer("two")]);
  await session.prompt("Work");
  const seen = texts(session).filter(Boolean);
  expect(seen).toEqual(deliverAs === "steer" ? expected.slice(0, 3) : expected);
});

it.each([
  ["steer", "retry off", { enabled: false }, failure("insufficient_quota")],
  ["steer", "retry on", SLOW, overloaded],
  ["followUp", "retry off", { enabled: false }, failure("insufficient_quota")],
  ["followUp", "retry on", SLOW, failure("insufficient_quota")],
  ["followUp", "retry on", SLOW, overloaded],
] as const)(
  "finishes the work after a tool before a queued %s with %s",
  async (deliverAs, _name, retry, step) => {
    const { session, fauxes, effects } = await start({ retry });
    const seen: string[][] = [];
    const reply = (text: string) => (context: Context) => {
      const from = context.messages.findLastIndex(({ role }) => role === "assistant");
      seen.push(context.messages.slice(from + 1).map(({ role }) => role));
      return answer(text);
    };
    fauxes.alpha.setResponses([
      fauxAssistantMessage(fauxToolCall("effect", {})),
      async () => {
        await session.sendUserMessage("More", { deliverAs });
        return step;
      },
    ]);
    fauxes.beta.setResponses([reply("one"), reply("two")]);
    await session.prompt("Work");
    // Pi itself adds a steer to the next request.
    expect(seen).toEqual(
      deliverAs === "steer" ? [["toolResult", "user"]] : [["toolResult"], ["user"]],
    );
    expect(effects()).toBe(1);
  },
);

it("stops when the user cancels as the model fails", async () => {
  const { session, fauxes, served } = await start({ retry: SLOW });
  session.subscribe((event) => {
    if (event.type === "agent_end") void session.abort();
  });
  fauxes.alpha.setResponses([overloaded]);
  fauxes.beta.setResponses([answer("from beta")]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 0, 0]);
});

it("keeps the answer of a model selected by hand during the retry delay", async () => {
  const { session, fauxes, effects, modelRuntime } = await start({
    chain: ["alpha/m", "beta/m"],
    retry: { ...SLOW, baseDelayMs: 50 },
  });
  const chain = modelRuntime.getModel("fallback", "main");
  if (!chain) throw new Error("fallback/main is not registered");
  const selected: Promise<void>[] = [];
  session.subscribe((event) => {
    if (event.type === "auto_retry_start") selected.push(session.setModel(fauxes.gamma.getModel()));
    if (event.type === "tool_execution_start") selected.push(session.setModel(chain));
  });
  let roles: string[] = [];
  fauxes.alpha.setResponses([failure("502 Bad Gateway")]);
  fauxes.beta.setResponses([
    ({ messages }) => {
      roles = messages.map(({ role }) => role);
      return answer("done");
    },
  ]);
  fauxes.gamma.setResponses([fauxAssistantMessage(fauxToolCall("effect", {}))]);
  await session.prompt("Work");
  await Promise.all(selected);
  expect(selected).toHaveLength(2);
  expect(effects()).toBe(1);
  expect(last(session)).toMatchObject({ provider: "beta", text: "done" });
  expect(roles).toEqual(["system", "user", "assistant", "toolResult"]);
});

it("leaves a context overflow to Pi", async () => {
  const { session, fauxes, served } = await start({ retry: FAST });
  const text = "prompt is too long: 213462 tokens > 200000 maximum";
  fauxes.alpha.setResponses([failure(text)]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 0, 0]);
  expect(errors(session)).toEqual([text]);
});

it("leaves the error to Pi when no other model is free", async () => {
  const { session, fauxes } = await start({ chain: ["alpha/m"], retry: FAST });
  fauxes.alpha.setResponses([overloaded, answer("back")]);
  await session.prompt("Work");
  expect(last(session).text).toBe("back");
  expect(errors(session)).toEqual(["overloaded_error"]);
});

it("calls each model as often as Pi would when all stay down", async () => {
  const { session, fauxes, served } = await start({ retry: FAST });
  for (const name of NAMES)
    fauxes[name].setResponses(Array.from({ length: 50 }, () => failure("502 Bad Gateway")));
  await session.prompt("Work");
  expect(last(session).error).toContain("no model left");
  expect(served()).toEqual([4, 4, 4]);
});
