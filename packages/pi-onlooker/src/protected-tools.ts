import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { contentText } from "@earendil-works/pi-ai";
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  defineTool,
  truncateLine,
  type ReadOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isMissingFileError } from "pi-hl-utils/errors";

import { isOnlyName, openFlags } from "./opened-file.js";

/** Directories whose content is credentials or VCS internals (remote URLs can hold tokens). */
const deniedDirectories = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]);
const deniedNames = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ecdsa_sk",
  "id_ed25519",
  "id_ed25519_sk",
]);
const deniedExtensions = /\.(?:pem|key|p8|ppk|p12|pfx|jks|tfvars|tfstate(?:\.backup)?)$/i;
/** Data files only, so source code such as `token.ts` stays reviewable. */
const deniedStems =
  /^(?:secrets?|credentials?|tokens?|passwords?)(?:\.(?:json|ya?ml|toml|ini|env|txt|cfg|conf|xml))?$/i;
const exampleEnv = /^\.env\.(?:example|sample|template)$/i;

/** Whether a root-relative path names a file the Onlooker must never read. */
function deniedPath(rootRelative: string): boolean {
  // Lowercase: macOS and Windows file systems are case-insensitive by default.
  const parts = rootRelative.toLowerCase().split(sep);
  const name = parts.at(-1) ?? "";
  if (parts.slice(0, -1).some((part) => deniedDirectories.has(part))) return true;
  if (deniedDirectories.has(name) || deniedNames.has(name)) return true;
  if (name.startsWith(".env") && !exampleEnv.test(name)) return true;
  return deniedExtensions.test(name) || deniedStems.test(name);
}

const chunkSize = 64 * 1024;

