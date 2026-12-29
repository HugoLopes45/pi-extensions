import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { startSession } from "./session.ts";

/** One note or summary request, with the agent's turn that preceded it. */
interface Request {
  kind: "note" | "summary";
  turn: number;
  model: string;
  tokens: number;
  timeoutMs: number | undefined;
  signal: AbortSignal | undefined;
}

type Answer = AssistantMessage | Promise<AssistantMessage>;

const failure = () =>
  fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage: "529 overloaded",
  });
const note = (text = "Handoff note") => fauxAssistantMessage(`## Goal\n${text}`);
const summary = () => fauxAssistantMessage("## Goal\nPi summary");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const later = async (ms: number, answer: () => AssistantMessage) => {
  await sleep(ms);
  return answer();
};

/** Ends with an aborted response when `signal` aborts, like a real provider. */
const untilAbort = (signal: AbortSignal | undefined, answer: Promise<AssistantMessage>) =>
  Promise.race([
    answer,
    new Promise<AssistantMessage>((resolve) => {
      const end = () => resolve(fauxAssistantMessage("", { stopReason: "aborted" }));
      if (signal?.aborted) end();
      signal?.addEventListener("abort", end, { once: true });
    }),
  ]);

const requestKind = (messages: readonly unknown[]) => {
  const last = JSON.stringify(messages.at(-1));
  if (last.includes("handoff note")) return "note";
  // Pi summarizes a long unfinished turn with a prompt of its own.
  return /<conversation>|"# Conversation/.test(last) ? "summary" : "agent";
};

const compactions = (session: AgentSession) =>
  session.sessionManager.getBranch().filter((entry) => entry.type === "compaction");

/** Collects the notices that the user sees. */
async function noticesOf(session: AgentSession) {
  const notices: string[] = [];
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify: (message) => void notices.push(message),
    },
  });
  return notices;
}

const select = async (
  { session, faux }: Awaited<ReturnType<typeof startAgent>>,
  id: "faux-1" | "faux-2",
) => {
  const model = faux.getModel(id);
  if (!model) throw new Error(`missing ${id}`);
  await session.setModel(model);
};

/** Makes `shake` remove every old block, so each one frees most of the context. */
const fullShake = {
  shakeProtectTokens: 0,
  shakeMinSavings: 1,
  shakeBlockMinTokens: 10,
};

/** Adds about 10,000 tokens, so a run starts close to its threshold. */
const history = "history ".repeat(5_000);

/** An agent that reads `path` at every turn, except at `stops` and after the last one. */
async function startAgent(input: {
  /** One file, or the files of each turn. */
  path: string | ((turn: number) => string[]);
  stops: number[];
  answer: (request: Request, asked: Request[]) => Answer;
  contextKit: Record<string, unknown>;
  contextWindow?: number;
  reserveTokens?: number;
  settings?: Record<string, unknown>;
}) {
  const asked: Request[] = [];
  const timeouts = new Set<number | undefined>();
  let turns = 0;
  const reply: FauxResponseStep = (context, options, _state, model) => {
    const timeoutMs = options?.timeoutMs;
    const kind = requestKind(context.messages);
    if (kind === "agent") {
      timeouts.add(timeoutMs);
      const stopped = ++turns >= Math.max(...input.stops) || input.stops.includes(turns);
      if (stopped) return fauxAssistantMessage("done");
      const paths = typeof input.path === "string" ? [input.path] : input.path(turns);
      return fauxAssistantMessage(paths.map((path) => fauxToolCall("read", { path })));
    }
    const request: Request = {
      kind,
      turn: turns,
      model: model.id,
      tokens: Math.round(JSON.stringify(context.messages).length / 4),
      timeoutMs,
      signal: options?.signal,
    };
    asked.push(request);
    return input.answer(request, asked);
  };
  const { session, faux, cwd } = await startSession({
    responses: Array.from({ length: 200 }, () => reply),
    contextWindow: input.contextWindow,
    reserveTokens: input.reserveTokens,
    contextKit: {
      supersedeReads: false,
      pruneEnabled: false,
      ...input.contextKit,
    },
    settings: input.settings,
  });
  return {
    session,
    faux,
    cwd,
    asked,
    timeouts,
    turns: () => turns,
    /** Resolves when the agent no longer advances: it waits for a note, or it is done. */
    async settled() {
      let seen = -1;
      while (seen !== turns) {
        seen = turns;
        await sleep(300);
      }
      return turns;
    },
  };
}

