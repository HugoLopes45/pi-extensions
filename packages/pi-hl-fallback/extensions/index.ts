import { join } from "node:path";

import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "pi-hl-utils/record";

import {
  loadLayer,
  merge,
  PROVIDER,
  targetKey,
  THINKING_LEVELS,
  type Layer,
} from "../src/config.ts";
import {
  classify,
  isReason,
  MAX_RESET_MS,
  resetTime,
  type HttpResponse,
  type Reason,
} from "../src/failure.ts";
import { openMenu } from "../src/menu.ts";
import { report } from "../src/report.ts";
import { Router, type Cooldown, type Saved } from "../src/router.ts";
import { SharedCooldowns } from "../src/shared.ts";

const ENTRY = "hl-fallback-cooldowns";
const FILE = "hl-fallback.json";
const HOW_TO_SELECT =
  "To use a chain: open /model and choose fallback/<name>. Enter selects it for this session, Ctrl+S also saves it as the default.";

const isCooldown = (value: unknown): value is Cooldown =>
  isRecord(value) &&
  typeof value.until === "number" &&
  value.until <= Date.now() + MAX_RESET_MS &&
  typeof value.reset === "boolean" &&
  isReason(value.reason);

/** The last state this session saved. Pi keeps it in the session file, which a user can edit. */
function savedState(ctx: ExtensionContext): Saved | undefined {
  const entry = ctx.sessionManager
    .getEntries()
    .findLast((item) => item.type === "custom" && item.customType === ENTRY);
  if (entry?.type !== "custom" || !isRecord(entry.data)) return undefined;
  const { cooldowns, kept } = entry.data;
  const saved: Saved = { cooldowns: {}, kept: {} };
  for (const [key, value] of Object.entries(isRecord(cooldowns) ? cooldowns : {}))
    if (isCooldown(value)) saved.cooldowns[key] = value;
  for (const [chain, key] of Object.entries(isRecord(kept) ? kept : {}))
    if (typeof key === "string") saved.kept[chain] = key;
  return saved;
}

/**
 * Pi omits a failed response before it waits to retry it, as this extension already did. Finding
 * that second omission once the run settles means the retry never ran: the user cancelled it.
 */
function retryCancelled(entryId: string, ctx: ExtensionContext): boolean {
  return ctx.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "context_edit" && entry.targetId === entryId)
    .some((_entry, index) => index > 0);
}

/**
 * Pi restores a session before it says whether the project is trusted. A chain that only the project
 * defines is unknown then, so Pi resumes on the model that answered last. The user may also have asked
 * for that model with `--model`, so the chain is only mentioned, never selected again.
 */
function lostChain(ctx: ExtensionContext): string | undefined {
  const branch = ctx.sessionManager.getBranch();
  const chosen = branch.findLast((entry) => entry.type === "model_change");
  if (chosen?.type !== "model_change" || chosen.provider !== PROVIDER) return undefined;
  const answer = branch.findLast(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.provider !== PROVIDER,
  );
  if (answer?.type !== "message" || answer.message.role !== "assistant") return undefined;
  const { provider, model } = answer.message;
  return ctx.model?.provider === provider && ctx.model.id === model ? chosen.modelId : undefined;
}

