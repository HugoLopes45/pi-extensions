import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  watch,
  rmSync,
  rmdirSync,
} from "node:fs";
import { join } from "node:path";

import { getPackageDir, type BashOperations } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { errorCode } from "pi-hl-utils/errors";
import { isRecord } from "pi-hl-utils/record";

export type Options = Parameters<BashOperations["exec"]>[2];

export type Launch = {
  dir: string;
  command: string;
  cwd: string;
  options: Pick<Options, "timeout" | "env">;
  shellPath: string | undefined;
};

/** Jobs that ended without a result, in a folder where even the loss could not be written. */
const unrecorded = new Set<string>();

/** Jobs that a worker of this process still runs, whatever happens to their files. */
const live = new Set<string>();

/** State of a job without any file left, for example after macOS cleaned /tmp. It may still run. */
export const expired = "files deleted, result unknown";

/** Jobs that this process asked to stop. Their folder, with its stop file, can disappear first. */
const stopping = new Set<string>();

function launch() {
  const child = fork(new URL("./worker.mjs", import.meta.url), [getPackageDir()], {
    detached: true,
    stdio: "ignore",
    execArgv: [],
  });
  const active = new Set<string>();
  child.on("message", (ended) => {
    const failed = isRecord(ended) ? ended["unrecorded"] : undefined;
    const dir = failed ?? ended;
    if (typeof dir !== "string") return;
    active.delete(dir);
    live.delete(dir);
    if (failed && existsSync(dir)) unrecorded.add(dir);
  });
  const ready = Promise.withResolvers<void>();
  const deadline = setTimeout(() => {
    ready.reject(new Error("Timed out starting the Pi Bash worker"));
    child.kill("SIGKILL");
  }, 10000);
  child.once("message", () => {
    clearTimeout(deadline);
    child.unref();
    child.channel?.unref();
    ready.resolve();
  });
  child.on("error", ready.reject);
  child.once("close", () => {
    clearTimeout(deadline);
    ready.reject(new Error("Cannot start the Pi Bash worker"));
    for (const dir of active) {
      live.delete(dir);
      if (!existsSync(dir) || existsSync(join(dir, "result"))) continue;
      try {
        recordLoss(dir);
      } catch {
        // An error here would end Pi and leave the other jobs without a status.
        unrecorded.add(dir);
      }
    }
  });
  return { child, active, ready: ready.promise };
}

function validateTimeout(timeout: number | undefined) {
  if (
    timeout !== undefined &&
    (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2147483647)
  )
    throw new Error("Invalid timeout in seconds");
}
export function supervisor() {
  let worker: ReturnType<typeof launch> | undefined;
  return {
    async start(session: string, command: string, cwd: string, opts: Options, shellPath?: string) {
      const { timeout, env } = opts;
      validateTimeout(timeout);
      if (!worker?.child.connected) worker = launch();
      const { child, ready, active } = worker;
      await ready;
      opts.signal?.throwIfAborted();
      const dir = mkdtempSync(prefix(session));
      try {
        active.add(dir);
        live.add(dir);
        writeFileSync(join(dir, "output"), "");
        writeFileSync(join(dir, "worker"), String(child.pid));
        const job: Launch = {
          dir,
          command,
          cwd,
          options: {
            ...(env ? { env } : {}),
            ...(timeout === undefined ? {} : { timeout }),
          },
          shellPath,
        };
        await new Promise<void>((resolve, reject) =>
          child.send(job, (error) => (error ? reject(error) : resolve())),
        );
        return dir;
      } catch (error) {
        active.delete(dir);
        live.delete(dir);
        clean(dir);
        throw error;
      }
    },
    dispose() {
      if (worker?.child.connected) worker.child.disconnect();
      // Nothing tells this process about the end of these jobs any more.
      for (const dir of worker?.active ?? []) live.delete(dir);
      worker = undefined;
    },
  };
}
function prefix(session: string) {
  return "/tmp/hl-bg-" + createHash("sha256").update(session).digest("hex").slice(0, 16) + "-";
}
function belongs(dir: string, session: string) {
  const base = prefix(session);
  return dir.startsWith(base) && /^[a-zA-Z0-9]{6}$/.test(dir.slice(base.length));
}
export function owned(dir: string, session: string) {
  if (!belongs(dir, session)) return false;
  const info = lstatSync(dir, { throwIfNoEntry: false });
  return info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}
/** Why a job of this session cannot be read: its folder is gone, or no longer private to this user. */
export function unusable(dir: string, session: string) {
  if (!belongs(dir, session) || owned(dir, session)) return;
  return lstatSync(dir, { throwIfNoEntry: false }) ? "not trusted" : "missing";
}

export function stop(dir: string) {
  // A job without files may still run, and its worker still sees a new stop file.
  if (!["running", expired].includes(status(dir))) return;
  try {
    writeFileSync(join(dir, "stop"), "");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    throw new Error(
      "Cannot stop this job: its folder was deleted. Its command may still be running.",
      { cause: error },
    );
  }
  stopping.add(dir);
}
export function stopRequested(dir: string) {
  return stopping.has(dir) || existsSync(join(dir, "stop"));
}
export function observe(dir: string, changed: () => void, persistent = false) {
  // macOS may not report writes to an open log on its parent directory.
  const events = watch(dir, { persistent }, (_event, file) => {
    if (!file || file === "result" || file === "lost") changed();
  });
  // A failed watcher says nothing about the job. `recheck` still sees its result, or its missing folder.
  events.on("error", () => {});
  // macOS can also drop events when several watchers run at once. A lost one only delays by a second.
  const recheck = setInterval(changed, 1000);
  // A failed persistent watcher no longer keeps Node alive.
  if (!persistent) recheck.unref();
  try {
    const output = watch(join(dir, "output"), { persistent: false }, changed);
    output.on("error", () => {});
    return () => {
      clearInterval(recheck);
      events.close();
      output.close();
    };
  } catch (error) {
    clearInterval(recheck);
    events.close();
    throw error;
  }
}