describe("a failed note or summary", () => {
  it("compacts once the provider is back", async () => {
    const { session } = await startAgent({
      path: "b.ts",
      stops: [11],
      answer: (_, asked) => (asked.length <= 2 ? failure() : note("Recovered note")),
      contextKit: {
        threshold: 13_000,
        methodOrder: ["handoff"],
        background: false,
      },
    });
    await session.prompt("Read b.ts");
    expect(compactions(session)[0]?.fromHook).toBe(true);
    expect(compactions(session)[0]?.summary).toContain("Recovered note");
    expect(session.getLastAssistantText()).toBe("done");
  });

  it.each(["handoff", "soft"])("costs few %s requests in a long outage", async (method) => {
    const { session, asked, turns } = await startAgent({
      path: "a.ts",
      stops: [34],
      answer: failure,
      contextKit: {
        threshold: 13_000,
        methodOrder: [method],
        background: false,
      },
    });
    await session.prompt(`Read a.ts. ${"history ".repeat(2_000)}`);
    // About 27 turns are above the threshold.
    expect(asked.length).toBeGreaterThan(2);
    expect(asked.length).toBeLessThan(8);
    // Four eighths of the threshold is the longest wait: seven turns of about 1,000 tokens.
    const marks = [...asked.map(({ turn }) => turn), turns()];
    const waits = marks.slice(1).map((turn, index) => turn - (marks[index] ?? 0));
    expect(Math.max(...waits)).toBeLessThan(9);
  });

  it("costs few requests when slow notes and Pi's summaries both fail", async () => {
    const { session, asked } = await startAgent({
      path: "b.ts",
      stops: [31],
      answer: ({ kind }) => (kind === "note" ? later(400, failure) : failure()),
      contextWindow: 400_000,
      contextKit: { threshold: 40_000 },
    });
    await session.prompt("Read b.ts");
    const notes = asked.filter(({ kind }) => kind === "note");
    expect(notes.length).toBeGreaterThan(2);
    expect(notes.length).toBeLessThan(10);
  });

  it.each([
    ["empty", ""],
    ["too long", "oversized ".repeat(8_000)],
  ])(
    "warns about a note that is %s and uses Pi's summary in the same turn",
    async (reason, text) => {
      const { session, asked } = await startAgent({
        path: "b.ts",
        stops: [2],
        answer: ({ kind }) => (kind === "note" ? fauxAssistantMessage(text) : summary()),
        contextKit: { threshold: 13_000, background: false },
      });
      const notices = await noticesOf(session);
      await session.prompt(`Read b.ts. ${history}`);
      expect(asked.filter(({ kind }) => kind === "note")).toHaveLength(1);
      expect(compactions(session)).toHaveLength(1);
      expect(compactions(session)[0]?.summary).toContain("Pi summary");
      expect(notices.join("\n")).toContain(`handoff note failed (the note is ${reason})`);
    },
  );

  it("warns when a note that the agent waited for is empty, and uses the next method", async () => {
    let emptyAt = 0;
    const agent = await startAgent({
      path: "a.ts",
      stops: [13],
      answer: ({ kind }) => {
        if (kind === "summary") return summary();
        return later(300, () => {
          emptyAt = agent.turns();
          return fauxAssistantMessage("");
        });
      },
      contextKit: { threshold: 16_000 },
    });
    const notices = await noticesOf(agent.session);
    await agent.session.prompt(`Read a.ts. ${history}`);
    expect(agent.asked[1]).toMatchObject({ kind: "summary", turn: emptyAt });
    expect(notices.join("\n")).toContain("handoff note failed (the note is empty)");
  });

  it("requests a summary only when one can fit, and warns when it is too long", async () => {
    const { session, cwd, asked } = await startAgent({
      // The first result alone exceeds 80% of the threshold.
      path: (turn) => [turn === 1 ? "large.txt" : "a.ts"],
      stops: [4],
      answer: () => note("long ".repeat(12_000)),
      contextKit: { threshold: 13_000, methodOrder: ["soft"] },
    });
    writeFileSync(join(cwd, "large.txt"), `${"x".repeat(99)}\n`.repeat(460));
    const notices = await noticesOf(session);
    await session.prompt(`Read large.txt. ${"history ".repeat(2_000)}`);
    expect(asked.map(({ kind, turn }) => [kind, turn])).toEqual([["summary", 2]]);
    expect(notices.filter((text) => text.includes("failed"))).toEqual([
      "pi-context-kit: Pi's summary failed (the summary is too long). It is tried again after the context changes enough.",
    ]);
    expect(compactions(session)).toHaveLength(0);
  });

  it.each([
    ["empty", ""],
    ["blank", "  \n"],
  ])("saves no %s summary, warns, and compacts at a later attempt", async (_, text) => {
    const { session, asked } = await startAgent({
      path: "a.ts",
      stops: [14],
      answer: (_request, asked) => (asked.length === 1 ? fauxAssistantMessage(text) : summary()),
      contextKit: { threshold: 13_000, methodOrder: ["soft"] },
    });
    const notices = await noticesOf(session);
    await session.prompt(`Read a.ts. ${history}`);
    expect(compactions(session)[0]?.summary).toContain("Pi summary");
    expect(asked[1]?.turn).toBeGreaterThan(asked[0]?.turn ?? Infinity);
    expect(notices.filter((notice) => notice.includes("failed"))).toEqual([
      "pi-context-kit: Pi's summary failed (the summary is empty). It is tried again after the context changes enough.",
    ]);
  });

  it("lets /compact use Pi's summary when the note is empty", async () => {
    const { session } = await startAgent({
      path: "a.ts",
      stops: [1, 2],
      answer: ({ kind }) => (kind === "note" ? fauxAssistantMessage("") : summary()),
      contextKit: { background: false },
    });
    await session.prompt(`Remember ${history}`);
    await session.prompt(`Continue ${history}`);
    expect((await session.compact()).summary).toContain("Pi summary");
  });

  it("uses a note that becomes ready after an earlier note failed", async () => {
    const { session } = await startAgent({
      path: "block.ts",
      stops: [23],
      answer: ({ kind }, asked) => {
        if (kind === "summary") return summary();
        return asked.filter((request) => request.kind === "note").length <= 2
          ? failure()
          : note("Ready note");
      },
      contextKit: {
        threshold: 40_000,
        methodOrder: ["handoff", "shake"],
        ...fullShake,
      },
    });
    await session.prompt("Read block.ts");
    // The shake after the failure starts the preparation of a new note.
    const edits = session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "context_edit");
    expect(edits.length).toBeGreaterThan(0);
    expect(compactions(session)[0]?.summary).toContain("Ready note");
  });

  it.each([
    ["summary", { methodOrder: ["soft"] }],
    ["note", { methodOrder: ["handoff"], background: false }],
  ])("tries a failed %s again when newer reads replace older ones", async (kind, contextKit) => {
    const { session, cwd, asked } = await startAgent({
      path: "x.txt",
      stops: [5],
      answer: (_, asked) => (asked.length === 1 ? failure() : note("Second attempt")),
      contextKit: { threshold: 40_000, supersedeReads: true, ...contextKit },
    });
    writeFileSync(join(cwd, "x.txt"), `${"x".repeat(99)}\n`.repeat(240));
    await session.prompt(`Read x.txt. ${"history ".repeat(18_000)}`);
    // One eighth of the threshold is 5,000 tokens. Each read adds about 6,000, and the planned edits remove as much.
    expect(asked.slice(0, 2).map((request) => [request.kind, request.turn])).toEqual([
      [kind, 1],
      [kind, 2],
    ]);
    expect(compactions(session)[0]?.summary).toContain("Second attempt");
  });

  it("does not count planned edits as a change after a failure", async () => {
    const { session, cwd, asked } = await startAgent({
      path: (turn) => (turn === 1 ? ["x.txt", "x.txt"] : [`${turn}.txt`]),
      stops: [5],
      answer: () => failure(),
      contextKit: {
        threshold: 40_000,
        supersedeReads: true,
        methodOrder: ["soft"],
      },
    });
    writeFileSync(join(cwd, "x.txt"), `${"x".repeat(99)}\n`.repeat(240));
    for (let turn = 2; turn <= 5; turn++) writeFileSync(join(cwd, `${turn}.txt`), "z".repeat(400));
    await session.prompt(`Read x.txt. ${"history ".repeat(18_000)}`);
    // The planned edits remove about 6,000 tokens, more than the wait of 5,000. The context itself hardly changes.
    expect(asked.map((request) => [request.kind, request.turn])).toEqual([["summary", 1]]);
  });

  it("does not ask again at every turn when shake runs between the failures", async () => {
    const { session, cwd, asked } = await startAgent({
      path: (turn) => (turn === 1 ? ["block.ts", "block.ts"] : [`${turn}.txt`]),
      stops: [10],
      answer: () => failure(),
      contextKit: {
        threshold: 40_000,
        methodOrder: ["handoff", "shake", "soft"],
        background: false,
        ...fullShake,
      },
    });
    for (let turn = 2; turn <= 10; turn++) writeFileSync(join(cwd, `${turn}.txt`), "z".repeat(400));
    await session.prompt(`Go. ${"history ".repeat(20_500)}`);
    // The context grows by less than 5,000 tokens, one eighth of the threshold.
    expect(asked.map((request) => request.kind)).toEqual(["note", "summary"]);
  });

  it("waits for growth after a note that the agent waited for", async () => {
    let failedAt: number | undefined;
    const agent = await startAgent({
      path: "a.ts",
      stops: [15],
      answer: (_, asked) => {
        if (asked.length > 1) return failure();
        return later(300, () => {
          failedAt = agent.turns();
          return failure();
        });
      },
      contextKit: { threshold: 16_000, methodOrder: ["handoff"] },
    });
    await agent.session.prompt(`Read a.ts. ${history}`);
    if (failedAt === undefined) throw new Error("the first note never ended");
    // Each turn adds about 1,000 tokens, and the wait is 2,000.
    expect((agent.asked[1]?.turn ?? 0) - failedAt).toBeGreaterThan(1);
  });
});

