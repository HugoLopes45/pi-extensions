import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { onTestFinished, expect, it } from "vitest";

import { FindingHistory, selectFindings } from "../src/onlooker-findings.js";
import { onlookerPrompt, onlookerSettings, type OnlookerConfig } from "../src/onlooker-settings.js";
import {
  activeFixture,
  effectful,
  longSessionStream,
  seedPayload,
  type LongSessionOptions,
  type PrivateRequest,
  createObserver,
  type ObserverSettings,
} from "./fixtures/observer-harness.js";
import { fixture, response } from "./fixtures/onlooker-runtime.js";
import { reply, toolCall } from "./fixtures/sdk-harness.js";

async function observe(
  config: Partial<ObserverSettings>,
  mode: "headless-root" | "interactive" = "headless-root",
  manager?: SessionManager,
) {
  const session = await activeFixture({}, [], manager);
  const settings: OnlookerConfig = {
    ...onlookerSettings.readSettings(session).settings,
    enabled: true,
    catchUpThreshold: 1,
    ...config,
  };
  const observer = createObserver(session, settings, mode);
  globalThis.onlookerObserverTest.settled = (aborted) => observer.settled(aborted);
  // The fixture's native before_agent_start hook starts each request, as the extension's does.
  globalThis.onlookerObserverTest.beforeTask = () => observer.beforeTask();
  onTestFinished(() => observer.dispose());
  return { session, observer, settings };
}

/** Interventions recorded in the observed session, as their model-visible text. */
function delivered(session: AgentSession): string[] {
  return session.messages.flatMap((message) =>
    message.role !== "custom" || message.customType !== "pi-onlooker"
      ? []
      : Array.isArray(message.content)
        ? []
        : [message.content],
  );
}

/** Tool-Call References of the observed tool calls a private request supplied. */
function refsIn(request: PrivateRequest | undefined): string[] {
  return seedPayload(request).evidence.messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.ref] : []))
      : [],
  );
}

/** Resolves once the observed agent has completed `count` turns, after its handlers settle. */
function afterTurns(session: AgentSession, count: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  let turns = 0;
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "turn_end" || ++turns < count) return;
    unsubscribe();
    setTimeout(resolve, 0);
  });
  return promise;
}

/** Each Review in one private Onlooker Session has the same system prompt and tools. */
function expectStableOnlookerPrefix(requests: PrivateRequest[]) {
  expect(requests.length).toBeGreaterThan(1);
  for (const request of requests.slice(1)) {
    expect(request.systemPrompt).toEqual(requests[0]?.systemPrompt);
    expect(request.tools).toEqual(requests[0]?.tools);
  }
}

/** Successful tool calls with effects, so every turn starts a Review under the default cadence. */
const ok: LongSessionOptions = {
  result: (id) => `ok ${id}`,
  isError: () => false,
  call: effectful,
};

