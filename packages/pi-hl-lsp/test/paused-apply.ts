// Pause at the requested crash boundary until the parent terminates this process.
import fs from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";

// Workspace sources import siblings as .js; under Node's type stripping only the .ts file exists.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(
      specifier.startsWith(".") && !context.parentURL?.includes("/node_modules/")
        ? specifier.replace(/\.js$/u, ".ts")
        : specifier,
      context,
    ),
});

// The default export is the mutable module object; syncBuiltinESMExports copies the change to named imports.
const { unlink, rename } = fs;
async function pause() {
  process.stdout.write("paused\n");
  await new Promise(() => setInterval(() => {}, 1000));
}
Object.assign(fs, {
  rename: async (from: string, to: string) => {
    await rename(from, to);
    if (process.argv[6] === "backup" && to.endsWith(".bak")) await pause();
  },
  unlink: async (path: string) => {
    if (!path.endsWith(".json")) return unlink(path);
    await pause();
  },
});
syncBuiltinESMExports();

const [root, response, from, to] = process.argv.slice(2);
if (root === undefined || response === undefined || from === undefined || to === undefined)
  throw new Error("usage: paused-apply.ts <root> <response> <from> <to>");
const { applyWorkspaceEdit } = await import("../src/rename.ts");
await applyWorkspaceEdit(JSON.parse(response), root, undefined, {
  move: { from, to },
});