describe("the wait after a failure", () => {
  /** Every note of the first model fails. `between` runs after turn 12, then the agent goes on. */
  async function interrupted(
    between: (agent: Awaited<ReturnType<typeof startAgent>>) => Promise<unknown>,
  ) {
    const agent = await startAgent({
      path: "a.ts",
      stops: [12, 26],
      answer: ({ model }) => (model === "faux-1" ? failure() : note("Other model")),
      contextKit: {
        threshold: 13_000,
        methodOrder: ["handoff"],
        background: false,
      },
    });
    await agent.session.prompt(`Read a.ts. ${history}`);
    const first = [...agent.asked];
    await between(agent);
    await agent.session.prompt("Go on");
    return {
      session: agent.session,
      first,
      next: agent.asked.slice(first.length),
    };
  }

  it("doubles after each failure in a row, up to four times the first wait", async () => {
    const contexts: number[] = [];
    const agent = await startAgent({
      path: "a.ts",
      stops: [46],
      answer: () => {
        contexts.push(agent.session.getContextUsage()?.tokens ?? 0);
        return failure();
      },
      contextKit: {
        threshold: 13_000,
        methodOrder: ["handoff"],
        background: false,
      },
    });
    await agent.session.prompt(`Read a.ts. ${history}`);
    const growth = contexts.slice(1).map((tokens, index) => tokens - (contexts[index] ?? 0));
    // One eighth of the threshold, then at most one more turn of about 1,000 tokens.
    const waits = [1_625, 3_250, 6_500, 6_500, 6_500];
    expect(growth.length).toBeGreaterThanOrEqual(waits.length);
    for (const [index, wait] of waits.entries()) {
      expect(growth[index]).toBeGreaterThanOrEqual(wait);
      expect(growth[index]).toBeLessThan(wait + 1_300);
    }
  });

  it("does not apply to another model", async () => {
    const { session, first, next } = await interrupted((agent) => select(agent, "faux-2"));
    expect(first.length).toBeGreaterThan(1);
    expect(next[0]).toMatchObject({ kind: "note", turn: 13, model: "faux-2" });
    expect(compactions(session)[0]?.summary).toContain("Other model");
  });

  it("neither ends nor grows when the user leaves the model and comes back", async () => {
    const control = await interrupted(async () => {});
    const switched = await interrupted(async (agent) => {
      await select(agent, "faux-2");
      await select(agent, "faux-1");
    });
    expect(control.next.length).toBeGreaterThan(0);
    expect(switched.next.map(({ turn }) => turn)).toEqual(control.next.map(({ turn }) => turn));
  });

  it.each([0.1, 0.5, 0.9])("ends in time after /tree to %s of the branch", async (share) => {
    const { first, next } = await interrupted(async ({ session }) => {
      const results = session.sessionManager
        .getBranch()
        .filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
      const target = results[Math.floor(results.length * share)];
      if (!target) throw new Error("missing tool result");
      await session.navigateTree(target.id);
    });
    const last = first.at(-1);
    if (!last) throw new Error("no note was requested");
    // The longest wait is four eighths of the threshold, and two turns add about 2,600 tokens.
    expect(next[0]?.tokens).toBeLessThan(last.tokens + 6_500 + 2_600);
  });
});

