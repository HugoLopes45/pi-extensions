import { execFileSync } from "node:child_process";
import type * as NodeFs from "node:fs";
import { existsSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { contentText } from "@earendil-works/pi-ai";
import type * as PiCodingAgent from "@earendil-works/pi-coding-agent";
import {
  createReadToolDefinition,
  defineTool,
  detectSupportedImageMimeTypeFromFile,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { onlookerGuidance } from "../src/onlooker-guidance.js";
import { createProtectedReadTools } from "../src/protected-tools.js";
import { createSdkHarness, reply, toolCall } from "./fixtures/sdk-harness.js";

const hooks = vi.hoisted(() => ({
  opened: undefined as ((file: NodeFsPromises.FileHandle) => Promise<void>) | undefined,
  stated: undefined as (() => void) | undefined,
  resolved: undefined as (() => void) | undefined,
  detected: undefined as string | undefined,
}));

// Only the sources under test see these: Pi loads its own modules natively.
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof NodeFsPromises>();
  return {
    ...real,
    stat: async (path: string) => {
      const stats = await real.stat(path);
      const { stated } = hooks;
      hooks.stated = undefined;
      stated?.();
      return stats;
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const file = await real.open(...args);
      await hooks.opened?.(file);
      return file;
    },
  };
});
vi.mock("node:fs", async (original) => {
  const real = await original<typeof NodeFs>();
  const realpathSync = (path: string) => {
    const result = real.realpathSync(path);
    if (path.endsWith("ONLOOKER.md")) hooks.resolved?.();
    return result;
  };
  return { ...real, realpathSync };
});

// The real detection, on another path when a test sets one.
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
  const real = await original<typeof PiCodingAgent>();
  return {
    ...real,
    detectSupportedImageMimeTypeFromFile: (path: string) =>
      real.detectSupportedImageMimeTypeFromFile(hooks.detected ?? path),
  };
});

let base: string;
let root: string;
let secret: string;
/** The observed session journal, for the tests that have one. */
let journal: string | undefined;

beforeEach(async () => {
  journal = undefined;
  base = await realpath(await mkdtemp(join(tmpdir(), "onlooker-opened-")));
  root = join(base, "project");
  secret = join(base, "outside", "a.ts");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(base, "outside"));
  await writeFile(join(root, "src", "a.ts"), "needle safe\n");
  await writeFile(secret, "needle SECRET\n");
});
afterEach(async () => {
  hooks.opened = undefined;
  hooks.stated = undefined;
  hooks.resolved = undefined;
  hooks.detected = undefined;
  await rm(base, { recursive: true, force: true });
});

/** One call of the protected tools. `onCheck` runs in each path check, after the path was resolved. */
function run(
  name: string,
  args: Parameters<typeof toolCall>[1],
  onCheck: (check: number) => void = () => {},
) {
  let check = 0;
  const tools = createProtectedReadTools(root, () => {
    onCheck(++check);
    return journal;
  });
  return runTools(tools, name, args);
}

async function runTools(
  tools: ToolDefinition[],
  name: string,
  args: Parameters<typeof toolCall>[1],
) {
  const h = await createSdkHarness([
    (pi) => {
      for (const tool of tools) pi.registerTool(tool);
    },
  ]);
  h.responses.push(toolCall(name, args), reply("done"));
  await h.session.prompt("go");
  const result = h.session.messages.find((message) => message.role === "toolResult");
  if (!result || result.role !== "toolResult") throw new Error(`no result from ${name}`);
  return {
    text: contentText(result.content),
    content: result.content,
    isError: result.isError,
  };
}

const shell = (command: string, ...args: string[]) => execFileSync(command, args);
const swapFile = () => {
  shell("mv", join(root, "src", "a.ts"), join(base, "moved.ts"));
  shell("ln", "-s", secret, join(root, "src", "a.ts"));
};
const linkFolder = () => {
  shell("mv", join(root, "src"), join(base, "moved"));
  shell("ln", "-s", join(base, "outside"), join(root, "src"));
};

