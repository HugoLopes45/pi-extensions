# pi-goal: finish each deliverable with evidence

[![CI](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@hugolopes45/pi-goal)](https://www.npmjs.com/package/@hugolopes45/pi-goal)
[![Pi package](https://img.shields.io/badge/pi.dev-package-blue)](https://pi.dev/packages/@hugolopes45/pi-goal)
[![Node.js](https://img.shields.io/node/v/@hugolopes45/pi-goal)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/@hugolopes45/pi-goal)](LICENSE)

**Give Pi a list of deliverables, permanent constraints and optional checks. See what the model reported and which checks actually ran.**

```bash
pi install npm:@hugolopes45/pi-goal
```

Run `/reload` in an open session. Do not load another extension that registers `/goal` or the `goal` tool.

## Why pi-goal

- Keep the objective and constraints in view after compaction.
- Pause repeated work, interrupt a run or resume a saved branch.
- Get a local report without paying for a second model or a wrap-up turn.

## Quick start

Use Node.js 22.19 or later and Pi 1.10.0 with the `goal` tool enabled.

1. Paste the following as a single multiline command. Each nonempty line is a separate deliverable.

   ```text
   /goal --budget 80000 Add CSV export to the reports page.
   Test empty reports and quoted fields.
   Document the export.
   ```

2. Use `/goal` to inspect evidence or a blocker. Press Escape to interrupt the run.
3. Resolve a blocker or raise the budget before you run `/goal resume`.

## Structured goals

Paste the whole block as one command:

```text
/goal Migrate the CSV parser
Constraints:
- Preserve public APIs
- No new dependencies
Deliverables:
- Implement streaming
- Update all callers
- Add regression tests
Checks:
- `pnpm test`
- The example is readable
```

Start with one objective line. Each section is optional and can appear once, in any order. If you omit `Deliverables:`, the objective becomes the single deliverable. Use up to 32 entries per section and 8,000 characters in total. For large plain lists, Pi shows the next open items as earlier ones close. Use `/goal show` for the whole list.

**Checks do not authorize commands.** Put a read-only command in backticks to require a successful result from the exact `bash` command in its own turn. Normal permissions still apply. The extension does not execute the command. A prose check asks you for confirmation before accepting the last report. Declining blocks the goal and leaves that item open.

| Report label        | Meaning                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `reported`          | The model supplied text. Its claim is not independently verified.                             |
| `observed`          | The model cited a successful result on this branch. Check its relevance yourself.             |
| `verified`          | Pi recorded success for the specified command. This does not certify the work itself.         |
| `confirmed by user` | You accepted the prose criteria.                                                              |
| `stale`             | An earlier observation is no longer current. Repeat required command checks before finishing. |

Use only read-only commands as checks. A rewritten command does not verify the original check. Edits, writes, other shell commands and unknown tools can invalidate results, even on failure. Running `!` or `!!` pauses the goal. Resuming requires fresh command checks. Pi also marks evidence stale after writes while paused or blocked. Changes outside Pi are not tracked. A completed report describes that point in the session, not the current working tree.

## Footer

| Field       | Meaning                              |
| ----------- | ------------------------------------ |
| Goal status | Active, paused, blocked or complete  |
| Items       | Items with reported evidence / total |
| Tokens      | Usage while active / total budget    |

## Commands

| Command                        | Effect                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------- |
| `/goal [--budget N] objective` | Start when idle. Use up to 32 lines of 2,000 printable characters each.           |
| `/goal` or `/goal show`        | Show items, evidence, status and usage.                                           |
| `/goal pause`                  | Interrupt the active run and stop automatic reminders.                            |
| `/goal resume`                 | Restart a paused or blocked goal without resetting usage.                         |
| `/goal budget N`               | Change the total token limit for unfinished work. Does not restart it.            |
| `/goal clear`                  | Interrupt active work and forget this goal. Does not undo edits or erase history. |

## How it works

The model calls `goal` with the item number and evidence. It can cite the latest available tool result using `ref`. Item zero records a blocker. Plain text such as “done” does not close an item. The tool cannot change the budget or replace the goal.

Pi pauses after two unanswered reminders or three consecutive invalid reports. The first success of each required command cancels one outstanding reminder. Repeating that command earns no extra reminders. Pi ignores the order of object keys when comparing calls. It warns after three identical cycles of one to four tool calls, then pauses if the cycle repeats. Different inputs or outputs do not count as identical work.

While a goal is paused or blocked, Pi tells the model not to continue it. The notice includes progress and known stop reasons, not the objective or free-form blocker text. Use `/goal show` to inspect the goal and `/goal resume` to restart it.

Ask the model to call `goal_status` to inspect a paused or blocked goal on this branch without resuming it. The result is visible in session history. It returns progress, a known stop reason and the objective or first open item in at most 1,000 UTF-16 code units. It omits evidence and free-form blocker text. During an active goal, Pi rejects status requests, warns on the third and pauses on the fourth without a valid report. Use `/goal show` instead to read the full report yourself.

Task reminders do not resume a paused goal. If Background explicitly requests a continuation, Goal can share that request with a reminder. A background handoff does not verify a command.

The last report or a blocker ends the run immediately. Pi shows the report without asking the model for another reply. Use `/goal` to inspect all reports.

Pi saves the goal on the session branch before the first reply. Switching branches or reloading restores an active goal as paused. Pi adds open items to each request from the current branch, without relying on the compaction summary. Cancelling automatic compaction pauses the goal.

## Limits

- Completion without explicit checks means all items were reported. It does not imply independent verification.
- The default budget is 200,000 tokens. Each active turn counts input, output and cache writes, not cache reads. A turn can exceed the limit. Separate calls such as compaction are outside the budget. Lowering the limit to or below current usage interrupts the active run.
- Automatic turns can cost money and use the same permissions as ordinary turns. Do not put secrets in goals or evidence.
- Start or resume in the interactive terminal only. An editor draft or queued message takes priority over automatic reminders. Pi may not expose unsent attachments. During cancellation, check the transcript before resending queued input.

## Troubleshooting

**Budget reached.** Check usage with `/goal`. Set a higher total with `/goal budget N`, then run `/goal resume`.

**Startup interrupted.** If an input hook or a sign-in error prevented startup, retry the same command once Pi is idle. Use `/goal pause` before starting a different goal.

**User input pending.** A new message paused the goal. Pi handles the message separately. Run `/goal resume` when you want to continue the goal.

**No goal report.** A tool succeeded, but no deliverable was reported before the reminders ran out. Writes and progress summaries do not count as reports. The last reminder warns before the pause.

**No new evidence.** Inspect the work before resuming. If the task is too broad, clear it and enter smaller deliverables.

## Update, try or remove

```bash
pi update npm:@hugolopes45/pi-goal
pi -e ./packages/pi-goal  # from the repository root
pi remove npm:@hugolopes45/pi-goal
```

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)
