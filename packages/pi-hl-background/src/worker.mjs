// @ts-check
import { appendFileSync, existsSync, renameSync, watch, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Pi aliases its SDK for extensions, but this detached Node process has no extension loader.
const root = process.argv[2];
if (!root) throw new Error("Missing Pi package directory");
const sdk = "@earendil-works/pi-coding-agent";
const parentURL = pathToFileURL(join(root, "package.json")).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier, specifier === sdk ? { ...context, parentURL } : context);
  },
});
const { createLocalBashOperations } = await import("@earendil-works/pi-coding-agent");
hook.deregister();

/** @param {import("./job.js").Launch} job */
async function run({ dir, command, cwd, options, shellPath }) {
  const output = join(dir, "output");
  const abort = new AbortController();
  const check = () => {
    if (existsSync(join(dir, "stop"))) abort.abort();
  };
  const watcher = watch(dir, check);
  // The stop event can be lost too, see observe() in job.ts.
  const recheck = setInterval(check, 1000);
  let remaining = 16 * 1024 * 1024;
  let tail = Buffer.alloc(0);
  let result;
  try {
    check();
    const ops = createLocalBashOperations(shellPath ? { shellPath } : {});
    const { exitCode } = await ops.exec(command, cwd, {
      ...options,
      signal: abort.signal,
      onData(chunk) {
        const count = Math.min(remaining, chunk.length);
        if (count) appendFileSync(output, chunk.subarray(0, count));
        remaining -= count;
        if (count < chunk.length)
          tail = Buffer.concat([tail, chunk.subarray(count)]).subarray(-3800);
      },
    });
    result = String(exitCode ?? 1);
  } catch (error) {
    if (abort.signal.aborted) result = "stopped";
    else if (error instanceof Error && error.message.startsWith("timeout:")) result = "timeout";
    else {
      appendFileSync(output, String(error));
      result = "125";
    }
  } finally {
    clearInterval(recheck);
    watcher.close();
  }
  if (tail.length)
    appendFileSync(
      output,
      Buffer.concat([Buffer.from("\n[log truncated; final bytes follow]\n"), tail]),
    );
  writeFileSync(join(dir, "pending"), result);
  renameSync(join(dir, "pending"), join(dir, "result"));
  // This acknowledgement only releases parent bookkeeping. The parent may have exited.
  if (process.connected) process.send?.(dir, () => {});
}
/** @param {import("./job.js").Launch} job */
function onJob(job) {
  void run(job);
}
process.on("message", onJob);
process.send?.("ready");
