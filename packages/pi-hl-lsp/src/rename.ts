import { randomInt, randomUUID } from "node:crypto";
import {
  access,
  chmod,
  constants,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { errorText } from "pi-hl-utils/errors";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { outside } from "./project-files.js";

const MAX_EDITS = 1000;
const lineBreakPattern = /\r\n|\r|\n/gu;
const position = Type.Object({
  line: Type.Integer({ minimum: 0 }),
  character: Type.Integer({ minimum: 0 }),
});
const textEdit = Type.Object({
  range: Type.Object({ start: position, end: position }),
  newText: Type.String(),
});
const textEdits = Type.Array(textEdit);
const textDocumentEdit = Type.Object({
  textDocument: Type.Object({
    uri: Type.String(),
    version: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  }),
  edits: Type.Array(textEdit),
});
const workspaceEdit = Type.Object({
  changes: Type.Optional(Type.Record(Type.String(), Type.Array(textEdit))),
  documentChanges: Type.Optional(Type.Array(Type.Unknown())),
  changeAnnotations: Type.Optional(
    Type.Record(Type.String(), Type.Object({ needsConfirmation: Type.Optional(Type.Boolean()) })),
  ),
});

// The document the client last sent to the server; a rename computed against it names its version.
export type SyncedDocument = { file: string; version: number; text: string };
export type ChangedFile = { file: string; edits: number };
export type ApplyOutcome =
  | { outcome: "written"; changed: ChangedFile[] }
  | { outcome: "refused"; reason: string }
  | { outcome: "failed"; reason: string };

export type FileMove = { from: string; to: string };
export type MovePlan =
  | { outcome: "planned"; move: FileMove }
  | { outcome: "refused"; reason: string };

type Edit = Static<typeof textEdit>;
type Target = {
  file: string;
  version: number | null | undefined;
  edits: Edit[];
};
type Planned = Target & {
  original: string;
  text: string;
  mode: number;
  dev: number;
};
type Prepared = Planned & { backup: string };
type Refresh = (documents: SyncedDocument[]) => Promise<unknown>;

// Temporary opens must never reuse the version from a previous confirmation.
let confirmationVersion = 1_000_000_000;

// Written before the first file changes and removed after the last step, so a killed apply can be undone.
const journal = Type.Object({
  pid: Type.Integer(),
  files: Type.Array(
    Type.Object({
      file: Type.String(),
      backup: Type.Optional(Type.String()),
      original: Type.String(),
      text: Type.String(),
    }),
  ),
  move: Type.Optional(
    Type.Object({
      from: Type.String(),
      to: Type.String(),
      backup: Type.Optional(Type.String()),
    }),
  ),
});
type Journal = Static<typeof journal>;
type Group = { uri: string; version: number | null | undefined; edits: Edit[] };

class Refusal extends Error {}

export async function applyWorkspaceEdit(
  response: unknown,
  root: string,
  synced: SyncedDocument | undefined,
  {
    move,
    refresh,
    operation,
    signal,
  }: {
    move?: FileMove;
    refresh?: Refresh;
    operation?: "rename";
    signal?: AbortSignal;
  } = {},
): Promise<ApplyOutcome> {
  try {
    const targets = await targetsOf(response, root);
    const files = new Set(targets.map((target) => target.file));
    if (move) {
      files.add(move.from);
      files.add(move.to);
    }
    return await queued([...files].toSorted(), signal, async () => {
      const planned = await planAll(targets, root, synced);
      if (refresh) await confirmTargets(planned, root, synced, refresh, operation);
      signal?.throwIfAborted();
      return writeAll(planned, root, move, signal);
    });
  } catch (error) {
    if (error instanceof Refusal) return { outcome: "refused", reason: error.message };
    throw error;
  }
}

function matchTargets(
  planned: Planned[],
  fresh: Target[],
  documents: SyncedDocument[],
  synced: SyncedDocument | undefined,
  offset: number,
) {
  const mismatch =
    "Cannot verify the workspace edit against the open file versions; no files written";
  if (fresh.length !== planned.length) throw new Refusal(mismatch);
  const versions = new Map(documents.map(({ file, version }) => [file, version]));
  let unversioned = false;
  for (const original of planned) {
    const target = fresh.find(({ file }) => file === original.file);
    if (!target) throw new Refusal(mismatch);
    const version = versions.get(original.file);
    const expected =
      offset && version !== undefined
        ? original.edits.map((edit) => shiftEdit(edit, offset))
        : original.edits;
    if (!isDeepStrictEqual(target.edits, expected)) throw new Refusal(mismatch);
    if (version === undefined) checkSynced(target, original.original, synced, original.file);
    else if (target.version == null) unversioned = true;
    else if (target.version !== version) throw new Refusal(mismatch);
  }
  return unversioned;
}

function shiftEdit(edit: Edit, offset: number) {
  const { start, end } = edit.range;
  return {
    ...edit,
    range: {
      start: { ...start, line: start.line + offset },
      end: { ...end, line: end.line + offset },
    },
  };
}

async function confirmTargets(
  planned: Planned[],
  root: string,
  synced: SyncedDocument | undefined,
  refresh: Refresh,
  operation?: "rename",
) {
  const documents = planned
    .filter(({ file }) => file !== synced?.file)
    .map(({ file, original }) => ({
      file,
      text: original,
      version: confirmationVersion++,
    }));
  if (!documents.length) return;
  const fresh = await targetsOf(await refresh(documents), root);
  if (matchTargets(planned, fresh, documents, synced, 0)) {
    if (operation !== "rename")
      throw new Refusal("Cannot verify additional file versions; no files written");
    // A cached reply cannot track a fresh displacement. Only the original edits reach disk.
    const offset = randomInt(1, 33);
    const shifted = documents.map(({ file, text }) => ({
      file,
      text: "\n".repeat(offset) + text,
      version: confirmationVersion++,
    }));
    matchTargets(planned, await targetsOf(await refresh(shifted), root), shifted, synced, offset);
  }
  for (const target of planned) await checkOriginal(target.file, target.original);
}

async function targetsOf(response: unknown, root: string): Promise<Target[]> {
  if (response === null) throw new Refusal("The server returned no workspace edit");
  if (!Value.Check(workspaceEdit, response))
    throw new Refusal("The server returned an invalid workspace edit");
  if (response.changes !== undefined && response.documentChanges !== undefined)
    throw new Refusal("The workspace edit has both changes and documentChanges");
  const confirmed = Object.values(response.changeAnnotations ?? {}).some(
    (annotation) => annotation.needsConfirmation === true,
  );
  if (confirmed) throw new Refusal("The workspace edit needs user confirmation");
  const groups = groupsOf(response);
  const total = groups.reduce((sum, group) => sum + group.edits.length, 0);
  if (total > MAX_EDITS)
    throw new Refusal(`The workspace edit has ${total} edits; the limit is ${MAX_EDITS}`);
  const targets: Target[] = [];
  for (const group of groups) {
    const file = await realFileOf(group.uri, root);
    if (targets.some((target) => target.file === file))
      throw new Refusal(`The workspace edit changes ${relative(root, file)} twice`);
    targets.push({ file, version: group.version, edits: group.edits });
  }
  return targets;
}

function groupsOf(edit: Static<typeof workspaceEdit>): Group[] {
  if (edit.documentChanges === undefined)
    return Object.entries(edit.changes ?? {}).map(([uri, edits]) => ({
      uri,
      version: undefined,
      edits,
    }));
  return edit.documentChanges.map((change) => {
    if (!Value.Check(textDocumentEdit, change))
      throw new Refusal(
        "The workspace edit has a change that is not a text edit; resource operations are refused",
      );
    return {
      uri: change.textDocument.uri,
      version: change.textDocument.version,
      edits: change.edits,
    };
  });
}

async function realFileOf(uri: string, root: string): Promise<string> {
  const real = await realpath(fileOf(uri)).catch(() => {
    throw new Refusal("The workspace edit targets a missing file");
  });
  if (outside(root, real))
    throw new Refusal("The workspace edit targets a file outside the project");
  if (!(await stat(real)).isFile())
    throw new Refusal("The workspace edit targets a path that is not a regular file");
  return real;
}

function fileOf(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    throw new Refusal("The workspace edit targets a URI that is not a file");
  }
}

