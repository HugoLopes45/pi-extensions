import { describe, expect, it } from "vitest";

import { errorText, errorCode, isMissingFileError } from "../src/errors.js";

describe("errorText", () => {
  it("returns an Error's message and stringifies anything else", () => {
    expect(errorText(new Error("boom"))).toBe("boom");
    expect(errorText("plain")).toBe("plain");
  });
});

it("reads string codes only from errors", () => {
  expect(errorCode(Object.assign(new Error(), { code: "EXDEV" }))).toBe("EXDEV");
  expect(errorCode(Object.assign(new Error(), { code: 42 }))).toBeUndefined();
  expect(errorCode({ code: "EEXIST" })).toBeUndefined();
});

describe("isMissingFileError", () => {
  it("recognizes only an Error whose code is ENOENT", () => {
    expect(isMissingFileError(Object.assign(new Error("gone"), { code: "ENOENT" }))).toBe(true);
    expect(isMissingFileError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(false);
    expect(isMissingFileError({ code: "ENOENT" })).toBe(false);
    expect(isMissingFileError("ENOENT")).toBe(false);
  });
});