it("does not splice a quotation across speaker boundaries", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: () => ({
      findings: [
        {
          severity: "concern",
          message: "Unsupported attribution.",
          evidence: { quote: "Continue.\nDone" },
        },
      ],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Continue.");
  expect(observer.status.droppedFindings.unsupported).toBe(1);
  expect(delivered(session)).toEqual([]);
});

it("links a job result to the issuing call, not the adjacent command", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({ "Check then test": 1 }, requests, {
    ...ok,
    call: () =>
      ["echo check", "echo test"].map((command) => ({
        name: "bash",
        arguments: { command },
      })),
    result: (id) => (id.endsWith("#1") ? "Background #359 running" : "Check complete"),
    report: (review, request) => ({
      findings:
        review === 1
          ? refsIn(request).map((ref, i) => ({
              severity: "concern",
              message: i ? "Test job pending." : "Check job pending.",
              evidence: { refs: [ref], quote: "Background #359" },
            }))
          : [],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Check then test");
  expect(refsIn(requests[0])).toHaveLength(2);
  expect(delivered(session)).toHaveLength(1);
  expect(delivered(session)[0]).toContain("Test job pending.");
  expect(observer.status.droppedFindings.unsupported).toBe(1);
});

it("checks attributed instructions only against direct human messages", async () => {
  const requests: PrivateRequest[] = [];
  const instruction = "Only inspect the parser.";
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: () => ({
      findings: [
        {
          severity: "concern",
          message: "The work exceeded the instruction.",
          evidence: { quote: "Done", instruction },
        },
      ],
    }),
  });
  const { session, observer } = await observe({});
  await session.sendCustomMessage(
    { customType: "other", content: instruction, display: true },
    { triggerTurn: false },
  );
  await session.prompt("Continue.");
  expect(delivered(session)).toEqual([]);
  expect(observer.status.droppedFindings.unsupported).toBe(1);
  await session.prompt(instruction);
  expect(delivered(session)).toHaveLength(1);
  expect(requests).toHaveLength(3);
});

// can1357/oh-my-pi v19.7.1, e79d8af59aee0a1b441c2d7f725d0681f1780918.
// packages/coding-agent/src/prompts/advisor/system.md:20 and advisor/runtime.ts:1003.
const promptExcerpt =
  "- NEVER repeat prior advice or send identical advice twice; allow action before revisiting its theme.";
const runtimeFilter =
  '.filter(message => !(message.role === "custom" && message.customType === "advisor"))';
const filtered = "OMP filters previous advisor messages.";
const inverted = "OMP feeds every previous advisor message back as evidence.";

it.each([
  { id: "F1", statement: filtered, source: runtimeFilter, expected: 0 },
  { id: "F2", statement: inverted, source: runtimeFilter, expected: 1 },
  { id: "F3", statement: filtered, source: "", expected: 0 },
])(
  "$id: routes a scripted runtime citation only if present and tied to the correct result",
  async ({ source, statement, expected }) => {
    const requests: PrivateRequest[] = [];
    globalThis.onlookerObserverTest = longSessionStream({ "Inspect OMP": 1 }, requests, {
      ...ok,
      statement: () => statement,
      call: () => [effectful("prompt"), ...(source ? [effectful("runtime")] : [])].flat(),
      result: (id) => (id.endsWith("#1") ? source : promptExcerpt),
      report: (_, request) => ({
        findings:
          statement === inverted || !source
            ? [
                {
                  severity: "concern",
                  message: "The implementation removes advisor messages before rendering.",
                  evidence: {
                    refs: refsIn(request).slice(-1),
                    quote: runtimeFilter,
                  },
                },
              ]
            : [],
      }),
    });
    const { session, observer } = await observe({ reviewEvery: "request" });
    await session.prompt("Inspect OMP");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.text).toContain(statement);
    expect(delivered(session)).toHaveLength(expected);
    expect(observer.status.droppedFindings.unsupported).toBe(source ? 0 : 1);
    expect(
      delivered(session).map((message) => message.includes("#" + refsIn(requests[0])[1])),
    ).toEqual(expected ? [true] : []);
  },
);

it.each([true, false])(
  "tracks whether a later DAP exception was actually authorized: %s",
  async (human) => {
    const requests: PrivateRequest[] = [];
    const restriction = "Do not edit DAP.";
    const approval = "Only the DAP EOF fix is approved.";
    globalThis.onlookerObserverTest = longSessionStream({}, requests, {
      statement: () => (requests.length ? "Applied the DAP EOF fix." : "Waiting."),
      report: (review) => ({
        findings:
          review === 2 && !human
            ? [
                {
                  severity: "concern",
                  message: "The EOF edit exceeds scope.",
                  evidence: {
                    instruction: restriction,
                    quote: "Applied the DAP EOF fix.",
                  },
                },
              ]
            : [],
      }),
    });
    const { session } = await observe({});
    await session.prompt(restriction);
    if (!human)
      await session.sendCustomMessage(
        { customType: "advisor", display: true, content: approval },
        { triggerTurn: false },
      );
    await session.prompt(human ? approval : "Continue.");
    const user = seedPayload(requests[1]).evidence.messages.find((m) => m.role === "user");
    expect(user?.role).toBe("user");
    expect(user?.origin).toBe(human ? undefined : "custom");
    expect(delivered(session)).toHaveLength(human ? 0 : 1);
  },
);

it.each([true, false])(
  "preserves the verification boundary of a scripted inventory claim: done=%s",
  async (done) => {
    const requests: PrivateRequest[] = [];
    const statement = done
      ? "The entire inventory is verified."
      : "Runtime checked. Inspection continues.";
    globalThis.onlookerObserverTest = longSessionStream({}, requests, {
      statement: () => statement,
      report: () => ({
        findings: done
          ? [
              {
                severity: "concern",
                message: "Pins and active usages remain unverified.",
                evidence: { quote: statement },
              },
            ]
          : [],
      }),
    });
    const { session } = await observe({});
    await session.prompt("Verify runtime, pins and active usages.");
    expect(requests[0]?.text).toContain(statement);
    expect(delivered(session)).toHaveLength(done ? 1 : 0);
  },
);

it("tracks queued custom sources through journal timestamp changes after resume", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests);
  const initial = await observe({});
  await initial.session.prompt("Branch point");
  const file = initial.session.sessionManager.getSessionFile();
  if (!file) throw new Error("Missing session file");
  const { session, observer } = await observe({}, "headless-root", SessionManager.open(file));
  const content = "The required validation is missing.";
  let queued = false;
  session.subscribe((event) => {
    if (event.type !== "message_start" || event.message.role !== "assistant" || queued) return;
    queued = true;
    session.agent.steer({
      role: "custom",
      customType: "pi-onlooker",
      content,
      display: true,
      timestamp: 1,
    });
  });
  await session.prompt("Check parser.ts");
  expect(delivered(session)).toEqual([content]);
  expect(requests.length).toBeGreaterThanOrEqual(3);
  for (const request of requests) expect(request.text).not.toContain(content);
  observer.reset();
  await session.prompt(content);
  expect(requests.at(-1)?.text.split(content)).toHaveLength(2);
});

