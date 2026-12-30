# Changelog

Pi shows the entries newer than your installed version after `pi update`.

## 2.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

### Minor Changes

- Count the Onlooker's spending in Pi's footer cost and `/session` totals. Each billed response is recorded once, with the provider and model that served it, including failed and cancelled ones. Refreshes of its prompt cache count only when Pi records them: not when they fail, are cancelled, or are still running when the Onlooker's history is compacted.

### Patch Changes

- Close a gap in the Onlooker's read-only boundary. A file replaced between the path check and the read could expose a denied file or one outside the project. The Onlooker now reads from the one open file that it checked, and a search of a single file returns only lines found in that file. This covers a path replaced once during a read, not repeated replacements timed to each check. A denied file whose name imitates Pi's search notice can no longer show its last line. The Onlooker also refuses files with several hard links, because another name can be a denied one: with a package manager that hard-links `node_modules`, it cannot read those dependencies. It says so for a file named directly; a folder search skips such files without a message. The same rules apply to project `ONLOOKER.md` files. A folder search no longer drops matches in files that start with a byte order mark.
- Follow Pi 1.12.0's file paths. A leading `@` and Unicode spaces are part of the name, so the LSP extension formats and checks only the file that Pi changed, and the Onlooker opens the file it was asked for.

## 1.0.1

### Patch Changes

- Keep previous advice out of review evidence, check attributed instructions and tool citations, and hold minor suggestions until the final review. Preserve immediate warnings and explicit consultations.

## 1.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

## 0.1.7

### Patch Changes

- Distinguish automatic reviews, consultations and pauses in the footer. Avoid collecting session statistics for footer updates and preparing tool results outside the context budget.
- Keep automatic Reviews active when a consultation times out, reserve the final 30 seconds for an answer and show where the consultation timed out.

## 0.1.6

### Patch Changes

- Keep the Onlooker Session when the observed system prompt or tools change, such as after a model switch on Pi 1.9.1, and send the new setup in the next update instead of reseeding.

## 0.1.5

### Patch Changes

- A Review that ends without `onlooker_report` now gets one reminder to report before the Onlooker pauses.

## 0.1.4

### Patch Changes

- The package installs and updates with npm again. Earlier versions declared their bundled shared code with pnpm's `workspace:` protocol, which npm rejects with "Unsupported URL Type", for example when Pi updates the package.

## 0.1.3

### Patch Changes

- A Review that passes its 120 s deadline no longer pauses the Onlooker. The next turn's Review covers its turns instead, and the Onlooker pauses only after 3 late Reviews in a row.
- Text from the reviewer model, provider errors and settings now shows without terminal control sequences, so it can no longer change the window title, clear the screen or add hidden links. Line breaks and tabs stay.

## 0.1.2

### Patch Changes

- An unknown key in the `onlooker` settings entry is now reported as `unknown option <key>`. In the `/onlooker` menu, two quick presses on a cycled row now advance it twice instead of writing the same value twice.

## 0.1.1

### Patch Changes

- The README installs from npm and uses neutral display name examples.

## 0.1.0 - 2026-11-16

- First release. A second AI model checks the Pi agent's work and tells it when it breaks your instructions, repeats a failure or claims work it did not do. It works in a private session and reports Blockers, Concerns and Nits, each with evidence.
- Requires Pi 1.5.1 or later. On Pi 1.5.0, grep results for lines that contain a carriage return are hidden.
- Each finding the agent receives states the last turn the Review observed, the number of later turns it did not review, and its evidence as `tool#ref` or a quote. The Onlooker drops a finding whose quote does not occur verbatim in the evidence it was given. This reduces the risk that the agent acts on an outdated or invented finding; it does not prove the finding still applies.
- Concerns and Blockers can trigger one corrective continuation per interactive request. Set `correct` to `false` to disable it. Cancelling during post-run compaction suppresses pending and late corrective continuations until a new user request.
- The Onlooker can only use `read`, `grep`, `find` and `ls`, inside the project and the agent's session file. Secret files are refused.
- The agent can ask the Onlooker a question with `onlooker_ask`.
- With `--no-session`, the Onlooker keeps its private session in memory and writes no file.
- `ONLOOKER.md` files give the Onlooker review guidance the agent never sees.
- The footer shows the Onlooker state with activity, waiting and pause icons, its display name and its model. `/onlooker status` shows the details.
- Set the display name in the `/onlooker` menu or with `/onlooker set name "Inspector gadget"`. Renaming keeps the private session and the attribution of earlier findings.
- At its tool call limit, the Onlooker is asked to report with what it has, instead of being paused.
- The default prompt tells the Onlooker that the agent's choice of tool for a step is not an instruction violation.
- `/onlooker status` shows the cost of Reviews, consultations and compactions separately, and the evidence the Onlooker did not see in full.
- `/onlooker` command and menu with six settings (`enabled`, `name`, `model`, `thinkingLevel`, `reviewEvery`, `correct`) per session, project or global scope, and `/skill:pi-onlooker` for diagnosis. Other limits are fixed. Anthropic Reviews use the 1-hour prompt cache with Pi's `PI_CACHE_RETENTION=long`.
