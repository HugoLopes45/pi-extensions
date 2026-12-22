import type { Api, Model } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ExtensionContext,
  type ModelRoute,
  type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { errorText } from "pi-hl-utils/errors";

import { targetKey, type Config, type Target } from "./config.ts";
import { isLasting, MAX_RESET_MS, type Reason } from "./failure.ts";
import { report } from "./report.ts";
import type { SharedCooldowns } from "./shared.ts";

export interface Cooldown {
  until: number;
  reason: Reason;
  /** The provider gave this time. Otherwise it is our guess, which orders models but holds nothing. */
  reset: boolean;
}

/** What a session keeps across reload and resume. */
export interface Saved {
  cooldowns: Record<string, Cooldown>;
  kept: Record<string, string>;
}

interface Candidate {
  key: string;
  target: Target;
  /** Absent when the model is unknown or has no credentials. */
  model?: Model<Api> | undefined;
  cooldown?: Cooldown | undefined;
  /** Failed as often as the current run allows. */
  spent: boolean;
  unavailable?: string | undefined;
}

interface Options {
  config: () => Config;
  /** Automatic retries that Pi grants to a request. */
  retries: () => number;
  /** Tokens that Pi keeps free in the context window of the next model, or summarizes the session. */
  reserveTokens: (ctx: ExtensionContext) => number;
  shared: SharedCooldowns;
}

const STATUS_KEY = "hl-fallback";
/** Long waits look again this often, to notice a reset made in another session. */
const POLL_MS = 5_000;

const stamp = (time: number) =>
  `${new Date(time).toISOString().slice(0, 19).replace("T", " ")} UTC`;

const soonest = (candidates: Candidate[]) =>
  candidates.toSorted((a, b) => (a.cooldown?.until ?? 0) - (b.cooldown?.until ?? 0))[0];

/** Blocked by our guess about a brief failure, so a call may already succeed. */
const isGuess = ({ cooldown, spent }: Candidate) =>
  cooldown !== undefined && !cooldown.reset && !isLasting(cooldown.reason) && !spent;

/** Changing model between a tool call and its follow-up would only cost the prompt cache. */
function followsTool({ messages }: ModelRouteRequest): boolean {
  const last = messages.findLastIndex((message) => message.role === "assistant");
  return messages.slice(last + 1).some((message) => message.role === "toolResult");
}

function textTokens(ctx: ExtensionContext): number {
  const { messages } = ctx.sessionManager.buildSessionProjection();
  return messages.reduce((total, message) => total + estimateTokens(message), 0);
}

/** Pi's count, which follows the provider's own until a failed response is removed. */
const contextTokens = (ctx: ExtensionContext) => ctx.getContextUsage()?.tokens ?? textTokens(ctx);

/**
 * Size of the session once its failed response is removed. Pi then drops the provider's count and
 * estimates the whole text, which may be larger.
 */
const sessionTokens = (ctx: ExtensionContext) => Math.max(textTokens(ctx), contextTokens(ctx));

const holding =
  (tokens: number) =>
  ({ model }: Candidate) =>
    model !== undefined && tokens <= model.contextWindow;