describe("the end of a wait after a failure", () => {
  it("does not start the wait again when the context returns to its earlier size", async () => {
    const { session, asked, turns } = await startAgent({
      path: "block.ts",
      stops: [41],
      answer: failure,
      contextKit: {
        threshold: 40_000,
        methodOrder: ["handoff", "shake"],
        background: false,
        ...fullShake,
      },
    });
    const shaken: number[] = [];
    let edits = 0;
    session.subscribe((event) => {
      if (event.type !== "turn_end") return;
      const branch = session.sessionManager.getBranch();
      const count = branch.filter((entry) => entry.type === "context_edit").length;
      if (count > edits) shaken.push(turns());
      edits = count;
    });
    await session.prompt("Read block.ts");
    expect(shaken.length).toBeGreaterThan(2);
    // Every shake frees far more than the wait, so a note is tried first at each crossing.
    expect(asked.map(({ turn }) => turn)).toEqual(shaken);
  });

  it("requests no background note before its end", async () => {
    const { session, asked } = await startAgent({
      path: "block.ts",
      stops: [31],
      answer: () => later(300, failure),
      contextKit: {
        threshold: 40_000,
        methodOrder: ["handoff", "shake"],
        ...fullShake,
      },
    });
    await session.prompt(`Read block.ts. ${"history ".repeat(14_500)}`);
    // The third failure in a row starts a wait of 20,000 tokens, more than each shake frees here.
    expect(asked).toHaveLength(3);
  });

  it("starts from the first wait again after a compaction", async () => {
    const { session, asked } = await startAgent({
      path: "a.ts",
      stops: [20, 34],
      answer: ({ kind }) => (kind === "note" ? failure() : summary()),
      contextKit: {
        threshold: 13_000,
        methodOrder: ["handoff"],
        background: false,
      },
    });
    const notes = () => asked.splice(0).filter(({ kind }) => kind === "note");
    const gap = (from: Request | undefined, to: Request | undefined) => {
      if (!from || !to) throw new Error("missing note request");
      return to.turn - from.turn;
    };
    await session.prompt(`Read a.ts. ${history}`);
    const first = notes();
    await session.compact();
    notes();
    await session.prompt(`Go on. ${history}`);
    const next = notes();
    expect(compactions(session)).toHaveLength(1);
    expect(gap(first[1], first[2])).toBeGreaterThan(gap(first[0], first[1]));
    expect(gap(next[0], next[1])).toBe(gap(first[0], first[1]));
  });
});

