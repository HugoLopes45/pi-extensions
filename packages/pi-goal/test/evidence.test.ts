import { expect, it } from "vitest";

import { invalidate, observeCommand } from "../src/evidence.js";
import { create, record, restore, details } from "../src/goal.js";

it("binds checks only to the exact successful command and stales their references after edits", () => {
  const goal = create("Ship\nChecks:\n- `pnpm test`");
  expect(observeCommand(goal, "pnpm test:other", "a", "first")).toBe(goal);
  const checked = observeCommand(goal, "pnpm test", "b", "second");
  expect(details(checked)).toContain("verified #b");
  const changed = invalidate(checked);
  expect(details(changed)).toContain("stale #b");
  expect(() => record(changed, 1, "Passed")).toThrow(/check/i);
  const next = observeCommand(changed, "pnpm test", "c", "third");
  expect(record(next, 1, "Passed").status).toBe("complete");
  expect(restore(next)).toBeUndefined();
});

it("keeps reported text after invalidating an observation without calling it verified", () => {
  const goal = record(create("First\nSecond"), 1, "Opened file", "abc");
  expect(details(goal)).toContain("observed #abc");
  const changed = details(invalidate(goal));
  expect(changed).toContain("stale #abc");
  expect(changed).toContain("Opened file");
  expect(changed).not.toContain("verified");
});