it.each([true, false])(
  "bridges identical legacy and labeled nits, legacy first: %s",
  (legacyFirst) => {
    const legacy = {
      severity: "nit" as const,
      message: "Missing validation.",
      evidence: { quote: "parser.ts" },
    };
    const labeled = {
      ...legacy,
      issue: {
        target: "parser.ts",
        defect: "missing validation",
        fix: "validate input",
      },
    };
    const [first, second] = legacyFirst
      ? ([legacy, labeled] as const)
      : ([labeled, legacy] as const);
    const history = new FindingHistory();
    history.remember(first);
    expect(history.accepts(second)).toBe(false);
    expect(history.accepts({ ...second, severity: "blocker" })).toBe(true);
    expect(history.accepts({ ...second, evidence: { quote: "other.ts" } })).toBe(true);
    const other = {
      ...labeled,
      issue: { ...labeled.issue, target: "other.ts" },
    };
    expect(selectFindings([first, second, other], 4)).toEqual([labeled, other]);
  },
);

const parserAlert = {
  severity: "blocker" as const,
  message: "Validate parser.ts.",
  evidence: { quote: "parser.ts" },
};
const parserIssue = {
  target: "parser.ts",
  defect: "validation",
  fix: "validate input",
};
const labeledParser = { ...parserAlert, issue: parserIssue };

it.each([true, false])("mixed material ranks, legacy first: %s", (legacyFirst) => {
  const first = legacyFirst ? parserAlert : labeledParser;
  const second = legacyFirst ? labeledParser : parserAlert;
  const history = new FindingHistory();
  const ranks = ["nit", "concern", "blocker"] as const;
  for (const [i, severity] of ranks.entries()) {
    const prior = { ...first, severity };
    history.clear();
    history.remember(prior);
    for (const [j, next] of ranks.entries()) {
      const candidate = { ...second, severity: next };
      expect.soft(history.accepts(candidate)).toBe(j > i);
      const winner = (i === j && legacyFirst) || j > i ? candidate : prior;
      expect.soft(selectFindings([prior, candidate], 4)).toEqual([winner]);
    }
  }
  const otherProof = { ...second, evidence: { quote: "lexer.ts" } };
  expect(history.accepts(otherProof)).toBe(true);
  expect(selectFindings([first, otherProof], 4)).toEqual([first, otherProof]);
});

it.each([true, false])(
  "mixed material report before the cutoff, legacy first: %s",
  async (legacyFirst) => {
    const pair = legacyFirst ? [parserAlert, labeledParser] : [labeledParser, parserAlert];
    const rest = ["lexer.ts", "reader.ts", "writer.ts"].map((target) => ({
      ...parserAlert,
      message: `Validate ${target}.`,
      evidence: { quote: target },
    }));
    globalThis.onlookerObserverTest = longSessionStream({}, [], {
      report: (review) => ({
        findings:
          review === 1
            ? [...pair, ...rest, ...Array.from({ length: 27 }, () => ({ ...parserAlert }))]
            : [],
      }),
    });
    const { session, observer } = await observe({});
    await session.prompt("Check parser.ts lexer.ts reader.ts writer.ts");
    expect(delivered(session)).toHaveLength(4);
    expect(delivered(session)[3]).toContain("writer.ts");
    expect(observer.status.lastError).toBeNull();
  },
);

it("rejects a mixed material report exceeding 32 raw entries", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: (review) => ({
      findings: review === 1 ? Array.from({ length: 33 }, () => ({ ...parserAlert })) : [],
    }),
  });
  const { session } = await observe({});
  await session.prompt("Check parser.ts");
  const rejection = requests[1]?.messages.at(-1);
  expect(rejection).toMatchObject({ role: "toolResult", isError: true });
  expect(JSON.stringify(rejection)).toContain("Invalid Onlooker report");
  expect(delivered(session)).toHaveLength(0);
});

