import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { command, hasResult } from "./evidence.js";
import { parseObjective, validLine } from "./objective.js";

const line = Type.String({ minLength: 1, maxLength: 2000, pattern: "^[^\\p{Cc}\\p{Zl}\\p{Zp}]+$" });
const proof = { text: line, ref: Type.Optional(line), stale: Type.Optional(Type.Literal(true)) };
const schema = Type.Object({
  status: Type.Enum(["active", "paused", "blocked", "complete"]),
  reason: Type.Optional(line),
  objective: Type.Optional(line),
  constraints: Type.Array(line, { maxItems: 32, uniqueItems: true }),
  checks: Type.Array(
    Type.Object({
      ...proof,
      callId: Type.Optional(line),
      exitCode: Type.Optional(Type.Literal(0)),
      confirmed: Type.Optional(Type.Literal(true)),
    }),
    {
      maxItems: 32,
    },
  ),
  items: Type.Array(Type.Object({ ...proof, evidence: Type.Optional(line) }), {
    minItems: 1,
    maxItems: 32,
  }),
  budget: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  used: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  lastTool: Type.Optional(line),
});
export type Goal = Type.Static<typeof schema>;

function validChecks(goal: Goal, branch: readonly SessionEntry[]) {
  if (new Set(goal.checks.map((c) => c.text)).size !== goal.checks.length) return false;
  return goal.checks.every((check) => {
    if (!!check.ref !== !!check.callId) return false;
    const expected = command(check.text);
    if (expected === undefined) return validConfirmation(check, goal.status === "complete");
    if (!/^`[^`]+`$/.test(check.text) || !expected.trim() || check.confirmed) return false;
    if (!check.ref) return goal.status !== "complete" && !check.stale;
    if (goal.status === "complete" && check.stale) return false;
    return hasResult(branch, check.ref, expected, check.callId);
  });
}

function validConfirmation(check: Goal["checks"][number], complete: boolean) {
  return !check.text.includes("`") && !check.ref && !check.stale && !!check.confirmed === complete;
}

function consistent(state: Goal) {
  if ((state.status === "complete") !== state.items.every((item) => !!item.evidence)) return false;
  if ((state.status === "blocked" || state.status === "paused") !== !!state.reason) return false;
  return !!state.objective || (!state.constraints.length && !state.checks.length);
}

function validItem(item: Goal["items"][number], branch: readonly SessionEntry[]) {
  if (item.text !== item.text.trim() || item.evidence !== item.evidence?.trim()) return false;
  if (!item.ref) return !item.stale;
  return !!item.evidence && hasResult(branch, item.ref);
}

export function restore(data: unknown, branch: readonly SessionEntry[] = []): Goal | undefined {
  if (!data || typeof data !== "object") return;
  const state: unknown = { constraints: [], checks: [], ...data };
  if (!Value.Check(schema, state)) return;
  if (!consistent(state)) return;
  if (!state.items.every((item) => validItem(item, branch)) || !validChecks(state, branch)) return;
  // Pi does not persist structuredContent. Older snapshots can prove launch but not completion.
  const unproven = (check: Goal["checks"][number]) => check.ref && check.exitCode === undefined;
  if (state.checks.some(unproven)) {
    if (state.status === "complete") return;
    state.checks = state.checks.map((check) => (unproven(check) ? { text: check.text } : check));
  }
  return state;
}

export function budget(value: string) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1)
    throw new Error("Use a positive integer token budget.");
  return n;
}

export function create(input: string): Goal {
  const match = /^--budget\s+(\S+)\s+([\s\S]+)$/.exec(input);
  if (input.startsWith("--") && !match) throw new Error("Use /goal --budget N objective");
  const { deliverables, checks, ...objective } = parseObjective(match?.[2] ?? input);
  return {
    ...objective,
    status: "active",
    items: deliverables.map((text) => ({ text })),
    checks: checks.map((text) => ({ text })),
    used: 0,
    budget: match?.[1] ? budget(match[1]) : 200000,
  };
}

export function record(goal: Goal, item: number, evidence: string, ref?: string): Goal {
  if (!validLine(evidence)) throw new Error("Give a concrete result or blocker on one line.");
  if (item === 0) return { ...goal, status: "blocked", reason: evidence };
  const current = goal.items[item - 1];
  if (!current || current.evidence) throw new Error("Choose an open item by number.");
  const items = goal.items.with(item - 1, { ...current, evidence, ...(ref ? { ref } : {}) });
  if (!items.every((i) => i.evidence)) return { ...goal, items };
  if (goal.checks.some((c) => command(c.text) && (!c.ref || c.stale)))
    throw new Error(
      "Run each pending command check separately before the final report, or report a blocker.",
    );
  return { ...goal, items, status: "complete" };
}

export function summary(goal: Goal) {
  let count = 0;
  for (const item of goal.items) if (item.evidence) count++;
  return `Goal ${goal.status} ${count}/${goal.items.length} · ${goal.used}/${goal.budget} tokens`;
}

function checkStatus(check: Goal["checks"][number]) {
  if (check.ref) return `${check.stale ? "stale" : "verified"} #${check.ref}`;
  if (check.confirmed) return "confirmed by user";
  return command(check.text) ? "pending" : "needs confirmation";
}

function itemStatus(item: Goal["items"][number]) {
  if (!item.evidence) return "open";
  const level = item.ref ? `${item.stale ? "stale" : "observed"} #${item.ref}` : "reported";
  return `${level}: ${item.evidence}`;
}

function requirements(goal: Goal) {
  const lines: string[] = [];
  if (goal.objective) lines.push(`Objective: ${goal.objective}`);
  if (goal.constraints.length) lines.push("Permanent constraints:", ...goal.constraints);
  if (goal.checks.length)
    lines.push("Checks:", ...goal.checks.map((check) => `${check.text} [${checkStatus(check)}]`));
  return lines;
}

export function details(goal: Goal) {
  const lines = [summary(goal), ...requirements(goal)];
  if (goal.reason) lines.push(goal.reason);
  goal.items.forEach((item, i) => lines.push(`${i + 1}. ${item.text} [${itemStatus(item)}]`));
  if (goal.lastTool) lines.push(`Last successful tool (not proof of completion): ${goal.lastTool}`);
  if (goal.status === "paused" || goal.status === "blocked")
    lines.push(
      goal.used >= goal.budget
        ? "Next: raise /goal budget N, then /goal resume."
        : "Next: resolve the issue, then /goal resume.",
    );
  return lines.join("\n");
}

export function instruction(goal: Goal) {
  const lines = [summary(goal), ...requirements(goal), "Open deliverables:"];
  let remaining = 8000;
  for (const [index, item] of goal.items.entries()) {
    if (item.evidence) continue;
    if (!goal.objective && remaining < item.text.length) {
      lines.push("More items follow after these reports.");
      break;
    }
    lines.push(`${index + 1}. ${item.text}`);
    remaining -= item.text.length;
  }
  if (goal.checks.length)
    lines.push(
      "Backticks require a successful exact bash command in a separate turn. Never bypass approvals. Prose checks require user confirmation at the last report.",
    );
  lines.push(
    "Respect user instructions and approval boundaries. Call goal once per open item with its number and concrete evidence. If blocked or waiting for input, call goal with item 0 and explain why. Do not invent evidence or repeat failed actions. Summarize before the final report or blocker: it ends the run immediately.",
  );
  return lines.join("\n");
}
