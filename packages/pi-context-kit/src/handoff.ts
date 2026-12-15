import { isDeepStrictEqual } from "node:util";

import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

import { type FileLists, fileLists, formatFileLists } from "./files.ts";

/** Asks for the sections of Pi's own compaction summary, written from the live context. */
const HANDOFF_PROMPT = `Your context is about to be replaced by a handoff note. Write that note now so you can continue this work without any other memory of the conversation. Do not call tools. Reply with the note only, in markdown, using exactly these sections:

## Goal
What the user is trying to accomplish.

## Constraints & Preferences
- Every requirement and preference the user stated.

## Progress
### Done
- [x] Finished work, with its evidence (commands, results).
### In Progress
- [ ] Current work and its exact state.
### Blocked
- Open issues, if any.

## Key Decisions
- **Decision**: why it was made, and approaches rejected.

## Next Steps
1. The remaining actions, in order.

## Critical Context
- Paths, identifiers, commands, values and error messages needed to continue, quoted exactly.

The most recent messages stay visible after the note, but cover them too. Be dense and specific.`;

/** The live conversation plus a final request for a handoff note, so the cached prefix is reused. */
export function handoffContext(messages: readonly Message[], focus?: string): Context {
  const text = focus?.trim()
    ? `${HANDOFF_PROMPT}\n\nGive extra attention to: ${focus.trim()}`
    : HANDOFF_PROMPT;
  return {
    messages: [
      ...messages,
      {
        role: "user",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      },
    ],
  };
}

/** The note in a handoff response. Throws when the request failed. */
export function handoffNote(response: AssistantMessage): string | undefined {
  if (
    response.stopReason === "error" ||
    response.stopReason === "aborted" ||
    response.stopReason === "length"
  ) {
    throw new Error(response.errorMessage ?? `Handoff request ${response.stopReason}`);
  }
  // Text next to a tool call is a preamble to more work, not a note.
  if (response.content.some((block) => block.type === "toolCall")) {
    throw new Error("Handoff request called a tool");
  }
  const note = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return note || undefined;
}

function visibleUserText(entry: ProjectedSessionEntry): boolean {
  const { sourceEntry, messages } = entry;
  if (sourceEntry.type !== "message" || sourceEntry.message.role !== "user") return false;
  const [visible] = messages;
  if (messages.length !== 1 || visible?.role !== "user") return false;
  const { content } = visible;
  if (!isDeepStrictEqual(content, sourceEntry.message.content)) return false;
  return typeof content === "string"
    ? content.trim().length > 0
    : content.some((block) => block.type === "text" && block.text.trim().length > 0);
}

/** Only point to originals whose text the model actually saw in this window. */
export function userReferences(
  entries: readonly ProjectedSessionEntry[],
  firstKeptEntryId: string,
): string {
  const end = entries.findIndex(({ sourceEntry }) => sourceEntry.id === firstKeptEntryId);
  if (end <= 0) return "";
  const removed = entries.slice(0, end);
  const first = removed.find(visibleUserText)?.sourceEntry.id;
  const last = removed.findLast(visibleUserText)?.sourceEntry.id;
  if (!first || !last || ![first, last].every((id) => /^[\w-]+$/.test(id))) return "";
  const ids = first === last ? first : `${first}, ${last}`;
  const footer = `\n\nEarlier user entries, oldest to newest: ${ids}. Use recall(entryId) for exact wording. Check later corrections before acting.`;
  return footer.length <= 256 ? footer : "";
}

/** The compaction summary and details for a note, with Pi's cumulative file sections. */
export function handoffSummary(
  note: string,
  branch: readonly SessionEntry[],
): { summary: string; details: FileLists } {
  const details = fileLists(branch);
  const files = formatFileLists(details);
  return { summary: files ? `${note}\n\n${files}` : note, details };
}