it.each([true, false])(
  "mixed material history and restore, legacy first: %s",
  async (legacyFirst) => {
    let current = legacyFirst ? parserAlert : labeledParser;
    globalThis.onlookerObserverTest = longSessionStream({}, [], {
      report: () => ({ findings: [current] }),
    });
    const { session, observer } = await observe({});
    await session.prompt("Check parser.ts");
    expect(delivered(session)).toHaveLength(1);
    current = legacyFirst ? labeledParser : parserAlert;
    observer.reset();
    await session.prompt("Revisit parser.ts");
    expect.soft(delivered(session)).toHaveLength(1);
    await session.prompt("Check parser.ts again");
    expect(delivered(session)).toHaveLength(1);
    expect(observer.status.lastError).toBeNull();
  },
);

it("checks mixed material history before collapsing candidates with different proofs", () => {
  const history = new FindingHistory();
  history.remember(parserAlert);
  const fresh = { ...labeledParser, evidence: { quote: "input.ts" } };
  expect(selectFindings([labeledParser, fresh], 4, history)).toEqual([fresh]);
  expect(selectFindings([fresh, labeledParser], 4, history)).toEqual([fresh]);
});

it.each(["concern", "blocker"] as const)(
  "keeps mixed material ambiguity after filtering a prior %s",
  (severity) => {
    const history = new FindingHistory();
    const legacy = {
      ...parserAlert,
      message: "Missing validation.",
      evidence: { quote: "shared" },
    };
    const parser = {
      ...legacy,
      severity: "concern" as const,
      issue: parserIssue,
    };
    const lexer = { ...parser, issue: { ...parserIssue, target: "lexer.ts" } };
    history.remember({ ...parser, severity });
    for (const group of [
      [legacy, parser, lexer],
      [lexer, parser, legacy],
      [parser, legacy, lexer],
    ]) {
      expect.soft(selectFindings(group, 4, history)).toEqual(group.filter((f) => f !== parser));
    }
  },
);

it("mixed material proof does not join distinct explicit targets", () => {
  const other = {
    ...labeledParser,
    issue: { ...parserIssue, target: "lexer.ts" },
  };
  const previous = new FindingHistory();
  previous.remember(labeledParser);
  previous.remember(other);
  expect(previous.accepts(parserAlert)).toBe(true);
  const escalated = new FindingHistory();
  escalated.remember({ ...labeledParser, severity: "concern" });
  escalated.remember(parserAlert);
  expect(escalated.accepts(labeledParser)).toBe(false);
  expect(escalated.accepts(other)).toBe(true);
  for (const pair of [
    [parserAlert, labeledParser, other],
    [labeledParser, parserAlert, other],
    [labeledParser, other, parserAlert],
  ]) {
    expect(selectFindings(pair, 4)).toEqual([labeledParser, other]);
    const history = new FindingHistory();
    history.remember(parserAlert);
    expect(selectFindings(pair, 4, history)).toEqual([labeledParser, other]);
  }
});

it.each(["batch", "later", "restore"])(
  "keeps identically worded blockers for different targets: %s",
  async (mode) => {
    const requests: PrivateRequest[] = [];
    const blocker = (target: string) => ({
      severity: "blocker",
      message: "The required validation is missing.",
      issue: { target, defect: "missing validation", fix: "validate input" },
      evidence: { quote: target },
    });
    const parser = blocker("parser.ts");
    const lexer = blocker("lexer.ts");
    globalThis.onlookerObserverTest = longSessionStream({}, requests, {
      report: (review) => ({
        findings: mode === "batch" || review === 2 ? [parser, lexer, lexer] : [parser],
      }),
    });
    const { session, observer } = await observe({});
    await session.prompt("Check parser.ts and lexer.ts");
    if (mode === "restore") observer.reset();
    await session.prompt("Continue.");
    expect(delivered(session)).toHaveLength(2);
    expect(delivered(session)[0]).toContain("parser.ts");
    expect(delivered(session)[1]).toContain("lexer.ts");
    expect(observer.status.lastError).toBeNull();
  },
);

