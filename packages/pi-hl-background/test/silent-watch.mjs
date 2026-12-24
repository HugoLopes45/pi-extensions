// @ts-check
import { watch } from "node:fs";

// Drop change events on the prototype every watcher shares. Replacing fs.watch would miss a module that already holds it.
const sample = watch(import.meta.dirname, { persistent: false });
const prototype = Reflect.getPrototypeOf(sample);
sample.close();
if (!prototype) throw new Error("Missing watcher prototype");
const { emit } = sample;
let count = 0;
Object.assign(prototype, {
  /** @this {unknown} @param {string} event @param {unknown[]} args */
  emit(event, ...args) {
    if (event !== "change") return Reflect.apply(emit, this, [event, ...args]);
    count++;
    return false;
  },
});

export function dropped() {
  return count;
}

export function restore() {
  if (prototype) Reflect.deleteProperty(prototype, "emit");
}
