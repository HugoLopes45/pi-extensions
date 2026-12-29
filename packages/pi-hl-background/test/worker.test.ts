import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { foreground, status, stop, supervisor } from "../src/job.js";

const never = new Promise<void>(() => {});

function open() {
  const worker = supervisor();
  onTestFinished(() => worker.dispose());
  const session = randomUUID();
  return (command: string) =>
    worker.start(session, command, import.meta.dirname, { onData: () => {} });
}

function workerOf(dir: string) {
  return Number(readFileSync(join(dir, "worker"), "utf8"));
}

function alive(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

function lock(dir: string) {
  chmodSync(dir, 0o500);
  onTestFinished(() => chmodSync(dir, 0o700));
}

function log(dir: string) {
  return readFileSync(join(dir, "output"), "utf8");
}

/** Each job waits for a `go` file next to it, so that no step depends on the machine's speed. */
const waitForGo = 'until [ -e "$GO" ]; do sleep 0.05; done; ';

it.each([
  ["prints more output", "echo late; "],
  ["stays silent", ""],
])(
  "keeps other jobs when the folder of a job that %s disappears",
  async (_name, print) => {
    const start = open();
    const go = join("/tmp", `hl-bg-go-${randomUUID()}`);
    const wait = `GO=${go}; ${waitForGo}`;
    const victim = await start(`${wait}${print}exit 0`);
    // It ends after the other one, whose failure must already have happened.
    const healthy = await start(`${wait}sleep 1; echo healthy; exit 7`);
    renameSync(victim, `${victim}-gone`);
    writeFileSync(go, "");
    await expect.poll(() => status(healthy), { timeout: 15_000 }).toBe("exit 7");
    expect(log(healthy)).toBe("healthy\n");
    expect(existsSync(victim)).toBe(false);
  },
  20_000,
);

it("fails a foreground command whose folder disappears instead of waiting forever", async () => {
  const start = open();
  const dir = await start("sleep 2");
  const run = foreground(dir, { onData: () => {} }, never);
  renameSync(dir, `${dir}-gone`);
  await expect(run).rejects.toThrow("Job folder removed. Command status unknown");
}, 20_000);

it("does not blame the worker when only one result cannot be saved", async () => {
  const start = open();
  const go = join("/tmp", `hl-bg-go-${randomUUID()}`);
  const wait = `GO=${go}; ${waitForGo}`;
  const victim = await start(`${wait}exit 0`);
  const healthy = await start(`${wait}sleep 1; echo healthy; exit 7`);
  // The worker writes the result to this name first. The folder that the link names does not exist.
  symlinkSync(join(victim, "missing", "pending"), join(victim, "pending"));
  writeFileSync(go, "");
  await expect.poll(() => status(victim), { timeout: 15_000 }).toBe("worker lost");
  const run = foreground(victim, { onData: () => {} }, never);
  await expect(run).rejects.toThrow("Command result not recorded");
  await expect.poll(() => status(healthy), { timeout: 15_000 }).toBe("exit 7");
  expect(log(healthy)).toBe("healthy\n");
}, 20_000);

it("keeps the worker and other jobs when a job folder becomes read-only", async () => {
  const start = open();
  const go = join("/tmp", `hl-bg-go-${randomUUID()}`);
  const wait = `GO=${go}; ${waitForGo}`;
  const victim = await start(`${wait}exit 0`);
  const healthy = await start(`${wait}sleep 1; echo healthy; exit 7`);
  lock(victim);
  const run = foreground(victim, { onData: () => {} }, never);
  writeFileSync(go, "");
  // Neither the result nor its loss can be saved there, so the worker says it directly.
  await expect(run).rejects.toThrow("Command result not recorded");
  expect(status(victim)).toBe("worker lost");
  await expect.poll(() => status(healthy), { timeout: 15_000 }).toBe("exit 7");
  const next = await start("exit 5");
  expect(workerOf(next)).toBe(workerOf(victim));
  await expect.poll(() => status(next), { timeout: 15_000 }).toBe("exit 5");
}, 20_000);

it("keeps other jobs when one ends in a read-only folder after a reload", async () => {
  const worker = supervisor();
  const go = join("/tmp", `hl-bg-go-${randomUUID()}`);
  const start = (command: string) =>
    worker.start(randomUUID(), `GO=${go}; ${waitForGo}${command}`, import.meta.dirname, {
      onData: () => {},
    });
  const victim = await start("exit 0");
  const healthy = await start("sleep 1; echo healthy; exit 7");
  const pid = workerOf(victim);
  lock(victim);
  worker.dispose();
  writeFileSync(go, "");
  await expect.poll(() => status(healthy), { timeout: 15_000 }).toBe("exit 7");
  expect(log(healthy)).toBe("healthy\n");
  // The worker ends by itself. Nobody is left to be told about the read-only folder: see the README.
  await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
  expect(status(victim)).toBe("running");
}, 20_000);

it("records the loss of every other job when the worker dies and one folder is read-only", async () => {
  const start = open();
  const victim = await start("sleep 5");
  const healthy = await start("sleep 5");
  lock(victim);
  process.kill(workerOf(victim), "SIGKILL");
  await expect.poll(() => status(healthy), { timeout: 15_000 }).toBe("worker lost");
  expect(existsSync(join(healthy, "lost"))).toBe(true);
  expect(status(victim)).toBe("worker lost");
}, 20_000);

it("keeps the worker and its stop requests when a folder watcher fails", async () => {
  const fixture = new URL("./failing-watch.mjs", import.meta.url).href;
  vi.stubEnv("NODE_OPTIONS", `--import=${fixture}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  const start = open();
  const ended = await start("sleep 1; exit 4");
  const stopped = await start("sleep 15");
  await expect.poll(() => status(ended), { timeout: 15_000 }).toBe("exit 4");
  stop(stopped);
  await expect.poll(() => status(stopped), { timeout: 10_000 }).toBe("stopped");
}, 30_000);

it.each([
  ["stays read-only", 'chmod 400 "$LOG"'],
  ["is deleted", 'rm "$LOG"'],
])(
  "never reports a success when the log %s and output is missing",
  async (_name, spoil) => {
    const start = open();
    const gate = join("/tmp", `hl-bg-go-${randomUUID()}`);
    const dir = await start(`GO=${gate}; ${waitForGo}. "$GO"; ${spoil}; echo late; exit 0`);
    const run = foreground(dir, { onData: () => {} }, never);
    writeFileSync(`${gate}-ready`, `LOG=${join(dir, "output")}\n`);
    renameSync(`${gate}-ready`, gate);
    await expect(run).rejects.toThrow("Command result not recorded");
  },
  20_000,
);

it("records the exit status and says so when part of the log cannot be written", async () => {
  const start = open();
  const gate = join("/tmp", `hl-bg-go-${randomUUID()}`);
  // More than a pipe holds, so the worker has met the read-only log before the command goes on.
  const dir = await start(
    `GO=${gate}; ${waitForGo}. "$GO"; chmod 400 "$LOG"; head -c 300000 /dev/zero; chmod 600 "$LOG"; exit 3`,
  );
  writeFileSync(`${gate}-ready`, `LOG=${join(dir, "output")}\n`);
  renameSync(`${gate}-ready`, gate);
  await expect.poll(() => status(dir), { timeout: 15_000 }).toBe("exit 3");
  expect(log(dir)).toContain("[log incomplete: Error: EACCES");
}, 20_000);
