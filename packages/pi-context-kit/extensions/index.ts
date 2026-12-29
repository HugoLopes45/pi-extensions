import { existsSync, renameSync } from "node:fs";

import {
  type Api,
  type AssistantMessage,
  clampThinkingLevel,
  getCurrentSystemMessage,
  type Message,
  type Model,
  modelsAreEqual,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type CompactionEntryDraft,
  type ExtensionAPI,
  type ExtensionContext,
  findCutPoint,
  generateSummaryWithUsage,
  getAgentDir,
  getLatestCompactionEntry,
  type ProjectedSessionEntry,
  type SessionBeforeCompactEvent,
  serializeConversation,
  type SessionEntry,
  SettingsManager,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { errorText } from "pi-hl-utils/errors";
import {
  layeredMenuScopes,
  layeredSettingsSession,
  type LayeredSettingScope,
  type LayeredSettingSource,
} from "pi-hl-utils/layered-settings";
import { registerSettingsCommand } from "pi-hl-utils/settings-command";
import { SettingsMenu } from "pi-hl-utils/settings-menu";
import { Type } from "typebox";

import {
  BackgroundHandoff,
  type BackgroundNote,
  firstEntryAfter,
  type Note,
} from "../src/background.ts";
import { contextKitCommandSpec } from "../src/command.ts";
import {
  before,
  type ContextKitConfig,
  ownThreshold,
  speculationLead,
  summaryRoom,
  writesHandoff,
} from "../src/config.ts";
import {
  type ContextKitChange,
  type ContextKitOptionsPatch,
  contextKitConfig,
  contextKitSettings,
} from "../src/context-kit-settings.ts";
import {
  applyEdits,
  contextTokens,
  editedEntryIds,
  projectedMessages,
  toDrafts,
  windowRoom,
} from "../src/context.ts";
import { handoffContext, handoffSummary, userReferences } from "../src/handoff.ts";
import { type MaintenancePlan, planMaintenance } from "../src/maintain.ts";
import {
  contextKitMenuSpec,
  type ContextKitMenuHost,
  type ContextKitMenuView,
} from "../src/menu.ts";
import { planSettingsImports, type ScopeSource, type SettingsImport } from "../src/migrate.ts";
import { requestNote, type Spending, spendingOf } from "../src/note.ts";
import { readEntry, searchEntries } from "../src/recall.ts";
import { readSettingsFile, settingsPaths } from "../src/settings-file.ts";
import { freedNotice, statusText } from "../src/status.ts";

// One closure per session: Pi and pi-subagents load the extension once per session in the same process.
export default function contextKit(pi: ExtensionAPI): void {
  /** Pi counts the cost of a compaction it saves. This adds a request that ended without one. */
  const recordUnused = ({ provider, model, usage }: Spending) => {
    try {
      // Some providers send the counts without their total, which Pi does not need.
      const { input, output, cacheRead, cacheWrite, cost } = usage;
      if (input + output + cacheRead + cacheWrite + cost.total === 0) return;
      pi.appendUsage({ kind: "context-kit", provider, model, usage });
    } catch {
      // The provider sent no usage, or the session was replaced and has no totals left to join.
    }
  };
  /** Records the response that `work` received when `work` then fails, as no compaction carries it. */
  const recordIfUnused = async <T>(
    work: (received: (response: AssistantMessage) => void) => Promise<T>,
  ): Promise<T> => {
    let response: AssistantMessage | undefined;
    try {
      return await work((received) => {
        response = received;
      });
    } catch (error) {
      if (response) recordUnused(spendingOf(response));
      throw error;
    }
  };
  /** The handoff returned to Pi, until Pi saves it with its cost. */
  let draft: { summary: string; discard: () => void } | undefined;
  /** Pi did not save the draft, so its note counts as unused again. */
  const discardDraft = () => {
    draft?.discard();
    draft = undefined;
  };
  /** The latest context, so a background note that finishes between turns updates the status. */
  let statusContext: ExtensionContext | undefined;
  const background = new BackgroundHandoff(() => {
    if (!statusContext) return;
    try {
      showStatus(statusContext);
    } catch {
      // Pi throws on a ctx of a replaced session, which has no footer left to update.
      statusContext = undefined;
    }
  }, recordUnused);
  let reported = "";
  /** The last failed threshold note, so it is retried after some change instead of at every turn. */
  let failedNote: Failure | undefined;
  /** The same for Pi's summary at the extension's own threshold. */
  let failedSummary: Failure | undefined;
  /** The model that writes the background note. The user can select another one meanwhile. */
  let noteModel: Model<Api> | undefined;

  const paths = (ctx: ExtensionContext) =>
    settingsPaths(getAgentDir(), ctx.cwd, ctx.isProjectTrusted());

  /** Warns once per distinct set of problems; the warning points to /context-kit. */
  const report = (ctx: ExtensionContext, problems: string[]) => {
    const message = problems.join("; ");
    if (message && message !== reported)
      notify(
        ctx,
        `pi-context-kit settings need attention: ${message}. Type /context-kit to see them.`,
        "warning",
      );
    reported = message;
  };

  /** Reads Pi's settings files on each call, so a change applies at the next turn. */
  const readSettingsOf = (ctx: ExtensionContext) => {
    const session = layeredSettingsSession(ctx);
    const lenient = contextKitSettings.readSettingsLeniently(session);
    const { config, problems } = contextKitConfig(lenient);
    return {
      manager: session.settingsManager,
      lenient,
      config,
      problems: [...lenient.invalid.map((error) => error.message), ...problems],
    };
  };

  const settings = (ctx: ExtensionContext): ContextKitConfig => {
    const { config, problems } = readSettingsOf(ctx);
    report(ctx, problems);
    return config;
  };

  /**
   * Thinking counts toward the output cap, so a high level can use all of it before the text starts.
   * A lower level is used only where it keeps the cached conversation: on models that take the effort
   * after the messages, and for Pi's summary, which does not send the conversation as is.
   * A model without `medium` gets its next level up, which is never above the session's own.
   */
  const summaryLevel = (model: Model<Api>) => {
    const level = pi.getThinkingLevel();
    return level === "high" || level === "xhigh" || level === "max"
      ? clampThinkingLevel(model, "medium")
      : level;
  };

  const reasoning = (ctx: ExtensionContext, model: Model<Api>) => {
    const { compat } = model;
    const free = compat && "supportsMidConvoEffort" in compat && compat.supportsMidConvoEffort;
    // With the ChatGPT sign-in on `openai`, pi-ai sends the effort before the messages.
    const early = model.provider === "openai" && ctx.modelRegistry.isUsingOAuth(model);
    const level = free && !early ? summaryLevel(model) : pi.getThinkingLevel();
    return level === "off" ? undefined : level;
  };

  /** The agent is paused meanwhile, and Pi shows no compaction for a request made in `turn_end`. */
  const whilePaused = async <T>(ctx: ExtensionContext, work: () => Promise<T>): Promise<T> => {
    ctx.ui.setWorkingMessage("Compacting the context (Escape to stop)");
    try {
      return await work();
    } finally {
      ctx.ui.setWorkingMessage();
    }
  };

  const piSettings = () => SettingsManager.inMemory(pi.getSettings());

  const compactionSettings = (model: Model<Api>) => piSettings().getCompactionSettings(model);

  /**
   * Pi adds its timeout only to requests made through the agent. Without one, a WebSocket that goes
   * silent never ends the request. As in Pi, 0 disables the timeout.
   */
  const requestTimeoutMs = () => {
    const manager = piSettings();
    const idleMs = manager.getHttpIdleTimeoutMs();
    return manager.getProviderRetrySettings().timeoutMs ?? (idleMs === 0 ? 2_147_483_647 : idleMs);
  };

  /** Pi compacts above this many tokens, using the same settings lookup as Pi. */
  const piThreshold = (model: Model<Api> | undefined): number => {
    if (!model || model.contextWindow <= 0) return Number.POSITIVE_INFINITY;
    const compaction = compactionSettings(model);
    return compaction.enabled
      ? model.contextWindow - compaction.reserveTokens
      : Number.POSITIVE_INFINITY;
  };

  /** Pi still compacts at its own threshold, so a configured threshold can only come earlier. */
  const threshold = (model: Model<Api> | undefined, config: ContextKitConfig): number => {
    const piLimit = piThreshold(model);
    return model && piLimit < Number.POSITIVE_INFINITY
      ? Math.min(piLimit, ownThreshold(config, model.contextWindow))
      : piLimit;
  };

  const epoch = (branch: SessionEntry[]) => getLatestCompactionEntry(branch)?.id ?? null;

  const statusOf = (ctx: ExtensionContext, config: ContextKitConfig, tokens: number) => {
    if (!config.enabled) return "Context cleanup off";
    const model: Model<Api> | undefined = ctx.model;
    if (!model || model.contextWindow <= 0) return undefined;
    return statusText({
      tokens,
      limit: threshold(model, config),
      contextWindow: model.contextWindow,
      note: background.noteState(epoch(ctx.sessionManager.getBranch())),
    });
  };

  function showStatus(ctx: ExtensionContext, config = settings(ctx), tokens = liveTokens(ctx)) {
    statusContext = ctx;
    ctx.ui.setStatus("context-kit", statusOf(ctx, config, tokens));
  }

  /** Pi shows compactions but not context edits, so the user learns about them here. */
  const persist = (turn: Turn) => {
    const output = persisted(turn.result, turn.limit);
    // Both counts use the same estimate; Pi's usage count is not comparable.
    const count = (edits: MaintenancePlan["edits"]) =>
      contextTokens(projectedMessages(applyEdits(turn.entries, edits)));
    // Maintenance needs a model with a context window, so `window` is set whenever `output` is.
    const window = turn.ctx.model?.contextWindow;
    if (output && window)
      notify(turn.ctx, freedNotice(count([]), count(turn.result.edits), window), "info");
    showStatus(turn.ctx, turn.config, turn.result.tokens);
    return output;
  };

  const warn = (ctx: ExtensionContext, error: unknown, fallback: string, what = "handoff note") => {
    const message = errorText(error);
    notify(ctx, `pi-context-kit: ${what} failed (${message}). ${fallback}`, "warning");
  };

  /** Pi's summary at the extension's threshold, because Pi's own hook waits for Pi's threshold. */
  const soft = async (input: {
    ctx: ExtensionContext;
    model: Model<Api>;
    config: ContextKitConfig;
    branch: SessionEntry[];
    entries: Parameters<typeof projectedMessages>[0];
    limit: number;
  }) => {
    const { ctx, model, config, limit } = input;
    const { keepRecentTokens, reserveTokens } = compactionSettings(model);
    const keptEntryId = recentStart(ctx, keepRecentTokens);
    if (!keptEntryId) return undefined;
    const retained = keptTokens(ctx.sessionManager.buildSessionProjection().entries, keptEntryId);
    const start = input.entries.findIndex((entry) => entry.sourceEntry.id === keptEntryId);
    // As in Pi, the previous summary goes to the update prompt, not into the history.
    const previous = input.entries.findIndex(
      (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
    );
    if (start <= previous + 1) return undefined;
    const source = input.entries[previous]?.sourceEntry;
    const previousSummary = source?.type === "compaction" ? source.summary : undefined;
    const history = projectedMessages(input.entries.slice(previous + 1, start));
    // This request holds the history as one text, plus Pi's instructions of less than 1,000 tokens.
    const content = `${serializeConversation(convertToLlm(history))}${previousSummary ?? ""}`;
    const window =
      windowRoom(model.contextWindow, [{ role: "user", content, timestamp: 0 }]) - 1_000;
    const availableTokens = summaryRoom(limit, config.progressRatio, retained, window);
    if (availableTokens === undefined) return undefined;
    const write = (received: (response: AssistantMessage) => void) =>
      generateSummaryWithUsage(
        history,
        model,
        reserveTokens,
        undefined,
        undefined,
        ctx.signal,
        undefined,
        previousSummary,
        summaryLevel(model),
        // The registry resolves auth per request, as for handoff notes. Pi caps the summary only by
        // the model, so a longer one would be generated and then rejected by `fits` below.
        async (model, context, options) => {
          const stream = ctx.modelRegistry.streamSimple(model, context, {
            ...options,
            maxTokens: Math.min(model.maxTokens, availableTokens),
            timeoutMs: requestTimeoutMs(),
          });
          received(await stream.result());
          return stream;
        },
        undefined,
        undefined,
        undefined,
        ctx.sessionManager.getSessionId(),
      );
    return recordIfUnused(async (received) => {
      const { text, usage } = await whilePaused(ctx, () => write(received));
      // Pi returns the partial text of a stopped request as a summary.
      ctx.signal?.throwIfAborted();
      if (!text.trim()) throw new Error("the summary is empty");
      const summary = handoffSummary(text, input.branch);
      if (!fits(summary.summary, retained, limit, config.progressRatio))
        throw new Error("the summary is too long");
      return { ...summary, firstKeptEntryId: keptEntryId, usage };
    });
  };

  /**
   * Builds a handoff compaction. A background note keeps everything after its leaf. A new note
   * covers the whole context and keeps from `keptEntryId`, so the latest work stays visible.
   */
  const handoff = async (input: {
    ctx: ExtensionContext;
    model: Model<Api>;
    config: ContextKitConfig;
    branch: SessionEntry[];
    ready: BackgroundNote | undefined;
    keptEntryId: string;
    limit: number;
    entries: readonly ProjectedSessionEntry[];
    allowFresh: boolean;
    focus?: string | undefined;
    signal: AbortSignal;
    cancelBackground: () => void;
  }) => {
    const { ctx, branch, ready, entries } = input;
    const compaction = (note: Note, firstKeptEntryId: string, kept: number) => {
      const { summary, details } = handoffSummary(note.note, branch);
      const { limit, config } = input;
      if (!fits(summary, kept, limit, config.progressRatio)) return undefined;
      const linked = summary + userReferences(entries, firstKeptEntryId);
      return {
        summary: fits(linked, kept, limit, config.progressRatio) ? linked : summary,
        details,
        firstKeptEntryId,
        usage: note.usage,
      };
    };
    if (ready) {
      const id = firstEntryAfter(branch, ready.leafId) ?? input.keptEntryId;
      const result = compaction(ready, id, keptTokens(entries, id));
      if (result) {
        draft = { summary: result.summary, discard: background.markUsed() };
        return result;
      }
    }
    const retained = keptTokens(entries, input.keptEntryId);
    input.cancelBackground();
    if (!input.allowFresh) return undefined;
    const messages = convertToLlm(projectedMessages(entries));
    const window = windowRoom(
      input.model.contextWindow,
      handoffContext(messages, input.focus).messages,
    );
    const { progressRatio } = input.config;
    const availableTokens = summaryRoom(input.limit, progressRatio, retained, window);
    if (availableTokens === undefined) return undefined;
    const note = await whilePaused(ctx, () =>
      requestNote({
        registry: ctx.modelRegistry,
        model: input.model,
        sessionId: ctx.sessionManager.getSessionId(),
        messages,
        reasoning: reasoning(ctx, input.model),
        focus: input.focus,
        signal: input.signal,
        maxTokens: Math.min(input.model.maxTokens, availableTokens),
        timeoutMs: requestTimeoutMs(),
        onUnused: recordUnused,
      }),
    );
    const written = compaction(note, input.keptEntryId, retained);
    if (!written) {
      recordUnused(note);
      throw new Error("the note is too long");
    }
    draft = { summary: written.summary, discard: () => recordUnused(note) };
    return written;
  };

  /** Starts a background note shortly before the threshold, so compaction need not wait for one. */
  const speculate = (
    turn: Turn,
    leafId: string,
    keptEntryId: string | undefined,
    messages: () => Message[],
  ) => {
    const { ctx, config, model, limit, result } = turn;
    if (!config.background || !keptEntryId || resting(failedNote, turn)) return;
    if (result.tokens <= limit - speculationLead(limit)) return;
    if (result.tokens > limit) return;
    const kept = keptTokens(turn.entries, keptEntryId);
    const context = messages();
    const window = windowRoom(model.contextWindow, handoffContext(context).messages);
    const budget = summaryRoom(limit, config.progressRatio, kept, window);
    if (budget === undefined) return;
    const maxTokens = Math.min(model.maxTokens, budget);
    const started = background.start(
      turn.current,
      leafId,
      (signal) =>
        requestNote({
          registry: ctx.modelRegistry,
          model,
          sessionId: ctx.sessionManager.getSessionId(),
          messages: context,
          reasoning: reasoning(ctx, model),
          signal,
          maxTokens,
          timeoutMs: requestTimeoutMs(),
          onUnused: recordUnused,
        }),
      (error) => {
        try {
          warn(ctx, error, "A new note or the next method is used instead.");
        } catch {
          // As for the status line, a session that its host disposed has no user left to warn.
        }
      },
    );
    if (started) noteModel = model;
  };

  /** Pi compares its limit with the context without the planned edits, which are not saved yet. */
  const atPiLimit = ({ tokens, model }: Turn) => tokens >= piThreshold(model);

  /** Whether the context, without the planned edits, is too large to go on without the note. */
  const outran = (turn: Turn) =>
    turn.tokens >= turn.limit + speculationLead(turn.limit) || atPiLimit(turn);

  /** Pauses the agent for the note in progress. A failure counts for the model that wrote the note. */
  const awaitNote = async (turn: Turn) => {
    const { ctx, current, model } = turn;
    await whilePaused(ctx, () => background.finish(ctx.signal));
    if (ctx.signal?.aborted || background.noteState(current) === "ready") return;
    failedNote = nextFailure(failedNote, {
      ...turn,
      model: noteModel ?? model,
    });
    // Only one job runs per compaction, so the failed one must not block the next.
    background.cancel();
  };

  /** `"waiting"` means a background note is still being written for this threshold. */
  const handoffAtTurn = async (turn: Turn) => {
    const { ctx, model, limit, current, result } = turn;
    const leafId = ctx.sessionManager.getLeafId();
    if (!leafId) return undefined;
    const messages = () => convertToLlm(projectedMessages(applyEdits(turn.entries, result.edits)));
    const recent = recentStart(ctx, compactionSettings(model).keepRecentTokens);
    speculate(turn, leafId, recent, messages);
    if (result.tokens <= limit || !recent) return undefined;
    if (background.writing(current)) {
      if (!outran(turn)) return "waiting" as const;
      await awaitNote(turn);
      if (ctx.signal?.aborted) return undefined;
    }
    // After a failure, only a note that is already written can be used until the context changes.
    const rest = resting(failedNote, turn);
    if (rest && background.noteState(current) !== "ready") return undefined;
    return tryHandoff(turn, recent, !rest);
  };

  const tryHandoff = async (turn: Turn, keptEntryId: string, allowFresh: boolean) => {
    const { ctx, current } = turn;
    const signal = ctx.signal ?? new AbortController().signal;
    try {
      const compaction = await handoff({
        ctx,
        model: turn.model,
        config: turn.config,
        branch: turn.branch,
        ready: await background.takeReady(current, turn.branch),
        keptEntryId,
        limit: turn.limit,
        entries: applyEdits(turn.entries, turn.result.edits),
        allowFresh,
        signal,
        cancelBackground: () => background.cancel(),
      });
      if (!compaction) return undefined;
      background.cancel();
      return compacted(turn.result, compaction);
    } catch (error) {
      // Escape is the user's choice, not a failure, so the next turn may try again.
      if (signal.aborted) return undefined;
      warn(ctx, error, "The next methods of the strategy are tried.");
      failedNote = nextFailure(failedNote, turn);
      return undefined;
    }
  };

  const softAtTurn = async (turn: Turn) => {
    const { ctx, model, limit, result } = turn;
    const due =
      result.tokens > limit &&
      limit < piThreshold(model) &&
      turn.config.methodOrder.includes("soft") &&
      !resting(failedSummary, turn);
    if (!due) return undefined;
    try {
      const compaction = await soft({
        ctx,
        model,
        config: turn.config,
        branch: turn.branch,
        entries: applyEdits(turn.entries, result.edits),
        limit,
      });
      return compaction && compacted(result, compaction);
    } catch (error) {
      if (ctx.signal?.aborted) return undefined;
      warn(ctx, error, "It is tried again after the context changes enough.", "Pi's summary");
      failedSummary = nextFailure(failedSummary, turn);
      return undefined;
    }
  };

  /** At Pi's own limit, a sufficient shake replaces the pause for a late note: it takes no time. */
  const shakeInsteadOfPause = (turn: Turn): Turn | undefined => {
    // Without a pause there is nothing to replace, so the note goes on.
    if (turn.result.tokens <= turn.limit || !atPiLimit(turn)) return undefined;
    if (!turn.shakeLater || !background.writing(turn.current)) return undefined;
    const result = turn.shakeLater();
    if (result.tokens > turn.limit) return undefined;
    background.cancel();
    return { ...turn, result };
  };

  /** Tries the methods in order at Pi's threshold, before its native hook can compact. */
  const runMethods = async (turn: Turn) => {
    const shaken = shakeInsteadOfPause(turn);
    if (shaken) return persist(shaken);
    const handed = before(turn.config.methodOrder, "handoff", "soft")
      ? await handoffAtTurn(turn)
      : undefined;
    if (handed === "waiting") return persist(turn);
    // Escape during the wait also ends the turn, so no other method runs.
    if (handed || turn.ctx.signal?.aborted) return handed;
    if (turn.shakeLater && turn.result.tokens > turn.limit) turn.result = turn.shakeLater();
    return (await softAtTurn(turn)) ?? persist(turn);
  };

  const maintainTurn = async (
    event: TurnEndEvent,
    ctx: ExtensionContext,
    config: ContextKitConfig,
  ) => {
    const branch = ctx.sessionManager.getBranch();
    const current = epoch(branch);
    background.invalidate(current, branch);
    const model: Model<Api> | undefined = ctx.model;
    // Without a model the threshold is infinite, so maintenance plans no edits.
    if (!model) return undefined;
    const limit = threshold(model, config);
    const methods = config.methodOrder;
    const entries = event.context.contextEntries;
    const tokens = currentTokens(ctx, entries);
    const edited = editedEntryIds(branch);
    const plan = (shake: boolean) =>
      planMaintenance({
        entries,
        edited,
        options: { ...config, shake: shake ? config.shake : undefined },
        tokens,
        threshold: limit,
      });
    const shakeFirst = before(methods, "shake", "handoff");
    const shakeLater = !shakeFirst && before(methods, "shake", "soft");
    const turn: Turn = {
      ctx,
      config,
      model,
      limit,
      entries,
      branch,
      current,
      tokens,
      result: plan(shakeFirst),
      shakeLater: shakeLater ? () => plan(true) : undefined,
    };
    failedNote = afterChange(failedNote, turn);
    failedSummary = afterChange(failedSummary, turn);
    return runMethods(turn);
  };

  pi.on("turn_end", async (event, ctx) => {
    const config = settings(ctx);
    if (!config.enabled || event.outcome === "aborted" || ctx.signal?.aborted) {
      background.cancel();
      showStatus(ctx, config);
      return undefined;
    }
    if (incompleteTurn(event)) return undefined;
    const result = await maintainTurn(event, ctx, config);
    if (ctx.signal?.aborted) {
      discardDraft();
      background.cancel();
      return undefined;
    }
    // Pi reports no event when it saves this one, or when a later extension drops it.
    draft = undefined;
    // Pi replaces, rather than appends to, earlier handlers' boundary drafts.
    return result && { entries: [...event.entries, ...result.entries] };
  });

  const handoffBeforeCompact = async (
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
    model: Model<Api>,
    config: ContextKitConfig,
    failed: boolean,
  ) => {
    const { preparation, branchEntries, customInstructions } = event;
    const current = epoch(branchEntries);
    background.invalidate(current, branchEntries);
    const writing = !customInstructions && background.writing(current);
    const compaction = await handoff({
      ctx,
      model,
      config,
      branch: branchEntries,
      // A focused /compact needs a note written for that focus.
      ready: customInstructions ? undefined : await background.takeReady(current, branchEntries),
      keptEntryId: preparation.firstKeptEntryId,
      limit: Math.min(threshold(model, config), model.contextWindow),
      // The live context no longer fits the model after an overflow.
      allowFresh: event.reason !== "overflow" && !writing && !failed,
      entries: ctx.sessionManager.buildSessionProjection().entries,
      focus: customInstructions,
      signal: event.signal,
      cancelBackground: () => background.cancel(),
    });
    return (
      compaction && {
        compaction: { ...compaction, tokensBefore: preparation.tokensBefore },
      }
    );
  };

  pi.on("session_before_compact", async (event, ctx) => {
    const model: Model<Api> | undefined = ctx.model;
    const config = settings(ctx);
    // After Escape, Pi still checks its limit, with a new signal that the same Escape cannot abort.
    if (config.enabled && event.reason === "threshold" && ctx.signal?.aborted)
      return { cancel: true };
    if (!model || !handoffEnabled(config)) return undefined;
    const current = epoch(event.branchEntries);
    const failed = event.reason === "threshold" && applies(failedNote, current, model);
    try {
      return await handoffBeforeCompact(event, ctx, model, config, failed);
    } catch (error) {
      if (!event.signal.aborted) warn(ctx, error, "Pi's summary is used instead.");
      return undefined;
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    background.invalidate(epoch(branch), branch);
    showStatus(ctx);
  });
  /** One settings write per scope: an invalid option throws before any write. */
  async function importOptions(manager: SettingsManager, item: SettingsImport): Promise<void> {
    const patch = parseImported(item);
    // `key` is read only by `inherit`, so any option name serves for `set`.
    await contextKitSettings.writeSettings(
      manager,
      item.scope,
      { action: "set", key: "enabled", patch },
      () => true,
    );
  }

  /** Imports each scope's context-kit.json or 0.3 block, unless that scope already has a namespace. */
  async function migrate(ctx: ExtensionContext): Promise<void> {
    const manager = layeredSettingsSession(ctx).settingsManager;
    // Pi reports its own unreadable settings. The project import depends on the global one, so
    // neither moves until Pi reads both.
    if (manager.drainErrors().length > 0) return;
    const { global, project } = paths(ctx);
    try {
      const imports = planSettingsImports(
        scopeSource(manager.getGlobalSettings(), global),
        project === undefined ? undefined : scopeSource(manager.getProjectSettings(), project),
      );
      const renamed: string[] = [];
      for (const item of imports) {
        await importOptions(manager, item);
        if (item.file) {
          try {
            renameSync(item.file, `${item.file}.migrated`);
          } catch (error) {
            notify(
              ctx,
              `pi-context-kit: settings were imported, but renaming ${item.file} failed (${errorText(error)}). The file stays in place and is not imported again.`,
              "warning",
            );
            return;
          }
          renamed.push(`${item.file} was renamed to ${item.file}.migrated.`);
        }
      }
      if (imports.length > 0)
        notify(
          ctx,
          [
            'pi-context-kit moved its settings into Pi\'s settings.json under "context-kit". The 0.3 "contextKit" entry is no longer read.',
            ...renamed,
          ].join(" "),
          "info",
        );
    } catch (error) {
      warn(ctx, error, "Defaults apply until it works.", "moving settings");
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    await migrate(ctx);
    showStatus(ctx);
  });
  // A compaction returned from turn_end emits no session_compact.
  pi.on("agent_end", (_event, ctx) => showStatus(ctx));
  pi.on("session_compact", (event, ctx) => {
    if (event.compactionEntry.summary === draft?.summary) draft = undefined;
    discardDraft();
    background.cancel();
    showStatus(ctx);
  });
  pi.on("session_compact_failed", discardDraft);
  pi.on("session_shutdown", () => {
    discardDraft();
    background.cancel();
    statusContext = undefined;
  });

  /** Persists one change: the session's entries, or the scope's settings through Pi's backend. */
  async function applyChange(
    ctx: ExtensionContext,
    scope: LayeredSettingScope,
    change: ContextKitChange,
  ): Promise<void> {
    await contextKitSettings.writeChange(
      pi,
      layeredSettingsSession(ctx),
      scope,
      change,
      () => true,
    );
  }

  /** What the menu shows, read again after each change. */
  const menuView = (ctx: ExtensionContext): ContextKitMenuView => {
    const read = readSettingsOf(ctx);
    return {
      headline: [statusOf(ctx, read.config, liveTokens(ctx)) ?? "", ...read.problems],
      scopes: layeredMenuScopes(read.manager),
      // The strategy supplies the method order and background unless the scope sets them.
      settings: {
        ...read.lenient.settings,
        background: read.config.background,
        methodOrder: read.config.methodOrder,
      },
      sources: strategySources(read.lenient.sources),
      authored: read.lenient.authored,
    };
  };

  /** An unset background or method order comes from the strategy, so it shows where that is set. */
  const strategySources = (sources: Record<string, LayeredSettingSource>) => {
    const derived = (key: string): LayeredSettingSource => {
      const own = sources[key] ?? "default";
      return own === "default" ? (sources.strategy ?? "default") : own;
    };
    return {
      ...sources,
      background: derived("background"),
      methodOrder: derived("methodOrder"),
    };
  };

  const menuHost = (ctx: ExtensionContext): ContextKitMenuHost => ({
    view: () => menuView(ctx),
    apply: async (scope, change) => {
      await applyChange(ctx, scope, change);
      showStatus(ctx);
    },
  });

  registerSettingsCommand(pi, {
    name: "context-kit",
    description: "Show and change pi-context-kit settings",
    optionKeys: contextKitSettings.optionKeys,
    parse: contextKitCommandSpec,
    start(ctx) {
      // The settings warning points here, so it shows again.
      reported = "";
      return {
        status: () => notify(ctx, summaryText(settings(ctx)), "info"),
        async menu() {
          await ctx.ui.custom<void>(
            (tui, theme, _keybindings, done) =>
              new SettingsMenu(contextKitMenuSpec(menuHost(ctx)), { tui, theme }, () => done()),
          );
        },
        async change(command) {
          await applyChange(ctx, command.scope, command);
          showStatus(ctx);
        },
        fail: (cause) => notify(ctx, `pi-context-kit: ${errorText(cause)}`, "error"),
      };
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description:
      "Search or read earlier text on the current session branch, including messages removed by compaction and tool outputs that were pruned or elided. " +
      "Other branches are excluded. Images are represented only by MIME type. " +
      "Pass `query` to list matches with IDs. Prior recall results come last, newest first within each group. Assistant calls keep their normal rank. Pass `entryId` to read one entry's text, with pagination for large entries.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Text to find, case-insensitive." })),
      regex: Type.Optional(Type.Boolean({ description: "Treat query as a regular expression." })),
      entryId: Type.Optional(Type.String({ description: "ID of the entry to read." })),
      offset: Type.Optional(
        Type.Number({
          description: "Matches or characters to skip, as given in the previous result.",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Maximum matches or characters to return.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const branch = ctx.sessionManager.getBranch();
      let text: string;
      if (params.entryId) text = readEntry(branch, params.entryId, params);
      else if (params.query)
        text = await searchEntries(branch, { ...params, query: params.query }, signal);
      else throw new Error("Pass query or entryId.");
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}

function incompleteTurn(event: TurnEndEvent): boolean {
  return (
    event.outcome === "error" ||
    (event.message.role === "assistant" && event.message.stopReason === "length")
  );
}

/** A failed request, and the context change to wait for before the next one. */
interface Failure {
  epoch: string | null;
  model: Model<Api>;
  /** The context size at the failure, without the planned edits, or undefined once it has changed enough. */
  tokens: number | undefined;
  wait: number;
}

/** A failure counts only for its own model, and only until the next compaction. */
function applies(
  failure: Failure | undefined,
  current: string | null,
  model: Model<Api>,
): failure is Failure {
  return failure?.epoch === current && modelsAreEqual(failure.model, model);
}

/**
 * Each failure in a row doubles the wait, so a long outage costs few requests. The wait stops at four
 * times the first one, which also bounds the growth between the end of an outage and the next attempt.
 */
function nextFailure(last: Failure | undefined, { current, model, tokens, limit }: Turn): Failure {
  const first = speculationLead(limit);
  const wait = applies(last, current, model) ? Math.min(last.wait * 2, first * 4) : first;
  return { epoch: current, model, tokens, wait };
}

/** Ends a wait for good, so it does not start again when the context returns to its earlier size. */
function afterChange(failure: Failure | undefined, { tokens }: Turn): Failure | undefined {
  if (failure?.tokens === undefined) return failure;
  const change = Math.abs(tokens - failure.tokens);
  return change < failure.wait ? failure : { ...failure, tokens: undefined };
}

function resting(failure: Failure | undefined, { current, model }: Turn): boolean {
  return applies(failure, current, model) && failure.tokens !== undefined;
}

/** One turn boundary's inputs and its current maintenance plan. */
interface Turn {
  ctx: ExtensionContext;
  config: ContextKitConfig;
  model: Model<Api>;
  limit: number;
  entries: ProjectedSessionEntry[];
  branch: SessionEntry[];
  current: string | null;
  /** Pi's current context estimate, without the planned edits. */
  tokens: number;
  result: MaintenancePlan;
  /** Plans the edits again with `shake`, when that method comes after `handoff`. */
  shakeLater: (() => MaintenancePlan) | undefined;
}

// Without compaction, edits that leave the context above the threshold break the cache again next turn.
function persisted(result: MaintenancePlan, limit: number) {
  return result.edits.length > 0 && result.tokens <= limit
    ? { entries: toDrafts(result.edits) }
    : undefined;
}

function compacted(result: MaintenancePlan, compaction: Omit<CompactionEntryDraft, "type">) {
  return {
    entries: [...toDrafts(result.edits), { type: "compaction" as const, ...compaction }],
  };
}

function currentTokens(ctx: ExtensionContext, entries: readonly ProjectedSessionEntry[]): number {
  return ctx.getContextUsage()?.tokens ?? contextTokens(projectedMessages(entries));
}

function handoffEnabled(config: ContextKitConfig): boolean {
  return config.enabled && writesHandoff(config.methodOrder);
}

function liveTokens(ctx: ExtensionContext): number {
  return ctx.getContextUsage()?.tokens ?? contextTokens(liveMessages(ctx));
}

function liveMessages(ctx: ExtensionContext): Message[] {
  return convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
}

/** Tokens of the system prompt plus the projected context from `firstKeptEntryId` on. */
function keptTokens(entries: readonly ProjectedSessionEntry[], firstKeptEntryId: string): number {
  const start = entries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
  if (start < 0) return Number.POSITIVE_INFINITY;
  const system = getCurrentSystemMessage(projectedMessages(entries));
  return contextTokens([
    ...(system ? [system] : []),
    ...projectedMessages(entries.slice(start)).filter((message) => message.role !== "system"),
  ]);
}

function fits(summary: string, kept: number, limit: number, ratio: number): boolean {
  return Math.ceil(summary.length / 4) + kept <= limit * ratio;
}

/** Finds the retained boundary from model-visible entries, including prior compaction tails and edits. */
function recentStart(ctx: ExtensionContext, keepRecentTokens: number): string | undefined {
  const entries: SessionEntry[] = [];
  for (const projected of ctx.sessionManager.buildSessionProjection().entries) {
    const source = projected.sourceEntry;
    if (source.type === "compaction") continue;
    for (const message of projected.messages) {
      if (message.role === "system") continue;
      entries.push({
        type: "message",
        id: source.id,
        parentId: source.parentId,
        timestamp: source.timestamp,
        message,
      });
    }
  }
  const cut = findCutPoint(entries, 0, entries.length, keepRecentTokens);
  return entries[cut.firstKeptEntryIndex]?.id;
}

/** The scope's document with its `context-kit` namespace, and its file when that file exists. */
function scopeSource(document: object, path: string): ScopeSource {
  const source: ScopeSource = {
    stored: Reflect.get(document, "context-kit") !== undefined,
    legacy: Reflect.get(document, "contextKit"),
  };
  return existsSync(path) ? { ...source, file: { path, content: readSettingsFile(path) } } : source;
}

/** Validates an import's options; an error names the `context-kit.json` they come from. */
function parseImported(item: SettingsImport): ContextKitOptionsPatch {
  try {
    return contextKitSettings.parseOptions(item.options, item.scope);
  } catch (error) {
    if (!item.file) throw error;
    const message = errorText(error);
    throw new Error(`${item.file} is invalid (${message})`, { cause: error });
  }
}

function notify(ctx: ExtensionContext, text: string, type: "info" | "warning" | "error"): void {
  ctx.ui.notify(displayText(text), type);
}

/**
 * Error and settings text without terminal controls: pi-tui writes notice text to the terminal as is.
 * Keeps tabs and line breaks.
 */
function displayText(text: string): string {
  return Array.from(stripTerminalSequences(text).replace(/\r\n?/g, "\n"))
    .filter((char) => char === "\n" || char === "\t" || !isControlCharacter(char))
    .join("");
}

/** C0, DEL and C1 controls. */
function isControlCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** One-line status for modes without the settings menu. */
function summaryText(config: ContextKitConfig): string {
  if (!config.enabled) return "pi-context-kit: automatic cleanup off. Settings: /context-kit";
  const at =
    config.threshold === "pi"
      ? "Pi's limit"
      : "tokens" in config.threshold
        ? `${config.threshold.tokens} tokens`
        : `${config.threshold.percent}%`;
  const method = config.customOrder
    ? `custom methods (${config.methodOrder.join(", ") || "none"})`
    : config.strategy;
  return `pi-context-kit: automatic cleanup at ${at}, with ${method}. Settings: /context-kit`;
}
