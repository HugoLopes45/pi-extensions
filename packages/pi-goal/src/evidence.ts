import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import type { Goal } from "./goal.js";

export function command(text: string) {
  return text.startsWith("`") ? text.slice(1, -1) : undefined;
}

export function observeCommand(goal: Goal, value: string, ref: string, callId: string): Goal {
  const index = goal.checks.findIndex((check) => command(check.text) === value);
  const check = goal.checks[index];
  if (!check) return goal;
  return {
    ...goal,
    checks: goal.checks.with(index, { text: check.text, ref, callId, exitCode: 0 }),
  };
}

export function invalidate(goal: Goal): Goal {
  const fresh = (proof: { ref?: string; stale?: boolean }) => proof.ref && !proof.stale;
  if (!goal.checks.some(fresh) && !goal.items.some(fresh)) return goal;
  return {
    ...goal,
    checks: goal.checks.map((c) => (fresh(c) ? { ...c, stale: true } : c)),
    items: goal.items.map((i) => (fresh(i) ? { ...i, stale: true } : i)),
  };
}

// A session entry ID identifies the result. The call ID alone can repeat across requests.
export function hasResult(
  branch: readonly SessionEntry[],
  ref: string,
  expected?: string,
  callId?: string,
) {
  const index = branch.findLastIndex((e) => e.id === ref);
  const entry = branch[index];
  if (entry?.type !== "message" || entry.message.role !== "toolResult") return false;
  const result = entry.message;
  if (result.isError || result.toolName === "goal") return false;
  if (!expected) return true;
  if (result.toolName !== "bash" || callId !== result.toolCallId) return false;
  return matchesCommand(branch, index, result.toolCallId, expected);
}

function matchesCommand(
  branch: readonly SessionEntry[],
  index: number,
  id: string,
  expected: string,
) {
  for (let i = index - 1; i >= 0; i--) {
    const e = branch[i];
    if (e?.type !== "message" || e.message.role === "toolResult") continue;
    return (
      e.message.role === "assistant" &&
      e.message.content.some(
        (c) =>
          c.type === "toolCall" &&
          c.id === id &&
          c.name === "bash" &&
          c.arguments.command === expected,
      )
    );
  }
  return false;
}
