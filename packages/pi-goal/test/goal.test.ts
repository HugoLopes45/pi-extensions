import { expect, it } from "vitest";

import { create, details, instruction, record, restore } from "../src/goal.js";

it("retains the objective and constraints while dropping completed work from requests", () => {
  const goal = create(
    "--budget 321 Migrate CSV\nConstraints:\n- Preserve the API\nDeliverables:\n- Parse quotes\n- Update callers\nChecks:\n- `pnpm test`",
  );
  const next = record(goal, 1, "A private result");
  expect(goal.items[0]?.evidence).toBeUndefined();
  const prompt = instruction(next);
  expect(prompt).toContain("Migrate CSV");
  expect(prompt).toContain("Preserve the API");
  expect(prompt).toContain("2. Update callers");
  expect(prompt).not.toContain("A private result");
  expect(prompt).not.toContain("Parse quotes");
  expect(next.budget).toBe(321);
  expect(restore(next)).toEqual(next);
});

it("keeps all legacy items inspectable while bounding the live request", () => {
  const goal = create(Array.from({ length: 32 }, (_, i) => `${i}:${"a".repeat(1996)}`).join("\n"));
  expect(instruction(goal).length).toBeLessThan(10000);
  expect(details(goal)).toContain("32. 31:");
  expect(
    restore({ status: "active", used: 3, budget: 10, items: [{ text: "Legacy" }] }),
  ).toMatchObject({ items: [{ text: "Legacy" }], checks: [], constraints: [] });
});

it("rejects inconsistent snapshots instead of guessing at completion", () => {
  const goal = create("Review code");
  for (const invalid of [
    { status: "complete" },
    { status: "blocked" },
    { items: [{ text: "Bad", ref: "x" }] },
    { items: [{ text: "Bad", evidence: "  " }] },
    { used: Number.MAX_SAFE_INTEGER + 1 },
    { checks: [{ text: "`test`", confirmed: true }] },
  ]) {
    expect(restore({ ...goal, ...invalid })).toBeUndefined();
  }
});

it("keeps a claim distinct from a checked command and a human confirmation", () => {
  const original = create("Review\nChecks:\n- `pnpm test`\n- No UI regressions");
  expect(() => record(original, 1, "All tests passed")).toThrow(/check/i);
  const report = record(create("Review"), 1, "All tests passed");
  expect(details(report)).toContain("reported");
  expect(details(report)).not.toContain("verified");
  expect(
    details({ ...original, status: "paused", used: 200001, reason: "Budget reached" }),
  ).toContain("/goal budget");
});