// Formatting answers with TextEdit[] for the synced document; the same checks apply to them as to a rename.
export async function applyTextEdits(
  response: unknown,
  root: string,
  synced: SyncedDocument,
  signal: AbortSignal,
): Promise<ApplyOutcome> {
  if (!Value.Check(textEdits, response))
    return {
      outcome: "refused",
      reason: "The server returned invalid text edits",
    };
  return applyWorkspaceEdit(
    { changes: { [pathToFileURL(synced.file).href]: response } },
    root,
    synced,
    { signal },
  );
}

// Holds the queue of every target, in path order, so two renames cannot wait on each other.
async function queued<T>(
  files: string[],
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const [first, ...rest] = files;
  if (first === undefined) return run();
  // Pi cannot remove a waiter. Reject while waiting, then let its callback see the abort.
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal?.reason);
  const stop = () => signal?.removeEventListener("abort", abort);
  signal?.addEventListener("abort", abort, { once: true });
  const pending = withFileMutationQueue(first, () => {
    stop();
    return queued(rest, signal, run);
  });
  return Promise.race([pending, cancelled.promise]).finally(stop);
}

async function planAll(
  targets: Target[],
  root: string,
  synced: SyncedDocument | undefined,
): Promise<Planned[]> {
  const planned: Planned[] = [];
  for (const target of targets) {
    const name = relative(root, target.file);
    const original = await readOriginal(target.file, name);
    checkSynced(target, original, synced, name);
    // The new text replaces the file by rename, which a read-only file would not stop.
    await access(target.file, constants.W_OK).catch(() => {
      throw new Refusal(`${name} is read-only`);
    });
    const { mode, dev } = await stat(target.file);
    planned.push({
      ...target,
      original,
      text: applyEdits(original, target.edits, name),
      mode,
      dev,
    });
  }
  return planned;
}