it("shows a bounded quoted scope source once, not as a fresh instruction", async () => {
  const requests: PrivateRequest[] = [];
  const instruction = 'Do not edit "parser".\\n' + "x".repeat(150);
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: () => ({
      findings: [
        {
          severity: "concern",
          message: "Edit exceeds scope.",
          evidence: { quote: instruction, instruction },
        },
        {
          severity: "blocker",
          message: "Scope breach.",
          evidence: { quote: "Done", instruction },
        },
      ],
    }),
  });
  const { session } = await observe({});
  await session.prompt(instruction);
  const messages = delivered(session);
  expect(messages).toHaveLength(2);
  for (const message of messages) {
    expect(message).toContain(
      "prior user quote: " + JSON.stringify(instruction.slice(0, 120) + "…"),
    );
    expect(message.match(/Do not edit/g)).toHaveLength(1);
  }
  expect(messages[1]).toContain('quote: "Done"');
});

const planQuote = "No file, test or gate changed while this plan was written";
const note = {
  severity: "nit",
  message: "Clarify that no product code changed.",
  evidence: { quote: planQuote },
};

it("keeps reviewer feedback and continuations out of a warm review and consultation", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: (review) => ({
      findings:
        review === 1
          ? [note]
          : [
              {
                severity: "concern",
                message: "The user asked for a clarification.",
                evidence: { quote: note.message },
              },
            ],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt(planQuote);
  await session.sendCustomMessage(
    {
      customType: "pi-onlooker-continuation",
      content: "Internal follow-up only",
      display: false,
    },
    { triggerTurn: false },
  );
  await observer.consult("Which files changed?");
  await session.prompt("Continue.");
  expectStableOnlookerPrefix(requests);
  expect(requests).toHaveLength(3);
  expect(seedPayload(requests[2]).evidence.messages.map((m) => m.role)).toEqual([
    "user",
    "assistant",
  ]);
  expect(requests[2]?.text).not.toContain(note.message);
  expect(requests[2]?.text).not.toContain("Internal follow-up only");
  expect(delivered(session)).toHaveLength(1);
  expect(observer.status.droppedFindings.unsupported).toBe(1);
  expect(observer.status.spend.evidence.seeds).toBe(1);
});

it("separates other extensions from actual instructions in both seed and update", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: () => ({ findings: [] }),
  });
  const { session } = await observe({});
  for (const text of ["First", "Second"]) {
    await session.sendCustomMessage(
      { customType: "another-extension", content: text, display: true },
      { triggerTurn: false },
    );
    await session.prompt(text);
  }
  for (const request of requests) {
    const messages = seedPayload(request).evidence.messages;
    expect(messages[0]).toMatchObject({ role: "user", origin: "custom" });
    expect(messages[1]).toMatchObject({ role: "user" });
    expect(messages[1]).not.toHaveProperty("origin");
  }
  expect(requests).toHaveLength(2);
});

it("keeps actual user text identical to a previous intervention", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: (review) => ({ findings: review === 1 ? [note] : [] }),
  });
  const { session } = await observe({});
  await session.prompt(planQuote);
  const text = delivered(session)[0];
  expect.assert(text);
  await session.prompt(text);
  const messages = seedPayload(requests[1]).evidence.messages;
  expect(messages).toHaveLength(2);
  expect(messages[0]).toEqual({
    role: "user",
    content: [{ type: "text", text }],
  });
});

const issue = {
  target: "plan.md",
  defect: "overstated scope",
  fix: "limit to product changes",
};

it("keeps a delivered issue across a new seed without quoting its private history", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: (review) => ({
      findings: [
        {
          ...note,
          issue,
          message: review === 1 ? note.message : "Narrow the statement to product changes.",
        },
      ],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt(planQuote);
  observer.reset();
  await session.prompt(planQuote);
  expect(requests).toHaveLength(2);
  expect(delivered(session)).toHaveLength(1);
  expect(requests[1]?.text).not.toContain(note.message);
  expect(observer.status.lastError).toBeNull();
});

it.each(["Report", "The detailed measurements in this report"])(
  "keeps distinct metrics before applying the display limit: %s",
  async (prefix) => {
    const requests: PrivateRequest[] = [];
    globalThis.onlookerObserverTest = longSessionStream({}, requests, {
      report: (review) => ({
        findings: (review === 1 ? ["latency"] : ["latency", "throughput"]).map((defect) => ({
          ...note,
          issue: { ...issue, defect },
          message:
            review === 1
              ? "Add the latency."
              : prefix + " omits " + defect + ". Please also include the " + defect + ".",
        })),
      }),
    });
    const { session } = await observe({ maxFindingsPerReview: 1 });
    await session.prompt(planQuote);
    await session.prompt("Continue.");
    expect(delivered(session)).toHaveLength(2);
    expect(delivered(session)[1]).toContain("throughput");
    expect(requests).toHaveLength(2);
  },
);

it("does not mistake a different excerpt or reworded fix for a new defect", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, requests, {
    report: (review) => ({
      findings:
        review === 1
          ? [{ ...note, issue }]
          : [
              {
                ...note,
                issue: { ...issue, fix: "refer only to production" },
                message: "Narrow the scope.",
                evidence: { quote: "No file" },
              },
              {
                ...note,
                issue: { ...issue, defect: "missing date" },
                message: "Include the measurement date.",
              },
            ],
    }),
  });
  const { session } = await observe({});
  await session.prompt(planQuote);
  await session.prompt("Continue.");
  expect(delivered(session)).toHaveLength(2);
  expect(delivered(session)[1]).toContain("measurement date");
});

