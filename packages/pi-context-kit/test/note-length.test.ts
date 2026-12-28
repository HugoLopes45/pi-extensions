import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { summaryRoom } from "../src/config.ts";
import { windowRoom } from "../src/context.ts";
import { startSession } from "./session.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const PAUSED = "working: Compacting the context (Escape to stop)";
const RESTORED = "working: default";
const NOTE_FAILED =
  "notice: pi-context-kit: handoff note failed (Handoff request length). The next methods of the strategy are tried.";
const history = "history ".repeat(5_000);
/** About 8,800 tokens, so a request that keeps this read has almost no room under 13,000 tokens. */
const bigRead = "x".repeat(35_200);

type Kind = "agent" | "note" | "summary";
type Answer = (
  options: SimpleStreamOptions | undefined,
) => AssistantMessage | Promise<AssistantMessage>;

function requestKind(last: string): Kind {
  if (last.includes("handoff note")) return "note";
  return /<conversation>|"# Conversation/.test(last) ? "summary" : "agent";
}

const written: Answer = () => fauxAssistantMessage("## Goal\nWritten");
const cutShort: Answer = () => fauxAssistantMessage("", { stopReason: "length" });
const untilEscape: Answer = (options) =>
  new Promise((done) =>
    options?.signal?.addEventListener("abort", () =>
      done(fauxAssistantMessage("", { stopReason: "aborted" })),
    ),
  );

/** An agent that reads the `first` files, then `a.ts` until `turns`. Logs its requests and what the user sees. */
async function start(input: {
  note?: Answer;
  summary?: Answer;
  contextKit?: Record<string, unknown>;
  contextWindow?: number;
  reserveTokens?: number;
  faux?: { provider: string };
  first?: string[];
  turns?: number;
  agent?: () => AssistantMessage;
}) {
  const { note = written, summary = written, first = [], turns = 8 } = input;
  const log: string[] = [];
  const levels: string[] = [];
  let turn = 0;
  const readFiles = () => {
    turn++;
    if (turn % turns === 0) return fauxAssistantMessage("done");
    return fauxAssistantMessage(fauxToolCall("read", { path: first[turn - 1] ?? "a.ts" }));
  };
  const agent = input.agent ?? readFiles;
  const reply: FauxResponseStep = (context, options) => {
    const kind = requestKind(JSON.stringify(context.messages.at(-1)));
    log.push(kind);
    if (kind === "agent") return agent();
    levels.push(`${kind} ${options?.reasoning}`);
    return (kind === "note" ? note : summary)(options);
  };
  const { session, cwd } = await startSession({
    responses: Array.from({ length: 60 }, () => reply),
    contextWindow: input.contextWindow,
    reserveTokens: input.reserveTokens,
    faux: input.faux,
    contextKit: {
      threshold: 13_000,
      background: false,
      supersedeReads: false,
      pruneEnabled: false,
      ...input.contextKit,
    },
  });
  writeFileSync(join(cwd, "big.ts"), bigRead);
  writeFileSync(join(cwd, "log.ts"), `<log>${"l".repeat(20_000)}</log>`);
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify: (message) => void log.push(`notice: ${message}`),
      setWorkingMessage: (text) => void log.push(`working: ${text ?? "default"}`),
    },
  });
  const compactions = () =>
    session.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length;
  return { session, log, levels, compactions };
}

const count = (log: string[], line: string) => log.filter((entry) => entry === line).length;

describe("a request that pauses the agent", () => {
  it("shows the pause of a note cut short and of the summary that Escape stops", async () => {
    const { session, log, compactions } = await start({
      note: cutShort,
      summary: untilEscape,
    });
    const run = session.prompt(`Read a.ts. ${history}`);
    await vi.waitFor(() => expect(log.at(-1)).toBe("summary"));
    await session.abort();
    await run;
    const pausedSummary = [PAUSED, "summary", RESTORED];
    const firstRun = ["agent", "agent", PAUSED, "note", RESTORED, NOTE_FAILED, ...pausedSummary];
    expect(log).toEqual(firstRun);
    // Escape is not a failure: the next turn tries the summary again, and only the failed note rests.
    const next = session.prompt("Go on");
    await vi.waitFor(() => expect(count(log, "summary")).toBe(2));
    await session.abort();
    await next;
    expect(log).toEqual([...firstRun, "agent", ...pausedSummary]);
    expect(compactions()).toBe(0);
  });

  it("restores the working message after a written note", async () => {
    const { session, log, compactions } = await start({});
    await session.prompt(`Read a.ts. ${history}`);
    expect(log.slice(0, 6)).toEqual(["agent", "agent", PAUSED, "note", RESTORED, "agent"]);
    expect(compactions()).toBe(1);
  });

  it("shows the wait for a late background note", async () => {
    const { session, log } = await start({
      note: untilEscape,
      contextKit: { threshold: 16_000, background: true },
      turns: 20,
    });
    const run = session.prompt(`Read a.ts. ${history}`);
    await vi.waitFor(() => expect(log.at(-1)).toBe(PAUSED));
    expect(count(log, "note")).toBe(1);
    await session.abort();
    await run;
    expect(log.at(-1)).toBe(RESTORED);
  });
});