describe("a note that is still being written above the threshold", () => {
  it("pauses the agent within one eighth of the threshold, then compacts with that note", async () => {
    const pending = Promise.withResolvers<AssistantMessage>();
    const agent = await startAgent({
      path: "b.ts",
      stops: [21],
      answer: (_, asked) => (asked.length === 1 ? pending.promise : note()),
      contextKit: { threshold: 40_000, methodOrder: ["handoff"] },
    });
    const run = agent.session.prompt("Read b.ts");
    expect(await agent.settled()).toBeLessThan(21);
    // One eighth of the threshold, then at most one turn of about 5,500 tokens.
    const tokens = agent.session.getContextUsage()?.tokens;
    expect(tokens).toBeGreaterThan(45_000);
    expect(tokens).toBeLessThan(45_000 + 5_500);
    pending.resolve(note("Slow note"));
    await run;
    expect(compactions(agent.session)[0]?.summary).toContain("Slow note");
    expect(agent.session.getLastAssistantText()).toBe("done");
  });

  it("ends the pause on Escape, sends no other request, and does not count a failure", async () => {
    let pausedAt = Infinity;
    const agent = await startAgent({
      // After Escape the context grows by less than the first wait, which a counted failure would start.
      path: (turn) => [turn > pausedAt ? "a.ts" : "b.ts"],
      stops: [21],
      answer: ({ signal }, asked) =>
        asked.length === 1 ? untilAbort(signal, new Promise(() => {})) : note("Second note"),
      contextKit: { threshold: 40_000 },
    });
    const run = agent.session.prompt("Read b.ts");
    pausedAt = await agent.settled();
    expect(pausedAt).toBeLessThan(21);
    await agent.session.abort();
    await run;
    expect(agent.turns()).toBe(pausedAt);
    expect(agent.asked).toHaveLength(1);
    expect(agent.asked[0]?.signal?.aborted).toBe(true);
    expect(compactions(agent.session)).toHaveLength(0);

    await agent.session.prompt("Go on");
    expect(agent.asked[1]).toMatchObject({ kind: "note", turn: pausedAt + 1 });
    expect(compactions(agent.session)[0]?.summary).toContain("Second note");
  });

  it("does not count Escape as a failure of a note requested at the threshold", async () => {
    const { session, asked } = await startAgent({
      path: "a.ts",
      stops: [8],
      answer: ({ signal }) =>
        asked.length === 1 ? untilAbort(signal, new Promise(() => {})) : note("Second note"),
      contextKit: {
        threshold: 13_000,
        methodOrder: ["handoff"],
        background: false,
      },
    });
    const run = session.prompt(`Read a.ts. ${history}`);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await session.abort();
    await run;
    expect(compactions(session)).toHaveLength(0);

    const stoppedAt = asked[0]?.turn ?? 0;
    await session.prompt("Go on");
    expect(asked[1]).toMatchObject({ kind: "note", turn: stoppedAt + 1 });
    expect(compactions(session)[0]?.summary).toContain("Second note");
  });

  it.each([
    ["a late note", "note", 1, { threshold: "pi" }],
    ["a new note", "note", 1, { threshold: "pi", background: false }],
    ["Pi's summary", "summary", 4, { threshold: 30_000, methodOrder: ["soft"] }],
  ])(
    "ends on Escape during %s at Pi's own limit, and compacts at the next message",
    async (_, kind, files, contextKit) => {
      const agent = await startAgent({
        path: () => Array.from({ length: files }, () => "b.ts"),
        stops: [10],
        answer: ({ signal }, asked) =>
          asked.length === 1 ? untilAbort(signal, new Promise(() => {})) : note("After Escape"),
        contextWindow: 56_384,
        reserveTokens: 16_384,
        contextKit,
      });
      const { session, asked } = agent;
      const notices = await noticesOf(session);
      const run = session.prompt(`Read b.ts. ${history.repeat(files > 1 ? 2 : 1)}`);
      await agent.settled();
      expect(asked.map((request) => request.kind)).toEqual([kind]);
      await session.abort();
      await run;
      expect(asked).toHaveLength(1);
      expect(compactions(session)).toHaveLength(0);

      await session.prompt("Go on");
      expect(compactions(session)[0]?.summary).toContain("After Escape");
      expect(notices.filter((text) => text.includes("failed"))).toEqual([]);
    },
  );

  it("counts its failure for the model that wrote it, not for the current one", async () => {
    let changed = false;
    const agent = await startAgent({
      path: () => {
        if (!changed && agent.asked.length === 1) {
          changed = true;
          void select(agent, "faux-2");
        }
        return ["a.ts"];
      },
      stops: [15],
      answer: ({ model }) => (model === "faux-1" ? later(400, failure) : note("Other model")),
      contextKit: { threshold: 16_000, methodOrder: ["handoff"] },
    });
    await agent.session.prompt(`Read a.ts. ${history}`);
    const [late, next] = agent.asked;
    if (!late || !next) throw new Error("missing note request");
    expect(next.model).toBe("faux-2");
    // The agent pauses at most five turns after the late note started, and the next note follows at once.
    expect(next.turn - late.turn).toBeLessThanOrEqual(5);
    expect(compactions(agent.session)[0]?.summary).toContain("Other model");
  });

  it.each([
    ["pauses", ["handoff"], 2, 1],
    ["shakes", ["handoff", "shake"], 3, 0],
  ])(
    "%s at Pi's own limit when only the context without the planned edits reaches it",
    async (_, methodOrder, turn, compacted) => {
      const pending = Promise.withResolvers<AssistantMessage>();
      const agent = await startAgent({
        // The second read of block.ts makes the first one obsolete.
        path: (turn) => (turn === 1 ? ["block.ts", "old.ts"] : ["block.ts", "y.txt"]),
        stops: [3],
        answer: () => pending.promise,
        contextWindow: 56_384,
        reserveTokens: 16_384,
        // One eighth past this threshold is above Pi's own limit of 40,000.
        contextKit: {
          ...fullShake,
          threshold: 38_000,
          methodOrder,
          supersedeReads: true,
        },
      });
      // Only shake can remove this one.
      writeFileSync(join(agent.cwd, "old.ts"), `<log>${"o".repeat(36_000)}</log>`);
      writeFileSync(join(agent.cwd, "block.ts"), `<log>${"b".repeat(8_000)}</log>`);
      writeFileSync(join(agent.cwd, "y.txt"), `${"y".repeat(99)}\n`.repeat(172));
      const run = agent.session.prompt(`Read block.ts. ${"history ".repeat(11_500)}`);
      const settledAt = await agent.settled();
      pending.resolve(note("Late note"));
      await run;
      expect(agent.asked.map((request) => [request.kind, request.turn])).toEqual([["note", 1]]);
      expect(settledAt).toBe(turn);
      expect(compactions(agent.session)).toHaveLength(compacted);
    },
  );

  it("pauses one eighth past the threshold even when planned edits would go below it", async () => {
    const pending = Promise.withResolvers<AssistantMessage>();
    const agent = await startAgent({
      // Every new read of x.txt makes the earlier one obsolete.
      path: (turn) => (turn === 1 ? ["x.txt"] : ["x.txt", "y.txt"]),
      stops: [3],
      answer: () => pending.promise,
      contextKit: {
        threshold: 30_000,
        methodOrder: ["handoff"],
        supersedeReads: true,
      },
    });
    writeFileSync(join(agent.cwd, "x.txt"), `${"x".repeat(99)}\n`.repeat(320));
    writeFileSync(join(agent.cwd, "y.txt"), `${"y".repeat(99)}\n`.repeat(180));
    const run = agent.session.prompt(`Read x.txt. ${"history ".repeat(9_300)}`);
    const pausedAt = await agent.settled();
    pending.resolve(note("Late note"));
    await run;
    // One eighth of the threshold is 3,750 tokens. The second read adds about 12,500.
    expect(pausedAt).toBe(2);
    expect(agent.asked.map(({ kind, turn }) => [kind, turn])).toEqual([["note", 1]]);
    expect(compactions(agent.session)[0]?.summary).toContain("Late note");
  });

  it("uses the late note at Pi's own limit", async () => {
    const { session, asked } = await startAgent({
      path: "b.ts",
      stops: [10],
      answer: ({ signal }) =>
        untilAbort(
          signal,
          later(600, () => note("Late note")),
        ),
      contextWindow: 56_384,
      reserveTokens: 16_384,
      contextKit: { threshold: "pi" },
    });
    await session.prompt("Read b.ts");
    expect(asked.map(({ kind }) => kind)).toEqual(["note"]);
    expect(compactions(session)).toHaveLength(1);
    expect(compactions(session)[0]?.summary).toContain("Late note");
  });

  it("goes straight to Pi's summary when the late note fails at Pi's own limit", async () => {
    const { session, asked } = await startAgent({
      path: "b.ts",
      stops: [10],
      answer: ({ kind, signal }) =>
        kind === "note" ? untilAbort(signal, later(600, failure)) : summary(),
      contextWindow: 56_384,
      reserveTokens: 16_384,
      contextKit: { threshold: "pi" },
    });
    await session.prompt("Read b.ts");
    expect(asked.slice(0, 2).map(({ kind }) => kind)).toEqual(["note", "summary"]);
  });

  it("shakes at Pi's own limit instead of pausing when that is sufficient", async () => {
    const agent = await startAgent({
      path: "block.ts",
      stops: [10],
      answer: ({ signal }) => untilAbort(signal, new Promise(() => {})),
      contextWindow: 56_384,
      reserveTokens: 16_384,
      contextKit: {
        threshold: "pi",
        methodOrder: ["handoff", "shake"],
        ...fullShake,
      },
    });
    const run = agent.session.prompt("Read block.ts");
    expect(await agent.settled()).toBe(10);
    await run;
    expect(agent.asked[0]?.signal?.aborted).toBe(true);
    expect(compactions(agent.session)).toHaveLength(0);
  });

  it("goes on at Pi's own limit when planned edits make a pause unnecessary", async () => {
    let cancelled = 0;
    const { session, cwd, asked } = await startAgent({
      // The second read of x.txt makes the first one obsolete, so the context stays under the threshold.
      path: (turn) => [turn <= 2 ? "x.txt" : `${turn}.txt`],
      stops: [13],
      answer: ({ signal }, { length }) => {
        // The signal of a used note is aborted too, so only a note in progress counts.
        let writing = true;
        signal?.addEventListener("abort", () => {
          if (writing) cancelled++;
        });
        return later(400, () => {
          writing = false;
          return note(`Written note ${length}`);
        });
      },
      contextWindow: 56_384,
      reserveTokens: 16_384,
      contextKit: { threshold: "pi", supersedeReads: true },
    });
    writeFileSync(join(cwd, "x.txt"), `${"x".repeat(99)}\n`.repeat(320));
    for (let turn = 3; turn <= 12; turn++)
      writeFileSync(join(cwd, `${turn}.txt`), "z".repeat(4_000));
    await session.prompt(`Read x.txt. ${"history ".repeat(14_000)}`);
    expect(asked[0]).toMatchObject({ kind: "note", turn: 1 });
    expect(cancelled).toBe(0);
    expect(compactions(session)[0]?.summary).toContain("Written note 1");
  });

  it("leaves no unhandled rejection when it fails after the host disposed the session", async () => {
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    const pending = Promise.withResolvers<AssistantMessage>();
    const { session, asked } = await startAgent({
      path: "a.ts",
      stops: [6],
      answer: () => pending.promise,
      contextKit: { threshold: 16_000 },
    });
    await session.prompt(`Read a.ts. ${history}`);
    expect(asked).toHaveLength(1);
    // Pi's docs/sdk.md ends a session this way, without a session_shutdown event.
    session.dispose();
    pending.resolve(failure());
    await sleep(50);
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe("a cancelled request", () => {
  type StreamSimple = ModelRuntime["streamSimple"];

  /** Replaces the result of each model call where Pi starts it, before the provider sees it. */
  function interceptCalls(
    intercept: (kind: string, stream: ReturnType<StreamSimple>) => ReturnType<StreamSimple>,
  ) {
    const original = ModelRuntime.prototype.streamSimple;
    const spy = vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation(function (
      this: ModelRuntime,
      ...args: Parameters<StreamSimple>
    ) {
      return intercept(requestKind(args[1].messages), original.apply(this, args));
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
  }

  it.each([
    ["a late note", {}],
    ["a note requested at the threshold", { background: false }],
  ])("leaves no call, edit or notice after Escape during %s", async (_, contextKit) => {
    const calls: string[] = [];
    interceptCalls((kind, stream) => {
      calls.push(kind);
      return stream;
    });
    const agent = await startAgent({
      path: "block.ts",
      stops: [21],
      answer: ({ signal }) => untilAbort(signal, new Promise(() => {})),
      contextKit: {
        ...fullShake,
        threshold: 40_000,
        methodOrder: ["handoff", "shake", "soft"],
        ...contextKit,
      },
    });
    const { session } = agent;
    const notices = await noticesOf(session);
    const run = session.prompt("Read block.ts");
    expect(await agent.settled()).toBeLessThan(21);
    const entries = session.sessionManager.getBranch().length;
    await session.abort();
    await run;
    // Pi itself may start the agent's next call with the cancelled signal.
    expect(calls.filter((kind) => kind !== "agent")).toEqual(["note"]);
    const added = session.sessionManager.getBranch().slice(entries);
    // The stopped note was still paid for: its cost is the only thing it leaves.
    expect(added.filter(({ type }) => type !== "message")).toEqual([
      expect.objectContaining({ type: "usage", kind: "context-kit" }),
    ]);
    expect(notices).toEqual([]);
  });

  /** Changes the cancelled answers of one kind of request. */
  function changeCancelled(cancelled: string, change: Partial<AssistantMessage>) {
    interceptCalls((kind, stream) => {
      if (kind !== cancelled) return stream;
      const changed = createAssistantMessageEventStream();
      void stream.result().then((message) => {
        changed.end(message.stopReason === "aborted" ? { ...message, ...change } : message);
      });
      return changed;
    });
  }

  it.each([
    ["note", "handoff"],
    ["summary", "soft"],
  ])("is not a failure when the provider ends a %s with an error", async (cancelled, method) => {
    // The faux provider reports every cancelled request as "aborted", unlike some real ones.
    changeCancelled(cancelled, { stopReason: "error" });
    const { session, asked } = await startAgent({
      path: "a.ts",
      stops: [8],
      answer: ({ signal }) => untilAbort(signal, new Promise(() => {})),
      contextKit: {
        threshold: 13_000,
        methodOrder: [method],
        background: false,
      },
    });
    const notices = await noticesOf(session);
    const run = session.prompt(`Read a.ts. ${history}`);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await session.abort();
    await run;
    expect(notices).toEqual([]);

    const stoppedAt = asked[0]?.turn ?? 0;
    const next = session.prompt("Go on");
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    await session.abort();
    await next;
    expect(asked[1]).toMatchObject({ kind: cancelled, turn: stoppedAt + 1 });
  });

  it("saves no part of a summary that Escape stops, and compacts after the next message", async () => {
    // The faux provider drops the text that a cancelled request already sent, unlike real ones.
    changeCancelled("summary", {
      content: [{ type: "text", text: "## Goal\nPartial" }],
    });
    const { session, asked } = await startAgent({
      path: "a.ts",
      stops: [8],
      answer: ({ signal }, asked) =>
        asked.length === 1 ? untilAbort(signal, new Promise(() => {})) : summary(),
      contextKit: { threshold: 13_000, methodOrder: ["soft"] },
    });
    const notices = await noticesOf(session);
    const run = session.prompt(`Read a.ts. ${history}`);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const entries = session.sessionManager.getBranch().length;
    await session.abort();
    await run;
    const added = session.sessionManager.getBranch().slice(entries);
    // The stopped summary was still paid for: its cost is the only thing it leaves.
    expect(added.filter(({ type }) => type !== "message")).toEqual([
      expect.objectContaining({ type: "usage", kind: "context-kit" }),
    ]);
    expect(notices).toEqual([]);

    await session.prompt("Go on");
    expect(compactions(session)[0]?.summary).toContain("Pi summary");
  });

  it("shows no failure and saves nothing when the user cancels /compact", async () => {
    const { session, asked } = await startAgent({
      path: "b.ts",
      stops: [3],
      answer: ({ signal }) => untilAbort(signal, new Promise(() => {})),
      contextKit: {
        threshold: 150_000,
        methodOrder: ["handoff"],
        background: false,
      },
    });
    const notices = await noticesOf(session);
    await session.prompt("Read b.ts");
    const outcome = session.compact().then(() => "saved", String);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    session.abortCompaction();
    expect(await outcome).toMatch(/cancelled/i);
    expect(asked.map(({ kind }) => kind)).toEqual(["note"]);
    expect(notices).toEqual([]);
    expect(compactions(session)).toHaveLength(0);
  });
});

describe("the request timeout", () => {
  it.each([
    ["the idle timeout", { httpIdleTimeoutMs: 700 }, 700],
    ["a disabled idle timeout", { httpIdleTimeoutMs: 0 }, 2_147_483_647],
    ["the provider timeout", { retry: { enabled: false, provider: { timeoutMs: 900 } } }, 900],
  ])("gives notes and summaries %s, like the agent", async (_, settings, expected) => {
    const { session, asked, timeouts } = await startAgent({
      path: "b.ts",
      stops: [9],
      answer: failure,
      contextKit: { threshold: 30_000 },
      settings,
    });
    await session.prompt("Read b.ts");
    expect(timeouts).toEqual(new Set([expected]));
    expect(new Set(asked.map(({ kind }) => kind))).toEqual(new Set(["note", "summary"]));
    expect(new Set(asked.map(({ timeoutMs }) => timeoutMs))).toEqual(timeouts);
  });

  it("frees the agent from a silent connection", async () => {
    const { session } = await startAgent({
      path: "b.ts",
      stops: [13],
      answer: ({ kind, timeoutMs, signal }) => {
        if (kind === "summary") return summary();
        // Like a WebSocket that stays open: only an abort or a given timeout ends it.
        return untilAbort(
          signal,
          timeoutMs === undefined ? new Promise(() => {}) : later(timeoutMs, failure),
        );
      },
      contextKit: { threshold: 30_000 },
      settings: { httpIdleTimeoutMs: 400 },
    });
    await session.prompt("Read b.ts");
    expect(session.getLastAssistantText()).toBe("done");
    expect(compactions(session)[0]?.summary).toContain("Pi summary");
  });
});
