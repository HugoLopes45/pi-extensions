import { spawn } from "node:child_process";
import { once } from "node:events";
import type * as fsPromises from "node:fs/promises";
import { chmod, mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";

import { applyWorkspaceEdit, moveFile, recoverInterruptedEdits } from "../src/rename.js";
import { directory } from "./fixtures.js";

// Set to an error code, link fails with it, as on a file system without hard links.
const links = vi.hoisted(() => ({
  failure: undefined as string | undefined,
  editorSave: undefined as string | undefined,
  afterJournal: undefined as string | undefined,
  atReplace: undefined as string | undefined,
  atPublish: undefined as string | undefined,
  atMove: undefined as string | undefined,
  completedJournal: undefined as string | undefined,
  noLinks: false,
  cancelAfterJournal: undefined as AbortController | undefined,
  cancelAfterPublish: undefined as AbortController | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return {
    ...actual,
    readdir: async (dir: string) => {
      const names = await actual.readdir(dir);
      if (links.completedJournal) await actual.unlink(links.completedJournal);
      return names;
    },
    rename: async (from: string, to: string) => {
      if (links.atReplace && (links.atReplace === to || links.atReplace === from)) {
        await actual.writeFile(links.atReplace, "last save");
        links.atReplace = undefined;
      }
      await actual.rename(from, to);
      if (to.endsWith(".json")) links.cancelAfterJournal?.abort();
      if (from === links.atPublish) await actual.writeFile(from, "competing save");
      if (links.afterJournal && to.endsWith(".json"))
        await actual.writeFile(links.afterJournal, "editor save");
    },
    link: async (from: string, to: string) => {
      if (to.endsWith("index.ts")) links.cancelAfterPublish?.abort();
      if (links.noLinks) throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
      if (links.atMove === from) {
        await actual.link(from, to);
        await actual.writeFile(from + ".save", "new source");
        await actual.rename(from + ".save", from);
        return;
      }
      if (links.failure === undefined || (!to.endsWith("new.ts") && !to.endsWith("moved.ts")))
        return actual.link(from, to);
      if (links.editorSave) await actual.writeFile(links.editorSave, "editor save");
      throw Object.assign(new Error(`${links.failure}: link failed`), {
        code: links.failure,
      });
    },
  };
});

it.each(["atReplace", "atPublish"] as const)(
  "never clobbers a last-moment save (%s)",
  async (point) => {
    const root = await directory();
    vi.stubEnv("PI_CODING_AGENT_DIR", await directory());
    const response = await twoFiles(root);
    links[point] = join(root, "index.ts");
    onTestFinished(() => {
      links[point] = undefined;
      vi.unstubAllEnvs();
    });
    const result = await applyWorkspaceEdit(response, root, undefined);
    expect(await readFile(join(root, "index.ts"), "utf8")).toBe(
      point === "atReplace" ? "last save" : "competing save",
    );
    expect(result).toMatchObject({ outcome: "failed" });
    expect(await readFile(join(root, "other.ts"), "utf8")).toBe(originals[1]);
  },
);

it("keeps every original path on a filesystem without hard links", async () => {
  const root = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", await directory());
  const response = await twoFiles(root);
  links.noLinks = true;
  onTestFinished(() => {
    links.noLinks = false;
    vi.unstubAllEnvs();
  });
  const result = await applyWorkspaceEdit(response, root, undefined);
  expect(result.outcome).not.toBe("written");
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(originals);
  expect(await readdir(join(getAgentDir(), "hl-lsp", "recovery"))).toEqual([]);
  expect(await readdir(join(getAgentDir(), "hl-lsp", "journal"))).toHaveLength(1);
});

it("does not unlink a replacement source after linking a move", async () => {
  const root = await directory();
  const from = join(root, "old.ts");
  const to = join(root, "new.ts");
  await writeFile(from, "original");
  links.atMove = from;
  onTestFinished(() => {
    links.atMove = undefined;
  });
  await expect(moveFile({ from, to })).rejects.toThrow("changed");
  expect(await filesIn(root, ["old.ts", "new.ts"])).toEqual(["new source", "original"]);
});

it("keeps a save made after planning and reports the retained journal", async () => {
  const agentDir = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const root = await directory();
  const response = await twoFiles(root);
  links.afterJournal = join(root, "other.ts");
  onTestFinished(() => {
    links.afterJournal = undefined;
    vi.unstubAllEnvs();
  });
  const result = await applyWorkspaceEdit(response, root, undefined);
  expect(await readFile(join(root, "other.ts"), "utf8")).toBe("editor save");
  expect(result).toMatchObject({ outcome: "failed" });
  expect(await readdir(join(agentDir, "hl-lsp", "journal"))).toHaveLength(1);
});

it("cancels a queued move before creating directories or a journal", async () => {
  const root = await directory();
  const agent = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const move = { from: join(root, "a.ts"), to: join(root, "sub", "b.ts") };
  await writeFile(move.from, "original");
  const controller = new AbortController();
  await withFileMutationQueue(move.to, async () => {
    const result = applyWorkspaceEdit({}, root, undefined, {
      move,
      signal: controller.signal,
    });
    await withFileMutationQueue(join(root, "barrier"), async () => {});
    controller.abort();
    await expect(
      Promise.race([result, new Promise((resolve) => setImmediate(resolve, "still waiting"))]),
    ).rejects.toMatchObject({ name: "AbortError" });
    await withFileMutationQueue(move.from, async () => {});
  });
  await withFileMutationQueue(move.to, async () => {});
  expect(await readdir(root)).toEqual(["a.ts"]);
  expect(await readFile(move.from, "utf8")).toBe("original");
  expect(await readdir(agent)).toEqual([]);
});

it("cancels after journal preparation without publishing or leaving a recovery notice", async () => {
  const root = await directory();
  const agent = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const controller = new AbortController();
  links.cancelAfterJournal = controller;
  onTestFinished(() => {
    links.cancelAfterJournal = undefined;
    vi.unstubAllEnvs();
  });
  const response = await twoFiles(root);
  await expect(
    applyWorkspaceEdit(response, root, undefined, {
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(originals);
  expect(await readdir(join(agent, "hl-lsp", "journal"))).toEqual([]);
  expect(await readdir(join(agent, "hl-lsp", "recovery"))).toEqual([]);
});

it("finishes an edit when cancelled after the first displacement", async () => {
  const root = await directory();
  const controller = new AbortController();
  links.cancelAfterPublish = controller;
  onTestFinished(() => {
    links.cancelAfterPublish = undefined;
  });
  const result = await applyWorkspaceEdit(await twoFiles(root), root, undefined, {
    signal: controller.signal,
  });
  expect(controller.signal.aborted).toBe(true);
  expect(result.outcome).toBe("written");
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(renamed);
});

it("does not create directories for a refused move", async () => {
  const root = await directory();
  const response = await twoFiles(root);
  const from = join(root, "index.ts");
  const move = { from, to: join(root, "missing", "new.ts") };
  const synced = { file: from, version: 1, text: "outdated" };
  expect(await applyWorkspaceEdit(response, root, synced, { move })).toMatchObject({
    outcome: "refused",
  });
  expect(await readdir(root)).toEqual(["index.ts", "other.ts"]);
});

it("refuses a changed workspace response before applying either edit", async () => {
  const root = await directory();
  const response = await twoFiles(root);
  const result = await applyWorkspaceEdit(response, root, undefined, {
    refresh: async () => ({}),
  });
  expect(result).toMatchObject({ outcome: "refused" });
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(originals);
});

it.each(["from", "to"] as const)("queues a move without edits behind its %s path", async (key) => {
  const root = await directory();
  const move = { from: join(root, "a.ts"), to: join(root, "b.ts") };
  await writeFile(move.from, "old");
  const pending = await withFileMutationQueue(move[key], async () => {
    const result = applyWorkspaceEdit({}, root, undefined, { move });
    await delay(100);
    expect(await readdir(root)).toEqual(["a.ts"]);
    return { result };
  });
  expect(await pending.result).toMatchObject({ outcome: "written" });
  expect(await readFile(move.to, "utf8")).toBe("old");
});

it("continues recovery when another session finishes an edit after listing journals", async () => {
  const agentDir = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const dir = join(agentDir, "hl-lsp", "journal");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "other.json"), "{}");
  links.completedJournal = join(dir, "finished.json");
  onTestFinished(() => {
    links.completedJournal = undefined;
  });
  await writeFile(links.completedJournal, "{}");
  const notes = await recoverInterruptedEdits();
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain("other.json");
});

it("reports malformed JSON without losing other recovery notices", async () => {
  const agentDir = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const dir = join(agentDir, "hl-lsp", "journal");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "bad.json"), "{");
  await writeFile(join(dir, "other.json"), "{}");
  const notes = await recoverInterruptedEdits();
  expect(notes).toHaveLength(2);
  expect(notes.join(" ")).toContain("bad.json");
  expect(notes.join(" ")).toContain("other.json");
  expect(await readFile(join(dir, "bad.json"), "utf8")).toBe("{");
});

const start = { line: 0, character: 0 };

function uriOf(root: string, name: string): string {
  return pathToFileURL(join(root, name)).href;
}

async function filesIn(root: string, names: string[]): Promise<string[]> {
  return Promise.all(names.map((name) => readFile(join(root, name), "utf8")));
}

it("applies every changed file and reports the edit counts", async () => {
  const root = await directory();
  await writeFile(join(root, "index.ts"), "const value = 1;\n");
  await writeFile(join(root, "other.ts"), "import { value } from './index';\n");
  const response = {
    changes: {
      [uriOf(root, "index.ts")]: [
        { range: { start, end: { line: 0, character: 5 } }, newText: "let" },
      ],
      [uriOf(root, "other.ts")]: [
        {
          range: {
            start: { line: 0, character: 9 },
            end: { line: 0, character: 14 },
          },
          newText: "renamed",
        },
      ],
    },
  };
  const outcome = await applyWorkspaceEdit(response, root, undefined);
  expect(outcome).toMatchObject({
    outcome: "written",
    changed: [
      { file: join(root, "index.ts"), edits: 1 },
      { file: join(root, "other.ts"), edits: 1 },
    ],
  });
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual([
    "let value = 1;\n",
    "import { renamed } from './index';\n",
  ]);
});

it("applies two concurrent edits that list the same files in opposite orders", async () => {
  const root = await directory();
  await writeFile(join(root, "a.ts"), "a\n");
  await writeFile(join(root, "b.ts"), "b\n");
  const edit = (name: string) => [
    { range: { start, end: { line: 0, character: 1 } }, newText: name },
  ];
  const forward = {
    changes: {
      [uriOf(root, "a.ts")]: edit("x"),
      [uriOf(root, "b.ts")]: edit("y"),
    },
  };
  const backward = {
    changes: {
      [uriOf(root, "b.ts")]: edit("z"),
      [uriOf(root, "a.ts")]: edit("w"),
    },
  };
  // Both queues stay held until each edit waits on its first file, so the order the edits
  // take their second queue does not depend on timing.
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const held = Promise.all(
    ["a.ts", "b.ts"].map((name) => withFileMutationQueue(join(root, name), () => gate)),
  );
  const both = Promise.all([
    applyWorkspaceEdit(forward, root, undefined),
    applyWorkspaceEdit(backward, root, undefined),
  ]).then((outcomes) => outcomes.map(({ outcome }) => outcome));
  await delay(100);
  release();
  await held;
  const stalled = new Promise((resolve) => setTimeout(resolve, 1000, "stalled"));
  expect(await Promise.race([both, stalled])).toEqual(["written", "written"]);
});

it("refuses an edit that targets a file outside the root and writes nothing", async () => {
  const root = await directory();
  const outside = await directory();
  await writeFile(join(root, "index.ts"), "const value = 1;\n");
  await writeFile(join(outside, "elsewhere.ts"), "keep\n");
  const response = {
    changes: {
      [uriOf(root, "index.ts")]: [
        { range: { start, end: { line: 0, character: 5 } }, newText: "let" },
      ],
      [uriOf(outside, "elsewhere.ts")]: [
        { range: { start, end: { line: 0, character: 4 } }, newText: "gone" },
      ],
    },
  };
  const outcome = await applyWorkspaceEdit(response, root, undefined);
  expect(outcome).toMatchObject({ outcome: "refused" });
  expect(JSON.stringify(outcome)).toContain("outside the project");
  expect(await filesIn(root, ["index.ts"])).toEqual(["const value = 1;\n"]);
  expect(await readFile(join(outside, "elsewhere.ts"), "utf8")).toBe("keep\n");
});

it("refuses a versioned edit whose version is not the synchronized one", async () => {
  const root = await directory();
  await writeFile(join(root, "index.ts"), "const value = 1;\n");
  const response = {
    documentChanges: [
      {
        textDocument: { uri: uriOf(root, "index.ts"), version: 7 },
        edits: [{ range: { start, end: { line: 0, character: 5 } }, newText: "let" }],
      },
    ],
  };
  const synced = {
    file: join(root, "index.ts"),
    version: 1,
    text: "const value = 1;\n",
  };
  const outcome = await applyWorkspaceEdit(response, root, synced);
  expect(outcome).toMatchObject({ outcome: "refused" });
  expect(JSON.stringify(outcome)).toContain("is stale");
  expect(await filesIn(root, ["index.ts"])).toEqual(["const value = 1;\n"]);
});

it("applies same-position insertions in server order", async () => {
  const root = await directory();
  const file = join(root, "a.ts");
  await writeFile(file, "tail");
  const edits = ["first ", "second "].map((newText) => ({
    range: { start, end: start },
    newText,
  }));
  const result = await applyWorkspaceEdit(
    { changes: { [uriOf(root, "a.ts")]: edits } },
    root,
    undefined,
  );
  expect(result.outcome).toBe("written");
  expect(await readFile(file, "utf8")).toBe("first second tail");
});

it("refuses overlapping edits in one file", async () => {
  const root = await directory();
  await writeFile(join(root, "index.ts"), "const value = 1;\n");
  const response = {
    changes: {
      [uriOf(root, "index.ts")]: [
        { range: { start, end: { line: 0, character: 5 } }, newText: "let" },
        {
          range: {
            start: { line: 0, character: 3 },
            end: { line: 0, character: 8 },
          },
          newText: "x",
        },
      ],
    },
  };
  const outcome = await applyWorkspaceEdit(response, root, undefined);
  expect(outcome).toMatchObject({ outcome: "refused" });
  expect(JSON.stringify(outcome)).toContain("overlap");
  expect(await filesIn(root, ["index.ts"])).toEqual(["const value = 1;\n"]);
});

it("refuses a resource operation in documentChanges", async () => {
  const root = await directory();
  await writeFile(join(root, "index.ts"), "const value = 1;\n");
  const response = {
    documentChanges: [
      { kind: "create", uri: uriOf(root, "new.ts") },
      {
        textDocument: { uri: uriOf(root, "index.ts"), version: null },
        edits: [{ range: { start, end: { line: 0, character: 5 } }, newText: "let" }],
      },
    ],
  };
  const outcome = await applyWorkspaceEdit(response, root, undefined);
  expect(outcome).toMatchObject({ outcome: "refused" });
  expect(JSON.stringify(outcome)).toContain("resource operations");
  expect(await filesIn(root, ["index.ts"])).toEqual(["const value = 1;\n"]);
});

it("does not overwrite a file that appeared at the destination after planning", async () => {
  const root = await directory();
  await writeFile(join(root, "old.ts"), "moved\n");
  await writeFile(join(root, "new.ts"), "kept\n");
  await expect(moveFile({ from: join(root, "old.ts"), to: join(root, "new.ts") })).rejects.toThrow(
    "EEXIST",
  );
  expect(await filesIn(root, ["old.ts", "new.ts"])).toEqual(["moved\n", "kept\n"]);
});

it.each(["EXDEV", "EPERM", "ENOTSUP"])(
  "explains a move refused for want of a hard link (%s)",
  async (code) => {
    const root = await directory();
    await writeFile(join(root, "old.ts"), "moved\n");
    links.failure = code;
    onTestFinished(() => {
      links.failure = undefined;
    });
    await expect(
      moveFile({ from: join(root, "old.ts"), to: join(root, "new.ts") }),
    ).rejects.toThrow(`The file system refuses the hard link that moving the file needs (${code})`);
  },
);

it("leaves no destination behind when the old name cannot be removed", async () => {
  const root = await directory();
  const source = join(root, "locked");
  await mkdir(source);
  await writeFile(join(source, "old.ts"), "moved\n");
  await chmod(source, 0o555);
  onTestFinished(() => chmod(source, 0o755));
  await expect(
    moveFile({ from: join(source, "old.ts"), to: join(root, "new.ts") }),
  ).rejects.toThrow("EACCES");
  expect(await readdir(root)).toEqual(["locked"]);
});

const originals = ["const value = 1;\n", "import { value } from './index';\n"];
const renamed = ["let value = 1;\n", "import { renamed } from './index';\n"];

// Writes index.ts and other.ts with the original text; the edit gives them the renamed text.
async function twoFiles(root: string) {
  await writeFile(join(root, "index.ts"), originals[0] ?? "");
  await writeFile(join(root, "other.ts"), originals[1] ?? "");
  return {
    changes: {
      [uriOf(root, "index.ts")]: [
        { range: { start, end: { line: 0, character: 5 } }, newText: "let" },
      ],
      [uriOf(root, "other.ts")]: [
        {
          range: {
            start: { line: 0, character: 9 },
            end: { line: 0, character: 14 },
          },
          newText: "renamed",
        },
      ],
    },
  };
}

it("keeps an intervening editor save and the journal when a move fails", async () => {
  const agentDir = await directory();
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const root = await directory();
  const response = await twoFiles(root);
  const move = { from: join(root, "other.ts"), to: join(root, "moved.ts") };
  Object.assign(links, {
    failure: "EXDEV",
    editorSave: join(root, "index.ts"),
  });
  onTestFinished(() => {
    Object.assign(links, { failure: undefined, editorSave: undefined });
    vi.unstubAllEnvs();
  });
  const outcome = await applyWorkspaceEdit(response, root, undefined, { move });
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(["editor save", renamed[1]]);
  expect(outcome.outcome).toBe("failed");
  const journalDir = join(agentDir, "hl-lsp", "journal");
  const [name] = await readdir(journalDir);
  const entry = join(journalDir, name ?? "");
  expect(JSON.stringify(outcome)).toContain(entry);
  expect(JSON.stringify(outcome)).toContain("index.ts, other.ts");
  expect(JSON.parse(await readFile(entry, "utf8"))).toMatchObject({
    files: [{ original: originals[0] }, { original: originals[1] }],
    move,
  });
});

it("refuses an edit of a read-only file before writing any file", async () => {
  const root = await directory();
  const response = await twoFiles(root);
  await chmod(join(root, "other.ts"), 0o444);
  const outcome = await applyWorkspaceEdit(response, root, undefined);
  expect(outcome).toEqual({
    outcome: "refused",
    reason: "other.ts is read-only",
  });
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(originals);
});

async function recoveryDirectory(home?: string) {
  const agent = home ?? (await directory());
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  return join(agent, "hl-lsp", "recovery");
}

it("retains a save through an old handle after the edit returns", async () => {
  const root = await directory();
  const recovery = await recoveryDirectory();
  const response = await twoFiles(root);
  const file = join(root, "index.ts");
  const handle = await open(file, "r+");
  try {
    expect((await applyWorkspaceEdit(response, root, undefined)).outcome).toBe("written");
    await handle.truncate(0);
    await handle.writeFile("late save");
    await handle.sync();
    expect((await handle.stat()).nlink).toBeGreaterThan(0);
  } finally {
    await handle.close();
  }
  expect(await readdir(root)).toEqual(["index.ts", "other.ts"]);
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(renamed);
  const slot = join(recovery, "0");
  expect((await stat(slot)).mode & 0o777).toBe(0o700);
  const backups = (await readdir(slot)).filter((name) => name.endsWith(".bak")).toSorted();
  expect(await filesIn(slot, backups)).toEqual(["late save", originals[1]]);
  expect(JSON.parse(await readFile(join(slot, "paths.json"), "utf8"))).toEqual(
    Object.fromEntries(backups.map((name, i) => [name, i === 0 ? file : join(root, "other.ts")])),
  );
});

it("reserves the last recovery slot only once without evicting older saves", async () => {
  const recovery = await recoveryDirectory();
  await mkdir(recovery, { recursive: true });
  await Promise.all(Array.from({ length: 255 }, (_, i) => mkdir(join(recovery, String(i)))));
  const prior = join(recovery, "0", "0.bak");
  await writeFile(prior, "prior save");
  const results = await Promise.all(
    [0, 1].map(async () => {
      const root = await directory();
      const result = await applyWorkspaceEdit(await twoFiles(root), root, undefined);
      return [result.outcome, await filesIn(root, ["index.ts", "other.ts"])];
    }),
  );
  expect(results).toContainEqual(["written", renamed]);
  expect(results).toContainEqual(["refused", originals]);
  expect(await readFile(prior, "utf8")).toBe("prior save");
});

it("refuses recovery inside the project before creating any files", async () => {
  const root = await directory();
  await recoveryDirectory(root);
  const result = await applyWorkspaceEdit(await twoFiles(root), root, undefined);
  expect(result.outcome).toBe("refused");
  expect(await readdir(root)).toEqual(["index.ts", "other.ts"]);
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual(originals);
});

it("refuses an oversized recovery batch before editing its first file", async () => {
  const root = await directory();
  await recoveryDirectory();
  const response = await twoFiles(root);
  const large = originals[1] + " ".repeat(4 * 1024 * 1024);
  await writeFile(join(root, "other.ts"), large);
  const result = await applyWorkspaceEdit(response, root, undefined);
  expect(result.outcome).toBe("refused");
  expect(result).toHaveProperty("reason", expect.stringContaining("4 MiB"));
  expect(await filesIn(root, ["index.ts", "other.ts"])).toEqual([originals[0], large]);
});

it("keeps the permissions of an edited file", async () => {
  const root = await directory();
  const response = await twoFiles(root);
  await chmod(join(root, "index.ts"), 0o664);
  await applyWorkspaceEdit(response, root, undefined);
  expect((await stat(join(root, "index.ts"))).mode & 0o777).toBe(0o664);
});

async function pausedApply(root: string, boundary = "journal") {
  vi.stubEnv("PI_CODING_AGENT_DIR", await directory());
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const response = await twoFiles(root);
  const fixture = fileURLToPath(new URL("paused-apply.ts", import.meta.url));
  const from = join(root, "other.ts");
  const to = join(root, "moved.ts");
  const child = spawn(
    process.execPath,
    [fixture, root, JSON.stringify(response), from, to, boundary],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  for await (const chunk of child.stdout)
    if (String(chunk).includes("paused")) return { child, exited };
  throw new Error("The child process exited before it paused");
}

it("names the exact backup to recover when interrupted before publication", async () => {
  const root = await directory();
  const { child, exited } = await pausedApply(root, "backup");
  child.kill("SIGKILL");
  await exited;
  const original = join(root, "index.ts");
  const slot = join(getAgentDir(), "hl-lsp", "recovery", "0");
  const backup = (await readdir(slot)).find((name) => name.endsWith(".bak"));
  if (!backup) throw new Error("Missing displaced file");
  const saved = join(slot, backup);
  const [note] = await recoverInterruptedEdits();
  expect(note).toContain(`${original} was moved to ${saved}`);
  expect(await readFile(saved, "utf8")).toBe(originals[0]);
  await expect(readFile(original)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves an edit alone while the process that applies it runs", async () => {
  const root = await directory();
  await pausedApply(root);
  expect(await recoverInterruptedEdits()).toEqual([]);
  expect(await filesIn(root, ["index.ts", "moved.ts"])).toEqual(renamed);
});

it("reports a killed edit without changing saved text or moving files", async () => {
  const root = await directory();
  const { child, exited } = await pausedApply(root);
  child.kill("SIGKILL");
  await exited;
  await writeFile(join(root, "moved.ts"), "editor save");
  const [note] = await recoverInterruptedEdits();
  expect(await readdir(root)).toEqual(["index.ts", "moved.ts"]);
  expect(await filesIn(root, ["index.ts", "moved.ts"])).toEqual([renamed[0], "editor save"]);
  expect(note).toContain(join(root, "index.ts"));
  expect(note).toContain(join(root, "moved.ts"));
  expect(await recoverInterruptedEdits()).toEqual([note]);
});
