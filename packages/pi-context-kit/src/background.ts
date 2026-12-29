import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import type { Spending } from "./note.ts";

export interface Note extends Spending {
  note: string;
}

export interface BackgroundNote extends Note {
  /** The last entry the note covers. */
  leafId: string;
}

interface Job {
  /** ID of the latest compaction when the job started, or null before the first one. */
  epoch: string | null;
  leafId: string;
  controller: AbortController;
  note: Promise<Note | undefined>;
  settled: boolean;
  /** The note, once the job settled with one. */
  written: Note | undefined;
  /** Whether a compaction carries the note, and so its cost. */
  used: boolean;
}

/** One speculative handoff note per compaction epoch, written while the agent keeps working. */
export class BackgroundHandoff {
  #job: Job | undefined;
  readonly #onSettle: () => void;
  readonly #onUnused: (note: Note) => void;

  /**
   * `onSettle` runs when the current job finishes, with or without a note. `onUnused` gets each
   * written note that no compaction used. Neither may throw.
   */
  constructor(onSettle: () => void = () => {}, onUnused: (note: Note) => void = () => {}) {
    this.#onSettle = onSettle;
    this.#onUnused = onUnused;
  }

  /** Starts a job unless one already ran in this epoch. */
  start(
    epoch: string | null,
    leafId: string,
    run: (signal: AbortSignal) => Promise<Note | undefined>,
    onError: (error: unknown) => void,
  ): boolean {
    if (this.#job?.epoch === epoch) return false;
    this.cancel();
    const controller = new AbortController();
    const note = run(controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) onError(error);
        return undefined;
      })
      .then((result) => {
        job.settled = true;
        job.written = result;
        // Cancelled too late to stop the request: `cancel` found no note to report.
        if (result && this.#job !== job) this.#onUnused(result);
        return result;
      });
    // Apart from `note`, so the listener cannot fail the note. The listener must not throw.
    void note.then(() => {
      if (this.#job === job) this.#onSettle();
    });
    const job: Job = {
      epoch,
      leafId,
      controller,
      note,
      settled: false,
      written: undefined,
      used: false,
    };
    this.#job = job;
    return true;
  }

  /** Whether the note of this epoch is still being written. */
  writing(epoch: string | null): boolean {
    return this.#job?.epoch === epoch && !this.#job.settled;
  }

  /** Waits for the current note. `signal` cancels it, so Escape never waits for the model. */
  async finish(signal: AbortSignal | undefined): Promise<void> {
    const job = this.#job;
    if (!job) return;
    const abort = () => job.controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await job.note;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  /** The background note of this epoch, for the status line. */
  noteState(epoch: string | null): "writing" | "ready" | undefined {
    const job = this.#job;
    if (job?.epoch !== epoch) return undefined;
    if (!job.settled) return "writing";
    return job.written ? "ready" : undefined;
  }

  /** Returns a finished note only when it still covers a prefix of the branch. */
  async takeReady(
    epoch: string | null,
    branch: readonly SessionEntry[],
  ): Promise<BackgroundNote | undefined> {
    const job = this.#job;
    if (
      !job ||
      !job.settled ||
      job.epoch !== epoch ||
      !branch.some((entry) => entry.id === job.leafId)
    ) {
      return undefined;
    }
    const note = await job.note;
    return note && { ...note, leafId: job.leafId };
  }

  /** Cancels work tied to a branch that is no longer active. */
  invalidate(epoch: string | null, branch: readonly SessionEntry[]): void {
    if (
      this.#job &&
      (this.#job.epoch !== epoch || !branch.some((entry) => entry.id === this.#job?.leafId))
    ) {
      this.cancel();
    }
  }

  /**
   * The compaction that carries the current note also carries its cost. Call the result when that
   * compaction is not saved: the note can then be used again, or is reported as unused.
   */
  markUsed(): () => void {
    const job = this.#job;
    if (!job) return () => {};
    job.used = true;
    return () => {
      job.used = false;
      if (this.#job !== job && job.written) this.#onUnused(job.written);
    };
  }

  cancel(): void {
    const job = this.#job;
    this.#job = undefined;
    job?.controller.abort();
    if (job?.written && !job.used) this.#onUnused(job.written);
  }
}

/** The first entry after `leafId` that may start the kept part of a context. */
export function firstEntryAfter(
  branch: readonly SessionEntry[],
  leafId: string,
): string | undefined {
  const index = branch.findIndex((entry) => entry.id === leafId);
  if (index < 0) return undefined;
  return branch
    .slice(index + 1)
    .find(
      (entry) =>
        entry.type === "custom_message" ||
        (entry.type === "message" && entry.message.role !== "toolResult"),
    )?.id;
}