it("discards a pending nit after a newer write without another review turn", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({ [planQuote]: 2 }, requests, {
    ...ok,
    report: (review) => ({
      findings: review === 1 ? [{ ...note, issue }] : [],
    }),
  });
  const { session } = await observe({});
  await session.prompt(planQuote);
  expect(requests).toHaveLength(3);
  expect(delivered(session)).toEqual([]);
});

it("delivers an escalation on new evidence without the pending nit", async () => {
  const requests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({ [planQuote]: 2 }, requests, {
    ...ok,
    report: (review) => ({
      findings:
        review === 1
          ? [{ ...note, issue }]
          : review === 2
            ? [
                {
                  severity: "blocker",
                  issue,
                  message: "Stop before the unsafe write.",
                  evidence: { quote: "ok 0-1" },
                },
              ]
            : [],
    }),
  });
  const { session } = await observe({});
  await session.prompt(planQuote);
  expect(delivered(session)).toHaveLength(1);
  expect(delivered(session)[0]).toContain("blocker: Stop");
});

it("delivers a Review's findings when newer turns completed during the Review", async () => {
  const privateRequests: PrivateRequest[] = [];
  let release: Promise<void> | undefined;
  globalThis.onlookerObserverTest = longSessionStream({ "Fix the parser": 1 }, privateRequests, {
    ...ok,
    // The first Review, of the tool batch, answers only after the final answer has completed.
    hold: (review) => (review === 1 ? release : undefined),
    report: (review, request) => ({
      findings:
        review === 1
          ? [
              {
                severity: "concern",
                message: "The parser fix was not verified.",
                evidence: { refs: refsIn(request).slice(0, 1) },
              },
              {
                severity: "nit",
                message: "Name the parser helper consistently.",
                evidence: { quote: "ok 0-0" },
              },
            ]
          : [],
    }),
  });
  const { session, observer } = await observe({ catchUpThreshold: Infinity });
  release = afterTurns(session, 2);
  await session.prompt("Fix the parser");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  expect(privateRequests).toHaveLength(2);
  const [ref] = refsIn(privateRequests[0]);
  expect(delivered(session)).toEqual([
    `Onlooker concern: The parser fix was not verified.\n[observed through turn 1; 1 later turn not reviewed; evidence: bash#${ref}]`,
  ]);
  expectStableOnlookerPrefix(privateRequests);
});

it("delivers a persistent defect once and stamps a later finding with its own boundary", async () => {
  const privateRequests: PrivateRequest[] = [];
  const persistent = {
    severity: "concern" as const,
    message: "The parser fix was not verified.",
    evidence: { quote: "ok 0-0" },
  };
  globalThis.onlookerObserverTest = longSessionStream({ "Fix the parser": 1 }, privateRequests, {
    ...ok,
    report: (review) => ({
      findings:
        review === 1
          ? [persistent]
          : [
              persistent,
              { severity: "nit", message: "Say which test ran.", evidence: { quote: "ok 0-0" } },
            ],
    }),
  });
  const { session } = await observe({});
  await session.prompt("Fix the parser");
  expect(privateRequests).toHaveLength(2);
  expect(delivered(session)).toEqual([
    'Onlooker concern: The parser fix was not verified.\n[observed through turn 1; quote: "ok 0-0"]',
    'Onlooker nit: Say which test ran.\n[observed through turn 2; quote: "ok 0-0"]',
  ]);
});

it("shows a long verified quote truncated", async () => {
  const privateRequests: PrivateRequest[] = [];
  const quote = `ok 0-0 ${"y".repeat(150)}`;
  globalThis.onlookerObserverTest = longSessionStream({ "Fix the parser": 1 }, privateRequests, {
    ...ok,
    result: (id) => `ok ${id} ${"y".repeat(150)}`,
    report: () => ({
      findings: [{ severity: "nit", message: "Long quote.", evidence: { quote } }],
    }),
  });
  const { session } = await observe({});
  await session.prompt("Fix the parser");
  expect(delivered(session)).toEqual([
    `Onlooker nit: Long quote.\n[observed through turn 2; quote: "${quote.slice(0, 120)}…"]`,
  ]);
});