// Keeps the bytes exact: text that is not UTF-8 would be written back with replacement characters.
async function readOriginal(file: string, name: string): Promise<string> {
  const bytes = await readFile(file);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Refusal(`${name} is not valid UTF-8`);
  return text;
}

// The edit must name the text and version the server last received for this file.
function checkSynced(
  target: Target,
  original: string,
  synced: SyncedDocument | undefined,
  name: string,
): void {
  if (synced?.file === target.file && synced.text !== original)
    throw new Refusal(`${name} changed after the server read it`);
  const versioned = target.version !== undefined && target.version !== null;
  if (versioned && (synced?.file !== target.file || synced.version !== target.version))
    throw new Refusal(`The edit is stale for ${name}: the server computed it for another version`);
}

function lineBounds(text: string): { start: number; end: number }[] {
  const bounds: { start: number; end: number }[] = [];
  let start = 0;
  for (const match of text.matchAll(lineBreakPattern)) {
    bounds.push({ start, end: match.index });
    start = match.index + match[0].length;
  }
  bounds.push({ start, end: text.length });
  return bounds;
}

function offsetOf(
  bounds: { start: number; end: number }[],
  at: Static<typeof position>,
  name: string,
): number {
  const line = bounds[at.line];
  if (line === undefined || at.character > line.end - line.start)
    throw new Refusal(`The workspace edit has a position outside ${name}`);
  return line.start + at.character;
}

// Edits are applied from the end of the text, so earlier offsets stay valid.
function applyEdits(text: string, edits: Edit[], name: string): string {
  const bounds = lineBounds(text);
  const ranges = edits
    .map(({ range, newText }) => ({
      start: offsetOf(bounds, range.start, name),
      end: offsetOf(bounds, range.end, name),
      newText,
    }))
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
  for (const [index, range] of ranges.entries()) {
    const previous = ranges[index - 1];
    if (range.end < range.start)
      throw new Refusal(`The workspace edit has a reversed range in ${name}`);
    if (
      previous &&
      (range.start < previous.end || (range.start === previous.start && range.start !== range.end))
    )
      throw new Refusal(`The workspace edits overlap in ${name}`);
  }
  let result = text;
  for (const range of ranges.toReversed())
    result = result.slice(0, range.start) + range.newText + result.slice(range.end);
  return result;
}

// Checks the new path before any server is asked: it must be free and, after realpath, inside the project.
export async function planMove(from: string, newPath: string, root: string): Promise<MovePlan> {
  try {
    const target = resolve(root, newPath);
    if ((await realpathOrMissing(target)) !== undefined)
      throw new Refusal(`${newPath} already exists`);
    const to = await nearestRealpath(target);
    if (outside(root, to)) throw new Refusal("The new path is outside the project");
    return { outcome: "planned", move: { from, to } };
  } catch (error) {
    if (error instanceof Refusal) return { outcome: "refused", reason: error.message };
    throw error;
  }
}

async function checkMove({ from, to }: FileMove, root: string, signal?: AbortSignal) {
  try {
    const existing = await lstat(to).catch((error: unknown) => {
      if (isMissingPath(error)) return undefined;
      throw error;
    });
    if (existing) throw new Refusal("Destination already exists");
    const parent = dirname(to);
    signal?.throwIfAborted();
    const created = await mkdir(parent, { recursive: true });
    if ((await realpath(parent)) !== parent) throw new Refusal("Destination directory changed");
    await access(parent, constants.W_OK | constants.X_OK);
    await access(dirname(from), constants.W_OK | constants.X_OK);
    if ((await stat(from)).dev !== (await stat(parent)).dev)
      throw new Refusal("The move would cross file systems");
    return created;
  } catch (error) {
    if (signal?.aborted && Object.is(error, signal.reason)) throw error;
    throw new Refusal(`Cannot move to ${relative(root, to)}: ${errorText(error)}`);
  }
}

