import { describe, expect, it } from "vitest";

import { parseObjective, validLine } from "../src/objective.js";

describe("validLine", () => {
  it("accepts printable, trimmed lines within the codepoint limit", () => {
    expect(validLine("é" + "\u{10400}".repeat(1999))).toBe(true);
    expect(validLine("x".repeat(2000))).toBe(true);
  });

  it.each(["", " ", " leading", "trailing ", "x\ny", "x\r", "x\u0085", "x".repeat(2001)])(
    "rejects invalid line %j",
    (value) => expect(validLine(value)).toBe(false),
  );
});

describe("parseObjective", () => {
  it("parses trimmed legacy lines as deliverables without an objective", () => {
    expect(parseObjective("First\n  Second  \n\nThird")).toEqual({
      deliverables: ["First", "Second", "Third"],
      constraints: [],
      checks: [],
    });
  });
  it("accepts the legacy deliverable limit", () => {
    const input = Array.from({ length: 32 }, (_, i) => `Item ${i}`).join("\n");
    expect(parseObjective(input).deliverables).toHaveLength(32);
    expect(() => parseObjective(`${input}\nItem 32`)).toThrow("1-32");
  });

  it("accepts exactly 8000 structured codepoints", () => {
    const input = [
      "o".repeat(2000),
      "Constraints:",
      "a".repeat(2000),
      "b".repeat(2000),
      "c".repeat(1984),
    ].join("\n");
    expect(Array.from(input)).toHaveLength(8000);
    expect(parseObjective(input).constraints).toHaveLength(3);
  });

  it("parses structured sections in any order and defaults deliverables", () => {
    expect(
      parseObjective(
        "Build a reliable parser\nChecks:\n- `npm test`\nConstraints:\n* Keep it small",
      ),
    ).toEqual({
      objective: "Build a reliable parser",
      constraints: ["Keep it small"],
      deliverables: ["Build a reliable parser"],
      checks: ["`npm test`"],
    });
  });

  it("parses explicit deliverables and descriptive checks", () => {
    expect(
      parseObjective(
        "Ship the feature\nDeliverables:\n- Parser\n* Documentation\nChecks:\nAll cases pass",
      ),
    ).toEqual({
      objective: "Ship the feature",
      constraints: [],
      deliverables: ["Parser", "Documentation"],
      checks: ["All cases pass"],
    });
  });

  it("recognizes header names case-insensitively", () => {
    expect(parseObjective("Do work\ncOnStRaInTs:\nNo network")).toEqual({
      objective: "Do work",
      constraints: ["No network"],
      deliverables: ["Do work"],
      checks: [],
    });
  });

  it.each([
    "",
    "\n  \n",
    "Constraints:\nNo objective",
    "Title one\nTitle two\nChecks:\nOne check",
    "Objective\nChecks:\nOne\nChecks:\nTwo",
    "Objective\nConstraints:\n",
    "Objective\nChecks:\n`unclosed",
    "Objective\nChecks:\n``",
    "Objective\nChecks:\n`one` and `two`",
    `Objective\nDeliverables:\n${Array.from({ length: 33 }, (_, i) => `Item ${i}`).join("\n")}`,
    `Objective\n${"x".repeat(8000)}`,
  ])("rejects malformed or out-of-bounds input %j", (input) => {
    expect(() => parseObjective(input)).toThrow(/objective|section|checks|entries|deliverables/i);
  });

  it("rejects duplicate values within a section after marker removal", () => {
    expect(() => parseObjective("Objective\nConstraints:\n- Same\n* Same")).toThrow(
      "Duplicate constraints",
    );
  });

  it("rejects invalid legacy deliverables", () => {
    expect(() => parseObjective(`Valid\n${"x".repeat(2001)}`)).toThrow("printable");
    expect(() => parseObjective("Valid\nline\u0000break")).toThrow("printable");
  });
});
