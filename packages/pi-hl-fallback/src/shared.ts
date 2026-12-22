import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { errorCode } from "pi-hl-utils/errors";

import { MAX_RESET_MS } from "./failure.ts";

interface Entry {
  file: string;
  model: string;
  until: number;
  reset: boolean;
}

const NAME = /^([0-9a-f]{64})\.(\d{1,16})\.(reset|guess)$/;
// Model ids can exceed the length of a file name and hold any character.
const digest = (key: string) => createHash("sha256").update(key).digest("hex");

function parseName(file: string): Entry | undefined {
  const [, model, until, source] = NAME.exec(file) ?? [];
  if (!model) return undefined;
  return { file, model, until: Number(until), reset: source === "reset" };
}

function ignoring(code: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    if (errorCode(error) !== code) throw error;
  }
}

/**
 * Quota blocks that every Pi process of this agent directory sees. Each block is an empty file whose
 * name says everything: it is created or deleted, never rewritten, so processes need no lock.
 */
export class SharedCooldowns {
  constructor(private readonly directory: string) {}

  private entries(): Entry[] {
    let files: string[] = [];
    ignoring("ENOENT", () => (files = readdirSync(this.directory)));
    return files.flatMap((file) => parseName(file) ?? []);
  }

  /** The longest current block of a model. A reset announced by the provider comes before any guess. */
  find(key: string): { until: number; reset: boolean } | undefined {
    const now = Date.now();
    const model = digest(key);
    return this.entries()
      .filter((entry) => entry.model === model)
      .filter(({ until }) => until > now && until <= now + MAX_RESET_MS)
      .toSorted((a, b) => Number(b.reset) - Number(a.reset) || b.until - a.until)[0];
  }

  /** A reset announced by the provider replaces our guesses, and no guess is added over it. */
  add(key: string, until: number, reset: boolean): void {
    if (reset) this.release(key);
    else if (this.find(key)?.reset) return;
    mkdirSync(this.directory, { recursive: true });
    this.remove(({ until: end }) => end <= Date.now());
    const file = `${digest(key)}.${Math.ceil(until)}.${reset ? "reset" : "guess"}`;
    ignoring("EEXIST", () => writeFileSync(join(this.directory, file), "", { flag: "wx" }));
  }

  /** Forgets the guessed blocks of a model that has answered. A provider's reset time stays. */
  release(key: string): void {
    const model = digest(key);
    this.remove((entry) => entry.model === model && !entry.reset);
  }

  clear(): void {
    this.remove(() => true);
  }

  private remove(matches: (entry: Entry) => boolean): void {
    for (const { file } of this.entries().filter(matches))
      ignoring("ENOENT", () => unlinkSync(join(this.directory, file)));
  }
}