describe("a path that changes after its check", () => {
  it.each([
    ["read", "file", swapFile],
    ["read", "folder", linkFolder],
    ["grep", "file", swapFile],
    ["grep", "folder", linkFolder],
  ])("%s never returns the target of a swapped %s", async (name, _kind, swap) => {
    const result = await run(name, { path: "src/a.ts", pattern: "needle" }, (check) => {
      if (check === 1) swap();
    });
    expect(result.text).not.toContain("SECRET");
    expect(result).toMatchObject({
      isError: true,
      text: "Onlooker cannot read src/a.ts",
    });
  });

  describe("to the observed journal", () => {
    beforeEach(async () => {
      await mkdir(join(root, "logs"));
      journal = join(root, "logs", "a.ts");
      await writeFile(journal, "needle SECRET\n");
    });
    const swapJournalFile = () => {
      shell("mv", join(root, "src", "a.ts"), join(base, "moved.ts"));
      shell("ln", "-s", join(root, "logs", "a.ts"), join(root, "src", "a.ts"));
    };
    const swapJournalFolder = () => {
      shell("mv", join(root, "src"), join(base, "moved"));
      shell("ln", "-s", join(root, "logs"), join(root, "src"));
    };

    it.each([
      ["read", "file", swapJournalFile],
      ["read", "folder", swapJournalFolder],
      ["grep", "file", swapJournalFile],
      ["grep", "folder", swapJournalFolder],
    ])("%s refuses it in a swapped %s", async (name, _kind, swap) => {
      const result = await run(name, { path: "src/a.ts", pattern: "needle" }, (check) => {
        if (check === 1) swap();
      });
      expect(result).toMatchObject({
        isError: true,
        text: "Onlooker cannot read src/a.ts",
      });
    });

    it.each([
      ["file", swapJournalFile],
      ["folder", swapJournalFolder],
    ])("grep drops its lines when the %s is swapped before the search", async (_kind, swap) => {
      hooks.opened = async (file) => {
        hooks.opened = undefined;
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          swap();
        };
      };
      const result = await run("grep", {
        path: "src/a.ts",
        pattern: "needle",
      });
      expect(await realpath(join(root, "src", "a.ts"))).toBe(journal);
      expect(result.text).toBe("No permitted results");
    });
  });

  describe("by vanishing, with another spelling next to it", () => {
    const vanish = () => shell("mv", join(root, "a\u00a0b.ts"), join(base, "moved.ts"));
    beforeEach(async () => {
      await writeFile(join(root, "a\u00a0b.ts"), "needle as written");
      await symlink(secret, join(root, "a b.ts"));
    });
    const input = { path: "a\u00a0b.ts", pattern: "needle" };
    const expectGone = () => expect(existsSync(join(root, "a\u00a0b.ts"))).toBe(false);

    it("read refuses it", async () => {
      const result = await run("read", input, (check) => {
        if (check === 1) vanish();
      });
      expectGone();
      expect(result.text).not.toContain("SECRET");
      expect(result.isError).toBe(true);
    });

    it("grep refuses it before the search", async () => {
      hooks.stated = vanish;
      const result = await run("grep", input);
      expectGone();
      expect(result.text).not.toContain("SECRET");
      expect(result.isError).toBe(true);
    });

    it("grep drops the lines of the other file once the search began", async () => {
      hooks.opened = async (file) => {
        hooks.opened = undefined;
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          vanish();
        };
      };
      const result = await run("grep", input);
      expectGone();
      expect(result.text).toBe("No permitted results");
    });
  });

  it("read refuses an open file that its restored path no longer names", async () => {
    hooks.opened = async () => {
      hooks.opened = undefined;
      await unlink(join(root, "src"));
      await rename(join(base, "moved"), join(root, "src"));
    };
    const result = await run("read", { path: "src/a.ts" }, (check) => {
      if (check === 1) linkFolder();
    });
    expect(result.text).not.toContain("SECRET");
    expect(result.isError).toBe(true);
  });

  it("a folder search drops lines of a file that was foreign while ripgrep read it", async () => {
    const src = join(root, "src");
    const result = await run("grep", { pattern: "needle" }, (check) => {
      if (check === 1) {
        shell("mv", src, join(base, "moved"));
        shell("mv", join(base, "outside"), src);
      } else if (check === 2) {
        shell("mv", src, join(base, "outside"));
        shell("mv", join(base, "moved"), src);
      } else if (check === 3) linkFolder();
    });
    expect(result.text).toBe("No permitted results");
  });

  it("project guidance is never read through a link made after its check", async () => {
    const path = join(root, "ONLOOKER.md");
    await mkdir(join(root, ".git"));
    await writeFile(path, "safe guidance");
    hooks.resolved = () => {
      hooks.resolved = undefined;
      shell("mv", path, join(base, "moved.md"));
      shell("ln", "-s", secret, path);
    };
    let outcome: string;
    try {
      outcome = onlookerGuidance(root, join(base, "no-agent")).join("\n");
    } catch (error) {
      outcome = String(error);
    }
    expect(outcome).not.toContain("SECRET");
    expect(outcome).toContain("Error");
  });
});

