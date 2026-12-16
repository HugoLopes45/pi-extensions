import { statSync } from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { errorText } from "pi-hl-utils/errors";
import { formatDuration, joinInline, noticeText, statusMark, widgetLines } from "pi-hl-utils/ui";

import { observe, recoverWorker, status, tail } from "./job.js";

export const key = "pi-hl-background";
const reported = key + "-reported";
const staleAfter = 10_000;

function latestPercent(output: string) {
  let latest: number | undefined;
  for (const match of output.matchAll(/(?<![\d.,])\d{1,3}(?:[.,]\d+)?[^\S\r\n]*%/g)) {
    const value = Number.parseFloat(match[0].replace(",", "."));
    if (value <= 100) latest = value;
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
    record(latestPercent(tail(dir)), next.mtimeMs);
  }
  function record(percent: number | undefined, time: number) {
    if (percent === undefined || percent === previous) return;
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
  return {
    refresh,
    parts() {
      const now = Date.now();
      const age = now - changed;
      const silent = log && now - log.mtimeMs >= 600_000;
      return [
        formatDuration(now - birthtimeMs),
        previous === undefined ? undefined : previous + "%",
        name,
        silent
          ? "silent 10m+"
          : previous !== undefined && age >= staleAfter
            ? "unchanged " + formatDuration(age)
            : estimate,
      ];
    },
  };
}
export function monitor(pi: ExtensionAPI, ctx: ExtensionContext) {
  const active = new Map<number, { close: () => void; display: ReturnType<typeof progress> }>();
  let ticker: NodeJS.Timeout | undefined;
  const notices = new Map<string, { text: string; wake: number | undefined }>();
  const delivered = new Set(
    ctx.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === reported ? [entry.data] : [],
      ),
  );
  let timer: NodeJS.Timeout | undefined;
  let revision = 0;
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
          if (width < 30 || tui.terminal.rows < 18) return [truncateToWidth(counts, width)];
          const rows = [...active]
            .slice(-2)
            .map(([id, job]) =>
              joinInline(theme, [statusMark(theme, "active") + " #" + id, ...job.display.parts()]),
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
  function flush() {
    timer = undefined;
    if (!notices.size) return;
    const batch = [...notices.values()];
    const triggerTurn = batch.some((item) => item.wake === revision) && !ctx.hasPendingMessages();
    pi.sendMessage(
      {
        customType: key,
        content: batch.map((item) => item.text).join("\n"),
        display: true,
      },
      { triggerTurn, deliverAs: "followUp" },
    );
    for (const dir of notices.keys()) seen(dir);
  }
  function track(dir: string, id: number, restored = false, name?: string) {
    if (delivered.has(dir)) return;
    const started = revision;
    function failed(error: unknown) {
      close(id);
      ctx.ui.notify(noticeText("Background", errorText(error)), "error");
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
        notices.set(dir, {
          text:
            "Background #" + id + ": " + result + ". Use background with id " + id + " for output.",
          wake: restored ? undefined : started,
        });
        timer ??= setTimeout(flush, 100);
      } catch (error) {
        failed(error);
      }
    }
    if (restored) {
      recoverWorker(dir);
      const result = status(dir);
      if (result !== "running") {
        ctx.ui.notify("Background #" + id + ": " + result + ". Use /bg for output.");
        seen(dir);
        return;
      }
    }
    active.set(id, {
      display: progress(dir, name),
      close: observe(dir, check, failed),
    });
    render();
    check();
  }
  return {
    size: () => active.size,
    seen,
    track,
    newPrompt() {
      revision++;
    },
    dispose() {
      clearTimeout(timer);
      for (const job of active.values()) job.close();
      active.clear();
      render();
    },
  };
}
