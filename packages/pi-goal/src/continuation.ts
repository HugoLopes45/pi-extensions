import { createHash } from "node:crypto";

export function trackRepetition() {
  let invalidReports = 0;
  const history: string[] = [];
  let warnedPeriod = 0;

  return function observe(
    name: string,
    input: unknown,
    output: unknown,
    error: boolean,
  ): "warn" | "pause" | undefined {
    if (name === "goal" && error) return ++invalidReports >= 3 ? "pause" : undefined;
    invalidReports = 0;
    if (name === "goal") {
      history.length = 0;
      warnedPeriod = 0;
      return;
    }
    // Hash the full result: even a one-character change in a long log can be progress.
    history.push(
      createHash("sha256")
        .update(JSON.stringify([name, input, output, error]))
        .digest("base64"),
    );
    if (history.length > 16) history.shift();
    if (history.at(-1) !== history.at(-1 - warnedPeriod)) warnedPeriod = 0;
    const period = repeatedCycle(history, warnedPeriod);
    if (!period) return;
    if (period === warnedPeriod) return "pause";
    warnedPeriod = period;
    return "warn";
  };
}

function repeatedCycle(history: string[], warnedPeriod: number) {
  for (let period = 1; period <= 4; period++) {
    const start = history.length - period * (period === warnedPeriod ? 4 : 3);
    if (
      start >= 0 &&
      history.every((value, i) => i < start + period || history[i - period] === value)
    )
      return period;
  }
}
