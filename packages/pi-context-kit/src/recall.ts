import { Worker } from "node:worker_threads";

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface SearchOptions {
  query: string;
  regex?: boolean;
  offset?: number;
  limit?: number;
}

export interface ReadOptions {
  offset?: number;
  limit?: number;
}

const MAX_RESULTS = 50;
const DEFAULT_RESULTS = 20;
const MAX_CHARS = 50_000;
const DEFAULT_CHARS = 20_000;
const SNIPPET_CHARS = 160;
const REGEX_DEADLINE_MS = 500;

type RegexWorkerResult = { type: "success"; indexes: number[] } | { type: "error"; error: string };

/** Searches the raw text of every entry on the branch, including compacted and edited ones. */
export async function searchEntries(
  branch: readonly SessionEntry[],
  options: SearchOptions,
  signal?: AbortSignal,
): Promise<string> {
  const indexed = branch.flatMap((entry) => {
    const text = entryText(entry);
    return text ? [{ entry, text }] : [];
  });
  const query = options.regex ? options.query : options.query.toLowerCase();
  const indexes = options.regex
    ? await regexIndexes(
        indexed.map(({ text }) => text),
        query,
        signal,
      )
    : indexed.map(({ text }) => text.toLowerCase().indexOf(query));
  return searchPage(indexed, indexes, options);
}

function searchPage(
  indexed: readonly { entry: SessionEntry; text: string }[],
  indexes: readonly number[],
  options: SearchOptions,
): string {
  const offset = clamp(options.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = clamp(options.limit, 1, MAX_RESULTS, DEFAULT_RESULTS);
  const page: string[] = [];
  const recallIds = new Map<string, string>();
  let matches = 0;
  // Visit originals first so only the requested page needs snippets, even across the boundary.
  for (const copies of [false, true]) {
    for (let i = indexed.length - 1; i >= 0; i--) {
      const index = indexes[i];
      if (index === undefined || index < 0) continue;
      const item = indexed[i];
      if (!item || isRecallResult(item.entry) !== copies) continue;
      matches++;
      if (matches > offset && page.length < limit) {
        page.push(formatHit(item.entry, item.text, index, copies ? recallIds : undefined));
      }
    }
  }
  return formatPage(page, offset, matches);
}

function formatHit(
  entry: SessionEntry,
  text: string,
  index: number,
  recallIds?: Map<string, string>,
) {
  const same = recallIds?.get(text);
  if (same) return `${entry.id} = ${same}`;
  recallIds?.set(text, entry.id);
  return `${entry.id} ${entryLabel(entry)}: ${snippet(text, index)}`;
}

function formatPage(page: string[], offset: number, matches: number): string {
  if (matches === 0) return "No entries match.";
  const end = offset + page.length;
  if (end < matches) page.push(`[${matches} matches. Use offset=${end} for more.]`);
  return page.join("\n");
}

/** Returns one entry's raw text, paged by characters. */
export function readEntry(
  branch: readonly SessionEntry[],
  entryId: string,
  options: ReadOptions,
): string {
  const entry = branch.find((candidate) => candidate.id === entryId);
  if (!entry) throw new Error(`No entry ${entryId} on the current branch.`);
  const text = entryText(entry);
  const offset = clamp(options.offset, 0, text.length, 0);
  const limit = clamp(options.limit, 1, MAX_CHARS, DEFAULT_CHARS);
  const end = Math.min(text.length, offset + limit);
  const page = text.slice(offset, end);
  return end < text.length
    ? `${page}\n\n[Showing characters ${offset}-${end} of ${text.length}. Use offset=${end} to continue.]`
    : page;
}

function regexIndexes(
  texts: string[],
  query: string,
  signal: AbortSignal | undefined,
): Promise<number[]> {
  if (signal?.aborted) return Promise.reject(new Error("Search aborted."));
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    try {
      const pattern = new RegExp(workerData.query, "i");
      parentPort.postMessage({ type: "success", indexes: workerData.texts.map((text) => text.search(pattern)) });
    } catch (error) {
      parentPort.postMessage({ type: "error", error: error.message });
    }
  `;
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, {
      eval: true,
      workerData: { query, texts },
    });
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      action();
    };
    const onAbort = () => finish(() => reject(new Error("Search aborted.")));
    const timer = setTimeout(
      () =>
        finish(() => reject(new Error(`Regex search exceeded ${REGEX_DEADLINE_MS}ms deadline.`))),
      REGEX_DEADLINE_MS,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (result: RegexWorkerResult) => {
      if (result.type === "error")
        finish(() => reject(new Error(`Invalid regex: ${result.error}`)));
      else finish(() => resolve(result.indexes));
    });
    worker.once("error", (error) => finish(() => reject(error)));
    worker.once("exit", (code) => {
      if (code !== 0) finish(() => reject(new Error(`Regex worker exited with code ${code}.`)));
    });
  });
}

function isRecallResult(entry: SessionEntry): boolean {
  return (
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    entry.message.toolName === "recall"
  );
}

function entryLabel(entry: SessionEntry): string {
  if (entry.type !== "message") return entry.type;
  const { message } = entry;
  return message.role === "toolResult" ? `toolResult ${message.toolName}` : message.role;
}

function entryText(entry: SessionEntry): string {
  switch (entry.type) {
    case "message":
      return messageText(entry.message);
    case "custom_message":
      return contentText(entry.content);
    case "compaction":
    case "branch_summary":
      return entry.summary;
    default:
      return "";
  }
}

function messageText(message: Extract<SessionEntry, { type: "message" }>["message"]): string {
  switch (message.role) {
    case "user":
    case "custom":
      return contentText(message.content);
    case "assistant":
      return message.content
        .map((block) => {
          if (block.type === "text") return block.text;
          if (block.type === "thinking") return `[thinking] ${block.thinking}`;
          return `[tool call ${block.name} ${JSON.stringify(block.arguments)}]`;
        })
        .join("\n");
    case "toolResult":
      return `[${message.toolName} result${message.isError ? " error" : ""}]\n${contentText(message.content)}`;
    case "system":
      return "";
    case "bashExecution":
      return message.excludeFromContext ? "" : JSON.stringify(message);
    default:
      return JSON.stringify(message);
  }
}

function contentText(content: string | readonly (TextContent | ImageContent)[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => (block.type === "text" ? block.text : `[image ${block.mimeType}]`))
    .join("\n");
}

function snippet(text: string, index: number): string {
  const start = Math.max(0, index - SNIPPET_CHARS / 2);
  const flat = text
    .slice(start, start + SNIPPET_CHARS)
    .replace(/\s+/g, " ")
    .trim();
  return `${start > 0 ? "…" : ""}${flat}${start + SNIPPET_CHARS < text.length ? "…" : ""}`;
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