function backupPath(file: string) {
  return join(dirname(file), `.hl-lsp-${randomUUID()}.bak`);
}

// Never roll back over a path recreated by another writer.
async function restore(file: string, backup: string, cause: unknown): Promise<never> {
  try {
    await link(backup, file);
    await unlink(backup);
  } catch (error) {
    throw new Error(`${errorText(cause)}. Inspect ${backup}: ${errorText(error)}`, {
      cause: error,
    });
  }
  throw cause;
}

export async function moveFile(
  { from, to }: FileMove,
  backup = backupPath(from),
  signal?: AbortSignal,
): Promise<void> {
  await access(dirname(from), constants.W_OK | constants.X_OK);
  signal?.throwIfAborted();
  await link(from, to).catch((error: unknown) => {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP")
      throw new Error(
        `The file system refuses the hard link that moving the file needs (${code})`,
        {
          cause: error,
        },
      );
    throw error;
  });
  await rename(from, backup);
  try {
    const original = await lstat(backup, { bigint: true });
    const moved = await lstat(to, { bigint: true });
    if (original.dev !== moved.dev || original.ino !== moved.ino)
      throw new Error("The move source or destination changed during the move");
  } catch (error) {
    return restore(from, backup, error);
  }
  await unlink(backup);
}

function isMissingPath(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

async function realpathOrMissing(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw error;
  }
}

// The real path a new file would have: its nearest existing ancestor, resolved, plus the missing names.
async function nearestRealpath(path: string): Promise<string> {
  return (
    (await realpathOrMissing(path)) ?? join(await nearestRealpath(dirname(path)), basename(path))
  );
}

function journalDir(): string {
  return join(getAgentDir(), "hl-lsp", "journal");
}

async function checkOriginal(file: string, original: string): Promise<void> {
  if (!(await readFile(file)).equals(Buffer.from(original)))
    throw new Refusal(`${file} changed after planning; kept the newer save`);
}

// Capture the actual displaced file. Publishing by link cannot overwrite a concurrent save.
async function publish(target: Prepared, temporary: string, signal?: AbortSignal) {
  const { file, backup, original } = target;
  // Both publication and restoration need hard links. Probe before removing the live path.
  const probe = `${temporary}.probe`;
  await link(temporary, probe);
  await unlink(probe);
  await checkOriginal(file, original);
  signal?.throwIfAborted();
  await rename(file, backup);
  try {
    await checkOriginal(backup, original);
    await link(temporary, file);
  } catch (error) {
    return restore(file, backup, error);
  }
  // An editor can still save through the original descriptor after this check.
  await checkOriginal(backup, original);
}

