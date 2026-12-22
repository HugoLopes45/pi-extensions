import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, type FauxResponseStep } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished, vi } from "vitest";

import { SharedCooldowns } from "../src/shared.ts";
import { failure, HOUR, http, last, start } from "./session.ts";

const directory = () => mkdtempSync(join(tmpdir(), "hl-fallback-shared-"));
const DAY = 24 * HOUR;
const answers = () => Array.from({ length: 5 }, () => fauxAssistantMessage("ok"));
const missing = '404 {"error":{"code":"model_not_found","message":"no such model"}}';

async function pair(step: FauxResponseStep, settings = {}) {
  const first = await start({ settings, mode: "print" });
  const second = await start({
    settings,
    mode: "print",
    agentDir: first.agentDir,
  });
  first.fauxes.alpha.setResponses([step]);
  second.fauxes.alpha.setResponses(answers());
  for (const { fauxes } of [first, second]) fauxes.beta.setResponses(answers());
  await first.session.prompt("Work");
  expect(last(first.session).provider).toBe("beta");
  return { first, second };
}

it.each([
  ["a spent quota", failure("insufficient_quota"), {}, "beta"],
  [
    "a spent quota with sharing off",
    failure("insufficient_quota"),
    { shareCooldowns: false },
    "alpha",
  ],
  ["bad credentials", failure("401 invalid api key"), {}, "alpha"],
  ["an unknown model", http(404, {}, missing), {}, "alpha"],
  ["an overload", http(529, { "retry-after": "90" }, "overloaded"), {}, "alpha"],
])("shares only what applies to other sessions: %s", async (_name, step, settings, provider) => {
  const { second } = await pair(step, settings);
  await second.session.prompt("Work");
  expect(last(second.session).provider).toBe(provider);
});

it("tries one guessed quota again at a new prompt and frees it for every session", async () => {
  const { session, fauxes, served, agentDir } = await start({
    chain: ["alpha/m", "beta/m"],
  });
  const quota = failure("insufficient_quota");
  const blocks = () => readdirSync(join(agentDir, "hl-fallback-cooldowns"));
  fauxes.alpha.setResponses([quota, quota, ...answers()]);
  fauxes.beta.setResponses([quota, quota]);
  await session.prompt("Work");
  expect(served()).toEqual([1, 1, 0]);
  await session.prompt("Still no credit");
  expect(last(session).error).toContain("no model left");
  expect(served().reduce((sum, calls) => sum + calls)).toBe(3);
  while (last(session).stop === "error" && (served()[0] ?? 0) < 4)
    await session.prompt("Credit added");
  expect(last(session)).toMatchObject({ provider: "alpha", text: "ok" });
  expect(blocks()).toHaveLength(2);
});

it("follows an announced reset instead of an earlier guess", async () => {
  const { session, fauxes, served } = await start({
    chain: ["alpha/m"],
    settings: { waitForUsageReset: true },
  });
  fauxes.alpha.setResponses([
    failure("insufficient_quota"),
    http(429, { "retry-after": "1" }, "insufficient_quota"),
    ...answers(),
  ]);
  await session.prompt("Work");
  await session.prompt("Again");
  expect(last(session)).toMatchObject({ provider: "alpha", text: "ok" });
  expect(served()).toEqual([3, 0, 0]);
});

it.each([
  ["guess first", [false, true]],
  ["reset first", [true, false]],
])("prefers an announced reset to a longer guess, %s", (_name, order) => {
  const shared = new SharedCooldowns(directory());
  const now = Date.now();
  for (const reset of order) shared.add("a/m", now + (reset ? 1 : 2) * HOUR, reset);
  expect(shared.find("a/m")).toMatchObject({ until: now + HOUR, reset: true });
});

it.each([
  ["a quota with an announced reset", http(429, { "retry-after": "7200" }, "insufficient_quota")],
  ["rejected credentials", failure("401 invalid api key")],
])("does not try %s early", async (_name, step) => {
  const { session, fauxes, served } = await start({ chain: ["alpha/m"] });
  fauxes.alpha.setResponses([step, ...answers()]);
  await session.prompt("Work");
  await session.prompt("Again");
  expect(last(session).error).toContain("no model left");
  expect(served()).toEqual([1, 0, 0]);
});

