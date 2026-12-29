import { statSync } from "node:fs";

import type {
  AgentBeforeSettleEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { errorText } from "pi-hl-utils/errors";
import { formatDuration, joinInline, statusMark, widgetLines } from "pi-hl-utils/ui";

import { observe, recoverWorker, status, tail } from "./job.js";

export const key = "pi-hl-background";
const reported = key + "-reported";
const staleAfter = 10_000;

function latestPercent(output: string) {
  let latest: { value: number; explicit: boolean } | undefined;
  for (const match of output.matchAll(/(?<![\d.,])\d{1,3}(?:[.,]\d+)?[^\S\r\n]*%/g)) {
    const value = Number.parseFloat(match[0].replace(",", "."));
    if (value <= 100) {
      const prefix = output.slice(Math.max(0, match.index - 32), match.index);
      latest = { value, explicit: /\bprogress[ \t:=]*$/i.test(prefix) };
    }
  }
  return latest;
}

function progress(dir: string, name?: string) {
  const path = dir + "/output";
  const { birthtimeMs } = statSync(path);
  let log: { size: number; mtimeMs: number; ino: number } | undefined;
  let sample: { time: number; percent: number } | undefined;
  let estimate: string | undefined;
  let previous: number | undefined;
  let changed = birthtimeMs;
  function refresh() {
    const next = statSync(path);
    if (log?.size === next.size && log.mtimeMs === next.mtimeMs && log.ino === next.ino) return;
    log = next;
    const reading = latestPercent(tail(dir));
    if (reading) record(reading.value, reading.explicit, next.mtimeMs);
  }
  function record(percent: number, explicit: boolean, time: number) {
    if (!explicit) {
      sample = undefined;
      estimate = undefined;
      if (percent !== previous) changed = time;
      previous = percent;
      return;
    }
    if (sample && percent === previous) return;
    if (!sample || percent < (previous ?? 0) || time - changed >= staleAfter) {
      sample = { time, percent };
      estimate = undefined;
    } else if (time - sample.time >= 1000) {
      estimate =
        "~" +
        formatDuration(((time - sample.time) * (100 - percent)) / (percent - sample.percent)) +
        " left";
    }
    previous = percent;
    changed = time;
  }
  function silent(now: number) {
    return log && now - log.mtimeMs >= 600_000;
  }
  return {
    refresh,
    silent,
    parts(now: number, compact: boolean) {
      const age = now - changed;
      const percent = previous === undefined ? undefined : previous + "%";
      const warning = silent(now) ? "silent 10m+" : undefined;
      if (compact) return [percent, warning];
      const timing =
        previous !== undefined && age >= staleAfter ? "unchanged " + formatDuration(age) : estimate;
      return [
        formatDuration(Math.max(0, now - birthtimeMs)),
        percent,
        warning,
        name,
        warning ? undefined : timing,
      ];
    },
  };
}
export function monitor(pi: ExtensionAPI, ctx: ExtensionContext) {
  const active = new Map<
    number,
    {
      close: () => void;
      check: () => void;
      display: ReturnType<typeof progress>;
    }
  >();
  let ticker: NodeJS.Timeout | undefined;
  type Result = { id: number; result: string };
  const notices = new Map<string, Result & { wake: number | undefined }>();
  let running = false;
  const resumed: Result[] = [];
  const failures: Result[] = [];
  const lost = new Map<number, string>();
  function failure(id: number, cause: string) {
    lost.set(id, cause);
    return { id, result: "monitoring lost: " + cause };
  }

  function summarize(batch: Result[], resume = false) {
    const issues = batch.filter((item) => item.result !== "exit 0");
    const first = issues[0] ?? (resume ? batch[0] : undefined);
    if (!first) return;
    const count = batch.length > 1 ? batch.length + " jobs · " : "";
    const detail =
      issues.length || batch.length === 1 ? "#" + first.id + ": " + first.result : "all succeeded";
    const more =
      issues.length > 1
        ? " (also " +
          issues
            .slice(1)
            .map(({ id }) => "#" + id)
            .join(", ") +
          ")"
        : "";
    ctx.ui.notify(
      "Background " + count + detail + more + ". Use /bg for details.",
      issues.length ? "warning" : "info",
    );
  }
  const delivered = new Set(
    ctx.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === reported ? [entry.data] : [],
      ),
  );
  let timer: NodeJS.Timeout | undefined;
  let revision = 0;
  /** The run failed. Another extension may still continue it, on another model for example. */
  let interrupted = false;
  function close(id: number) {
    active.get(id)?.close();
    active.delete(id);
    render();
  }
  function seen(dir: string, id?: number) {
    if (id !== undefined && active.has(id)) close(id);
    if (delivered.has(dir)) return;
    pi.appendEntry(reported, dir);
    delivered.add(dir);
    notices.delete(dir);
  }

  function preview(now: number) {
    const jobs = [...active];
    const silent = jobs.find(([, job]) => job.display.silent(now));
    if (!silent) return jobs.slice(-2);
    return [silent, ...jobs.filter((job) => job !== silent).slice(-1)];
  }
  function render() {
    if (!ctx.hasUI) return;
    clearInterval(ticker);
    if (!active.size) {
      ctx.ui.setWidget(key, undefined);
      return;
    }
    ctx.ui.setWidget(key, (tui, theme) => {
      clearInterval(ticker);
      ticker = setInterval(() => tui.requestRender(), 1000);
      ticker.unref();
      return {
        render(width) {
          const counts = active.size + " running · /bg";
          const now = Date.now();
          const jobs = preview(now);
          if (width < 30 || tui.terminal.rows < 18) {
            const details = jobs.map(([id, job]) =>
              joinInline(theme, ["#" + id, ...job.display.parts(now, true)]),
            );
            return [
              truncateToWidth(
                joinInline(theme, [active.size + " running", ...details, "/bg"]),
                width,
              ),
            ];
          }
          const rows = jobs.map(([id, job]) =>
            joinInline(theme, [
              statusMark(theme, "active") + " #" + id,
              ...job.display.parts(now, false),
            ]),
          );
          const lines = widgetLines(theme, {
            title: "Background",
            counts,
            rows,
          });
          return lines.map((line) => truncateToWidth(line, width));
        },
        invalidate: () => {},
      };
    });
  }
  function reconcile() {
    // A completion can still be waiting for its event or its next recheck. Include it in this delivery.
    for (const job of active.values()) job.check();
    clearTimeout(timer);
    timer = undefined;
    if (!running) summarize(failures.splice(0));
  }
  function message() {
    const batch = [...notices.values()];
    const content = batch.map(({ id, result }) => "Background #" + id + ": " + result).join("\n");
    const wake =
      batch.some((item) => item.wake === revision) &&
      !ctx.hasPendingMessages() &&
      !ctx.ui.getEditorText();
    return {
      entry: {
        type: "custom_message" as const,
        customType: key,
        content,
        display: false,
      },
      wake,
    };
  }
  function flush(restoring = false) {
    reconcile();
    // A follow-up already queued in Pi cannot be withdrawn when the agent reads a job.
    if (running || !notices.size) return;
    const { entry, wake } = message();
    const before = ctx.sessionManager.getEntries().length;
    pi.sendMessage(entry, { triggerTurn: wake, deliverAs: "followUp" });
    // Pi reports a failed save as an extension error, not to this caller.
    if (restoring && !savedSince(before)) throw new Error("message not recorded");
    for (const dir of notices.keys()) seen(dir);
  }
  function savedSince(count: number) {
    return ctx.sessionManager
      .getEntries()
      .slice(count)
      .some((entry) => entry.type === "custom_message" && entry.customType === key);
  }
  function beforeSettle(event: AgentBeforeSettleEvent) {
    if (event.outcome !== "completed") {
      interrupted = true;
      return;
    }
    reconcile();
    if (!notices.size) return;
    const { entry, wake } = message();
    // Without a next request, preserve the idle batch window for an immediate final read.
    if (!wake && !event.continue && !event.context.pendingMessages.length) return;
    // Commit the summary and its replay markers together, even if a later handler aborts.
    const markers = Array.from(notices.keys(), (dir) => {
      delivered.add(dir);
      return { type: "custom" as const, customType: reported, data: dir };
    });
    notices.clear();
    const requestedContinuation = !event.continue && wake && !event.context.pendingMessages.length;
    const summary = requestedContinuation
      ? { ...entry, details: { requestedContinuation } }
      : entry;
    return {
      entries: [...event.entries, summary, ...markers],
      continue: event.continue || requestedContinuation,
    };
  }
  function track(dir: string, id: number, started: number | undefined, name?: string) {
    if (delivered.has(dir)) return;
    function failed(error: unknown) {
      close(id);
      failures.push(failure(id, errorText(error)));
      timer ??= setTimeout(flush, 100);
    }
    function check() {
      try {
        const result = status(dir);
        if (result === "running") {
          active.get(id)?.display.refresh();
          return;
        }
        close(id);
        if (delivered.has(dir)) return;
        if (result === "stopped") {
          seen(dir);
          return;
        }
        if (result !== "exit 0") failures.push({ id, result });
        notices.set(dir, { id, result, wake: started });
        timer ??= setTimeout(flush, 100);
      } catch (error) {
        failed(error);
      }
    }
    if (started === undefined) {
      recoverWorker(dir);
      const result = status(dir);
      if (result !== "running") {
        if (result === "stopped") {
          seen(dir);
          return;
        }
        resumed.push({ id, result });
        notices.set(dir, { id, result, wake: undefined });
        return;
      }
    }
    const display = progress(dir, name);
    const stopWatching = observe(dir, check, failed);
    // An immediate append can precede native watcher readiness. Reconcile once, not on every frame.
    const startup = setTimeout(check, 100);
    startup.unref();
    active.set(id, {
      check,
      display,
      close() {
        clearTimeout(startup);
        stopWatching();
      },
    });
    render();
    check();
  }
  return {
    size: () => active.size,
    refresh: (id: number) => active.get(id)?.check(),
    seen,
    track,
    problem: (id: number) => lost.get(id),
    unavailable(id: number, cause: string) {
      resumed.push(failure(id, cause));
    },
    unusable(dir: string, id: number, reason: string) {
      if (delivered.has(dir)) return;
      const result =
        "job folder " + reason + ", status unknown. Check command effects before retrying";
      resumed.push({ id, result });
      notices.set(dir, { id, result, wake: undefined });
    },
    finishRestore() {
      summarize(resumed.splice(0), true);
      // The agent may still be waiting for these jobs. Tell it before the next prompt, without a new turn.
      try {
        flush(true);
      } catch (error) {
        // Unmarked jobs are told again on the next resume. A later flush could throw outside any handler.
        notices.clear();
        ctx.ui.notify(
          "Background could not save earlier results in the session: " +
            errorText(error) +
            ". It retries when you reopen the session.",
          "warning",
        );
      }
    },
    revision: () => revision,
    invalidate() {
      revision++;
    },
    start() {
      running = true;
      interrupted = false;
    },
    beforeSettle,
    settled(aborted: boolean) {
      running = false;
      if (aborted || interrupted) revision++;
      summarize(failures.splice(0));
      // A completion can arrive during a later extension's before-settle handler.
      if (notices.size) timer ??= setTimeout(flush, 100);
    },
    dispose() {
      clearTimeout(timer);
      for (const job of active.values()) job.close();
      active.clear();
      render();
    },
  };
}