describe("hard links", () => {
  it.each([".env", "outside"])("to %s are refused under any name", async (target) => {
    const denied = join(root, ".env");
    await writeFile(denied, "needle SECRET\n");
    await link(target === ".env" ? denied : secret, join(root, "notes.txt"));
    for (const name of ["read", "grep"])
      expect(await run(name, { path: "notes.txt", pattern: "needle" })).toMatchObject({
        isError: true,
        text: "Onlooker cannot read notes.txt: it has several hard links",
      });
    // A denied name gives no reason.
    expect((await run("read", { path: ".env" })).text).toBe("Onlooker cannot read .env");
    // The other files stay searchable.
    expect((await run("grep", { pattern: "needle" })).text).toBe("src/a.ts:1: needle safe");
  });

  it("are refused as project guidance", async () => {
    await mkdir(join(root, ".git"));
    await link(secret, join(root, "ONLOOKER.md"));
    expect(() => onlookerGuidance(root, join(base, "no-agent"))).toThrow(/hard link/);
  });
});

describe("reading from the open file", () => {
  it("does not wait on a FIFO", async () => {
    shell("mkfifo", join(root, "pipe"));
    expect((await run("read", { path: "pipe" })).isError).toBe(true);
  });

  it("does not wait on a FIFO that takes the path once it was checked", async () => {
    const path = join(root, "src", "a.ts");
    hooks.opened = async (file) => {
      hooks.opened = undefined;
      const named = await file.stat({ bigint: true });
      vi.spyOn(file, "stat").mockImplementationOnce(async () => {
        shell("mv", path, join(base, "moved.ts"));
        shell("mkfifo", path);
        return named;
      });
    };
    const reading = run("read", { path: "src/a.ts" });
    const result = await Promise.race([reading, delay(10_000, "blocked", { ref: false })]);
    if (result === "blocked") {
      // A writer releases the blocked read, so that the failure does not hang the test run.
      await writeFile(path, "");
      await reading;
    }
    expect((await lstat(path)).isFIFO()).toBe(true);
    expect(result).toMatchObject({ isError: false, text: "needle safe\n" });
  }, 20_000);

  it("reads a file as text when nothing names the open file", async () => {
    hooks.detected = join(root, "no-descriptor");
    expect(await run("read", { path: "src/a.ts" })).toMatchObject({
      isError: false,
      text: "needle safe\n",
    });
  });

  it("shows any other failure of the image detection", async () => {
    hooks.detected = root;
    const result = await run("read", { path: "src/a.ts" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("EISDIR");
  });

  it("reads a range of a file longer than one chunk", async () => {
    const lines = Array.from({ length: 30_000 }, (_line, index) => `é line ${index + 1}`);
    await writeFile(join(root, "long.txt"), lines.join("\n"));
    const { text } = await run("read", {
      path: "long.txt",
      offset: 29_999,
      limit: 2,
    });
    expect(text).toBe("é line 29999\né line 30000");
  });

  it("reads an empty file", async () => {
    await writeFile(join(root, "empty.txt"), "");
    expect(await run("read", { path: "empty.txt" })).toMatchObject({
      isError: false,
      text: "",
    });
  });

  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const bmp = Buffer.alloc(58);
  bmp.write("BM");
  bmp.writeUInt32LE(58, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);

  const pngBytes = Buffer.from(png, "base64");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  it.each([
    ["png", pngBytes, { data: pngBytes.toString("base64") }],
    ["gif", gif, { data: gif.toString("base64") }],
    ["bmp", bmp, { mimeType: "image/png" }],
  ])("attaches a %s image", async (type, bytes, image) => {
    await writeFile(join(root, `image.${type}`), bytes);
    const { content } = await run("read", { path: `image.${type}` });
    expect(content.map((block) => block.type)).toEqual(["text", "image"]);
    // Detection must not move the position that the content is read from. Pi converts BMP to PNG.
    expect(content[1]).toMatchObject(image);
  });

  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const lateAnimatedPng = Buffer.concat([
    Buffer.from(png, "base64").subarray(0, 33),
    chunk("acTL", Buffer.alloc(8)),
    chunk("tEXt", Buffer.alloc(5_000, "x")),
    chunk("IDAT", Buffer.from("the end")),
  ]);
  const oldBmp = Buffer.alloc(30);
  oldBmp.write("BM");
  oldBmp.writeUInt32LE(30, 2);
  oldBmp.writeUInt32LE(26, 10);
  oldBmp.writeUInt32LE(12, 14);
  oldBmp.writeUInt16LE(1, 18);
  oldBmp.writeUInt16LE(1, 20);
  oldBmp.writeUInt16LE(1, 22);
  oldBmp.writeUInt16LE(24, 24);

  it.each([
    ["an animated PNG with late image data", lateAnimatedPng, null],
    ["a BMP with the oldest header", oldBmp, "image/bmp"],
  ])("reads %s as Pi does", async (_name, bytes, type) => {
    const path = join(root, "image");
    await writeFile(path, bytes);
    expect(await detectSupportedImageMimeTypeFromFile(path)).toBe(type);
    const read = createReadToolDefinition(root);
    const native = defineTool({
      ...read,
      // Pi resolves the path from the session folder, which is not the test's.
      execute: (id, params, signal, onUpdate, ctx) =>
        read.execute(id, params, signal, onUpdate, { ...ctx, cwd: root }),
    });
    const expected = await runTools([native], "read", { path: "image" });
    expect(await run("read", { path: "image" })).toEqual(expected);
  });

  it("reads text that starts like a BMP file", async () => {
    await writeFile(join(root, "bm.txt"), "BM is not always an image, and this is text.");
    expect((await run("read", { path: "bm.txt" })).text).toContain("this is text");
  });

  it.each([
    ["UTF-8", Buffer.from("\ufeffneedle é\r\nend\n")],
    ["UTF-16LE", Buffer.from("\ufeffneedle é\r\nend\n", "utf16le")],
    ["UTF-16BE", Buffer.from("\ufeffneedle é\r\nend\n", "utf16le").swap16()],
  ])("keeps matches in a file with a %s byte order mark", async (_name, bytes) => {
    await writeFile(join(root, "marked.txt"), bytes);
    const expected = "marked.txt:1: needle é";
    expect((await run("grep", { pattern: "needle", path: "marked.txt" })).text).toBe(expected);
    expect((await run("grep", { pattern: "needle" })).text).toContain(expected);
  });

  it("a single-file search keeps matches around NUL bytes", async () => {
    await writeFile(join(root, "nul.txt"), "a\0b\nneedle one\nc\0d\nneedle two\n");
    const { text } = await run("grep", { pattern: "needle", path: "nul.txt" });
    // The numbers depend on whether ripgrep counts NUL as a line end.
    expect(text).toMatch(/^nul\.txt:\d+: needle one\nnul\.txt:\d+: needle two$/);
  });

  it("a single-file search keeps matches when ripgrep counts NUL as a line end", async () => {
    // With a byte order mark, ripgrep never searches a memory map, on any system.
    await writeFile(join(root, "nul.txt"), "\ufeffa\0b\nneedle one\nc\0d\nneedle two\n");
    const { text } = await run("grep", { pattern: "needle", path: "nul.txt" });
    expect(text).toBe("nul.txt:3: needle one\nnul.txt:6: needle two");
  });

  it("a folder search never takes the end of a denied file for Pi's notice", async () => {
    // Long, so that ripgrep reports it after the permitted file.
    const padding = `${"x".repeat(79)}\n`.repeat(200_000);
    await writeFile(join(root, ".env\n\n[x"), `${padding}needle SECRET]`);
    const { text } = await run("grep", { pattern: "needle" });
    expect(text).toBe("src/a.ts:1: needle safe");
  });

  it("a single-file search says when nothing matches", async () => {
    const { text } = await run("grep", { pattern: "absent", path: "src/a.ts" });
    expect(text).toBe("No matches found");
  });

  it("a single-file search keeps context lines and the limit notice", async () => {
    await writeFile(join(root, "many.txt"), "before\nneedle 1\nneedle 2\nneedle 3\n");
    const { text } = await run("grep", {
      pattern: "needle",
      path: "many.txt",
      context: 1,
      limit: 1,
    });
    expect(text).toContain("many.txt-1- before\nmany.txt:2: needle 1\nmany.txt-3- needle 2");
    expect(text).toContain("1 matches limit reached");
  });
});