async function replaceFile(
  file: string,
  text: string,
  target?: Prepared,
  signal?: AbortSignal,
): Promise<void> {
  const temporary = `${file}.hl-lsp-${randomUUID()}`;
  try {
    await writeFile(temporary, text);
    // Set after the write: a mode given to writeFile is reduced by the umask.
    if (target) {
      await chmod(temporary, target.mode);
      await publish(target, temporary, signal);
    } else await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function reserveRecovery(planned: Planned[], root: string) {
  const dir = join(getAgentDir(), "hl-lsp", "recovery");
  if (!outside(root, await nearestRealpath(dir)))
    throw new Refusal("LSP recovery must be outside the project");
  if (
    planned.reduce((sum, target) => sum + Buffer.byteLength(target.original), 0) >
    4 * 1024 * 1024
  )
    throw new Refusal("The originals exceed the 4 MiB LSP recovery limit per edit");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { dev } = await stat(dir);
  if (planned.some((target) => target.dev !== dev))
    throw new Refusal(`LSP recovery requires files on the same filesystem as ${dir}`);
  const used = new Set(await readdir(dir));
  for (let i = 0; i < 256; i++) {
    if (used.has(String(i))) continue;
    const slot = join(dir, String(i));
    try {
      await mkdir(slot, { mode: 0o700 });
      return slot;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  throw new Refusal(
    `LSP recovery is full. Close editors and stop Pi sessions before reviewing and clearing recovered batches in ${dir}`,
  );
}

async function writeAll(
  planned: Planned[],
  root: string,
  move: FileMove | undefined,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  if (!planned.length) return journalBatch([], root, move, signal);
  const slot = await reserveRecovery(planned, root);
  const paths = join(slot, "paths.json");
  // A journal can outlive its slot. Never reuse its backup names.
  const id = randomUUID();
  const prepared = planned.map((target, i) => ({
    ...target,
    backup: join(slot, `${i}-${id}.bak`),
  }));
  try {
    const mapping = Object.fromEntries(
      prepared.map(({ file, backup }) => [basename(backup), file]),
    );
    await writeFile(paths, JSON.stringify(mapping), { flag: "wx" });
    return await journalBatch(prepared, root, move, signal);
  } finally {
    if ((await readdir(slot)).every((name) => name === "paths.json")) {
      await rm(paths, { force: true });
      await rmdir(slot);
    }
  }
}

async function journalBatch(
  planned: Prepared[],
  root: string,
  move: FileMove | undefined,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  const record: Journal = {
    pid: process.pid,
    files: planned.map(({ file, original, text, backup }) => ({
      backup,
      file,
      original,
      text,
    })),
    ...(move && { move: { ...move, backup: backupPath(move.from) } }),
  };
  await mkdir(journalDir(), { recursive: true });
  const entry = join(journalDir(), `${randomUUID()}.json`);
  await replaceFile(entry, JSON.stringify(record));
  let outcome: ApplyOutcome;
  try {
    signal?.throwIfAborted();
    const created = move && (await checkMove(move, root, signal));
    // Once a project directory or file has changed, finish the batch or report partial writes.
    outcome = await writeJournaled(planned, root, record.move, entry, created ? undefined : signal);
  } catch (error) {
    await unlink(entry);
    throw error;
  }
  if (outcome.outcome === "written") await unlink(entry);
  return outcome;
}

async function writeJournaled(
  planned: Prepared[],
  root: string,
  move: Journal["move"],
  entry: string,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  const attempted: Planned[] = [];
  let action = "";
  try {
    for (const target of planned) {
      attempted.push(target);
      action = `Could not write ${relative(root, target.file)}: `;
      await replaceFile(target.file, target.text, target, signal);
      signal = undefined;
    }
    action = "";
    if (move) await moveFile(move, move.backup, signal);
  } catch (error) {
    if (signal?.aborted && Object.is(error, signal.reason)) throw error;
    return failed(`${action}${errorText(error)}.`, attempted, root, entry);
  }
  return {
    outcome: "written",
    changed: planned.map(({ file, edits }) => ({ file, edits: edits.length })),
  };
}

function failed(reason: string, attempted: Planned[], root: string, entry: string): ApplyOutcome {
  const paths = attempted.map(({ file }) => relative(root, file)).join(", ");
  return {
    outcome: "failed",
    reason: `${reason} ${paths ? `Inspect files for partial edits: ${paths}. ` : ""}Review the edit journal: ${entry}.`,
  };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

// Recovery is read-only: even comparing text immediately before a restore can race an editor save.
export async function recoverInterruptedEdits(): Promise<string[]> {
  const names = await readdir(journalDir()).catch((error: unknown) => {
    if (isMissingPath(error)) return [];
    throw error;
  });
  const notes: string[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const note = await recoverJournal(join(journalDir(), name));
    if (note !== undefined) notes.push(note);
  }
  return notes;
}

async function recoverJournal(entry: string): Promise<string | undefined> {
  let record: unknown;
  try {
    record = JSON.parse(await readFile(entry, "utf8"));
  } catch (error) {
    // Another session can finish its edit between readdir and readFile.
    if (isMissingPath(error)) return undefined;
    if (!(error instanceof SyntaxError)) throw error;
    return `The LSP edit journal ${entry} contains malformed JSON; it was kept.`;
  }
  if (!Value.Check(journal, record))
    return `The LSP edit journal ${entry} is invalid; it was kept.`;
  if (running(record.pid)) return undefined;
  const paths = new Set(record.files.map(({ file }) => file));
  const backups = record.files.map(({ file, backup }) => ({ file, backup }));
  if (record.move) {
    backups.push({ file: record.move.from, backup: record.move.backup });
    paths.add(record.move.from);
    paths.add(record.move.to);
  }
  const notices = [`Interrupted LSP edit. Inspect: ${[...paths].join(", ")}.`];
  for (const { file, backup } of backups) {
    if (backup && (await realpathOrMissing(backup)))
      notices.push(`${file} was moved to ${backup}. Compare both paths before restoring.`);
  }
  notices.push(`Review the edit journal: ${entry}.`);
  return notices.join(" ");
}
