import { readFileSync } from "node:fs";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { errorText, isMissingFileError } from "pi-hl-utils/errors";
import { isRecord } from "pi-hl-utils/record";

import { MAX_RESET_MS } from "./failure.ts";

export const PROVIDER = "fallback";
export const THINKING_LEVELS: ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface Target {
  provider: string;
  id: string;
  /** Overrides the level selected for the virtual model. */
  thinkingLevel?: ModelThinkingLevel | undefined;
}

interface Setting<T> {
  initial: T;
  /** Every accepted value, or undefined for a number. */
  values?: readonly T[];
  /** Completes `"key" must be ...`. */
  accepts: string;
  effect: string;
  parse: (value: unknown) => T | undefined;
}

function oneOf<const T extends string | boolean>(
  values: readonly T[],
  initial: T,
  effect: string,
): Setting<T> {
  const accepts = values.map((value) => JSON.stringify(value)).join(" or ");
  const parse = (value: unknown) => values.find((item) => item === value);
  return { initial, values, accepts, effect, parse };
}

function numeric(
  initial: number,
  accepts: string,
  accept: (value: number) => boolean,
  effect: string,
): Setting<number> {
  const parse = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && accept(value) ? value : undefined;
  return { initial, accepts, effect, parse };
}

/** A cooldown is no longer than the latest reset time a provider is trusted to give. */
const cooldown = (initial: number, unitMs: number, effect: string) => {
  const most = MAX_RESET_MS / unitMs;
  const accept = (value: number) => value > 0 && value <= most;
  return numeric(initial, `a positive number, at most ${most} (35 days)`, accept, effect);
};
const count = (initial: number, effect: string) =>
  numeric(
    initial,
    "a whole number, 0 or more",
    (value) => Number.isInteger(value) && value >= 0,
    effect,
  );

export const SETTINGS = {
  enabled: oneOf(
    [true, false],
    true,
    "Off: chains stay on their first available model and errors stay with Pi",
  ),
  fallbackOn: oneOf(
    ["any", "usage-limit", "except-usage-limit"],
    "any",
    "Failures that switch model",
  ),
  revertPolicy: oneOf(
    ["cooldown-expiry", "never"],
    "cooldown-expiry",
    "When to return to a preferred model; never waits for a failure or /fallback reset",
  ),
  outageRetries: count(1, "Pi retries kept on the same model after a server or network error"),
  rateLimitRetries: count(
    0,
    "Pi retries kept on the same model after an overload or a rate limit without a reset time",
  ),
  cooldownMinutes: cooldown(
    30,
    60_000,
    "Cooldown after a spent quota or bad credentials without a reset time",
  ),
  briefCooldownSeconds: cooldown(
    60,
    1000,
    "Cooldown after an outage, an overload or a rate limit without a reset time",
  ),
  maxWaitSeconds: numeric(
    300,
    "a number, 0 or more",
    (value) => value >= 0,
    "Longest wait when no model can take the request, counted since the last answer; 0 never waits",
  ),
  waitForUsageReset: oneOf(
    [true, false],
    false,
    "Wait longer than that, up to 35 days, when the provider gives the reset time",
  ),
  shareCooldowns: oneOf(
    [true, false],
    true,
    "Share spent quotas with every Pi session of this agent directory",
  ),
};

export type SettingKey = keyof typeof SETTINGS;
type Settings = { [Key in SettingKey]: (typeof SETTINGS)[Key]["initial"] };
export interface Config extends Settings {
  chains: Map<string, Target[]>;
}

export const isSettingKey = (key: string): key is SettingKey => Object.hasOwn(SETTINGS, key);

export const targetKey = (target: { provider: string; id: string }) =>
  `${target.provider}/${target.id}`;

function parseTarget(value: unknown, previous: Target | undefined): Target {
  const text = typeof value === "string" ? value : "";
  const slash = text.indexOf("/");
  const provider = text.slice(0, slash);
  if (slash < 1 || slash === text.length - 1 || provider === PROVIDER)
    throw new Error(`${JSON.stringify(value)} is not a physical "provider/model" name`);
  // Model ids may contain ":" (for example ":free"), so only a known level is a suffix.
  const id = text.slice(slash + 1);
  const colon = id.lastIndexOf(":");
  const level = THINKING_LEVELS.find((item) => item === id.slice(colon + 1));
  const [name, thinkingLevel] = colon < 1 || !level ? [id] : [id.slice(0, colon), level];
  if (name !== "*") return { provider, id: name, thinkingLevel };
  if (!previous) throw new Error(`${JSON.stringify(value)} needs a model before it`);
  return { provider, id: previous.id, thinkingLevel };
}

function parseChain(name: string, models: unknown): Target[] {
  if (!name.trim() || !Array.isArray(models) || models.length === 0)
    throw new Error("must be a non-empty array of models, under a name that is not blank");
  const targets: Target[] = [];
  for (const model of models) targets.push(parseTarget(model, targets.at(-1)));
  return targets;
}

/** What one file sets, without its wrong entries. */
export interface Layer {
  values: Record<string, unknown>;
  chains: Config["chains"];
}