describe("the thinking level of a request", () => {
  it.each([
    ["medium for both when the model takes the effort last", true, "note medium"],
    ["the session's for the note otherwise", false, "note high"],
  ])("is %s", async (_name, effortLast, note) => {
    const { session, levels } = await start({ note: cutShort });
    Object.assign(session.model ?? {}, {
      compat: { supportsMidConvoEffort: effortLast },
    });
    await session.prompt(`Read a.ts. ${history}`);
    expect(levels.slice(0, 2)).toEqual([note, "summary medium"]);
  });

  it("stays as it is below medium", async () => {
    const { session, levels } = await start({ note: cutShort });
    Object.assign(session.model ?? {}, {
      compat: { supportsMidConvoEffort: true },
    });
    session.setThinkingLevel("low");
    await session.prompt(`Read a.ts. ${history}`);
    expect(levels.slice(0, 2)).toEqual(["note low", "summary low"]);
  });

  it.each([
    ["the session's for the note with the ChatGPT sign-in", true, "note high"],
    ["medium for the note with an API key", false, "note medium"],
  ])("is %s", async (_name, signedIn, note) => {
    const { session, levels } = await start({
      note: cutShort,
      faux: { provider: "openai" },
    });
    vi.spyOn(ModelRegistry.prototype, "isUsingOAuth").mockReturnValue(signedIn);
    Object.assign(session.model ?? {}, {
      compat: { supportsMidConvoEffort: true },
    });
    await session.prompt(`Read a.ts. ${history}`);
    expect(levels.slice(0, 2)).toEqual([note, "summary medium"]);
  });

  it("is one that the model has when it has no medium", async () => {
    const { session, levels } = await start({ note: cutShort });
    Object.assign(session.model ?? {}, {
      compat: { supportsMidConvoEffort: true },
      thinkingLevelMap: { medium: null, max: "max" },
    });
    session.setThinkingLevel("max");
    await session.prompt(`Read a.ts. ${history}`);
    expect(levels.slice(0, 2)).toEqual(["note high", "summary high"]);
  });
});

