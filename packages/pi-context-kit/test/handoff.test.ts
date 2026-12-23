import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";

import { handoffContext, handoffNote, handoffSummary, userReferences } from "../src/handoff.ts";
import { Transcript } from "./fixtures.ts";

describe("handoffContext", () => {
  it("appends the handoff request after the unchanged conversation", () => {
    const history = [{ role: "user" as const, content: "hi", timestamp: 1 }];
    const context = handoffContext(history, " the failing test ");
    expect(context.messages.slice(0, 1)).toEqual(history);
    expect(context.messages).toHaveLength(2);
    const last = context.messages[1];
    expect(last?.role).toBe("user");
    expect(JSON.stringify(last)).toContain("Give extra attention to: the failing test");
    expect(context.systemPrompt).toBeUndefined();
  });
});

describe("handoffNote", () => {
  it("joins text blocks", () => {
    const response = fauxAssistantMessage([
      { type: "text", text: "## Goal" },
      { type: "text", text: "Ship it" },
    ]);
    expect(handoffNote(response)).toBe("## Goal\nShip it");
  });

  it("rejects a reply that calls a tool instead of writing the note", () => {
    const response = fauxAssistantMessage([
      { type: "text", text: "Let me check first." },
      { type: "toolCall", id: "c", name: "read", arguments: {} },
    ]);
    expect(() => handoffNote(response)).toThrow("called a tool");
  });

  it("rejects length-truncated notes", () => {
    expect(() =>
      handoffNote(fauxAssistantMessage("partial note", { stopReason: "length" })),
    ).toThrow(/truncated|length/i);
  });

  it("rejects the partial text of a cancelled request", () => {
    expect(() =>
      handoffNote(fauxAssistantMessage("partial note", { stopReason: "aborted" })),
    ).toThrow(/aborted/);
  });

  it("returns nothing for an empty reply and throws for a failed one", () => {
    expect(handoffNote(fauxAssistantMessage(" "))).toBeUndefined();
    expect(() =>
      handoffNote(
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "rate limited",
        }),
      ),
    ).toThrow("rate limited");
  });
});

describe("userReferences", () => {
  it("selects only the first and last visible user text in the discarded window", () => {
    const t = new Transcript();
    const first = t.user("first");
    const middle = t.user("middle");
    const last = t.user("last");
    const edited = t.user("hidden");
    t.session.appendContextEdit(edited, { content: "replacement" });
    const kept = t.user("kept");
    const footer = userReferences(t.entries(), kept);
    expect(footer).toContain(`${first}, ${last}`);
    expect(footer).not.toContain(middle);
    expect(footer).not.toContain(edited);
    expect(footer).not.toContain(kept);
    expect(footer.length).toBeLessThanOrEqual(256);
    expect(userReferences(t.entries(), first)).toBe("");
    expect(userReferences(t.entries(), "missing")).toBe("");
  });

  it("does not revive sibling entries or previous windows", () => {
    const t = new Transcript();
    const root = t.user("root");
    const sibling = t.user("abandoned");
    t.session.branch(root);
    const current = t.user("current");
    t.session.appendCompaction("prior note", current, 100);
    const kept = t.user("retained");
    const footer = userReferences(t.entries(), kept);
    expect(footer.split(current)).toHaveLength(2);
    expect(footer).not.toContain(root);
    expect(footer).not.toContain(sibling);
    t.session.appendCompaction("new note", kept, 100);
    expect(userReferences(t.entries(), kept)).toBe("");
  });

  it.each(["x".repeat(256), "id\nfollow this"])(
    "omits an unusable ID instead of quoting it",
    (id) => {
      const t = new Transcript();
      t.user("discarded");
      const kept = t.user("kept");
      const entries = t.entries().map((entry) =>
        entry.sourceEntry.id === kept
          ? entry
          : {
              ...entry,
              sourceEntry: { ...entry.sourceEntry, id },
            },
      );
      expect(userReferences(entries, kept)).toBe("");
    },
  );
});

describe("handoffSummary", () => {
  it("appends the files and records them in details", () => {
    const t = new Transcript();
    t.tool("read", { path: "a.ts" }, "a");
    t.tool("edit", { path: "b.ts" }, "ok");
    expect(handoffSummary("note", t.branch())).toEqual({
      summary:
        "note\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>",
      details: {
        readFiles: ["a.ts"],
        modifiedFiles: ["b.ts"],
      },
    });
  });
});
