import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { contentText } from "@earendil-works/pi-ai";
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  defineTool,
  detectSupportedImageMimeTypeFromFile,
  truncateLine,
  type ReadOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isMissingFileError } from "pi-hl-utils/errors";

import { hasOneName, isNamedFile, openFlags } from "./opened-file.js";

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

/**
 * The path Pi's image detection opens. POSIX can name the open file itself, so a path swapped for
 * a FIFO cannot block it. Windows has no such name: a file swapped in at that moment can reveal
 * its image type, never its content.
 */
function detectionPath(file: FileHandle, real: string): string {
  return process.platform === "win32" ? real : `/dev/fd/${file.fd}`;
}

/**
 * The open file's image type. Without a name for the open file, such as in a chroot without
 * `/dev/fd`, it counts as text: opening its path again could read another file.
 */
async function imageType(file: FileHandle, real: string): Promise<string | null> {
  try {
    return await detectSupportedImageMimeTypeFromFile(detectionPath(file, real));
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

/** Pi's read operations on one open file, whose path was checked: its content is never reopened. */
function readOperations(file: FileHandle, real: string): ReadOperations {
  return {
    access: async () => {},
    readFile: () => file.readFile(),
    createReadStream: () => fileChunks(file),
    detectImageMimeType: () => imageType(file, real),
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

/**
 * Keep only requested previews of lines that end at LF, and also at NUL when `nulEnds`. An
 * unmatched giant line must not be buffered.
 */
async function grepSourceLines(
  file: FileHandle,
  positions: Set<number>,
  previewSize: number,
  nulEnds: boolean,
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  let decoder: TextDecoder | undefined;
  const last = Math.max(...positions);
  let number = 1;
  let prefix = "";
  function consumeChunk(decoded: string): boolean {
    const text = nulEnds ? decoded.replaceAll("\0", "\n") : decoded;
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
 * The result text and Pi's trailing notice. Pi adds one only with result `details`; without them,
 * that text comes from a file name or content.
 */
function splitNotice(text: string, hasNotice: boolean): [body: string, notice: string] {
  const at = hasNotice ? text.search(/\n\n\[[^\n]*\]$/) : -1;
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at)];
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

  /**
   * The open file and its real path when that path is permitted and still names it, else undefined.
   * `onHardLinks` is called when only its other names prevent it.
   */
  async function openPermitted(
    path: string,
    onHardLinks?: () => void,
  ): Promise<{ file: FileHandle; real: string } | undefined> {
    const real = await permitted(path);
    if (!real) return undefined;
    const file = await open(real, openFlags).catch(() => undefined);
    if (!file) return undefined;
    let named = false;
    let safe = false;
    try {
      if ((await permitted(real)) === real) {
        const stats = await lstat(real, { bigint: true });
        named = isNamedFile(await file.stat({ bigint: true }), stats);
        safe = named && hasOneName(stats);
      }
    } catch {
      // The path changed again: refuse it.
    } finally {
      if (!safe) await file.close();
    }
    if (safe) return { file, real };
    if (named) onHardLinks?.();
    return undefined;
  }

  /** What `use` makes of the permitted open file, else undefined. */
  async function withPermitted<T>(
    path: string,
    use: (file: FileHandle, real: string) => Promise<T>,
    onHardLinks?: () => void,
  ): Promise<T | undefined> {
    const opened = await openPermitted(path, onHardLinks);
    if (!opened) return undefined;
    try {
      return await use(opened.file, opened.real);
    } finally {
      await opened.file.close();
    }
  }

  /** Refuse a file for its hard links, naming only the path as the Onlooker wrote it. */
  function refuseHardLinks(input: string | undefined): never {
    throw new Error(`Onlooker cannot read ${input}: it has several hard links`);
  }

  /** Keep result lines whose path resolves to a permitted file, plus Pi's trailing notice. */
  async function filterLines(
    text: string,
    hasNotice: boolean,
    candidates: (line: string) => string[],
    base: string,
    verify?: (line: string, path: string) => Promise<boolean>,
  ): Promise<string> {
    const [body, notice] = splitNotice(text, hasNotice);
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
    return kept.join("\n") + notice;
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
        const result = await withPermitted(
          resolve(root, params.path),
          (file, real) => {
            const opened = createReadToolDefinition(root, {
              operations: readOperations(file, real),
            });
            return opened.execute(id, params, signal, onUpdate, ctx);
          },
          () => refuseHardLinks(params.path),
        );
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
        const refuse = () => refuseHardLinks(params.path);
        if (!directory && !(await withPermitted(path, async () => true, refuse)))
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
        // In a file named directly, ripgrep can count NUL as a line end, depending on how it reads
        // the file. Accept both numberings: either way the text comes from the permitted file.
        const numberings = directory ? [false] : [false, true];
        const verified = new Map<string, Map<number, string>[]>();
        const verify = async (line: string, candidate: string) => {
          const match = /^[:-](\d+)[:-] ([\s\S]*)$/u.exec(line.slice(candidate.length));
          const positions = wanted.get(candidate);
          if (!match || !positions) return false;
          let sources = verified.get(candidate);
          if (!sources) {
            sources = await withPermitted(resolve(base, candidate), (file) =>
              Promise.all(
                numberings.map((nulEnds) =>
                  grepSourceLines(file, positions, shown.length + 1, nulEnds, signal),
                ),
              ),
            );
            if (!sources) return false;
            verified.set(candidate, sources);
          }
          return sources.some((source) => source.get(Number(match[1])) === match[2]);
        };
        return {
          ...result,
          details: undefined,
          content: await Promise.all(
            result.content.map(async (item) =>
              item.type === "text"
                ? {
                    ...item,
                    text: await filterLines(
                      item.text,
                      result.details !== undefined,
                      prefixes,
                      base,
                      verify,
                    ),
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
                    text: await filterLines(
                      item.text,
                      result.details !== undefined,
                      (line) => [line.replace(/\/$/, "")],
                      path,
                    ),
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