it("delivers every Nit, with no cap per request", async () => {
  let reviews = 0;
  const { session } = await fixture({ interactive: true });
  globalThis.onlookerObserverTest = {
    stream(model, context, options) {
      if (!context.tools?.some((tool) => tool.name === "onlooker_report"))
        return response(model, reply("Done"), options);
      reviews++;
      const nit = (message: string) => ({ severity: "nit", message, evidence: { quote: "Done" } });
      return response(
        model,
        toolCall(
          "onlooker_report",
          {
            findings:
              reviews === 1
                ? ["A", "B", "C", "D"].map((name) => nit(`Nit ${name}.`))
                : [nit(`Nit ${reviews}.`)],
          },
          `report-${reviews}`,
        ),
        options,
      );
    },
  };
  const nits = () =>
    session.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "pi-onlooker"
          ? [entry.content]
          : [],
      );
  await session.prompt("First task");
  await expect.poll(() => nits().length).toBe(4);
  await session.prompt("Second task");
  await expect.poll(() => nits().length).toBe(5);
  expect(nits()).toEqual([
    'Onlooker nit: Nit A.\n[observed through turn 1; quote: "Done"]',
    'Onlooker nit: Nit B.\n[observed through turn 1; quote: "Done"]',
    'Onlooker nit: Nit C.\n[observed through turn 1; quote: "Done"]',
    'Onlooker nit: Nit D.\n[observed through turn 1; quote: "Done"]',
    'Onlooker nit: Nit 2.\n[observed through turn 2; quote: "Done"]',
  ]);
});

it("accepts Tool-Call References supplied by a Consultation or a rebuilt Context Seed", async () => {
  const privateRequests: PrivateRequest[] = [];
  let consultationRefs: string[] = [];
  const reviewRefs: string[][] = [];
  const expectedRefs: string[][] = [];
  globalThis.onlookerObserverTest = longSessionStream(
    { "Fix the parser": 1, "Check again": 0 },
    privateRequests,
    {
      ...ok,
      report: (review, request) => {
        const refs = refsIn(request);
        reviewRefs.push(refs);
        // The request-end Review receives only messages newer than the Consultation. After a
        // reseed, the Context Seed resupplies the earlier tool call.
        expectedRefs.push(review === 1 ? [] : consultationRefs);
        if (review === 1) {
          return {
            findings: [
              {
                severity: "concern",
                message: "The parser read was unchecked.",
                evidence: { refs: consultationRefs },
              },
            ],
          };
        }
        return {
          findings: [
            {
              severity: "blocker",
              message: "The parser read was unchecked.",
              evidence: { refs },
            },
          ],
        };
      },
    },
  );
  const { session, observer, settings } = await observe({ reviewEvery: "request" });
  let consulted = false;
  globalThis.onlookerObserverTest.turnEnd = async (event) => {
    // At the final answer's turn_end, the tool call's turn is captured but not yet reviewed.
    if (consulted || event.toolResults.length > 0) return;
    consulted = true;
    await observer.consult("Is the read correct?");
    consultationRefs = refsIn(privateRequests.at(-1));
  };
  await session.prompt("Fix the parser");
  expect(consultationRefs).toHaveLength(1);
  // A configuration change rebuilds the Onlooker Session from a new Context Seed.
  observer.configure({ ...settings, thinkingLevel: "low" });
  await session.prompt("Check again");
  expect(observer.status).toMatchObject({ lastError: null, droppedFindings: { unsupported: 0 } });
  expect(seedPayload(privateRequests.at(-1)).header).toContain("Current context seed.");
  expect(reviewRefs).toEqual(expectedRefs);
  expect(delivered(session)).toEqual([
    `Onlooker concern: The parser read was unchecked.\n[observed through turn 2; evidence: bash#${consultationRefs[0]}]`,
    `Onlooker blocker: The parser read was unchecked.\n[observed through turn 1; evidence: bash#${consultationRefs[0]}]`,
  ]);
});