interface CheckedLayer extends Layer {
  problems: string[];
}

const EMPTY: Layer = { values: {}, chains: new Map() };

function settingProblem(key: string, value: unknown): string | undefined {
  if (!isSettingKey(key)) {
    const known = ["chains", ...Object.keys(SETTINGS)].join(", ");
    return `unknown key ${JSON.stringify(key)}, expected one of ${known}`;
  }
  return SETTINGS[key].parse(value) === undefined
    ? `"${key}" must be ${SETTINGS[key].accepts}`
    : undefined;
}

function checkChains(value: unknown, last: Layer["chains"], problems: string[]): Layer["chains"] {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    problems.push('"chains" must name at least one chain');
    return last;
  }
  const chains: Layer["chains"] = new Map();
  for (const [name, models] of Object.entries(value)) {
    try {
      chains.set(name, parseChain(name, models));
    } catch (error) {
      problems.push(`"chains", chain ${JSON.stringify(name)}: ${errorText(error)}`);
      const targets = last.get(name);
      if (targets) chains.set(name, targets);
    }
  }
  return chains;
}

/** A wrong entry keeps its last valid value and does not affect the others. */
function checkLayer(content: unknown, last: Layer): CheckedLayer {
  if (!isRecord(content)) return { ...last, problems: ["the file must hold an object"] };
  const problems: string[] = [];
  const values: Layer["values"] = {};
  for (const [key, value] of Object.entries(content)) {
    const problem = key === "chains" ? undefined : settingProblem(key, value);
    if (problem) problems.push(problem);
    if (!problem) values[key] = value;
    else if (key in last.values) values[key] = last.values[key];
  }
  const chains =
    "chains" in content ? checkChains(content.chains, last.chains, problems) : EMPTY.chains;
  return { values, chains, problems };
}

function readChecked(path: string, last: Layer): CheckedLayer {
  try {
    return checkLayer(JSON.parse(readFileSync(path, "utf8")), last);
  } catch (error) {
    if (isMissingFileError(error)) return { ...EMPTY, problems: [] };
    return { ...last, problems: [errorText(error)] };
  }
}

/** Reads what one file sets. An absent file sets nothing, an unreadable one keeps its last content. */
export function loadLayer(path: string, last: Layer = EMPTY): CheckedLayer {
  const layer = readChecked(path, last);
  const problems = layer.problems.map((text) => `Fallback config ${path} is invalid: ${text}`);
  return { ...layer, problems };
}

/** Reads a file to change it, which needs every entry to be valid. */
export function readLayer(path: string): Layer {
  const { problems, ...layer } = loadLayer(path);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return layer;
}

/** Later layers win, and replace a chain of the same name as a whole. */
export function merge(layers: Layer[]): Config {
  const read = <T>(key: SettingKey, setting: Setting<T>): T => {
    const layer = layers.findLast(({ values }) => key in values);
    return setting.parse(layer?.values[key]) ?? setting.initial;
  };
  return {
    enabled: read("enabled", SETTINGS.enabled),
    fallbackOn: read("fallbackOn", SETTINGS.fallbackOn),
    revertPolicy: read("revertPolicy", SETTINGS.revertPolicy),
    outageRetries: read("outageRetries", SETTINGS.outageRetries),
    rateLimitRetries: read("rateLimitRetries", SETTINGS.rateLimitRetries),
    cooldownMinutes: read("cooldownMinutes", SETTINGS.cooldownMinutes),
    briefCooldownSeconds: read("briefCooldownSeconds", SETTINGS.briefCooldownSeconds),
    maxWaitSeconds: read("maxWaitSeconds", SETTINGS.maxWaitSeconds),
    waitForUsageReset: read("waitForUsageReset", SETTINGS.waitForUsageReset),
    shareCooldowns: read("shareCooldowns", SETTINGS.shareCooldowns),
    chains: new Map(layers.flatMap(({ chains }) => [...chains])),
  };
}

/** The models of each chain as the file writes them, with levels and `provider/*` entries. */
export function writtenChains({ values }: Layer): Record<string, string[]> {
  const chains = isRecord(values.chains) ? values.chains : {};
  return Object.fromEntries(
    Object.entries(chains).map(([name, models]) => [
      name,
      Array.isArray(models) ? models.map(String) : [],
    ]),
  );
}

/** A configuration kept as a link stays one. */
async function linkTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissingFileError(error)) return path;
    throw error;
  }
}

/** Writes checked values in one step, keeping the other keys. An invalid file is never replaced. */
export function saveLayer(path: string, changes: Record<string, unknown>): Promise<void> {
  return withFileMutationQueue(path, async () => {
    const values = { ...readLayer(path).values, ...changes };
    // JSON leaves undefined values out, which is how a key is removed.
    const text = `${JSON.stringify(values, null, 2)}\n`;
    const { problems } = checkLayer(JSON.parse(text), EMPTY);
    if (problems.length > 0) throw new Error(problems.join("\n"));
    await mkdir(dirname(path), { recursive: true });
    const target = await linkTarget(path);
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, text, { flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  });
}
