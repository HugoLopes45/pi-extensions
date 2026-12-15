import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  watch,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { join } from "node:path";

import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export type Options = Parameters<BashOperations["exec"]>[2];

export function backend() {
  if (spawnSync("tmux", ["-V"]).status !== 0) return undefined;
  // Probe the invocation we need. Ubuntu ships uutils, macOS often has gtimeout.
  return ["timeout", "gtimeout"].find(
    (name) =>
      spawnSync(name, ["-k", "2", "0", "/bin/sh", "-c", "exit 37"], {
        timeout: 2000,
      }).status === 37,
  );
}

// The supervisor owns the timeout even when Pi exits. Never interpolate user input in its script.
const supervisor = `
dir=$1
# Give the command its own group even before timeout sets one up.
set -m
stop() {
  trap '' INT HUP TERM
  if kill -TERM -- "-$child" 2>/dev/null; then
    sleep 0.25
    kill -KILL -- "-$child" 2>/dev/null
  fi
  wait "$child"
  finish stopped
}
finish() {
  wait "$reader" || set -- 125
  unlink "$dir/pipe"
  printf '%s' "$1" > "$dir/pending" && mv "$dir/pending" "$dir/result"
  exit
}
# Bound only the diagnostic stream. A file limit on the command would also cap downloads.
mkfifo "$dir/pipe" || { printf 125 > "$dir/result"; exit 125; }
{
  if ! (ulimit -f 16384 && exec cat); then
    [ "$(wc -c < "$dir/output")" -ge 16777216 ] || exit 125
    printf '\\n[log truncated; final bytes follow]\\n'
    tail -c 3800
  fi
} < "$dir/pipe" > "$dir/output" &
reader=$!
"$5" -k 2 "$2" "$3" -c "$4" </dev/null > "$dir/pipe" 2>&1 &
child=$!
trap stop INT HUP TERM
wait "$child"
finish "$?"
`;

function prefix(session: string) {
  return "/tmp/hl-bg-" + createHash("sha256").update(session).digest("hex").slice(0, 16) + "-";
}
export function owned(dir: string, session: string) {
  const base = prefix(session);
  if (!dir.startsWith(base) || !/^[a-zA-Z0-9]{6}$/.test(dir.slice(base.length))) return false;
  const info = lstatSync(dir, { throwIfNoEntry: false });
  return info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

export function start(
  session: string,
  command: string,
  cwd: string,
  opts: Options,
  shell: string,
  timeout: string,
) {
  opts.signal?.throwIfAborted();
  if (
    opts.timeout !== undefined &&
    (!Number.isFinite(opts.timeout) || opts.timeout <= 0 || opts.timeout > 2147483)
  )
    throw new Error("Invalid timeout in seconds");
  // A short private socket path avoids the Unix socket path limit on macOS.
  const dir = mkdtempSync(prefix(session));
  writeFileSync(join(dir, "output"), "");
  try {
    execFileSync(
      "tmux",
      [
        "-S",
        join(dir, "socket"),
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-c",
        cwd,
        "/bin/bash",
        "-c",
        supervisor,
        "bg",
        dir,
        String(opts.timeout ?? 0),
        shell,
        command + "\n",
        timeout,
      ],
      { env: opts.env, cwd },
    );
  } catch (error) {
    clean(dir);
    throw error;
  }
  return dir;
}

export function stop(dir: string) {
  if (status(dir) !== "running") return;
  try {
    execFileSync("tmux", ["-S", join(dir, "socket"), "send-keys", "C-c"], {
      stdio: "pipe",
    });
  } catch (error) {
    if (status(dir) === "running") throw error;
  }
}

export function observe(dir: string, changed: () => void, failed: (error: Error) => void) {
  // macOS may not report writes to an open log on its parent directory.
  const events = watch(dir, { persistent: false }, (_event, file) => {
    if (!file || file === "result") changed();
  });
  events.on("error", failed);
  const output = watch(join(dir, "output"), { persistent: false }, changed);
  output.on("error", failed);
  return () => {
    events.close();
    output.close();
  };
}

export function foreground(dir: string, opts: Options, move: Promise<void>) {
  let offset = 0;
  const fd = openSync(join(dir, "output"), "r");
  const buffer = Buffer.alloc(65536);
  const { promise, resolve, reject } = Promise.withResolvers<number | "stopped">();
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
    } catch (error) {
      reject(error);
    }
  }
  const close = observe(dir, read, reject);
  function cancel() {
    try {
      stop(dir);
    } catch (error) {
      reject(error);
    }
  }
  opts.signal?.addEventListener("abort", cancel, { once: true });
  read();
  return Promise.race([promise, move])
    .then(async (code) => {
      if (code === undefined && !opts.signal?.aborted) return undefined;
      const finished = await promise;
      clean(dir);
      if (finished === "stopped" || opts.signal?.aborted) throw new Error("aborted");
      return finished;
    })
    .finally(() => {
      close();
      closeSync(fd);
      opts.signal?.removeEventListener("abort", cancel);
    });
}

export function clean(dir: string) {
  for (const name of ["output", "result", "socket"]) {
    try {
      unlinkSync(join(dir, name));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  rmdirSync(dir);
}

function result(dir: string) {
  const path = join(dir, "result");
  if (!existsSync(path)) return undefined;
  const code = readFileSync(path, "utf8");
  if (code === "stopped") return code;
  if (!/^\d{1,3}$/.test(code) || Number(code) > 255)
    throw new Error("Invalid background exit status");
  return Number(code);
}
export function status(dir: string) {
  const code = result(dir);
  return typeof code === "number" ? "exit " + code : (code ?? "running");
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
