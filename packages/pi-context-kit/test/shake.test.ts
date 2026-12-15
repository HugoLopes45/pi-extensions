import { describe, expect, it } from "vitest";

import { shake } from "../src/shake.ts";
import { filler, Transcript } from "./fixtures.ts";

const ELIDE = {
  protectTokens: 500,
  minSavings: 0,
  blockMinTokens: 100,
};

function fenced(tokens: number): string {
  return `\`\`\`ts\n${filler(tokens)}\n\`\`\``;
}

describe("shake", () => {
  it("elides large fenced and XML blocks outside the protected window", () => {
    const t = new Transcript();
    const user = t.assistant(`before\n${fenced(300)}\nafter <log>\n${filler(300)}\n</log> end`);
    t.assistant(filler(600));
    const edits = shake(t.entries(), ELIDE);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.targetId).toBe(user);
    expect(edits[0]?.content).toEqual([
      {
        type: "text",
        text:
          `before\n[Elided block: about 303 tokens. Call recall with entryId "${user}" to read it.]\n` +
          `after [Elided block: about 304 tokens. Call recall with entryId "${user}" to read it.] end`,
      },
    ]);
  });

  it("elides a block that reaches the minimum after rounding up", () => {
    const t = new Transcript();
    const id = t.assistant(`<a>${"x".repeat(390)}</a>`);
    t.assistant(filler(600));
    expect(shake(t.entries(), ELIDE)[0]?.targetId).toBe(id);
  });

  it("elides blocks quickly in output with many unclosed tags", () => {
    const t = new Transcript();
    const page = `${"<br>line\n".repeat(25_000)}<log>\n${filler(300)}\n</log>`;
    const id = t.assistant(page);
    t.assistant(filler(600));
    const started = performance.now();
    const edits = shake(t.entries(), ELIDE);
    expect(performance.now() - started).toBeLessThan(200);
    expect(edits[0]?.targetId).toBe(id);
    expect(JSON.stringify(edits[0]?.content)).toContain("[Elided block: about 304 tokens.");
  });

  it("elides blocks quickly in output with many unclosed fences", () => {
    const t = new Transcript();
    const id = t.assistant(`${"a````\n```\n".repeat(20_000)}${fenced(300)}`);
    t.assistant(filler(600));
    const started = performance.now();
    const edits = shake(t.entries(), ELIDE);
    expect(performance.now() - started).toBeLessThan(200);
    expect(edits[0]?.targetId).toBe(id);
    expect(JSON.stringify(edits[0]?.content)).toContain("[Elided block: about 303 tokens.");
  });

  it("elides blocks quickly in output with unclosed fences of many lengths", () => {
    const runs = (mark: string) =>
      Array.from({ length: 300 }, (_, i) => `a${mark.repeat(i + 3)}\n`).join("");
    const t = new Transcript();
    const id = t.assistant(
      `${fenced(300)}\n${"`".repeat(400)}\n${"~".repeat(400)}\n${runs("`")}${runs("~")}${"x\n".repeat(55_000)}`,
    );
    t.assistant(filler(600));
    const started = performance.now();
    const edits = shake(t.entries(), ELIDE);
    expect(performance.now() - started).toBeLessThan(200);
    expect(edits[0]?.targetId).toBe(id);
  });

  it("elides blocks quickly in output with many fences on one line", () => {
    const t = new Transcript();
    const id = t.assistant(`${fenced(300)}\n${"``` ~~~ ".repeat(60_000)}\n`);
    t.assistant(filler(600));
    const started = performance.now();
    const edits = shake(t.entries(), ELIDE);
    expect(performance.now() - started).toBeLessThan(200);
    expect(edits[0]?.targetId).toBe(id);
  });

  it("keeps a fence that only a shorter fence follows", () => {
    const t = new Transcript();
    const text = `\`\`\`\`ts\n${filler(300)}\n\`\`\``;
    t.assistant(text);
    t.assistant(filler(600));
    expect(shake(t.entries(), ELIDE)).toEqual([]);
  });

  it("elides a fence that a shorter and then a longer fence follow", () => {
    const t = new Transcript();
    const id = t.assistant(`\`\`\`\`\n${filler(300)}\n\`\`\`\n${filler(10)}\n\`\`\`\`\`\`\nafter`);
    t.assistant(filler(600));
    const [elided] = shake(t.entries(), ELIDE);
    expect(elided?.targetId).toBe(id);
    expect(JSON.stringify(elided?.content)).toMatch(/it\.\]\\nafter/);
  });

  it("elides the whole closing fence when it is longer than the opening fence", () => {
    const t = new Transcript();
    t.assistant(`~~~\n${filler(300)}\n~~~~~\nafter`);
    t.assistant(filler(600));
    expect(JSON.stringify(shake(t.entries(), ELIDE)[0]?.content)).toMatch(/it\.\]\\nafter/);
  });

  it("preserves user instructions and user images", () => {
    const t = new Transcript();
    const instruction = `Preserve this instruction.\\n${fenced(600)}`;
    const user = t.session.appendMessage({
      role: "user",
      content: [
        { type: "text", text: instruction },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
      timestamp: Date.now(),
    });
    const edits = shake(t.entries(), { ...ELIDE, protectTokens: 0 });
    expect(edits).toEqual([]);
    expect(t.branch().find((entry) => entry.id === user)).toBeDefined();
  });

  it("keeps small blocks, recent entries, and tool calls", () => {
    const t = new Transcript();
    t.user(`small ${fenced(50)}`);
    const id = t.tool("bash", { command: "x" }, fenced(300));
    t.user(fenced(600));
    const edits = shake(t.entries(), ELIDE);
    expect(edits.map((edit) => edit.targetId)).toEqual([id]);
    expect(t.entries().some((entry) => entry.sourceEntry.id === edits[0]?.targetId)).toBe(true);
  });

  it("replaces images and keeps the text", () => {
    const t = new Transcript();
    const id = t.tool("read", { path: "a.png" }, [
      { type: "text", text: "Read image" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    t.user(filler(600));
    const edits = shake(t.entries(), ELIDE);
    expect(edits).toEqual([
      {
        targetId: id,
        content: [
          { type: "text", text: "Read image" },
          {
            type: "text",
            text: `[Image elided. Call recall with entryId "${id}" to see its metadata.]`,
          },
        ],
      },
    ]);
  });

  it("returns nothing below the minimum savings", () => {
    const t = new Transcript();
    t.assistant(fenced(300));
    t.assistant(filler(600));
    expect(shake(t.entries(), { ...ELIDE, minSavings: 1_000 })).toEqual([]);
  });
});
