# pi-context-kit: long Pi sessions that stay sharp

[![CI](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/pi-context-kit)](https://www.npmjs.com/package/pi-context-kit) [![Pi package](https://img.shields.io/badge/pi.dev-package-blue)](https://pi.dev/packages/pi-context-kit) [![Node.js](https://img.shields.io/node/v/pi-context-kit)](https://nodejs.org) [![License: MIT](https://img.shields.io/npm/l/pi-context-kit)](LICENSE)

**Pi compaction and context management for the [Pi coding agent](https://github.com/earendil-works/pi).** pi-context-kit clears stale file reads and old tool outputs out of the context window, writes the handoff summary in the background before Pi needs it, and keeps the original text of the current branch one `recall` search away.

```bash
pi install npm:pi-context-kit
```

Restart Pi. The defaults work without configuration.

## Why pi-context-kit

- **A cleaner context window.** Above the threshold, old copies of files and old tool outputs become one-line notices. The newest tool outputs stay.
- **Summaries written ahead of time.** The session model writes the handoff note in the background, while it continues to work. When a ready note still fits at the threshold, compaction does not wait for a new summary.
- **Nothing is deleted.** The session keeps the original text. The model searches and reads it again with the `recall` tool.
- **Free where possible.** Replacing old reads, pruning and shaking do not call the model.
- **Cache-friendly.** Context edits happen only above the threshold, in one batch. The provider's prompt cache breaks once per maintenance step, not at each turn.
- **Zero setup.** Install, restart, work. By default, maintenance starts at 75% of the context window, which for most models is before Pi's own limit.
- **Visible.** The footer shows how full the context is and when cleanup starts. A notice tells you what was freed. Type `/context-kit` to change the main settings in a panel, without editing a file.

## What the model sees

Above the threshold, large old content becomes a one-line notice. The full text stays in the session. Example (the sizes and IDs are illustrative; the last notice appears only when shaking runs, see [`strategy`](#main-settings)):

```diff
- <first read of src/app.ts, about 5,000 tokens>
+ [Superseded by a newer read of this file]

- <output of npm test from one hour ago, about 12,000 tokens>
+ [Output pruned: about 12000 tokens. Call recall with entryId "a1b2c3d4" to read it.]

- <a large code block in an old reply, about 2,000 tokens>
+ [Elided block: about 2000 tokens. Call recall with entryId "e5f6a7b8" to read it.]
```

These notices never change your messages or the model's tool calls. The model's reasoning also stays, with one exception for Anthropic. Compaction still replaces older messages with a summary. See [What maintenance preserves](#what-maintenance-preserves).

## Pi alone, and Pi with pi-context-kit

| In a long session                   | Pi alone                                        | With pi-context-kit                                                    |
| ----------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------- |
| The model reads the same file again | Both copies stay in the context.                | The old copy is replaced, above the threshold.                         |
| Old tool outputs fill the context   | They stay until Pi summarizes.                  | They are replaced with a short notice. No model request.               |
| The context reaches the limit       | Pi writes a summary.                            | A handoff note can be ready, because it was written in the background. |
| The model needs a removed detail    | The summary is all that remains in the context. | The model calls `recall` to read the original text.                    |

The original session entries never change. Only the context that Pi sends to the model becomes smaller.

pi-context-kit is for long Pi sessions: many file reads, long command outputs, or many compactions. In a short session, the context rarely reaches the threshold. Then the context does not change at the end of a turn. A background handoff note can still start near the threshold, and `/compact` tries a handoff note first, with Pi's summary as the fallback.

## Why long Pi sessions need context management

An AI model can read only a limited amount of text at one time. This limit is the **context window**. Text is measured in **tokens**. Pi counts approximately 4 characters as one token.

In a long session, the conversation fills the context window. File reads and command outputs are usually the largest parts. When the window is almost full, Pi does a **compaction**: it replaces the old conversation with a summary. A summary can lose details, and it costs time and money.

<details>
<summary>Words used in this document</summary>

| Word           | Meaning                                                                                |
| -------------- | -------------------------------------------------------------------------------------- |
| Token          | A small piece of text. The model counts its memory in tokens.                          |
| Context window | The maximum number of tokens that the model can read at one time.                      |
| Context        | All the text that Pi sends to the model now: instructions, messages, and tool outputs. |
| Turn           | One cycle: the model replies, uses its tools, and stops.                               |
| Tool output    | The result of a tool, for example the content of a file or the output of a command.    |
| Threshold      | The number of tokens at which maintenance starts.                                      |
| Compaction     | Pi replaces the old conversation with a summary. The newest messages stay.             |
| Handoff note   | A summary that pi-context-kit writes with the same model as your session.              |
| Pi's summary   | The summary that Pi writes when no handoff note is available.                          |

</details>

## Quick start

You need Pi 1.12.0 and Node.js 22.19 or later.

1. Install the package with the command above.
2. Restart Pi.
3. Look at the footer. It shows `Context 0% · cleanup at 75%` when the extension is active.
4. Work as usual. Type `/context-kit` to change the settings.

## Footer

You do not need to configure anything. pi-context-kit shows its state in Pi's footer:

| Footer                                           | Meaning                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `Context 62% · cleanup at 75%`                   | The context is 62% full. Cleanup starts at 75%.                                            |
| `Context 70% · cleanup at 75% · writing summary` | A handoff note is being written in the background. `summary ready` means that it is ready. |
| `Context 25% · no automatic cleanup`             | Pi's automatic compaction is off, so cleanup runs only when you type `/compact`.           |
| `Context cleanup off`                            | You turned automatic cleanup off.                                                          |

After pi-context-kit shortens old outputs, Pi shows a notice, for example: `pi-context-kit freed 17% of the context (34k tokens). The agent can still look up what was removed.`

## Commands

To change the settings, type `/context-kit` and press Enter. Select a line with the arrow keys and press Enter to change its value. The change is saved at once and applies from the next turn. Press Escape to close the panel.

The panel has a scope row. Choose the session, the global settings, or the project settings when the project is trusted. Edits go to the selected scope. Each other line is one setting, named as in [Settings](#settings). A line shows the value in effect, and the scope it comes from when that is not the default. The first three lines are the main settings:

| Line        | On Enter                                                          |
| ----------- | ----------------------------------------------------------------- |
| `enabled`   | Steps through `inherit`, `on`, `off`                              |
| `threshold` | Opens a field: a token count, a percentage such as `75%`, or `pi` |
| `strategy`  | Steps through `inherit`, `balanced`, `frugal`, `pi-summary`       |

The other on and off settings step the same way as `enabled`. The other settings open a field. In a field, type `inherit` to remove the value from the selected scope.

Commands write the same values, for example `/context-kit off --global` turns cleanup off in the global settings. `/context-kit set threshold 8000` sets a value for this session only. `/context-kit inherit threshold --project` removes the project value. Without `--global` or `--project`, a command writes to the session.

Outside the interactive mode, `/context-kit` shows the current settings in one line.

## How it works

```text
 Every turn ends
       |
       v
 Context near the threshold? --yes--> Start a handoff note in the background
       |
       v
 Context above the threshold? --no--> continue to work
       |
      yes
       v
 Replace old file reads, and prune old tool outputs
       |
       v
 Small enough now? --yes--> continue to work
       |
       no
       v
 Try each method of the strategy, for example: handoff, shake, soft
```

### 1. Old file reads are replaced

Sometimes the model reads the same file two times. The first copy is then old. pi-context-kit replaces the old copy with this text: `[Superseded by a newer read of this file]`.

It does this only when the newer read covers all of the old read. If the newer read was cut short, the old copy stays. It does this only when the context is above the threshold, in the same change as pruning, shaking or compaction. Each change to old text makes the provider read all later text again without its cache. With Anthropic, it also removes the model's earlier reasoning from the request. One change near the threshold costs less than one change at each turn.

### 2. A handoff note is prepared in advance

Before the context reaches the threshold, the session model writes a handoff note in the background. Your work continues while the note is written. The note starts one eighth of the threshold early, with a maximum of 32,000 tokens. With a threshold of 150,000 tokens, it starts at approximately 131,250 tokens.

The note uses the same sections as Pi's summary. It also lists the files that were read and changed.

When space permits, the handoff links to the first and last eligible user messages leaving the current window. These IDs let the model use `recall` to check the original wording. The links do not identify which instructions still apply. A correction between those messages may require a search. The extension skips hidden or changed text and never requests another note just to fit the links.

### 3. Old tool outputs are pruned

Above the threshold, old tool outputs are replaced with a short notice, for example:
`[Output pruned: about 5000 tokens. Call recall with entryId "abc123" to read it.]`

The newest 40,000 tokens of tool outputs always stay. pi-context-kit keeps this change only if the context becomes small enough. "Small enough" means 80% of the threshold or less.

### 4. Other methods, in order

If pruning is not sufficient, pi-context-kit tries the methods of the [strategy](#main-settings), one after the other:

| Method    | What it does                                                                                                | Uses the model? |
| --------- | ----------------------------------------------------------------------------------------------------------- | --------------- |
| `handoff` | Replaces the old conversation with the handoff note. The newest messages stay.                              | Yes             |
| `shake`   | Replaces large old code blocks, XML blocks, and images with a short notice. Your messages are never shaken. | No              |
| `soft`    | Replaces the old conversation with Pi's summary. The newest messages stay. Stops here.                      | Yes             |

pi-context-kit never cancels a running task to compact, but the task can wait between two turns. The wait can also follow the final answer. It occurs in these cases:

- **The note is late.** The task first continues above the threshold while the note is written. It waits when the context passes the threshold by one eighth (maximum 32,000 tokens), or reaches Pi's own limit if that comes first. With a threshold of 150,000 tokens, this is approximately 168,750 tokens. At Pi's own limit, `shake` replaces the wait if it is sufficient.
- **No usable note is ready.** One large turn can pass the threshold before a background note starts, and `"background": false` never starts one. The background note can also fail before the task waits for it, or be too long. `handoff` then writes a new note at once, unless a recent failure still delays the next note. A finished background note that no longer fits shows no warning.
- **`soft` writes a summary.**

During a wait, Pi's working line shows `Compacting the context (Escape to stop)`.

pi-context-kit skips a request that has too little room for a useful text, so your work does not wait for nothing. The minimum is 8,192 tokens, or one thirty-second of the threshold if that is less. This occurs when the newest messages are very large, or when the context almost fills the model's window. With the ChatGPT sign-in on the `openai` provider, Pi sends no output limit, so pi-context-kit can skip a request that would have fit. `shake` can still run, and pi-context-kit checks again at the next turn. With `/compact` or at Pi's own limit, Pi writes its summary instead.

Thinking uses the same room as the text, so a high thinking level can leave no room for the text. The summaries of `soft` therefore use at most `medium` thinking, or the next higher level if the model has no `medium`. Handoff notes do the same on models that accept a new thinking level without losing the cached conversation, for example Claude Opus 5.6 and Claude Sonnet 5.6 with the Anthropic provider. In all other cases, notes keep the level of your session. This includes Claude Opus 4.8, and the `openai` provider with the ChatGPT sign-in. A summary that Pi writes itself, for example after `/compact`, also keeps the level of your session.

Each wait lasts as long as its model request. These requests have the same timeout as the requests of the task: `retry.provider.timeoutMs`, or `httpIdleTimeoutMs` (default 5 minutes) if you did not set it. If the provider stops answering, the request fails after this timeout, and the next method starts. Some providers do not apply this timeout, or apply it a second time when they change the connection type.

During such a wait, press Escape to cancel the wait and stop the task. If the provider does not support cancellation, the wait continues until its request ends, as with any other request in Pi. No other method starts, also at Pi's own limit. Escape does not count as a failure, so the next turn above the threshold can write a new note. While Pi shows its own compaction, Escape cancels only that compaction, and the task continues.

Failed and truncated responses remain under Pi's recovery control. Aborted turns do not start background notes or commit maintenance edits. Disabling cleanup cancels pending notes at the next turn boundary.

### The `recall` tool

The `recall` tool reads original session text, not the shortened context sent to the model. It can:

- search earlier conversation text on the current branch, including removed and summarized messages;
- read an entry's text by ID, with pagination for large entries.

Search lists earlier `recall` results last so copies are less likely to hide original messages. Each group is newest first. On the same page, `id1 = id2` means both `recall` results have identical text. Either ID retrieves the full text. Assistant calls and summaries keep their normal rank, even if they quote a query. New messages can shift page offsets.

Other branches and sessions are excluded. System prompt entries are not searched. Shell commands explicitly excluded from model context with `!!` are not available through `recall`.

Images remain in the original session entries, but `recall` returns only their MIME types, not image content. The model must call `recall` to retrieve a missing detail. Retrieval is not automatic.

## What maintenance preserves

File-read replacement, pruning, and shaking do not rewrite the original session entries. In the model's context, these steps preserve:

- Your messages, including your instructions and images.
- The model's tool calls and reasoning. Anthropic can still drop the reasoning after an edited message (see [Old file reads are replaced](#1-old-file-reads-are-replaced)).
- Tool-call and tool-result pairs. Each tool call keeps its result, but the result content can be shortened.

Compaction is different: it replaces older context with a summary, including older user messages. The original entries remain in session history.

## Settings

This section is for users who edit the settings. The `/context-kit` panel lists every setting, one line each. The main settings come first in this section.

### The settings files

pi-context-kit keeps its settings in the `context-kit` entry of Pi's `settings.json`. Three layers apply, the later one wins:

| Layer   | File                             | Applies to                                                                                                                          |
| ------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Global  | `~/.pi/agent/settings.json`      | All your projects. `~` is your home folder.                                                                                         |
| Project | `.pi/settings.json` in a project | Only this project, and only when you trust the project in Pi. Its values replace the values of the global file.                     |
| Session | Entries of the current session   | This session only. It replaces the values of both files. Commands write here unless you name a file with `--global` or `--project`. |

Write the values in the `context-kit` entry, like this:

```json
{
  "context-kit": {
    "threshold": "70%",
    "strategy": "frugal"
  }
}
```

The package file `context-kit.schema.json` describes the `context-kit` entry for editors. Do not add a `$schema` key to the entry: it is not a setting.

You do not need to set all settings. A missing setting uses its default. Pi applies a change from the next turn, so you do not need to restart Pi.

### Main settings

| Setting     | Allowed values                                                    | Default      | What it does                                                                        |
| ----------- | ----------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| `enabled`   | `true`, `false`                                                   | `true`       | `false` stops all maintenance and handoff notes. The `recall` tool stays available. |
| `threshold` | A whole number of tokens, a percentage such as `"75%"`, or `"pi"` | `"75%"`      | Where maintenance starts.                                                           |
| `strategy`  | `"balanced"`, `"frugal"`, `"pi-summary"`                          | `"balanced"` | What pi-context-kit does when pruning is not sufficient.                            |

**`threshold`.** A percentage applies to each model's context window, so `"75%"` is 150,000 tokens with a 200,000-token window and 750,000 tokens with a 1,000,000-token window. Decimals are allowed, for example `"72.5%"`. A number such as `150000` is the same for all models. Do not put spaces, dots or commas in a number of tokens. `"pi"` waits for Pi's own limit. pi-context-kit can start before Pi's limit, never after: if your value is larger, Pi's limit is used. See [Pi settings that also apply](#pi-settings-that-also-apply).

**`strategy`.**

| Strategy       | Above the threshold, after pruning                                                                       | Background requests                            |
| -------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `"balanced"`   | A handoff note. If the note fails, shake. Then Pi's summary.                                             | Yes: the note is written before the threshold. |
| `"frugal"`     | Shake, because it does not call the model. If that is not sufficient, a handoff note. Then Pi's summary. | No                                             |
| `"pi-summary"` | Pi's summary. No handoff note, no shaking.                                                               | No                                             |

### Advanced settings

Put these settings in the `context-kit` entry under the flat names in the table. Most users never need them.

```json
{
  "context-kit": {
    "methodOrder": ["handoff", "shake", "soft"],
    "background": true,
    "supersedeReads": true,
    "progressRatio": 0.8,
    "pruneEnabled": true,
    "pruneProtectTokens": 40000,
    "pruneMinSavings": 20000,
    "pruneMinTokens": 50,
    "shakeProtectTokens": 16000,
    "shakeMinSavings": 4000,
    "shakeBlockMinTokens": 400
  }
}
```

The flat names replace the nested names of 0.4 `context-kit.json`: `prune.enabled` is `pruneEnabled`, `prune.protectTokens` is `pruneProtectTokens`, `prune.minSavings` is `pruneMinSavings`, `prune.minTokens` is `pruneMinTokens`, and `shake.protectTokens`, `shake.minSavings` and `shake.blockMinTokens` become `shakeProtectTokens`, `shakeMinSavings` and `shakeBlockMinTokens`.

| Setting               | Default         | What it does                                                                                                                                                                                                                                                               |
| --------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `methodOrder`         | From `strategy` | Replaces the method order of the strategy. Allowed values: `"handoff"`, `"shake"`, `"soft"`. Methods after `"soft"` never run. Without `"handoff"` before `"soft"`, no handoff note is written, also on `/compact`. An empty list `[]` only replaces old reads and prunes. |
| `background`          | From `strategy` | `true` writes the handoff note in the background, one eighth of the threshold early (maximum 32,000 tokens). `false` writes it at the threshold, and your work waits for it.                                                                                               |
| `supersedeReads`      | `true`          | Replaces the old copy of a file that the model read again.                                                                                                                                                                                                                 |
| `progressRatio`       | `0.8`           | Each method must bring the context to this fraction of the threshold, otherwise its result is not used and the next method runs. Above 0, up to 1.                                                                                                                         |
| `pruneEnabled`        | `true`          | `false` never prunes tool outputs.                                                                                                                                                                                                                                         |
| `pruneProtectTokens`  | `40000`         | The newest tool outputs, up to this number of tokens, are never pruned.                                                                                                                                                                                                    |
| `pruneMinSavings`     | `20000`         | Pruning occurs only if it removes at least this number of tokens.                                                                                                                                                                                                          |
| `pruneMinTokens`      | `50`            | Tool outputs smaller than this are never pruned.                                                                                                                                                                                                                           |
| `shakeProtectTokens`  | `16000`         | The newest context, up to this number of tokens, is never shaken. Your own messages are never shaken.                                                                                                                                                                      |
| `shakeMinSavings`     | `4000`          | Shaking occurs only if it removes at least this number of tokens.                                                                                                                                                                                                          |
| `shakeBlockMinTokens` | `400`           | Code and XML blocks smaller than this are never shaken.                                                                                                                                                                                                                    |

### When a setting is incorrect

pi-context-kit checks every value of a layer. If one value is incorrect, pi-context-kit ignores that whole layer, the global file or the project file. The other layer still applies, and defaults apply to every setting that no remaining layer sets. Pi shows a warning that names the layer and the problem.

Pi also warns about an unknown setting name, which makes its layer incorrect, and about a settings file that is not valid JSON.

### Upgrade from 0.3

You do not need to do anything. At each start, pi-context-kit moves its settings into the `context-kit` entry once for each layer that has no such entry.

A layer that has no `context-kit` entry imports its `context-kit.json` if that file exists. Otherwise it converts the `contextKit` block of Pi's `settings.json`, the 0.3 settings, with the same behavior.

The project block converts over the global settings, as 0.3 merged them. The project entry gets only the settings that the project block changed.

After the import is written, `context-kit.json` is renamed to `context-kit.json.migrated`, and pi-context-kit shows a notice once. If the write fails, the file keeps its name and the import runs again at the next start. Defaults apply until then.

An existing `context-kit` entry is never changed by the import. The 0.3 `contextKit` block stays in `settings.json` and is no longer read, so you can delete it.

If you had no `contextKit` block, 0.4 starts maintenance at the new default of `"75%"`; to wait for Pi's limit as before, set `"threshold": "pi"`. The table shows how the values are converted.

| 0.3 (`contextKit` in `settings.json`)            | 0.4 (`context-kit` entry)                                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thresholdTokens: 150000`                        | `threshold: 150000`                                                                                                                                   |
| `thresholdPercent: 75`                           | `threshold: "75%"`                                                                                                                                    |
| Both `thresholdTokens` and `thresholdPercent`    | `threshold` with the number of tokens                                                                                                                 |
| No threshold (Pi's limit)                        | `threshold: "pi"`. The default for new users is `"75%"`.                                                                                              |
| `methodOrder: ["shake", "handoff", "soft"]`      | `strategy: "frugal"`, with `background: true` unless `asyncEnabled` was `false`                                                                       |
| `methodOrder: ["soft"]`                          | `strategy: "pi-summary"`                                                                                                                              |
| Other `methodOrder` values                       | `methodOrder`, without `"remote"` and `"snapcompact"`, which 0.3 already skipped. A list with an unknown method becomes the default order, as in 0.3. |
| `asyncEnabled`                                   | `background`, when it differs from the strategy                                                                                                       |
| `supersedeReads`, `progressRatio`                | The same names                                                                                                                                        |
| `prune`, `shake` (0.3 or 0.4 `context-kit.json`) | Flat names, such as `pruneEnabled` and `shakeMinSavings`                                                                                              |

### Pi settings that also apply

These settings belong to Pi, not to pi-context-kit. Put them in the `compaction` block of Pi's `settings.json`.

| Pi setting                    | Default | Effect on pi-context-kit                                                                                                            |
| ----------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `compaction.enabled`          | `true`  | `false` stops Pi's automatic compaction. Then pi-context-kit changes the context only on `/compact`, because there is no threshold. |
| `compaction.reserveTokens`    | `16384` | Pi's limit is the context window minus this number. pi-context-kit always starts at this limit or before.                           |
| `compaction.keepRecentTokens` | `20000` | After a handoff note, approximately this number of the newest tokens stays unchanged.                                               |
| `compaction.modelOverrides`   | none    | Changes `reserveTokens` and `keepRecentTokens` for one model.                                                                       |

pi-context-kit has no setting per model. To start earlier for one model only, make Pi's limit smaller for this model with `compaction.modelOverrides`, for example `{ "compaction": { "modelOverrides": { "provider/model-id": { "reserveTokens": 80000 } } } }`. With a 200,000-token window, this model then starts at 120,000 tokens at the latest. The model key must be the exact `provider/modelId`. To see the IDs, type `pi --list-models`.

### Recipes

| I want to...                                     | Value in the `context-kit` entry                   |
| ------------------------------------------------ | -------------------------------------------------- |
| Start later, at Pi's own limit                   | `"threshold": "pi"`                                |
| Start at the same number of tokens on all models | `"threshold": 150000`                              |
| Avoid model requests when possible               | `"strategy": "frugal"`                             |
| Never write a handoff note                       | `"methodOrder": ["shake", "soft"]`                 |
| Keep more recent tool outputs                    | `"pruneProtectTokens": 80000`                      |
| Keep all old file copies                         | `"supersedeReads": false`                          |
| Turn pi-context-kit off, but keep `recall`       | `"enabled": false`, or `/context-kit off --global` |

## Limits

- **Pi still has its own limit.** Pi compacts when the context reaches the context window minus `compaction.reserveTokens` (default 16,384). pi-context-kit can only start earlier, not later. You set Pi's limit with `compaction.reserveTokens` and `compaction.modelOverrides`. With a virtual model, pi-context-kit uses the context window declared on that model. If the routed model has a smaller window, Pi can compact first.
- **A threshold is not a guarantee.** At the threshold, pi-context-kit tries to make the context smaller. If one tool output is very large, too little room is left for a summary, so pi-context-kit checks again at the next turn. Until then the context can grow above the threshold. If the summary request fails, pi-context-kit tries again after the context changes enough. If no attempt succeeds, Pi compacts at its own limit.
- **Token counts are estimates.** pi-context-kit uses Pi's estimates. The real count of the provider can be different, so a request can still be cut short.
- **The working line is shared.** After a wait, Pi's default message returns, also if another extension had set its own.
- **If Pi's compaction is off** (`compaction.enabled: false`), pi-context-kit changes the context only when you run `/compact`. Then it writes a handoff note, as with compaction on. `threshold` is ignored, because pi-context-kit edits the context automatically only at a threshold.
- **Manual compaction and errors.** When you type `/compact`, when the context is too large for the model, or when Pi compacts before a turn, `shake` cannot run. pi-context-kit uses a ready handoff note, writes a new one, or leaves the summary to Pi. After a context overflow error, it never writes a new note.
- **The method order stops at `soft`.** The methods after `soft` do not run.
- **Summary requests skip session hooks.** Handoff notes and early summaries go to the model directly, as Pi's own compaction summaries do. The `context` and `before_provider_request` hooks of other extensions do not change these requests. If an extension removes sensitive text with these hooks, that text can still reach the model in a summary request.
- **Subagents** read the same settings files. They show no warnings and no status, because they have no screen.

## Troubleshooting

**No `Context` in the footer**: type `pi list` and check that it shows `npm:pi-context-kit`. Then restart Pi. Pi shows the footer only in the interactive mode.

**`pi-context-kit settings need attention`**: a value in a settings layer is not valid, so that layer is ignored. The other layer still applies. Type `/context-kit` to see the problem, then correct the file or select a new value in the panel.

**`pi-context-kit moved its settings into Pi's settings.json`**: an earlier version kept the settings in its own files. pi-context-kit moved them once, and renamed each file to `context-kit.json.migrated`. You can delete the `.migrated` files and the `contextKit` block of Pi's `settings.json`.

**`pi-context-kit: handoff note failed`**: the summary request failed, or the note was empty or too long. pi-context-kit uses the next method or Pi's summary, so your session continues. The warning can appear again, because pi-context-kit tries again after the context changes enough. Check the model and your provider limits.

**The panel cannot save a value**: the panel shows the error under the list, and a command shows it after `pi-context-kit:`. Check that you can write the settings file, then select the value again.

## FAQ

**Does it slow down my work?**
Usually not. The handoff note is written in the background, and pruning and shaking do not use the model. If no note is ready at the threshold, pi-context-kit can postpone the handoff until the note in progress is ready. It can also write a new note, which adds one model request. Your work waits if the note is too late, or if a new note is necessary. See [Other methods, in order](#4-other-methods-in-order).

**Does it cost more?**
A handoff note is one extra model request. It uses the same model as your session, and the same thinking level or a lower one (see [Other methods, in order](#4-other-methods-in-order)). With Anthropic, this lets the provider reuse the cached conversation. Caching is not guaranteed. Pi's totals include the requests that pi-context-kit sends, when the provider reports their usage. Some providers report none for a request that was stopped. The cost of a request that a compaction uses is counted under `Tools/summaries` in `/session`. A note or summary that is not used, for example because it failed or came too late, is counted under its model in `/session`. After `/reload`, or when the session is closed, the cost of a request in progress is not counted. An SDK host that only calls `session.dispose()` also loses the cost of a finished note that was not used, because Pi then sends no `session_shutdown` event. The same applies when another extension drops a compaction made between two turns.

**What happens if the handoff note fails?**
Pi shows a warning that starts with `pi-context-kit: handoff note failed`. Then pi-context-kit uses the next method, or Pi's summary. After a failed note at the threshold, pi-context-kit waits until the context changes by one eighth of the threshold (maximum 32,000 tokens), then tries again. A background note that fails before the task waits for it starts no such wait: the next turn above the threshold writes a new note. The wait applies only to the model that failed, so another model can try at once. Only the last failure is remembered: if the other model also fails, the first one can try again at once. Each new failure doubles this wait, up to four times the first one. With a threshold of 150,000 tokens, the waits are 18,750, 37,500, and then 75,000 tokens. If Pi starts its own compaction at its limit, it does not request a new handoff note after such a failure, even if the wait is over.

**Can I give a focus to a summary?**
Yes. Type `/compact` and the focus, for example `/compact keep the database migration details`. If enough space is available, pi-context-kit writes a new note with this focus. If not, Pi writes its summary.

**The model forgot a detail. What can I do?**
Ask the model to use the `recall` tool, for example: "Use recall to find the error message from the first test run."

## Update, try or remove

```bash
pi update npm:pi-context-kit    # update, then restart Pi
pi -e npm:pi-context-kit        # try for one session without installing
pi remove npm:pi-context-kit    # remove, then restart Pi
```

After an update, Pi shows what changed, from [CHANGELOG.md](CHANGELOG.md).

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)