/** An open file's bytes, up to its size at the start, so a growing file still ends. */
async function* fileChunks(file: FileHandle): AsyncGenerator<Buffer> {
  const { size } = await file.stat();
  for (let position = 0; position < size;) {
    const length = Math.min(chunkSize, size - position);
    const { bytesRead, buffer } = await file.read(Buffer.alloc(length), 0, length, position);
    if (!bytesRead) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

function isAnimatedPng(ascii: string): boolean {
  const animation = ascii.indexOf("acTL");
  return animation >= 0 && animation < ascii.indexOf("IDAT");
}

/** A BITMAPINFOHEADER or later, with its one colour plane: text can start with "BM" too. */
function isBmp(head: Buffer): boolean {
  if (head.length < 30 || head.toString("latin1", 0, 2) !== "BM") return false;
  const headerSize = head.readUInt32LE(14);
  return headerSize >= 40 && headerSize <= 124 && head.readUInt16LE(26) === 1;
}

/** The image types Pi's read tool attaches. Pi does not export its own detection. */
function imageMimeType(head: Buffer): string | undefined {
  const ascii = head.toString("latin1");
  if (ascii.startsWith("\xff\xd8\xff") && head[3] !== 0xf7) return "image/jpeg";
  if (ascii.startsWith("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"))
    return isAnimatedPng(ascii) ? undefined : "image/png";
  if (/^GIF8[79]a/.test(ascii)) return "image/gif";
  if (/^RIFF[\s\S]{4}WEBP/.test(ascii)) return "image/webp";
  return isBmp(head) ? "image/bmp" : undefined;
}

/** Pi's read operations on one open file: the path was checked, so nothing opens it again. */
function readOperations(file: FileHandle): ReadOperations {
  return {
    access: async () => {},
    readFile: () => file.readFile(),
    createReadStream: () => fileChunks(file),
    detectImageMimeType: async () => {
      const { bytesRead, buffer } = await file.read(Buffer.alloc(4100), 0, 4100, 0);
      return imageMimeType(buffer.subarray(0, bytesRead));
    },
  };
}

/** Ripgrep decodes a file by its byte order mark, and drops the mark. */
function decoderFor(head: Buffer): TextDecoder {
  if (head[0] === 0xff && head[1] === 0xfe) return new TextDecoder("utf-16le");
  if (head[0] === 0xfe && head[1] === 0xff) return new TextDecoder("utf-16be");
  return new TextDecoder();
}

/** The line numbers a search result shows, by each path its lines could start with. */
function shownLines(text: string): Map<string, Set<number>> {
  const shown = new Map<string, Set<number>>();
  for (const line of text.split("\n")) {
    for (const match of line.matchAll(/[:-](\d+)[:-] /g)) {
      const candidate = line.slice(0, match.index);
      const number = Number(match[1]);
      if (!Number.isSafeInteger(number) || number < 1) continue;
      const positions = shown.get(candidate) ?? new Set<number>();
      positions.add(number);
      shown.set(candidate, positions);
    }
  }
  return shown;
}

/** Keep only requested LF-delimited previews; an unmatched giant line must not be buffered. */
async function grepSourceLines(
  file: FileHandle,
  positions: Set<number>,
  previewSize: number,
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  let decoder: TextDecoder | undefined;
  const last = Math.max(...positions);
  let number = 1;
  let prefix = "";
  function consumeChunk(text: string): boolean {
    let start = 0;
    while (start < text.length) {
      const end = text.indexOf("\n", start);
      if (positions.has(number))
        prefix = (prefix + text.slice(start, end < 0 ? undefined : end)).slice(0, previewSize);
      if (end < 0) break;
      if (positions.has(number)) result.set(number, truncateLine(prefix.replace(/\r$/u, "")).text);
      prefix = "";
      start = end + 1;
      if (++number > last) break;
    }
    return number > last;
  }
  for await (const chunk of fileChunks(file)) {
    signal?.throwIfAborted();
    decoder ??= decoderFor(chunk);
    if (consumeChunk(decoder.decode(chunk, { stream: true }))) break;
  }
  if (number <= last && positions.has(number)) {
    const text = prefix + (decoder?.decode() ?? "");
    result.set(number, truncateLine(text.replace(/\r$/u, "")).text);
  }
  return result;
}

/**
 * Pi's read-only tools confined to one project root. Every path, including each file a search
 * returns, is resolved through symlinks and must stay inside the root and outside the denylist.
 * The observed journal is excluded even inside the root: it can contain context-excluded output.
 * File text comes from the one open file that passed the checks: a path can change after them.
 */
export function createProtectedReadTools(
  root: string,
  observedJournal: () => string | undefined = () => undefined,
): ToolDefinition[] {
  /** The real path when it is readable, else undefined. */
  async function permitted(path: string): Promise<string | undefined> {
    let real: string;
    let inside: string;
    try {
      real = await realpath(path);
      inside = relative(await realpath(root), real);
    } catch {
      return undefined;
    }
    const journal = observedJournal();
    if (journal) {
      const journalPath = await realpath(journal).catch((error: unknown) => {
        if (isMissingFileError(error)) return undefined;
        throw error;
      });
      if (real === journalPath) return undefined;
    }
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
    return deniedPath(inside) ? undefined : real;
  }

  async function checked(input: string | undefined): Promise<string> {
    // Pi tries other spellings only for a path that names nothing, and this one exists.
    const canonical = await permitted(resolve(root, input ?? "."));
    if (!canonical) throw new Error(`Onlooker cannot read ${input ?? "."}`);
    return canonical;
  }

  /** The open file when its path is permitted and still names it, else undefined. */
  async function openPermitted(path: string): Promise<FileHandle | undefined> {
    const real = await permitted(path);
    if (!real) return undefined;
    const file = await open(real, openFlags).catch(() => undefined);
    if (!file) return undefined;
    let safe = false;
    try {
      safe =
        (await permitted(real)) === real &&
        isOnlyName(await file.stat({ bigint: true }), await lstat(real, { bigint: true }));
    } catch {
      // The path changed again: refuse it.
    } finally {
      if (!safe) await file.close();
    }
    return safe ? file : undefined;
  }

  /** What `use` makes of the permitted open file, else undefined. */
  async function withPermitted<T>(
    path: string,
    use: (file: FileHandle) => Promise<T>,
  ): Promise<T | undefined> {
    const file = await openPermitted(path);
    if (!file) return undefined;
    try {
      return await use(file);
    } finally {
      await file.close();
    }
  }

  /** Keep result lines whose path resolves to a permitted file, plus Pi's trailing notice. */
  async function filterLines(
    text: string,
    candidates: (line: string) => string[],
    base: string,
    verify?: (line: string, path: string) => Promise<boolean>,
  ): Promise<string> {
    const notice = /\n\n\[[^\n]*\]$/.exec(text);
    const body = notice ? text.slice(0, notice.index) : text;
    const kept: string[] = [];
    for (const line of body.split("\n")) {
      for (const path of candidates(line)) {
        if ((await permitted(resolve(base, path))) && (!verify || (await verify(line, path)))) {
          kept.push(line);
          break;
        }
      }
    }
    if (!kept.length) return "No permitted results";
    return kept.join("\n") + (notice?.[0] ?? "");
  }

  const read = createReadToolDefinition(root);
  const grep = createGrepToolDefinition(root);
  const find = createFindToolDefinition(root);
  const ls = createLsToolDefinition(root, {
    operations: {
      exists: async (path) => Boolean(await permitted(path)),
      stat: (path) => stat(path),
      readdir: async (path) => {
        const names = await readdir(path);
        const allowed = await Promise.all(names.map((name) => permitted(resolve(path, name))));
        return names.filter((_name, index) => allowed[index]);
      },
    },
  });

  return [
    defineTool({
      ...read,
      async execute(id, params, signal, onUpdate, ctx) {
        const result = await withPermitted(resolve(root, params.path), (file) => {
          const opened = createReadToolDefinition(root, {
            operations: readOperations(file),
          });
          return opened.execute(id, params, signal, onUpdate, ctx);
        });
        if (!result) throw new Error(`Onlooker cannot read ${params.path}`);
        return result;
      },
    }),
    defineTool({
      ...grep,
      async execute(id, params, signal, _onUpdate, ctx) {
        const path = await checked(params.path);
        const directory = (await stat(path)).isDirectory();
        // Refuse a forbidden file before searching it. Ripgrep then opens the path itself, so its
        // lines are checked like those of a directory search; they name the file by its basename.
        if (!directory && !(await withPermitted(path, async () => true)))
          throw new Error(`Onlooker cannot read ${params.path}`);
        const base = directory ? path : dirname(path);
        const result = await grep.execute(id, { ...params, path }, signal, undefined, ctx);
        // `path:12: text` for matches, `path-12- text` for context lines.
        const prefixes = (line: string) =>
          [...line.matchAll(/[:-]\d+[:-] /g)].map((match) => line.slice(0, match.index));
        // Filenames can contain newlines: prove the text belongs to the permitted file,
        // rather than trusting a human-formatted path prefix from a denied file.
        const shown = contentText(result.content);
        const wanted = shownLines(shown);
        // Without a numbered line, a single-file result holds only Pi's own "No matches found".
        if (!directory && !wanted.size) return { ...result, details: undefined };
        const verified = new Map<string, Map<number, string>>();
        const verify = async (line: string, candidate: string) => {
          const match = /^[:-](\d+)[:-] ([\s\S]*)$/u.exec(line.slice(candidate.length));
          const positions = wanted.get(candidate);
          if (!match || !positions) return false;
          let source = verified.get(candidate);
          if (!source) {
            source = await withPermitted(resolve(base, candidate), (file) =>
              grepSourceLines(file, positions, shown.length + 1, signal),
            );
            if (!source) return false;
            verified.set(candidate, source);
          }
          return source.get(Number(match[1])) === match[2];
        };
        return {
          ...result,
          details: undefined,
          content: await Promise.all(
            result.content.map(async (item) =>
              item.type === "text"
                ? {
                    ...item,
                    text: await filterLines(item.text, prefixes, base, verify),
                  }
                : item,
            ),
          ),
        };
      },
    }),
    defineTool({
      ...find,
      async execute(id, params, signal, _onUpdate, ctx) {
        const path = await checked(params.path);
        const result = await find.execute(id, { ...params, path }, signal, undefined, ctx);
        return {
          ...result,
          details: undefined,
          content: await Promise.all(
            result.content.map(async (item) =>
              item.type === "text"
                ? {
                    ...item,
                    text: await filterLines(item.text, (line) => [line.replace(/\/$/, "")], path),
                  }
                : item,
            ),
          ),
        };
      },
    }),
    defineTool({
      ...ls,
      async execute(id, params, signal, onUpdate, ctx) {
        const path = await checked(params.path);
        return ls.execute(id, { ...params, path }, signal, onUpdate, ctx);
      },
    }),
  ];
}