export default function fallback(pi: ExtensionAPI): void {
  const path = join(getAgentDir(), FILE);
  let config = merge([]);
  let problems: string[] = [];
  /** The last valid content of each file. */
  const layers = new Map<string, Layer>();
  /** Limits declared for each registered chain. */
  const declared = new Map<string, string>();
  let response: HttpResponse | undefined;
  /** The response another model should take over. It has an entry once it is out of the context. */
  let failed: { entryId?: string; key: string; reason: Reason } | undefined;
  let saved = "";

  const router = new Router({
    config: () => config,
    retries() {
      const { enabled = true, maxRetries = 3 } = pi.getSettings().retry ?? {};
      return enabled ? maxRetries : 0;
    },
    // Pi looks up its override under the selected model, which is the chain.
    reserveTokens({ model }) {
      const { reserveTokens = 16_384, modelOverrides } = pi.getSettings().compaction ?? {};
      return (model && modelOverrides?.[targetKey(model)]?.reserveTokens) ?? reserveTokens;
    },
    shared: new SharedCooldowns(join(getAgentDir(), "hl-fallback-cooldowns")),
  });
  const chainOf = (ctx: ExtensionContext) =>
    ctx.model?.provider === PROVIDER && config.chains.has(ctx.model.id) ? ctx.model.id : undefined;

  /**
   * Pi applies this window to the session when no model answered, so a smaller one would summarize a
   * session that fits the model in use. Pi still summarizes for a smaller model before calling it.
   */
  function limits(chain: string, ctx: ExtensionContext | undefined) {
    const known = (config.chains.get(chain) ?? [])
      .map(({ provider, id }) => ctx?.modelRegistry.find(provider, id))
      .filter((model) => model !== undefined);
    return {
      contextWindow: Math.max(0, ...known.map((model) => model.contextWindow)),
      maxTokens: known[0]?.maxTokens ?? 0,
    };
  }

  /** Registering a chain again refreshes the session's model, so do it only for a change. */
  function declare(ctx?: ExtensionContext): void {
    for (const name of declared.keys()) {
      if (config.chains.has(name)) continue;
      pi.unregisterVirtualModel(PROVIDER, name);
      declared.delete(name);
    }
    for (const id of config.chains.keys()) {
      const known = limits(id, ctx);
      const text = JSON.stringify(known);
      if (declared.get(id) === text) continue;
      declared.set(id, text);
      pi.registerVirtualModel({
        provider: PROVIDER,
        id,
        name: `Fallback ${id}`,
        thinkingLevels: THINKING_LEVELS,
        ...known,
        route(request, context) {
          response = undefined;
          return router.route(id, request, context);
        },
      });
    }
  }

  /** A wrong entry keeps its last valid value, and its problem is shown. */
  function load(ctx?: ExtensionContext): void {
    const paths = [path];
    if (ctx?.isProjectTrusted()) paths.push(join(ctx.cwd, CONFIG_DIR_NAME, FILE));
    problems = [];
    for (const file of paths) {
      const { problems: found, ...layer } = loadLayer(file, layers.get(file));
      layers.set(file, layer);
      problems.push(...found);
    }
    config = merge(paths.flatMap((file) => layers.get(file) ?? []));
    declare(ctx);
  }

  function persist(): void {
    const state = router.save();
    const text = JSON.stringify(state);
    if (text === saved) return;
    saved = text;
    pi.appendEntry(ENTRY, state);
  }

  function record(message: MessageEndEvent["message"], ctx: ExtensionContext): void {
    if (message.role !== "assistant") return;
    // The user may select a model outside the chain between a failure and this message.
    failed = undefined;
    const answered = message.stopReason !== "error" && message.stopReason !== "aborted";
    // An answer from any model carries the provider's current count.
    if (answered) router.resized();
    else if (message.stopReason === "error") router.measure(ctx);
    if (!chainOf(ctx)) return;
    const key = targetKey({ provider: message.provider, id: message.model });
    if (answered) router.succeeded(key, ctx);
    // The router's own "no model left" error names the virtual model: continuing would loop.
    else if (message.provider !== PROVIDER && message.stopReason === "error")
      recordFailure(message, key, ctx);
  }

  function recordFailure(message: AssistantMessage, key: string, ctx: ExtensionContext): void {
    const model = ctx.modelRegistry.find(message.provider, message.model);
    const reason = classify(message, response, model?.contextWindow ?? 0);
    const reset = resetTime(response, Date.now(), message.errorMessage);
    if (reason && router.fail(key, reason, reset, ctx)) failed = { key, reason };
  }

  /**
   * Pi waits before it retries a transient error, which another model does not need. This text makes
   * the error final for Pi, so the run continues at once, from `agent_before_settle` or with the
   * message that Pi finds in its queue.
   */
  function skipDelay({ message }: MessageEndEvent, ctx: ExtensionContext) {
    const chain = chainOf(ctx);
    if (!failed || !chain || message.role !== "assistant") return undefined;
    if (!isRetryableAssistantError(message) || !router.canSwitch(chain, ctx)) return undefined;
    const note = `Fallback: ${failed.key} is out of budget for retries, the run continues`;
    return {
      message: { ...message, errorMessage: `${message.errorMessage}\n${note}` },
    };
  }

  function describe(ctx: ExtensionContext): string {
    const selected = chainOf(ctx);
    const lines = [...problems];
    if (config.chains.size === 0) lines.push(`No fallback chain in ${path}`);
    else lines.push(router.describe(selected, ctx));
    if (!config.enabled) lines.push("Fallback is off: errors stay with Pi");
    if (config.chains.size > 0 && !selected) lines.push(HOW_TO_SELECT);
    return lines.join("\n");
  }

  load();
  pi.on("session_start", (_event, ctx) => {
    const known = new Set(declared.keys());
    load(ctx);
    const lost = lostChain(ctx);
    if (lost && !known.has(lost) && config.chains.has(lost) && ctx.model)
      ctx.ui.notify(
        `This session used ${PROVIDER}/${lost} and now uses ${targetKey(ctx.model)}. Select the chain again with /model.`,
        "warning",
      );
    for (const problem of problems) report(problem, "error", ctx);
    const state = savedState(ctx);
    if (state) router.restore(state);
    saved = JSON.stringify(router.save());
  });
  // A reload may remove or rename chains; Pi keeps virtual models until they are unregistered.
  pi.on("session_shutdown", (event) => {
    if (event.reason !== "reload") return;
    for (const name of declared.keys()) pi.unregisterVirtualModel(PROVIDER, name);
  });
  pi.on("input", (event) => {
    if (!event.streamingBehavior) router.prompted();
  });
  // Another extension or a catalog refresh can add the preferred model after startup.
  pi.on("before_agent_start", (_event, ctx) => declare(ctx));
  pi.on("after_provider_response", (event) => {
    response = event;
  });
  pi.on("message_end", (event, ctx) => {
    record(event.message, ctx);
    return skipDelay(event, ctx);
  });
  pi.on("turn_end", (event, ctx) => {
    persist();
    if (event.outcome !== "error") return;
    const chain = chainOf(ctx);
    if (!failed || !chain || !router.canContinue(chain, failed.key, failed.reason)) return;
    failed.entryId = event.messageEntryId;
    // Pi delivers its queue before the interrupted work when a failed response ends the context.
    return {
      entries: [
        ...event.entries,
        {
          type: "context_edit",
          targetId: event.messageEntryId,
          replacement: null,
        },
      ],
    };
  });
  pi.on("agent_before_settle", (event, ctx) => {
    const last = failed;
    failed = undefined;
    if (event.outcome !== "error" || !last?.entryId || retryCancelled(last.entryId, ctx)) return;
    // With no model left the router fails the continuation with the reason for each one.
    return { continue: true };
  });
  pi.on("session_compact", () => router.resized());
  pi.on("session_tree", () => router.resized());
  pi.on("agent_settled", (_event, ctx) => {
    router.settle();
    failed = undefined;
    declare(ctx);
  });
  pi.registerCommand("fallback", {
    description: "Edit fallback chains and see cooldowns; /fallback reset clears cooldowns",
    async handler(args, ctx) {
      // Pi may still be checking credentials right after startup.
      await ctx.modelRegistry.refresh({ allowNetwork: false });
      load(ctx);
      if (args.trim() === "reset") {
        router.reset(ctx);
        persist();
      } else if (ctx.mode === "tui" && problems.length === 0) {
        await openMenu(ctx, {
          path,
          config: () => config,
          describe: () => describe(ctx),
          reload: () => load(ctx),
        });
        return;
      }
      report(describe(ctx), problems.length > 0 ? "error" : "info", ctx);
    },
  });
}