export function foreground(dir: string, opts: Options, move: Promise<void>) {
  let offset = 0;
  const fd = openSync(join(dir, "output"), "r");
  const buffer = Buffer.alloc(65536);
  const { promise, resolve, reject } =
    Promise.withResolvers<NonNullable<ReturnType<typeof result>>>();
  function read() {
    try {
      const code = result(dir);
      const end = fstatSync(fd).size;
      while (offset < end) {
        const count = readSync(fd, buffer, 0, Math.min(end - offset, buffer.length), offset);
        if (!count) break;
        offset += count;
        opts.onData(Buffer.from(buffer.subarray(0, count)));
      }
      if (code !== undefined) resolve(code);
      else if (!existsSync(dir))
        throw new Error("Job folder removed. Command status unknown; inspect before retrying.");
    } catch (error) {
      reject(error);
    }
  }
  // A foreground caller may have neither a terminal nor a promotion timer keeping Node alive.
  let close: () => void;
  try {
    close = observe(dir, read, true);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  function cancel() {
    try {
      stop(dir);
    } catch (error) {
      reject(error);
    }
  }
  if (opts.signal?.aborted) cancel();
  else opts.signal?.addEventListener("abort", cancel, { once: true });
  read();
  return Promise.race([promise, move])
    .then(async (code) => {
      if (code === undefined && !opts.signal?.aborted) return undefined;
      const finished = await promise;
      cleanFinished(dir);
      if (finished === "stopped" || opts.signal?.aborted) throw new Error("aborted");
      if (finished === "worker lost")
        throw new Error(
          "Command result not recorded. Command status unknown; inspect before retrying.",
        );
      if (finished === "timeout") throw new Error("timeout:" + opts.timeout);
      return finished;
    })
    .finally(() => {
      close();
      closeSync(fd);
      opts.signal?.removeEventListener("abort", cancel);
    });
}

function cleanFinished(dir: string) {
  try {
    clean(dir);
  } catch (error) {
    // The folder that refused the result can refuse its removal too. Report the lost result.
    if (!unrecorded.has(dir)) throw error;
  }
}

export function clean(dir: string) {
  for (const name of ["output", "result", "stop", "worker", "pending", "lost"])
    rmSync(join(dir, name), { force: true });
  rmdirSync(dir);
}

function workerPid(dir: string) {
  let fd: number;
  try {
    fd = openSync(
      join(dir, "worker"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (["ENOENT", "ELOOP", "EACCES", "ENXIO"].includes(errorCode(error) ?? "")) return;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 10) return;
    const bytes = Buffer.alloc(11);
    const count = readSync(fd, bytes);
    if (count !== info.size) return;
    const raw = bytes.toString("utf8", 0, count);
    if (!/^[1-9]\d*$/.test(raw)) return;
    const pid = Number(raw);
    return pid > 1 && pid <= 0x7fffffff ? pid : undefined;
  } finally {
    closeSync(fd);
  }
}

// Only a missing process proves loss. Legacy jobs and inaccessible or reused PIDs stay unconfirmed.
export function recoverWorker(dir: string) {
  if (existsSync(join(dir, "result")) || existsSync(join(dir, "lost"))) return;
  const pid = workerPid(dir);
  if (pid === undefined) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") recordLoss(dir);
  }
}

function recordLoss(dir: string) {
  // Existence alone signals loss. Readers never see a partial result, and a real exit wins.
  try {
    writeFileSync(join(dir, "lost"), "", { flag: "wx" });
  } catch (cause) {
    if (errorCode(cause) !== "EEXIST") throw cause;
  }
}

function result(dir: string) {
  const path = join(dir, "result");
  const lost = unrecorded.has(dir) || existsSync(join(dir, "lost"));
  if (!existsSync(path)) return lost ? "worker lost" : undefined;
  const code = readFileSync(path, "utf8");
  if (code === "stopped" || code === "timeout" || code === "worker lost") return code;
  if (!/^\d{1,3}$/.test(code) || Number(code) > 255)
    throw new Error("Invalid background exit status");
  return Number(code);
}
function gone(path: string) {
  try {
    return !lstatSync(path, { throwIfNoEntry: false });
  } catch {
    // An unreadable folder says nothing about its files.
    return false;
  }
}
export function status(dir: string) {
  const code = result(dir);
  if (code === "timeout") return "exit 124 (timeout)";
  if (code !== undefined) return typeof code === "number" ? "exit " + code : code;
  const deleted = !live.has(dir) && gone(join(dir, "output")) && gone(join(dir, "worker"));
  return deleted ? expired : "running";
}

export function tail(dir: string) {
  const fd = openSync(join(dir, "output"), "r");
  try {
    const buffer = Buffer.alloc(4096);
    const length = readSync(
      fd,
      buffer,
      0,
      buffer.length,
      Math.max(0, fstatSync(fd).size - buffer.length),
    );
    return stripTerminalSequences(buffer.toString("utf8", 0, length)).trim();
  } finally {
    closeSync(fd);
  }
}
