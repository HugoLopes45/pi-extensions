import { describe, expect, it, vi } from "vitest";

import { BackgroundHandoff, firstEntryAfter, type Note } from "../src/background.ts";
import { Transcript } from "./fixtures.ts";

const NOTE: Note = {
  note: "note",
  provider: "faux",
  model: "faux-1",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};

describe("BackgroundHandoff", () => {
  it("runs once per compaction epoch and hands over a ready note", async () => {
    const t = new Transcript();
    const leaf = t.user("hi");
    const background = new BackgroundHandoff();
    const run = vi.fn<() => Promise<Note>>(async () => NOTE);
    expect(background.start(null, leaf, run, () => {})).toBe(true);
    expect(background.start(null, leaf, run, () => {})).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await background.takeReady(null, t.branch())).toEqual({
      ...NOTE,
      leafId: leaf,
    });
  });

  it("reports whether the note of an epoch is still being written", async () => {
    const background = new BackgroundHandoff();
    let finish = (_: typeof NOTE) => {};
    background.start(
      null,
      "leaf",
      () => new Promise((resolve) => (finish = resolve)),
      () => {},
    );
    expect(background.writing(null)).toBe(true);
    expect(background.writing("other")).toBe(false);
    finish(NOTE);
    await Promise.resolve();
    await Promise.resolve();
    expect(background.writing(null)).toBe(false);
  });

  it.each([
    ["ready", NOTE],
    [undefined, undefined],
  ])("reports the note as %s once it settles, and tells the listener", async (state, note) => {
    const settled = vi.fn<() => void>();
    const background = new BackgroundHandoff(settled);
    let finish = (_: typeof NOTE | undefined) => {};
    background.start(
      null,
      "leaf",
      () => new Promise((resolve) => (finish = resolve)),
      () => {},
    );
    expect(background.noteState(null)).toBe("writing");
    expect(background.noteState("other")).toBeUndefined();
    expect(settled).not.toHaveBeenCalled();
    finish(note);
    await new Promise((resolve) => setImmediate(resolve));
    expect(background.noteState(null)).toBe(state);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("cancels the note when the wait starts with a signal that is already aborted", async () => {
    const background = new BackgroundHandoff();
    let jobSignal: AbortSignal | undefined;
    background.start(
      null,
      "leaf",
      (signal) => {
        jobSignal = signal;
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve(undefined), {
            once: true,
          }),
        );
      },
      () => {},
    );
    const finished = background.finish(AbortSignal.abort());
    expect(jobSignal?.aborted).toBe(true);
    await finished;
    expect(background.writing(null)).toBe(false);
  });

  it("ignores a job from another epoch or branch", async () => {
    const t = new Transcript();
    const background = new BackgroundHandoff();
    background.start(
      "old",
      t.user("hi"),
      async () => NOTE,
      () => {},
    );
    expect(await background.takeReady("new", t.branch())).toBeUndefined();
    background.start(
      "new",
      "elsewhere",
      async () => NOTE,
      () => {},
    );
    expect(await background.takeReady("new", t.branch())).toBeUndefined();
  });

  it("does not wait for unfinished notes and cancels obsolete branch work", async () => {
    const t = new Transcript();
    const leaf = t.user("hi");
    const background = new BackgroundHandoff();
    const errors: unknown[] = [];
    background.start(
      null,
      leaf,
      async () => Promise.reject(new Error("boom")),
      (error) => errors.push(error),
    );
    expect(await background.takeReady(null, t.branch())).toBeUndefined();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual([new Error("boom")]);
    background.cancel();

    let jobSignal: AbortSignal | undefined;
    background.start(
      null,
      leaf,
      (signal) => {
        jobSignal = signal;
        return new Promise(() => {});
      },
      () => {},
    );
    expect(await background.takeReady(null, t.branch())).toBeUndefined();
    background.invalidate(null, []);
    expect(jobSignal?.aborted).toBe(true);
  });
});

describe("a note that no compaction uses", () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  async function written() {
    const t = new Transcript();
    const leaf = t.user("hi");
    const unused = vi.fn<(note: Note) => void>();
    const background = new BackgroundHandoff(() => {}, unused);
    background.start(
      null,
      leaf,
      async () => NOTE,
      () => {},
    );
    await settle();
    expect(unused).not.toHaveBeenCalled();
    return { t, leaf, background, unused };
  }

  it("is reported once when it is cancelled", async () => {
    const { background, unused } = await written();
    background.cancel();
    background.cancel();
    expect(unused.mock.calls).toEqual([[NOTE]]);
  });

  it("is reported when it arrives after the cancellation", async () => {
    const unused = vi.fn<(note: Note) => void>();
    const background = new BackgroundHandoff(() => {}, unused);
    let finish = (_: Note) => {};
    background.start(
      null,
      "leaf",
      () => new Promise((resolve) => (finish = resolve)),
      () => {},
    );
    background.cancel();
    expect(unused).not.toHaveBeenCalled();
    finish(NOTE);
    await settle();
    expect(unused.mock.calls).toEqual([[NOTE]]);
  });

  it("is reported after another compaction, and after a move to another branch", async () => {
    const first = await written();
    first.background.invalidate(null, first.t.branch());
    expect(first.unused).not.toHaveBeenCalled();
    first.background.invalidate("compaction", first.t.branch());
    expect(first.unused.mock.calls).toEqual([[NOTE]]);

    const second = await written();
    second.background.invalidate(null, []);
    expect(second.unused.mock.calls).toEqual([[NOTE]]);
  });

  it("is not reported when a compaction carries it", async () => {
    const { background, unused } = await written();
    background.markUsed();
    background.cancel();
    expect(unused).not.toHaveBeenCalled();
  });

  it("stays available, or is reported once, when its compaction is not saved", async () => {
    const kept = await written();
    kept.background.markUsed()();
    expect(kept.unused).not.toHaveBeenCalled();
    expect(await kept.background.takeReady(null, kept.t.branch())).toEqual({
      ...NOTE,
      leafId: kept.leaf,
    });
    kept.background.cancel();
    expect(kept.unused.mock.calls).toEqual([[NOTE]]);

    const gone = await written();
    const discard = gone.background.markUsed();
    gone.background.cancel();
    discard();
    expect(gone.unused.mock.calls).toEqual([[NOTE]]);
  });
});

describe("firstEntryAfter", () => {
  it("returns the first entry after the leaf that can start a context", () => {
    const t = new Transcript();
    const result = t.tool("bash", { command: "a" }, "out");
    const next = t.tool("bash", { command: "b" }, "out");
    const call = t.branch().find((entry) => entry.id === next)?.parentId;
    expect(firstEntryAfter(t.branch(), result)).toBe(call);
    expect(firstEntryAfter(t.branch(), next)).toBeUndefined();
  });
});
