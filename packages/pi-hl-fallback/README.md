# pi-hl-fallback: continue the task on your next model

[![CI](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-hl-fallback)](https://www.npmjs.com/package/pi-hl-fallback)
[![Pi package](https://img.shields.io/badge/pi.dev-package-blue)](https://pi.dev/packages/pi-hl-fallback)
[![Node.js](https://img.shields.io/node/v/pi-hl-fallback)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/pi-hl-fallback)](LICENSE)

**Pi continues the same task on your next model when one is out of quota, rate limited, overloaded, down or rejects its credentials.**

```bash
pi install npm:pi-hl-fallback
```

Then create a chain of models and select it with `/model`.

## Why pi-hl-fallback

- Keep completed tool calls and their results when the model changes, so they are not run again.
- Return to your preferred model after its cooldown.
- Share quota cooldowns between Pi sessions, so a model out of quota in one session is skipped in the others.

## Quick start

Use Node.js 22.19 or later and Pi 1.12.0, with credentials for at least two models.

1. Create `~/.pi/agent/hl-fallback.json` (or `$PI_CODING_AGENT_DIR/hl-fallback.json`), or run `/fallback` and create a chain in the menu:

   ```json
   {
     "chains": {
       "main": [
         "anthropic/claude-opus-4-6:high",
         "openai-codex/gpt-5.4",
         "openrouter/qwen/qwen3-coder:free"
       ]
     }
   }
   ```

2. If you wrote the file by hand, run `/reload`.
3. Run `/model` and type `fallback/main`.
4. Press Ctrl+S to use it now and in every new session. Press Enter to use it in this session only.

A chain protects only the sessions that select it.

## Commands

| Command           | Result                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/fallback`       | Edit every setting and chain and see cooldowns. Outside the terminal, or when a file has a problem, print the current state. |
| `/fallback reset` | Clear cooldowns.                                                                                                             |

## Chains

- Models are tried in the order written.
- A final `:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh` or `:max` sets that model's thinking level. Without it, the level selected in Pi applies.
- `provider/*` means the preceding model's id on another provider.
- Unknown models and models without credentials are skipped.

## Settings

In the terminal, `/fallback` opens a menu that edits every setting and chain, shows cooldowns and applies changes at once. It writes only the global file, so a value set by the project still wins. When a file has a problem, `/fallback` prints it instead of opening the menu. `/fallback reset` clears cooldowns.

| Key                    | Default           | Effect                                                                                      |
| ---------------------- | ----------------- | ------------------------------------------------------------------------------------------- |
| `enabled`              | `true`            | `false` leaves errors to Pi. A chain then uses its first available model.                   |
| `chains`               | none              | Named lists of models.                                                                      |
| `fallbackOn`           | `any`             | Failures that switch: `any`, `usage-limit` or `except-usage-limit`.                         |
| `revertPolicy`         | `cooldown-expiry` | `never` stays on the fallback model until it fails or you run `/fallback reset`.            |
| `outageRetries`        | `1`               | Extra tries on the same model after a server or network error.                              |
| `rateLimitRetries`     | `0`               | Extra tries on the same model after an overload or a rate limit.                            |
| `cooldownMinutes`      | `30`              | Cooldown after a lasting failure, up to 50400.                                              |
| `briefCooldownSeconds` | `60`              | First cooldown after a brief failure, up to 3024000.                                        |
| `maxWaitSeconds`       | `300`             | Longest total wait between two answers when no model can take the request. `0` never waits. |
| `waitForUsageReset`    | `false`           | Wait for any reset the provider announced, quotas included, up to 35 days in total.         |
| `shareCooldowns`       | `true`            | `false` keeps quota cooldowns in this session.                                              |

- A trusted project can override these keys in `.pi/hl-fallback.json`. A chain with the same name is replaced whole.
- An unknown key or invalid value is reported with its file, key and accepted values. The other keys and chains still apply. After an edit during a session, the wrong one keeps its last valid value. At startup and after `/reload`, a wrong key is ignored, so the global value or else the default applies, and a wrong chain is not available. The menu never overwrites an invalid file.
- Without a user interface, these problems and the output of `/fallback` go to standard error.
- The number and delay of automatic retries stay in Pi's `retry` settings. The two retry keys above cannot exceed that number, and do nothing when Pi's retry is off.

## How it works

**What switches.** An exhausted quota, rejected credentials or a model the provider does not know switches at once. So does an overload or a rate limit. A server or network error gets one more try on the same model first, except when the model fails on its return from a cooldown, or when the session has outgrown it and another available model can hold it.

**No delay.** Pi waits before it retries, which another model does not need. When one is free, the run continues on it at once. When the error is of a kind that Pi retries, the recorded text says so. Pi's delay stays before another try on the same model. It also runs when the session outgrows the failed model before that second try, although the run then continues on another model. A follow-up queued during the failed request waits for the interrupted work, as it does without a failure. The terminal still prints Pi's own error lines first: a hint to report a bug and, after the second try on the same model, `Retry failed after 1 attempts`. The run is not over, as the `Fallback:` line below them shows.

**What stays visible.** A bad request, a context overflow, a moderation refusal, output that broke a tool's schema, a policy or permission 403 and any other 404 stop as they do in Pi. An abort stops the run. After output that broke a tool's schema, Pi's retries stay on the same model and relax only tools with `strict: "prefer"`. A tool with `strict: "require"` stays strict, so it can fail until Pi's retries run out.

**Completed work is kept.** The failed response is removed from the context sent to the next model. Completed tool calls and their results stay, so they are not run again.

**Cooldowns.** A reset time announced by the provider with a 429, 503 or 529, or in ChatGPT's message, always wins, unless it is past or more than 35 days away. Google's default delay of less than 5 minutes on a spent allowance is not a reset time either. Otherwise a quota, credentials or unknown model failure uses `cooldownMinutes`, and any other failure uses `briefCooldownSeconds`. That brief cooldown doubles each time the model fails again on its return, up to `cooldownMinutes` or its first value if that is longer. An answer ends it.

**Return.** The preferred model is used again after its cooldown, at your next message or at the next turn of a goal. With `never`, a failure of the kept model starts again from the top of the chain, so the preferred model can return if its cooldown is over. A cooldown that ends never changes the model between a tool call and its follow-up.

**Large sessions.** Pi summarizes a session that is too large for the model it is about to call. After a brief failure, a session that fits the failed model but not the next one stays on it for Pi's remaining retries, if Pi's retry is on and the failure announced no reset. The first available model that can hold the session writes the summary, or else one on a brief cooldown, or else the one with the largest context window. When none of them can hold the session, calling one could end the run. The request then waits for a model that can hold it and announced its reset, never longer than `maxWaitSeconds`, even with `waitForUsageReset`. This decision uses the provider's token count when there is one. After `/reload` or a resume that follows a failure, Pi's own estimate replaces it until a model answers, which may cause one such wait for nothing. After a failure, Pi may also summarize a session that its own estimate finds too large for the failed model, even if the next model could hold it. Pi shows the largest window of the chain until a model answers.

**When every model is blocked.** The brief cooldown is a guess, so it holds a request only when the session is too large for every model that can be called (see Large sessions). Otherwise the model whose guess ends first is called again, preferably one that can hold the session. A reset time announced by the provider is waited for within `maxWaitSeconds`, with the reason in the status line. Escape cancels the wait. A lasting failure is waited for only with `waitForUsageReset`. A quota without an announced reset is also a guess, so each new message tries one such model once, preferably one that can hold the session. Otherwise the run stops and lists every model with its reason.

**When every model stays down.** One prompt makes at most _models in the chain_ × (1 + `retry.maxRetries`) failed calls in a row, so 4 per model with Pi's defaults. With Pi's retry off, that is 1 per model, or 2 if it announced its reset. Requests for a summary are not counted.

**Shared quota.** A quota cooldown applies to every Pi session that uses the same agent directory, through small files in its `hl-fallback-cooldowns` folder. Brief failures and rejected credentials stay in the session.

## Limits

- Quota cooldowns are shared by provider and model. If you use two accounts of one provider, set `shareCooldowns` to `false`.
- Pi has no model roles. Create one chain per use and select it.
- Text already streamed before a failure stays on screen, although the next model does not receive it.
- Only a chain from the global file can be Pi's default model. Pi picks a new session's model before it says whether the project is trusted, so a chain that only the project defines is not found.
- For the same reason, a resumed session leaves a chain that only the project defines and continues on the model that answered last. A message asks you to select the chain again with `/model`.
- `pi-claude-pro` shows no plan status while a chain is selected, because Pi reports the chain as the current model.
- Errors sent inside a stream or over a WebSocket, and errors of Google's Gemini and Vertex APIs, reach extensions without headers. They are recognized from their text, without a reset time. ChatGPT is the exception: Pi's message gives the delay, rounded to the minute.
- Pi words a short ChatGPT rate limit like a spent quota, so both are treated as a quota until the announced reset.
- A failed compaction or branch summary does not start a cooldown.
- After `/login` or after buying credit, run `/fallback reset` to use the model at once. Otherwise the chain skips it until its cooldown ends. The one exception is a quota without an announced reset, which is tried again when every model is blocked.

## Update, try or remove

```bash
pi update npm:pi-hl-fallback
pi -e ./packages/pi-hl-fallback  # from the repository root
pi remove npm:pi-hl-fallback
```

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)
