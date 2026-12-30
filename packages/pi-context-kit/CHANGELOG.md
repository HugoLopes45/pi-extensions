# Changelog

Pi shows the entries newer than your installed version after `pi update`.

## 2.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

### Minor Changes

- Count the handoff notes and summaries that pi-context-kit requests but does not use in Pi's token and cost totals, when the provider reports their usage. A request that failed, was stopped, came too late or was too long to use was missing, because Pi counts only the ones that a saved compaction carries. Those now appear under their model in `/session`. A request still in progress at `/reload` or when the session closes is not counted.

### Patch Changes

- Handoff notes and the summaries of `soft` are less likely to be cut short. These summaries use at most medium thinking, or the next higher level if the model has no medium. Handoff notes do the same on models that keep the cached conversation when the thinking level changes, such as Claude Opus 5.6 with the Anthropic provider. pi-context-kit now skips a request when its estimates leave too little room for a useful text, below the threshold or in the model's window. Pi's working line now shows when the agent waits for a compaction.
- `recall` is now marked read-only. Permission extensions can use this hint, and the Onlooker no longer starts a separate review for a successful turn that only recalled earlier text; an error still starts one.

## 1.0.1

### Patch Changes

- Automatic compaction recovers after a failed or late handoff note: pi-context-kit tries again after the context changes enough, and the agent waits for a late note instead of growing the context up to Pi's own limit. pi-context-kit no longer saves an empty summary when it compacts early.

## 1.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

### Patch Changes

- Show identical recall results on the same search page once, keeping each entry ID available for reading.

## 0.4.7

### Patch Changes

- Speed up context cleanup and avoid formatting recall matches outside the requested page.
- Show earlier recall results after other search matches and link handoff notes to the first and last eligible user messages leaving the context window.

## 0.4.6

### Patch Changes

- The package installs and updates with npm again. Earlier versions declared their bundled shared code with pnpm's `workspace:` protocol, which npm rejects with "Unsupported URL Type", for example when Pi updates the package.

## 0.4.5

### Patch Changes

- Shake no longer stalls a turn on large tool output with many unclosed HTML tags or code fences. A code fence now closes only on a fence at least as long as its opening fence, and the elision removes the whole closing fence.
- Notices now show provider errors, settings problems and file errors without terminal control sequences, so such text can no longer change the window title, clear the screen or add hidden links. Line breaks and tabs stay.

## 0.4.4

### Patch Changes

- Settings now live in the `context-kit` entry of Pi's `settings.json`, globally and per project, with a session layer changed by `/context-kit`. On first start, each layer without a `context-kit` entry is imported once: its `context-kit.json` when that file exists, which is then renamed to `context-kit.json.migrated`, otherwise the 0.3 `contextKit` block of `settings.json`. The `/context-kit` menu lists every setting. Per-layer validation now ignores a whole layer when one key is invalid or unknown, so the other layers still apply.

## 0.4.3

### Patch Changes

- An early summary can no longer be longer than the room left under the threshold. Before, Pi could generate a longer summary that pi-context-kit then rejected.
- The documentation is in English only. The Simplified Chinese translation is removed.
- The README states that handoff notes and summaries skip the `context` and `before_provider_request` hooks of other extensions, as Pi's own compaction summaries do.

## 0.4.2 - 2026-11-13

- Documentation in Simplified Chinese: README, contribution guide and security policy. No change to the extension.

## 0.4.1 - 2026-11-13

- The README has a quick start and a troubleshooting section. No change to the extension.

## 0.4.0 - 2026-11-13

- The footer shows how full the context is and when cleanup starts, for example `Context 62% · cleanup at 75%`.
- `/context-kit` opens a panel to turn cleanup on or off, and to choose when and how to clean up.
- Settings move to their own file: `~/.pi/agent/context-kit.json`, and `.pi/context-kit.json` in a trusted project. At the first start, the `contextKit` entry of Pi's `settings.json` moves there with the same behavior.
- The default threshold is now `75%`. Set `"threshold": "pi"` to wait for Pi's limit as before.

## 0.3.2 - 2026-11-11

- Documentation only.

## 0.3.1 - 2026-11-11

- Documentation and package metadata only.

## 0.3.0 - 2026-11-11

- Breaking: the `staleSuffixTokens` setting is removed. Remove it from your settings.
- Supports Pi 1.5. Pi 1.0.3 is still the oldest supported version.
- Requires Node.js 22.19 or later, as Pi does.
- pi-context-kit edits the context only at the threshold, in one batch, so the provider's prompt cache breaks less often.
- After a handoff note, shaking runs only when pruning is not enough.
- With Pi's compaction off, pi-context-kit changes the context only on `/compact`.
- Background handoff notes are cancelled after session-tree navigation.

## 0.2.1 - 2026-10-06

- The README explains each term, the steps of a session, and each setting.

## 0.2.0 - 2026-10-06

- Handoff notes use the session's thinking level and tool choice, so Anthropic can reuse the cached conversation.
- An earlier threshold compacts at the end of a turn, even when no handoff note is ready.
- Recall regex searches are bounded and can be cancelled.
- Handoff notes that are truncated, too large or that call a tool are rejected.
- A failed threshold note is not retried until the next compaction.