it("clears a shared quota for every running session", async () => {
  const { first, second } = await pair(failure("insufficient_quota"));
  await second.session.prompt("/fallback reset");
  first.fauxes.alpha.setResponses(answers());
  await first.session.prompt("Work");
  expect(last(first.session).provider).toBe("alpha");
});

it("warns on stderr when sharing fails without a user interface", async () => {
  const errors: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => errors.push(String(text)) > 0);
  onTestFinished(() => void vi.restoreAllMocks());
  const { session, fauxes, agentDir } = await start({
    mode: "print",
    ui: false,
  });
  writeFileSync(join(agentDir, "hl-fallback-cooldowns"), "a file, not a directory");
  fauxes.alpha.setResponses([failure("insufficient_quota")]);
  fauxes.beta.setResponses(answers());
  await session.prompt("Work");
  expect(errors.filter((text) => text.includes("cooldowns stay in this session"))).toHaveLength(1);
});

it("answers and warns once when the shared directory cannot be used", async () => {
  const { session, fauxes, notices, agentDir } = await start();
  writeFileSync(join(agentDir, "hl-fallback-cooldowns"), "a file, not a directory");
  fauxes.alpha.setResponses([failure("insufficient_quota")]);
  fauxes.beta.setResponses(answers());
  await session.prompt("Work");
  await session.prompt("Again");
  expect(last(session).provider).toBe("beta");
  expect(notices.filter((text) => text.includes("cooldowns stay in this session"))).toHaveLength(1);
});

it("prefers an announced reset to a guess that another process wrote meanwhile", () => {
  const [path, other] = [directory(), directory()];
  const now = Date.now();
  new SharedCooldowns(path).add("a/m", now + HOUR, true);
  new SharedCooldowns(other).add("a/m", now + 2 * HOUR, false);
  for (const file of readdirSync(other)) writeFileSync(join(path, file), "");
  expect(readdirSync(path)).toHaveLength(2);
  expect(new SharedCooldowns(path).find("a/m")).toMatchObject({
    until: now + HOUR,
    reset: true,
  });
});

it("keeps the longest block and removes only the expired ones", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const path = directory();
  const shared = new SharedCooldowns(path);
  const now = Date.now();
  for (const hours of [1, 3, 2, 2]) shared.add("a/m", now + hours * HOUR, true);
  expect(shared.find("a/m")).toMatchObject({
    until: now + 3 * HOUR,
    reset: true,
  });
  expect(readdirSync(path)).toHaveLength(3);
  vi.setSystemTime(now + 2.5 * HOUR);
  shared.add("b/m", now + 4 * HOUR, true);
  expect(readdirSync(path)).toHaveLength(2);
  shared.clear();
  expect(shared.find("a/m")).toBeUndefined();
});

it("ignores malformed names and absurd dates, and accepts any model id", () => {
  const path = directory();
  const shared = new SharedCooldowns(path);
  const long = `a/${"é/:*".repeat(200)}`;
  shared.add(long, Date.now() + HOUR, true);
  shared.add("a/far", Date.now() + 400 * DAY, true);
  for (const name of ["notes.txt", "0.1.reset", `${"0".repeat(64)}.x.reset`])
    writeFileSync(join(path, name), "");
  expect(shared.find(long)).toBeDefined();
  expect(shared.find("a/far")).toBeUndefined();
  shared.clear();
  expect(readdirSync(path)).toEqual(expect.arrayContaining(["notes.txt", "0.1.reset"]));
  expect(readdirSync(path)).toHaveLength(3);
});

it("reports a directory it may not write", () => {
  const path = directory();
  chmodSync(path, 0o500);
  onTestFinished(() => chmodSync(path, 0o700));
  expect(() => new SharedCooldowns(path).add("a/m", Date.now() + HOUR, true)).toThrow("EACCES");
});