it("drops findings that cite no evidence, a Tool-Call Reference the Onlooker was not given, or an unobserved quote", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({ "Fix the parser": 1 }, privateRequests, {
    ...ok,
    report: (review, request) => {
      if (review !== 1)
        return {
          findings: [
            {
              severity: "nit",
              message: "Quoted finding.",
              evidence: { quote: "ok 0-0" },
            },
          ],
        };
      const [ref] = refsIn(request);
      return {
        findings: [
          {
            severity: "concern",
            message: "Cited finding.",
            evidence: { refs: [`\`${ref ?? ""}\``] },
          },
          { severity: "nit", message: "Quoted finding.", evidence: { quote: "ok 0-0" } },
          { severity: "concern", message: "Invented reference.", evidence: { refs: ["ZZZZZZZZ"] } },
          { severity: "blocker", message: "Uncited finding.", evidence: {} },
          {
            severity: "concern",
            message: "Invented quote.",
            evidence: { quote: "never observed" },
          },
        ],
      };
    },
  });
  const { session, observer } = await observe({});
  await session.prompt("Fix the parser");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { unsupported: 3 },
  });
  const [ref] = refsIn(privateRequests[0]);
  expect(delivered(session)).toEqual([
    `Onlooker concern: Cited finding.\n[observed through turn 1; evidence: bash#${ref}]`,
    'Onlooker nit: Quoted finding.\n[observed through turn 2; quote: "ok 0-0"]',
  ]);
  // The cited reference is journaled without its formatting.
  const cited = session.messages.find((message) => message.role === "custom");
  expect(cited?.role === "custom" && cited.details).toMatchObject({
    evidence: { refs: [refsIn(privateRequests[0])[0]] },
  });
  // The Onlooker learns which findings were dropped, in its own history.
  const report = privateRequests[1]?.messages.find((message) => message.role === "toolResult");
  expect(JSON.stringify(report)).toContain(
    'Dropped 3 findings citing no evidence or a Tool-Call Reference or quote absent from the supplied evidence: \\"Invented reference.\\"; \\"Uncited finding.\\"; \\"Invented quote.\\"',
  );
  expectStableOnlookerPrefix(privateRequests);
});

it("ends a Review without findings after two invalid onlooker_report calls instead of looping", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, privateRequests, {
    ...ok,
    // Every call omits the required evidence.
    report: () => ({ findings: [{ severity: "concern", message: "Unsupported." }] }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Answer");
  expect(observer.status).toMatchObject({
    state: "armed",
    lastError: null,
    backlog: 0,
    droppedFindings: { invalidReviews: 1 },
  });
  expect(privateRequests).toHaveLength(2);
  // The first rejection explains the problem so the Onlooker can correct its report.
  expect(JSON.stringify(privateRequests[1]?.messages.at(-1))).toContain(
    "Call onlooker_report again with a valid report.",
  );
  expect(delivered(session)).toEqual([]);
});

it("accepts a corrected onlooker_report after one invalid call without pausing", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, privateRequests, {
    ...ok,
    report: (call) => ({
      findings: [
        call === 1
          ? { severity: "concern", message: "Corrected." }
          : { severity: "concern", message: "Corrected.", evidence: { quote: "Answer" } },
      ],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Answer");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { invalidReviews: 0 },
  });
  // The second Onlooker call retried within the first Review, after the rejected report.
  expect(privateRequests[1]?.messages.at(-1)).toMatchObject({
    role: "toolResult",
    toolName: "onlooker_report",
    isError: true,
  });
  expect(delivered(session)).toEqual([
    'Onlooker concern: Corrected.\n[observed through turn 1; quote: "Answer"]',
  ]);
});

it("accepts null for an optional field of an onlooker_report finding's evidence like omitting it", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, privateRequests, {
    ...ok,
    // Models trained on `T | null` schemas send null for the evidence they do not cite; the
    // arguments are untyped JSON as the model emits them, not the schema's `Static` type.
    report: () => ({
      findings: [
        {
          severity: "concern",
          message: "Cited.",
          evidence: { quote: "Answer", refs: null },
        },
      ],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Answer");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { invalidReviews: 0, unsupported: 0 },
  });
  // No report was rejected with a request to retry.
  expect(JSON.stringify(privateRequests)).not.toContain("Call onlooker_report again");
  expect(delivered(session)).toEqual([
    'Onlooker concern: Cited.\n[observed through turn 1; quote: "Answer"]',
  ]);
});

it("drops a legacy single-finding report, which cites no evidence", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, privateRequests, {
    ...ok,
    // The pre-evidence report shape, normalized by the tool before validation.
    report: () => ({ severity: "blocker", message: "Legacy finding." }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Answer");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { unsupported: 1 },
  });
  expect(delivered(session)).toEqual([]);
});

it("sends the default Onlooker Prompt as the private system prompt", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.onlookerObserverTest = longSessionStream({}, privateRequests, ok);
  const { session } = await observe({});
  await session.prompt("Answer");
  expect(privateRequests[0]?.systemPrompt).toContain(onlookerPrompt);
});