describe("a model window that is nearly full", () => {
  it("skips the note and the summary at the threshold", async () => {
    const { session, log, compactions } = await start({
      contextWindow: 16_000,
      turns: 2,
    });
    await session.prompt(`Read a.ts. ${"history ".repeat(5_600)}`);
    expect(log).toEqual(["agent", "agent"]);
    expect(session.getContextUsage()?.tokens).toBeGreaterThan(13_000);
    expect(compactions()).toBe(0);
  });

  it("still writes a summary whose own input is small", async () => {
    const { session, log, compactions } = await start({
      contextWindow: 16_000,
      first: ["b.ts", "b.ts", "a.ts"],
      turns: 4,
    });
    await session.prompt(`Read b.ts twice. ${"history ".repeat(500)}`);
    expect(count(log, "note")).toBe(0);
    expect(count(log, "summary")).toBe(1);
    expect(compactions()).toBe(1);
  });

  it("starts no background note", async () => {
    const { session, log } = await start({
      contextWindow: 16_000,
      contextKit: { background: true },
      turns: 2,
    });
    await session.prompt(`Read a.ts. ${"history ".repeat(4_800)}`);
    expect(log).toEqual(["agent", "agent"]);
    expect(session.getContextUsage()?.tokens).toBeGreaterThan(11_375);
    expect(session.getContextUsage()?.tokens).toBeLessThan(13_000);
  });

  it("leaves /compact to Pi's summary", async () => {
    const { session, log, compactions } = await start({
      contextWindow: 14_500,
      turns: 2,
    });
    await session.prompt(`Read a.ts. ${"history ".repeat(4_800)}`);
    await session.compact();
    expect(log).toEqual(["agent", "agent", "summary"]);
    expect(compactions()).toBe(1);
  });

  it("skips a request in a large window when pi-ai's room is too small", () => {
    const model = fauxProvider({
      models: [{ id: "m", contextWindow: 200_000 }],
    }).getModel();
    const rooms = [150_000, 187_712, 187_713].map((input) => {
      const answer = fauxAssistantMessage("done", { timestamp: 1 });
      const messages = [{ ...answer, usage: { ...answer.usage, input, totalTokens: input } }];
      return {
        ours: windowRoom(model.contextWindow, messages),
        piAi: clampMaxTokensToContext(model, normalizeContext({ messages }), 1_000_000),
      };
    });
    // pi-ai keeps a larger margin while that leaves 32,768 tokens, far above the minimum of 8,192.
    expect(rooms).toEqual([
      { ours: 45_904, piAi: 32_768 },
      { ours: 8_192, piAi: 8_192 },
      { ours: 8_191, piAi: 8_191 },
    ]);
    const skipped = (room: number) => summaryRoom(300_000, 0.8, 0, room) === undefined;
    expect(rooms.map(({ ours }) => skipped(ours))).toEqual([false, false, true]);
    expect(rooms.map(({ piAi }) => skipped(piAi))).toEqual([false, false, true]);
  });

  it("has the room that pi-ai gives", () => {
    const model = fauxProvider({
      models: [{ id: "m", contextWindow: 20_000 }],
    }).getModel();
    const user = (timestamp: number) => ({
      role: "user" as const,
      content: "x".repeat(7_000),
      timestamp,
    });
    const assistant = (timestamp: number, stopReason: "stop" | "error") => {
      const message = fauxAssistantMessage("y".repeat(700), {
        stopReason,
        timestamp,
      });
      return {
        ...message,
        usage: { ...message.usage, input: 9_000, totalTokens: 9_000 },
      };
    };
    const cases = [
      [user(1)],
      [user(1), assistant(2, "stop"), user(3)],
      [user(1), assistant(2, "error"), user(3)],
      // A compaction summary is newer than the answers after it.
      [user(5), assistant(2, "stop"), user(6)],
    ];
    const ours = cases.map((messages) => windowRoom(model.contextWindow, messages));
    expect(ours).toEqual([13_904, 4_904, 11_704, 11_704]);
    expect(ours).toEqual(
      cases.map((messages) =>
        clampMaxTokensToContext(model, normalizeContext({ messages }), 1_000_000),
      ),
    );
    expect(windowRoom(0, [user(1)])).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("a kept part that leaves too little room", () => {
  it.each([
    ["a new note", "note", {}],
    ["Pi's summary", "summary", { methodOrder: ["soft"] }],
  ] as const)("does not pause for %s until the kept part shrinks", async (_name, kind, order) => {
    const { session, log, compactions } = await start({
      first: ["big.ts"],
      contextKit: order,
    });
    await session.prompt(`Read big.ts. ${"history ".repeat(9_000)}`);
    const asked = log.indexOf(kind);
    // The turn that reads the big file passes the threshold, and the agent goes on without a pause.
    expect(count(log.slice(0, asked), "agent")).toBeGreaterThan(1);
    expect(log.slice(0, asked).filter((line) => line !== "agent")).toEqual([PAUSED]);
    expect(count(log, kind)).toBe(1);
    expect(compactions()).toBe(1);
  });

  it("starts no background note", async () => {
    const { session, log } = await start({
      agent: () => fauxAssistantMessage(bigRead),
      contextKit: { background: true },
    });
    await session.prompt(`Answer. ${"history ".repeat(1_200)}`);
    expect(log).toEqual(["agent"]);
    // Between 11,375 tokens, where a background note starts, and the threshold.
    expect(session.getContextUsage()?.tokens).toBeGreaterThan(11_375);
    expect(session.getContextUsage()?.tokens).toBeLessThan(13_000);
  });

  it("still shakes", async () => {
    const { session, log, compactions } = await start({
      first: ["log.ts", "big.ts"],
      contextKit: {
        shakeProtectTokens: 0,
        shakeMinSavings: 1,
        shakeBlockMinTokens: 10,
      },
      turns: 3,
    });
    await session.prompt("Read log.ts and big.ts");
    expect(log.filter((line) => !line.startsWith("notice: "))).toEqual(["agent", "agent", "agent"]);
    const edits = session.sessionManager.getBranch().filter(({ type }) => type === "context_edit");
    expect(edits.length).toBeGreaterThan(0);
    expect(compactions()).toBe(0);
  });

  it("leaves the compaction at Pi's own limit to Pi's summary", async () => {
    const { session, log, compactions } = await start({
      first: ["big.ts"],
      contextWindow: 29_384,
      reserveTokens: 16_384,
      contextKit: { threshold: "pi" },
      turns: 2,
    });
    await session.prompt(`Read big.ts. ${"history ".repeat(4_000)}`);
    expect(count(log, "note")).toBe(0);
    expect(count(log, "summary")).toBeGreaterThan(0);
    expect(compactions()).toBe(1);
  });

  it.each([
    // 80% of the threshold may stay in use: 240,000, 120,000 and 10,400 tokens.
    [300_000, 231_808, 8_192],
    [300_000, 231_809, undefined],
    [150_000, 115_313, 4_687],
    [150_000, 115_314, undefined],
    [13_000, 9_994, 406],
    [13_000, 9_995, undefined],
    [13_000, Number.POSITIVE_INFINITY, undefined],
  ])("at %d tokens with %d kept has room for %s", (threshold, kept, room) => {
    expect(summaryRoom(threshold, 0.8, kept)).toBe(room);
  });
});