function sleep(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("The wait for a model was cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Chooses the model of each request and remembers which models failed. */
export class Router {
  /** An ended cooldown stays until its model answers, to recognize a return that fails. */
  private readonly cooldowns = new Map<string, Cooldown>();
  /** Returns of each model that failed since its last answer. */
  private readonly returns = new Map<string, number>();
  /** Failures of each model since the last answer. */
  private readonly failures = new Map<string, { count: number; reset: boolean }>();
  /** Model that Pi's next automatic retry should try once more. */
  private again: string | undefined;
  private lastFailed: string | undefined;
  /** The spent quota that this prompt tried again, if any. */
  private probed: string | undefined;
  /** Model each chain uses until the current run settles. */
  private readonly active = new Map<string, string>();
  /** Model each chain keeps under the `never` revert policy. */
  private readonly kept = new Map<string, string>();
  /** Model each chain used last, to announce each change once. */
  private readonly shown = new Map<string, string>();
  /** Time spent waiting since the user's prompt or the last answer. */
  private waited = 0;
  /** Largest size of the session when a request failed, since the last answer or summary. */
  private measured = 0;
  /** Pi's count minus the text estimate at the first of these failures, while Pi still had it. */
  private correction: number | undefined;
  /** Credentials are reloaded at most once, to cover checks still pending at startup. */
  private refreshed = false;
  private sharingFailed = false;

  constructor(private readonly options: Options) {}

  private get config(): Config {
    return this.options.config();
  }

  private switchesOn(reason: Reason): boolean {
    const { enabled, fallbackOn } = this.config;
    if (!enabled) return false;
    return (
      fallbackOn === "any" || (fallbackOn === "usage-limit") === (reason === "quota exhausted")
    );
  }

  /** Notes the size of the session at a failed request, before Pi drops the provider's count. */
  measure(ctx: ExtensionContext): void {
    this.correction ??= contextTokens(ctx) - textTokens(ctx);
    this.measured = this.needed(ctx);
  }

  /** Returns false when the settings leave this failure to Pi. */
  fail(key: string, reason: Reason, reset: number | undefined, ctx: ExtensionContext): boolean {
    if (!this.switchesOn(reason)) return false;
    const returned = this.isFailedReturn(key);
    if (returned) this.returns.set(key, this.returned(key) + 1);
    this.lastFailed = key;
    const cooldown = {
      reason,
      until: reset ?? Date.now() + this.guess(key, reason),
      reset: reset !== undefined,
    };
    const count = this.countFailure(key, cooldown.reset);
    const tries = cooldown.reset || returned ? 0 : this.extraTries(reason);
    this.again = count <= tries && !this.isSpent(key) ? key : undefined;
    if (this.share(key, cooldown, ctx)) this.cooldowns.delete(key);
    else this.cooldowns.set(key, cooldown);
    return true;
  }

  private countFailure(key: string, reset: boolean): number {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    this.failures.set(key, { count, reset });
    return count;
  }

  /** Whether another model can take over now, so that Pi's delay before a retry serves nothing. */
  canSwitch(chain: string, ctx: ExtensionContext): boolean {
    if (this.again) return false;
    const candidates = this.candidates(chain, ctx);
    const next = candidates.find((candidate) => !candidate.unavailable);
    return next !== undefined && this.roomier(candidates, next, ctx) === next;
  }

  private returned(key: string): number {
    return this.returns.get(key) ?? 0;
  }

  /** The model was tried after a brief cooldown and has not answered since. */
  private isFailedReturn(key: string): boolean {
    const last = this.cooldowns.get(key);
    return last !== undefined && !isLasting(last.reason) && last.until <= Date.now();
  }

  /** Each failed return doubles a brief cooldown, because a silent provider costs a full timeout. */
  private guess(key: string, reason: Reason): number {
    const lasting = this.config.cooldownMinutes * 60_000;
    if (isLasting(reason)) return lasting;
    const brief = this.config.briefCooldownSeconds * 1000;
    return Math.min(brief * 2 ** this.returned(key), Math.max(brief, lasting));
  }

  private extraTries(reason: Reason): number {
    if (isLasting(reason)) return 0;
    const { outageRetries, rateLimitRetries } = this.config;
    return reason === "server or network error" ? outageRetries : rateLimitRetries;
  }

  succeeded(key: string, ctx: ExtensionContext): void {
    this.failures.clear();
    this.resized();
    this.again = undefined;
    this.waited = 0;
    this.cooldowns.delete(key);
    this.returns.delete(key);
    if (this.probed === key && this.config.shareCooldowns)
      this.sharing(ctx, () => this.options.shared.release(key));
  }

  /** The session was summarized or replaced, so its size at the last failure is out of date. */
  resized(): void {
    this.measured = 0;
    this.correction = undefined;
  }

  settle(): void {
    this.failures.clear();
    this.again = undefined;
    this.active.clear();
    this.prompted();
  }

  /** A manual compaction may have waited since the last run settled. */
  prompted(): void {
    this.waited = 0;
    this.probed = undefined;
  }

  reset(ctx: ExtensionContext): void {
    this.cooldowns.clear();
    this.returns.clear();
    this.kept.clear();
    this.settle();
    if (this.config.shareCooldowns) this.sharing(ctx, () => this.options.shared.clear());
  }

  /** Our guesses about brief failures are not worth keeping. */
  save(): Saved {
    const now = Date.now();
    const cooldowns = [...this.cooldowns].filter(
      ([, { until, reason, reset }]) => until > now && (reset || isLasting(reason)),
    );
    return {
      cooldowns: Object.fromEntries(cooldowns),
      kept: Object.fromEntries(this.kept),
    };
  }

  restore({ cooldowns, kept }: Saved): void {
    for (const [key, cooldown] of Object.entries(cooldowns)) this.cooldowns.set(key, cooldown);
    for (const [chain, key] of Object.entries(kept)) {
      this.kept.set(chain, key);
      this.shown.set(chain, key);
    }
  }

  /** A shared store that cannot be used costs nothing but the sharing. */
  private sharing<T>(ctx: ExtensionContext, action: () => T): T | undefined {
    try {
      return action();
    } catch (error) {
      if (this.sharingFailed) return undefined;
      this.sharingFailed = true;
      report(`Fallback: cooldowns stay in this session: ${errorText(error)}`, "warning", ctx);
      return undefined;
    }
  }

  private share(key: string, cooldown: Cooldown, ctx: ExtensionContext): boolean {
    if (cooldown.reason !== "quota exhausted" || !this.config.shareCooldowns) return false;
    const { until, reset } = cooldown;
    return (
      this.sharing(ctx, () => {
        this.options.shared.add(key, until, reset);
        return true;
      }) ?? false
    );
  }

  private sharedCooldown(key: string, ctx: ExtensionContext): Cooldown | undefined {
    if (!this.config.shareCooldowns) return undefined;
    const found = this.sharing(ctx, () => this.options.shared.find(key));
    return (
      found && {
        until: found.until,
        reset: found.reset,
        reason: "quota exhausted",
      }
    );
  }

  private cooldown(key: string, ctx: ExtensionContext): Cooldown | undefined {
    return [this.cooldowns.get(key), this.sharedCooldown(key, ctx)]
      .filter((cooldown) => cooldown !== undefined)
      .filter(({ until, reason }) => until > Date.now() && this.switchesOn(reason))
      .toSorted((a, b) => b.until - a.until)[0];
  }

  /**
   * Bounds a run in which every model stays down: each one is called as often as Pi alone would call
   * it. A provider that announces its reset is called once more even when Pi's retry is off.
   */
  private isSpent(key: string): boolean {
    const failed = this.failures.get(key);
    if (!failed) return false;
    return failed.count >= 1 + Math.max(this.options.retries(), failed.reset ? 1 : 0);
  }

  private candidate(target: Target, ctx: ExtensionContext): Candidate {
    const key = targetKey(target);
    const model = ctx.modelRegistry.find(target.provider, target.id);
    if (!model) return { key, target, spent: false, unavailable: "unknown model" };
    if (!ctx.modelRegistry.hasConfiguredAuth(model))
      return { key, target, spent: false, unavailable: "no credentials" };
    const cooldown = this.cooldown(key, ctx);
    const spent = this.isSpent(key);
    const candidate = { key, target, model, cooldown, spent };
    if (cooldown)
      return {
        ...candidate,
        unavailable: `${cooldown.reason}, until ${stamp(cooldown.until)}`,
      };
    return spent ? { ...candidate, unavailable: "failed again in this run" } : candidate;
  }

  private candidates(chain: string, ctx: ExtensionContext): Candidate[] {
    return (this.config.chains.get(chain) ?? []).map((target) => this.candidate(target, ctx));
  }

  private async pick(chain: string, ctx: ExtensionContext): Promise<Candidate[]> {
    const first = this.candidates(chain, ctx);
    const usable = first.findIndex((candidate) => !candidate.unavailable);
    const passed = usable < 0 ? first : first.slice(0, usable);
    const missing = passed.some((candidate) => candidate.unavailable === "no credentials");
    if (!missing || this.refreshed) return first;
    // Credential checks are asynchronous and may not have finished for the first request.
    this.refreshed = true;
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    return this.candidates(chain, ctx);
  }

  private current(chain: string, request: ModelRouteRequest): string | undefined {
    const { enabled, revertPolicy } = this.config;
    if (!enabled) return undefined;
    if (revertPolicy === "never" && this.kept.has(chain)) return this.kept.get(chain);
    return followsTool(request) ? this.active.get(chain) : undefined;
  }

  private choose(
    chain: string,
    candidates: Candidate[],
    request: ModelRouteRequest,
    ctx: ExtensionContext,
  ): Candidate | undefined {
    const usable = candidates.filter((candidate) => !candidate.unavailable);
    const retried = request.reason === "retry" && this.retried(candidates, usable, ctx);
    if (retried) return retried;
    const current = this.current(chain, request);
    const chosen = usable.find(({ key }) => key === current) ?? usable[0];
    const guesses = candidates.filter(isGuess);
    if (request.reason === "direct")
      return this.summarizer([...(chosen ? [chosen] : []), ...usable], guesses, ctx);
    // Only our guesses block these models: calling one now is better than failing the request.
    if (!chosen) return soonest(guesses.filter(this.fitting(ctx))) ?? soonest(guesses);
    const next = this.unlessOutgrown(chosen, usable, ctx);
    return request.reason === "retry" ? this.roomier(candidates, next, ctx) : next;
  }

  /** After a wait, the model that just failed may be available again but still too small. */
  private unlessOutgrown(chosen: Candidate, usable: Candidate[], ctx: ExtensionContext): Candidate {
    const holds = this.holds(ctx);
    if (!this.failures.has(chosen.key) || holds(chosen)) return chosen;
    return usable.find(holds) ?? chosen;
  }

  /** The same model again, unless the session outgrew it and another model can hold it. */
  private retried(candidates: Candidate[], usable: Candidate[], ctx: ExtensionContext) {
    const again = candidates.find(({ key, model }) => model && key === this.again);
    const holds = this.holds(ctx);
    return again && (holds(again) || !usable.some(holds)) ? again : undefined;
  }

  /** Whether a model can hold the session, by the best count there is. */
  private holds(ctx: ExtensionContext): (candidate: Candidate) => boolean {
    return holding(
      this.correction === undefined ? contextTokens(ctx) : textTokens(ctx) + this.correction,
    );
  }

  /** Pi's count without the failed response may be smaller than the provider's count before it. */
  private needed(ctx: ExtensionContext): number {
    return Math.max(this.measured, sessionTokens(ctx));
  }

  /** Pi asks for a summary because a session is large, so the preferred model may refuse it. */
  private summarizer(
    usable: Candidate[],
    guesses: Candidate[],
    ctx: ExtensionContext,
  ): Candidate | undefined {
    const window = ({ model }: Candidate) => model?.contextWindow ?? 0;
    const fits = holding(this.needed(ctx));
    // The provider's count and the text estimate can each be the smaller one.
    const able = usable.filter(this.holds(ctx));
    return (
      able.find(fits) ??
      able[0] ??
      usable.find(fits) ??
      guesses.find(fits) ??
      [...usable, ...guesses].toSorted((a, b) => window(b) - window(a))[0]
    );
  }

  /**
   * No model that can be called now seems able even to summarize the session, so calling one could
   * end the run. A model that can, and that announced its reset, is worth the wait. The size is not
   * certain, so this wait never exceeds `maxWaitSeconds`.
   */
  private awaitedHolder(candidates: Candidate[], ctx: ExtensionContext) {
    const holders = candidates.filter(this.holds(ctx));
    if (holders.some((holder) => !holder.unavailable || isGuess(holder))) return undefined;
    return this.awaited(holders, this.config.maxWaitSeconds * 1000);
  }

  /** Whether a model can take the next request without a summary of the session. */
  private fitting(ctx: ExtensionContext): (candidate: Candidate) => boolean {
    return holding(this.needed(ctx) + this.options.reserveTokens(ctx));
  }

  /**
   * Pi would summarize a session that is too large for the next model. After a brief failure, the
   * failed model keeps Pi's remaining retries instead, when the session fits it.
   */
  private roomier(candidates: Candidate[], chosen: Candidate, ctx: ExtensionContext): Candidate {
    const fits = this.fitting(ctx);
    if (fits(chosen)) return chosen;
    const failed = candidates.find(({ key }) => key === this.lastFailed && this.failures.has(key));
    return failed && isGuess(failed) && fits(failed) ? failed : chosen;
  }

  /**
   * A quota without a reset time is blocked by our guess, which credit or a new period may end. Once
   * per user prompt, the model whose block ends first is tried before the request fails. A session
   * that fits another model is not summarized for this try: no model is left to write the summary.
   */
  private probe(
    candidates: Candidate[],
    request: ModelRouteRequest,
    ctx: ExtensionContext,
  ): Candidate | undefined {
    if (request.reason !== "user" || this.probed) return undefined;
    const roomy = candidates.filter(this.fitting(ctx));
    const next = soonest(
      (roomy.length > 0 ? roomy : candidates).filter(
        ({ key, cooldown }) =>
          cooldown?.reason === "quota exhausted" && !cooldown.reset && !this.failures.has(key),
      ),
    );
    this.probed = next?.key;
    return next;
  }

  /** The blocked model worth waiting for, within the time left since the last answer. */
  private awaited(
    candidates: Candidate[],
    limit = this.config.waitForUsageReset ? MAX_RESET_MS : this.config.maxWaitSeconds * 1000,
  ): { key: string; until: number } | undefined {
    const { maxWaitSeconds, waitForUsageReset } = this.config;
    const next = soonest(
      candidates.filter(
        ({ cooldown, spent }) =>
          cooldown?.reset && !spent && (waitForUsageReset || !isLasting(cooldown.reason)),
      ),
    );
    if (!next?.cooldown || maxWaitSeconds === 0) return undefined;
    const { until } = next.cooldown;
    if (this.waited + until - Date.now() > limit) return undefined;
    return { key: next.key, until };
  }

  private async wait(
    { key, until }: { key: string; until: number },
    request: ModelRouteRequest,
    ctx: ExtensionContext,
  ): Promise<void> {
    const pause = Math.min(Math.max(until - Date.now(), 1), POLL_MS);
    ctx.ui.setStatus(
      STATUS_KEY,
      `Fallback: no model can take the request yet, ${key} resets at ${stamp(until)}`,
    );
    this.waited += pause;
    try {
      await sleep(pause, request.signal);
    } finally {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  }

  async route(
    chain: string,
    request: ModelRouteRequest,
    ctx: ExtensionContext,
  ): Promise<ModelRoute> {
    for (;;) {
      const candidates = await this.pick(chain, ctx);
      const holder = this.awaitedHolder(candidates, ctx);
      const next = holder ?? this.awaited(candidates);
      const chosen = holder ? undefined : this.callable(chain, candidates, request, ctx, !next);
      if (chosen?.model) {
        if (request.reason !== "direct") this.use(chain, chosen, candidates, ctx);
        return {
          model: chosen.model,
          thinkingLevel: chosen.target.thinkingLevel ?? request.thinkingLevel,
        };
      }
      if (!next) throw this.noModelLeft(chain, candidates);
      await this.wait(next, request, ctx);
    }
  }

  private callable(
    chain: string,
    candidates: Candidate[],
    request: ModelRouteRequest,
    ctx: ExtensionContext,
    probing: boolean,
  ): Candidate | undefined {
    const chosen = this.choose(chain, candidates, request, ctx);
    return chosen ?? (probing ? this.probe(candidates, request, ctx) : undefined);
  }

  private noModelLeft(chain: string, candidates: Candidate[]): Error {
    const lines = candidates.map(({ key, unavailable }) => `- ${key}: ${unavailable}`);
    // The reasons read as transient errors. "out of budget" stops Pi from retrying this one.
    return new Error(
      `Fallback chain "${chain}" is out of budget, no model left:\n${lines.join("\n")}`,
    );
  }

  /** Whether another request may help once Pi has stopped retrying. */
  canContinue(chain: string, key: string, reason: Reason): boolean {
    const alone = this.config.chains.get(chain)?.length === 1;
    if (!alone || isLasting(reason)) return true;
    // Alone, only an announced reset is worth more than the retries Pi already chose.
    return this.failures.get(key)?.reset === true && !this.isSpent(key);
  }

  private whyLeft(last: string, key: string, candidates: Candidate[]): string {
    const left = candidates.findIndex((candidate) => candidate.key === last);
    if (left < 0) return "no longer in the chain";
    const later = left < candidates.findIndex((candidate) => candidate.key === key);
    const available = later ? "the session no longer fits it" : "preferred model available again";
    return candidates[left]?.unavailable ?? available;
  }

  private use(
    chain: string,
    { key }: Candidate,
    candidates: Candidate[],
    ctx: ExtensionContext,
  ): void {
    this.active.set(chain, key);
    // Keeping the preferred model would hide a later change of order.
    if (this.config.revertPolicy === "never" && key !== candidates[0]?.key)
      this.kept.set(chain, key);
    else this.kept.delete(chain);
    const last = this.shown.get(chain) ?? candidates[0]?.key;
    this.shown.set(chain, key);
    if (!last || last === key) return;
    const why = this.whyLeft(last, key, candidates);
    ctx.ui.notify(`Fallback: ${last} -> ${key} (${why})`, "warning");
  }

  describe(selected: string | undefined, ctx: ExtensionContext): string {
    return [...this.config.chains.keys()]
      .map((chain) => {
        const lines = this.candidates(chain, ctx).map(({ key, unavailable }) => {
          const current = this.shown.get(chain) === key ? " (last used)" : "";
          return `  ${key}: ${unavailable ?? "available"}${current}`;
        });
        const mark = chain === selected ? " (selected)" : "";
        return [`fallback/${chain}${mark}`, ...lines].join("\n");
      })
      .join("\n");
  }
}
