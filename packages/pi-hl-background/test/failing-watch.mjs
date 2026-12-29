// @ts-check
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// Every watcher of this process reports an error right after it starts.
const { watch } = fs;
Object.assign(fs, {
  /** @param {Parameters<typeof watch>} args */
  watch(...args) {
    const watcher = watch(...args);
    setImmediate(() => watcher.emit("error", new Error("watch failed")));
    return watcher;
  },
});
syncBuiltinESMExports();
