import {
  type AssistantMessage,
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxToolCall,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { type ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startSession } from "./session.ts";

// Read before any spy: a second `start` in one test must not wrap the spy of the first.
const send = ModelRegistry.prototype.streamSimple;

afterEach(() => {
  vi.restoreAllMocks();
});

type Answer = (
  options: SimpleStreamOptions | undefined,
) => AssistantMessage | Promise<AssistantMessage>;

const written: Answer = () => fauxAssistantMessage("## Goal\nWritten");
const tooLong: Answer = () => fauxAssistantMessage("n".repeat(60_000));
const empty: Answer = () => fauxAssistantMessage("");
const cutShort: Answer = () => fauxAssistantMessage("Part of", { stopReason: "length" });
const callsTool: Answer = () => fauxAssistantMessage(fauxToolCall("read", { path: "a.ts" }));
const untilEscape: Answer = (options) =>
  new Promise((done) =>
    options?.signal?.addEventListener("abort", () =>
      done(fauxAssistantMessage("", { stopReason: "aborted" })),
    ),
  );

/** An agent that reads `a.ts`, and what each request of the extension cost at the provider. */
async function start(input: {
  note: Answer;
  summary?: Answer;
  contextKit?: Record<string, unknown>;
  turns?: number;
  /** Changes a response before the extension reads it. */
  change?: (response: AssistantMessage) => void;
  /** Loaded after pi-context-kit. */
  after?: ExtensionFactory;
}) {
  const { note, summary = written, turns = 3 } = input;
  const requests: Promise<AssistantMessage>[] = [];
  vi.spyOn(ModelRegistry.prototype, "streamSimple").mockImplementation(function (
    this: ModelRegistry,
    ...args
  ) {
    const stream = send.apply(this, args);
    requests.push(
      stream.result().then((response) => {
        input.change?.(response);
        return response;
      }),
    );
    return stream;
  });
  let turn = 0;
  const reply: FauxResponseStep = (context, options) => {
    const last = JSON.stringify(context.messages.at(-1));
    if (last.includes("handoff note")) return note(options);
    if (last.includes("<conversation>")) return summary(options);
    return ++turn % turns === 0
      ? fauxAssistantMessage("done")
      : fauxAssistantMessage(fauxToolCall("read", { path: "a.ts" }));
  };
  const { session } = await startSession({
    responses: Array.from({ length: 60 }, () => reply),
    after: input.after,
    contextKit: {
      threshold: 13_000,
      background: false,
      supersedeReads: false,
      pruneEnabled: false,
      methodOrder: ["handoff"],
      ...input.contextKit,
    },
  });
  await session.bindExtensions({});
  /** Tokens of the extension's requests: at the provider, on compactions, and recorded apart. */
  const spent = async () => {
    const entries = session.sessionManager.getEntries();
    const answers = await Promise.all(requests);
    const total = (tokens: number[]) => tokens.reduce((sum, count) => sum + count, 0);
    return {
      requests: requests.length,
      provider: total(answers.map(({ usage }) => usage.totalTokens)),
      compactions: total(
        entries.map((entry) => (entry.type === "compaction" ? (entry.usage?.totalTokens ?? 0) : 0)),
      ),
      apart: total(entries.map((entry) => (entry.type === "usage" ? entry.usage.totalTokens : 0))),
    };
  };
  return { session, requests, spent };
}

const prompt = `Read a.ts. ${"history ".repeat(5_000)}`;

/** A session with one written background note, which is not used yet. */
async function startReady(input: Partial<Parameters<typeof start>[0]> = {}) {
  const started = await start({
    note: written,
    // Between 14,000 tokens, where a background note starts, and the threshold.
    contextKit: { threshold: 16_000, background: true },
    turns: 5,
    ...input,
  });
  await started.session.prompt(prompt);
  expect(started.requests).toHaveLength(1);
  await Promise.all(started.requests);
  return started;
}

/** Drops the first compaction that pi-context-kit returns to Pi. */
function dropFirst(result: "cancel" | "replace"): ExtensionFactory {
  let dropped = false;
  return (pi) => {
    pi.on("session_before_compact", ({ preparation }) => {
      if (dropped) return undefined;
      dropped = true;
      if (result === "cancel") return { cancel: true };
      const { firstKeptEntryId, tokensBefore } = preparation;
      return { compaction: { summary: "Another summary", firstKeptEntryId, tokensBefore } };
    });
  };
}

describe("the cost of a request that no compaction uses", () => {
  it.each([
    ["a note that is too long", tooLong, {}],
    ["an empty note", empty, {}],
    ["a note cut short", cutShort, {}],
    ["a note that calls a tool", callsTool, {}],
    ["a summary that is too long", tooLong, { methodOrder: ["soft"] }],
    ["an empty summary", empty, { methodOrder: ["soft"] }],
    ["a summary cut short", cutShort, { methodOrder: ["soft"] }],
    ["a summary that calls a tool", callsTool, { methodOrder: ["soft"] }],
  ])("is counted for %s", async (_name, answer, contextKit) => {
    const { session, spent } = await start({
      note: answer,
      summary: answer,
      contextKit,
    });
    await session.prompt(prompt);
    const { requests, provider, compactions, apart } = await spent();
    expect(requests).toBeGreaterThan(0);
    expect(provider).toBeGreaterThan(0);
    expect({ compactions, apart }).toEqual({ compactions: 0, apart: provider });
    const entry = session.sessionManager.getEntries().find(({ type }) => type === "usage");
    expect(entry).toMatchObject({
      kind: "context-kit",
      provider: "faux",
      model: "faux-1",
    });
  });

  it("is counted for a note that Escape stops", async () => {
    const { session, requests, spent } = await start({ note: untilEscape });
    const run = session.prompt(prompt);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await session.abort();
    await run;
    const { provider, compactions, apart } = await spent();
    expect({ compactions, apart }).toEqual({ compactions: 0, apart: provider });
  });

  it("is counted once, on the compaction, for a note that is used", async () => {
    const { session, spent } = await start({ note: written });
    await session.prompt(prompt);
    const { requests, provider, compactions, apart } = await spent();
    expect(requests).toBe(1);
    expect({ compactions, apart }).toEqual({ compactions: provider, apart: 0 });
  });

  it("is counted once, on the compaction, for a background note that is used", async () => {
    const { session, spent } = await start({
      note: written,
      contextKit: { threshold: 16_000, background: true },
      turns: 20,
    });
    await session.prompt(prompt);
    const { requests, provider, compactions, apart } = await spent();
    expect(requests).toBeGreaterThan(0);
    expect(compactions).toBeGreaterThan(0);
    expect(compactions + apart).toBe(provider);
  });

  it("is counted for a finished background note that a focused /compact replaces", async () => {
    const { session, requests, spent } = await startReady();
    expect(await spent()).toMatchObject({ compactions: 0, apart: 0 });
    await session.compact("keep the migration details");
    const { provider, compactions, apart } = await spent();
    expect(requests).toHaveLength(2);
    expect(apart).toBeGreaterThan(0);
    expect(compactions).toBeGreaterThan(0);
    expect(compactions + apart).toBe(provider);
  });

  it("is counted once when Pi does not save the compaction and uses the note later", async () => {
    const { session, requests, spent } = await startReady({ after: dropFirst("cancel") });
    await expect(session.compact()).rejects.toThrow("Compaction cancelled");
    expect(await spent()).toMatchObject({ compactions: 0, apart: 0 });
    await session.compact();
    const { provider, compactions, apart } = await spent();
    expect(requests).toHaveLength(1);
    expect({ compactions, apart }).toEqual({ compactions: provider, apart: 0 });
  });

  it("is counted once when Pi does not save the compaction and the note is replaced", async () => {
    const { session, requests, spent } = await startReady({ after: dropFirst("cancel") });
    await expect(session.compact()).rejects.toThrow("Compaction cancelled");
    await session.compact("keep the migration details");
    const { provider, compactions, apart } = await spent();
    expect(requests).toHaveLength(2);
    expect(apart).toBeGreaterThan(0);
    expect(compactions).toBeGreaterThan(0);
    expect(compactions + apart).toBe(provider);
  });

  it("is counted for a new note whose compaction Pi does not save", async () => {
    const { session, requests, spent } = await start({
      note: written,
      contextKit: { threshold: 150_000 },
      after: dropFirst("cancel"),
    });
    await session.prompt(prompt);
    expect(requests).toHaveLength(0);
    await expect(session.compact()).rejects.toThrow("Compaction cancelled");
    const { provider, compactions, apart } = await spent();
    expect(requests).toHaveLength(1);
    expect({ compactions, apart }).toEqual({ compactions: 0, apart: provider });
  });

  it("is counted when another extension replaces the compaction", async () => {
    const { session, spent } = await startReady({ after: dropFirst("replace") });
    await session.compact();
    const { provider, compactions, apart } = await spent();
    expect({ compactions, apart }).toEqual({ compactions: 0, apart: provider });
  });

  it("is counted when the user moves to another branch", async () => {
    const { session, spent } = await startReady();
    const first = session.sessionManager.getEntries().find(({ type }) => type === "message");
    await session.navigateTree(first?.id ?? "");
    const { provider, compactions, apart } = await spent();
    expect({ compactions, apart }).toEqual({ compactions: 0, apart: provider });
  });

  it.each(["quit", "reload", "new", "resume", "fork"] as const)(
    "is counted in the session that asked for the note, before a %s ends it",
    async (reason) => {
      const other = await start({ note: written });
      const { session, spent } = await startReady();
      await session.extensionRunner.emit({ type: "session_shutdown", reason });
      const { provider, compactions, apart } = await spent();
      expect({ compactions, apart }).toEqual({ compactions: 0, apart: provider });
      const entries = other.session.sessionManager.getEntries();
      expect(entries.filter(({ type }) => type === "usage")).toEqual([]);
    },
  );

  it("is counted when the provider sends the counts without their total", async () => {
    const { session } = await start({
      note: empty,
      change: ({ usage }) => {
        usage.totalTokens = 0;
        usage.cost.total = 0;
      },
    });
    await session.prompt(prompt);
    const usage = session.sessionManager.getEntries().filter(({ type }) => type === "usage");
    expect(usage.length).toBeGreaterThan(0);
  });

  it("adds nothing, and fails nothing, when the provider sends no usage", async () => {
    const { session } = await startReady({
      change: (response) => void Reflect.deleteProperty(response, "usage"),
    });
    const errors: unknown[] = [];
    session.extensionRunner.onError((error) => errors.push(error));
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    expect(errors).toEqual([]);
    expect(session.sessionManager.getEntries().some(({ type }) => type === "usage")).toBe(false);
  });
});
