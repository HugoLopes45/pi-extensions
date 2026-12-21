import { expect, it } from "vitest";

import { trackRepetition } from "../src/continuation.js";

it("counts denied status calls across different tools until a valid report", () => {
  const observe = trackRepetition();
  const status = () => observe("goal_status", {}, [], true);
  expect(status()).toBeUndefined();
  observe("read", { path: "a" }, [], false);
  expect(status()).toBeUndefined();
  observe("read", { path: "b" }, [], false);
  expect(status()).toBe("warn");
  observe("read", { path: "c" }, [], false);
  expect(status()).toBe("pause");
  observe("goal", { item: 1 }, [], false);
  expect(status()).toBeUndefined();
});

it("ignores nested object order but preserves array order and values", () => {
  const observe = trackRepetition();
  const call = (options: object) =>
    observe("read", { options: [options] }, [{ text: "same" }], false);
  expect(call({ a: 1, b: [1, 2] })).toBeUndefined();
  expect(call({ b: [1, 2], a: 1 })).toBeUndefined();
  expect(call({ a: 1, b: [1, 2] })).toBe("warn");
  expect(call({ a: 1, b: [2, 1] })).toBeUndefined();
  expect(call({ a: 1, b: [2, 1] })).toBeUndefined();
  expect(call({ a: 2, b: [2, 1] })).toBeUndefined();
});

it("pauses on the third consecutive invalid goal report", () => {
  const check = trackRepetition();
  expect(check("goal", { item: 1 }, "failed", true)).toBeUndefined();
  expect(check("goal", { item: 2 }, "failed", true)).toBeUndefined();
  expect(check("goal", { item: 3 }, "failed", true)).toBe("pause");
});

it("counts only invalid reports since the last successful report", () => {
  const check = trackRepetition();
  check("goal", {}, "failed", true);
  check("goal", {}, "failed", true);
  expect(check("goal", {}, "reported", false)).toBeUndefined();
  expect(check("goal", {}, "failed", true)).toBeUndefined();
  expect(check("goal", {}, "failed", true)).toBeUndefined();
  expect(check("goal", {}, "failed", true)).toBe("pause");
});

it("warns then pauses for three and four identical non-goal errors", () => {
  const check = trackRepetition();
  const observe = () => check("shell", { command: "false" }, "failed", true);
  expect(observe()).toBeUndefined();
  expect(observe()).toBeUndefined();
  expect(observe()).toBe("warn");
  expect(observe()).toBe("pause");
});

it("detects repeated multi-tool cycles in call order", () => {
  const check = trackRepetition();
  const calls = [
    ["read", { path: "a" }, "same"],
    ["edit", { path: "a" }, "same"],
  ] as const;
  const results: Array<"warn" | "pause" | undefined> = [];
  for (let cycle = 0; cycle < 4; cycle++) {
    for (const [name, input, output] of calls) results.push(check(name, input, output, false));
  }
  expect(results).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "warn",
    undefined,
    "pause",
  ]);
});

it("does not flag changing inputs, outputs, or paths in productive work", () => {
  const check = trackRepetition();
  for (let i = 0; i < 100; i++) {
    expect(check("read", { path: `file-${i}` }, `result-${i}`, false)).toBeUndefined();
  }
});

it("does not mistake alternating tool names with distinct results for repetition", () => {
  const check = trackRepetition();
  for (let i = 0; i < 20; i++) {
    expect(check(i % 2 === 0 ? "read" : "write", { index: i }, i, false)).toBeUndefined();
  }
});
it("detects repeated cycles of three and four tool results", () => {
  for (const period of [3, 4]) {
    const check = trackRepetition();
    const results = Array.from({ length: period * 4 }, (_, i) =>
      check(`tool-${i % period}`, { path: `path-${i % period}` }, i % period, false),
    );
    expect(results.indexOf("warn")).toBe(period * 3 - 1);
    expect(results.indexOf("pause")).toBe(period * 4 - 1);
  }
});
