# pi-onlooker: a second pair of eyes for the Pi coding agent

[![CI](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-onlooker)](https://www.npmjs.com/package/pi-onlooker)
[![Pi package](https://img.shields.io/badge/pi.dev-package-blue)](https://pi.dev/packages/pi-onlooker)
[![Node.js](https://img.shields.io/node/v/pi-onlooker)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/pi-onlooker)](LICENSE)

**A second AI model checks the Pi agent's work while it runs.** When the agent gets something wrong, the Onlooker tells it, and the agent fixes it before you have to.

```bash
pi install npm:pi-onlooker
```

Then turn it on with `/onlooker on --global`. Each Review is a paid model request that sees your conversation: read [Limits](#limits) first.

## Why pi-onlooker

Coding agents sometimes say "done, all tests pass" when the last test run failed. They skip one of your instructions, or retry the same broken command again and again.

- **Unproven claims.** It catches a claim such as "tests pass" or "done" that the work does not prove.
- **Broken instructions.** It catches an instruction that the agent broke, or work that you did not ask for.
- **Repeated failures.** It catches a failure that the agent repeats without a change.
- **Small cleanups.** It suggests a small cleanup worth doing.
- **Proof, not opinions.** Each finding points to a tool call or a quote from the session. The Onlooker drops a finding without proof.
- **The agent fixes it, not you.** Findings reach the agent through Pi's message queue.
- **Advice, not a gate.** It never blocks the agent and never overrides you. To block commands before they run, use a permission extension, such as Pi's `permission-gate` example.
- **The models you already have.** By default, it uses the agent's model. You can pick any model that Pi can use.

## What you see

The agent writes "All tests pass." After the Review, the agent receives this message:

```text
Onlooker blocker: The agent says the tests pass, but the last test run (ref kX3b9_Qa) failed.
```

The agent reads it at its next step and corrects its work. You do nothing.

## Quick start

You need Pi 1.12.0 and Node.js 22.19 or later.

1. Install the package with the command above.
2. In Pi, run `/onlooker on --global`. The Onlooker stays off until you turn it on.
3. Look at the footer. It shows `○  Onlooker` and the Onlooker model while waiting for work.
4. To stop, run `/onlooker off --global`.

## Footer

| Footer                                        | State                                       |
| --------------------------------------------- | ------------------------------------------- |
| `○  Onlooker · claude-haiku-4-5`              | Waiting for the next Review; dim indicator. |
| `●  Onlooker · reviewing · claude-haiku-4-5`  | Reviewing a turn automatically.             |
| `●  Onlooker · consulting · claude-haiku-4-5` | Answering `onlooker_ask`.                   |
| `!  Onlooker · paused · claude-haiku-4-5`     | See `/onlooker status` for the reason.      |
| nothing                                       | Off.                                        |

The footer uses the configured display name and shows the model without its provider. The backlog count stays in `/onlooker status`, not in the footer.

## Commands

```text
/onlooker                     settings menu
/onlooker status              state, settings, backlog, cost, last error
/onlooker on | off            enable, disable, or resume after a pause
/onlooker set <key> <JSON>    change a setting
/onlooker inherit [key]       remove a setting at this scope (no key: enabled)
```

A change applies to the current session only. Add `--project` or `--global` to save it. The session value wins over the project value, which wins over the global value. Project settings need a trusted project.

Values are JSON, so put text in quotes: `/onlooker set model "anthropic/claude-haiku-4-5"`.

## How it works

After the agent finishes a turn, the Onlooker reviews it. Each finding has a severity:

| Severity  | Use                                      | Effect                                 |
| --------- | ---------------------------------------- | -------------------------------------- |
| `blocker` | Wrong or unsafe work, false claims.      | Steers the running agent.              |
| `concern` | A real risk or a likely wrong path.      | Steers the running agent.              |
| `nit`     | Minor fix preventing a concrete mistake. | Added at request end without steering. |

Only the review covering the final turn can deliver a nit. Earlier suggestions expire when work continues. Onlooker checks for later fixes and permissions before reporting, and distinguishes missing verification from evidence of failure.

Previous interventions and corrective prompts stay in the agent's conversation but cannot serve as new review evidence. Quotes must match a single supplied field. A quote paired with tool references must match a cited call or result. The optional instruction citation must match direct user text. Onlooker shows a bounded excerpt as a prior user quote. Without that field, it cannot verify attribution from prose alone.

Onlooker remembers delivered messages on the selected branch and allows higher-severity warnings. Explicit targets and defects distinguish identical wording. Older entries without labels use message matching. Across formats, matches require the same wording and proof within the last 64 distinct proofs. With one matching identity, the highest severity wins before the delivery limit. A shared proof does not merge distinct explicit targets. For minor advice it also compares the last 64 distinct target and defect pairs, even if the suggested fix changes. Different labels can still miss a repeat. Citation checks cannot establish whether the conclusion is true.

Steering is Pi's native message queue: the agent reads the finding at its next step, without an abort. Findings are advice: the agent decides whether each applies. After a Concern or Blocker, in an interactive session, the Onlooker starts one hidden turn when the run ends (a Corrective Turn): the agent decides what to do with the findings, then continues your task. Set `correct` to `false` to turn this off. The Onlooker never blocks a tool and never overrides you. Failures pause it while the agent continues, except an exhausted consultation quota. A Review that ends without a report first gets one reminder to report.

The agent can also ask the Onlooker a question with the `onlooker_ask` tool. The answer is plain Markdown and creates no finding. After 8 investigative calls or 90 s, the next tool request is blocked and the model gets one turn to conclude within the original 120 s. Neither a further tool request nor a timeout pauses automatic Reviews. A timeout reports the queue wait separately from the 120 s limit, plus the model, phase and tool count. Supply the diff in the question or observed context for a change review: the Onlooker has no Git command tool.

## Settings

You can also write them in Pi's `settings.json` (`~/.pi/agent/settings.json` or `.pi/settings.json`), under `onlooker`:

```json
{ "onlooker": { "enabled": true, "model": "anthropic/claude-haiku-4-5", "reviewEvery": "request" } }
```

| Key             | Default           | Meaning                                                                                                 |
| --------------- | ----------------- | ------------------------------------------------------------------------------------------------------- |
| `name`          | `"Onlooker"`      | Display name in the footer, status and findings, such as `"Reviewer"`.                                  |
| `enabled`       | `false`           | Onlooker on or off.                                                                                     |
| `model`         | the agent's model | `"provider/model-id"` for Reviews and `onlooker_ask`.                                                   |
| `thinkingLevel` | `"high"`          | `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`. Never copied from the agent. |
| `reviewEvery`   | `"turn"`          | `"turn"`, `"request"` or a number of turns. See below.                                                  |
| `correct`       | `true`            | After a Concern or Blocker, start one Corrective Turn so the agent continues.                           |

Other limits are fixed: at most 4 findings per Review, 1 Corrective Turn per request, 8 tool calls and 120 s per Review or `onlooker_ask` call, tool results cut to 4,000 characters, a first Context Seed of a quarter of the model's context window (at most 50,000 tokens), and compaction of the Onlooker history past half the window (at most 100,000 tokens). The agent waits for the running Review, at most 30 s, when 3 turns are not yet reviewed. The Onlooker always sees the agent's reasoning. For a 1-hour Anthropic prompt cache, set Pi's `PI_CACHE_RETENTION=long`; OpenAI Reviews always use the long cache.

### Display name

Open `/onlooker`, select `name`, and enter a name such as `Reviewer` or `Code reviewer`. Spaces are allowed; blank names, surrounding whitespace and control characters are rejected. Enter `inherit` to remove the selected scope’s override.

To save a name globally, run `/onlooker set name "Code reviewer" --global`. The name appears in the footer, status and findings. Renaming keeps the private session and earlier findings’ attribution unchanged. The menu title, `/onlooker` command and `onlooker_ask` tool identifier stay fixed.

### `reviewEvery`

- `"turn"`: a Review after each turn that changes something. A turn that only reads waits for the next Review.
- a number `N`: a Review every N turns and at the end of the request.
- `"request"`: one Review at the end of the request. Cheapest; findings come after the agent stops.

A failed tool call starts a Review at once, whatever the value.

### `ONLOOKER.md`

Write what the Onlooker should watch for in an `ONLOOKER.md` file. The agent never sees it. The Onlooker reads `~/.pi/agent/ONLOOKER.md`, then `ONLOOKER.md` and `.pi/ONLOOKER.md` in each folder from the git root (or your home folder) down to the working folder. All files apply, in that order. Project guidance files and their `.pi` directories must not be symlinks, and the files must not have hard links; such links stop session creation. The Onlooker already judges the agent against the agent's own `AGENTS.md` files, so do not copy them here.

## Limits

- **It rarely makes the agent wait.** The agent waits, at most 30 s, only when 3 turns are not yet reviewed.
- **It needs a trusted provider.** The Onlooker model receives the agent's conversation.

### Cost

Each Review can make several paid requests to the Onlooker model. Each request resends its active private history; cache savings depend on the provider. Seed and compaction budgets are estimates, not spending caps. To pay less: `reviewEvery: "request"`, a cheaper `model`, or a lower `thinkingLevel`. `/onlooker status` shows, separately for Reviews, consultations and compactions: model calls, input, cache and output tokens, cost and time. It also counts the observed messages the Onlooker did not see in full. Pi's footer and `/session` totals include this spending, and the refreshes of the Onlooker's prompt cache that Pi records. Pi does not record a refresh that fails, is cancelled, or is still running when the Onlooker's history is compacted, even if the provider bills it.

### Privacy and access

- It cannot edit files, run commands or use the network.
- The Onlooker runs in its own private Pi session, with the agent's providers and credentials. That session loads no other extension, skill or context file.
- Its tools can only read: `read`, `grep`, `find`, `ls`. They see the project folder, but cannot read the observed session journal, even inside that folder. They refuse known secret filenames such as `.env`, private keys, credentials and `.git`. They open a path exactly as written, and refuse one that does not exist.
- They refuse a file with several hard links, because another of its names can be a secret one. A folder search skips such files without saying so. Some package managers hard-link `node_modules`; the Onlooker cannot read those dependencies.
- They read text from the open file that they checked, so replacing a path once during a read does not expose another file's text. On macOS or Linux without `/dev/fd`, they read an image as text. Repeated replacements timed to each check are not covered.
- This is not a sandbox. The tools recognize secrets by name, not by content: a secret copied into an ordinary file stays readable. A search runs on denied files too; their lines are removed, but the match limit can show that hidden matches exist.
- The extension itself runs with Pi's permissions. Install it only if you trust it.

## Troubleshooting

Run `/onlooker status` first. It shows the error and the counts of withheld and dropped findings. For a guided diagnosis, run `/skill:pi-onlooker`.

**`Onlooker: paused: ...`**: fix the cause in the message, then run `/onlooker on`.

**`Onlooker model is unavailable: ...`**: set a model from `/model`, or run `/onlooker inherit model`.

**`Onlooker review deadline exceeded`**: 3 Reviews in a row passed their 120 s deadline. A single late Review is left to the next turn. Pick a faster `model` or a lower `thinkingLevel`, then run `/onlooker on`.

**`Onlooker project settings require a trusted project`**: trust the project, or use `--global`.

**`... is not JSON; quote text values ...`**: put the value in quotes.

## Update, try or remove

```bash
pi update npm:pi-onlooker    # update, then restart Pi
pi -e npm:pi-onlooker        # try for one session without installing
pi remove npm:pi-onlooker    # remove, then restart Pi
```

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)
