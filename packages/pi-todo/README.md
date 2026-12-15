# pi-todo: keep unfinished work in view

[![CI](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@hugolopes45/pi-todo)](https://www.npmjs.com/package/@hugolopes45/pi-todo)
[![Pi package](https://img.shields.io/badge/pi.dev-package-blue)](https://pi.dev/packages/@hugolopes45/pi-todo)
[![Node.js](https://img.shields.io/node/v/@hugolopes45/pi-todo)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/@hugolopes45/pi-todo)](LICENSE)

**Pi tracks tasks on the current session branch and brings unfinished work back after compaction.**

```bash
pi install npm:@hugolopes45/pi-todo
```

Ask Pi for the work itself. The model can start a plan without a command. If it skips a plan you want, ask it to track the steps.

## Why pi-todo

- Add a batch with an optional phase. Update one task without rewriting the plan.
- See the active task and up to two other open tasks above the editor. Small terminals show one line.
- See why a task is blocked. The preview disappears when no work remains.

## Quick start

Use Node.js 22.19 or later and Pi 1.9.0 or later.

1. Load the extension without another tool named `todo`.
2. Ask Pi: "Reproduce the parser bug, fix it, and add a regression test."
3. Optionally open `/todo` to change an open task. If a rename is invalid, correct the draft or cancel.

## Commands

| Command         | Result                                                       |
| --------------- | ------------------------------------------------------------ |
| `/todo`         | Select an open task to start, complete, rename or cancel it. |
| `/todo start 2` | Focus task 2. The previous active task becomes pending.      |
| `/todo done 2`  | Mark task 2 complete. Completed tasks stay closed.           |

## How it works

Pi gives the model one tool, `todo`, and suggests using it for requested checklists or three or more meaningful steps. The model decides when to use it. Expand a tool call to see its details. Errors stay visible.

If a request starts without open tasks, Pi can send one hidden reminder per branch. It waits for three rounds with at least one successful tool call each. Parallel calls count as one round. Using `todo` suppresses the reminder for that request. The reminder does not start a turn or force a plan.

After 12 successful editing calls (`edit`, `write`, `ast_edit`), Pi reminds the model about active and pending tasks. Each edit counts, including calls in a batch. Shell and `eval` calls do not count. Reading the list restarts the interval. A task change or a new user request resets the two-reminder limit. Blocked tasks alone do not trigger reminders.

The first task starts automatically. Completing, blocking or cancelling it moves focus to the next pending task in the same phase, then to the earliest pending task elsewhere. Starting a blocked task removes the reason. Cancelled tasks do not count as completed.

Pi records only changed tasks in the session journal. Reloading or navigating the session tree replays the selected branch. Manual changes and open tasks after compaction reach the model without starting a new turn.

The open list shows the active task first, then the task that will start next, even across phases. Progress reminders show up to two actionable tasks with IDs. After compaction, Pi sends the first two open tasks, the remaining count and a reminder to run `todo list` from the beginning if needed. Each `list` page uses at most 2,048 UTF-16 code units. Set `history: true` to include closed tasks.

## Grouped updates and codemode

Add or edit up to 64 tasks per call. Use `update` to apply changes in order with one journal write. Each ID can appear once. Use only the fields for the requested action. An unexpected field or invalid edit rejects the whole batch. The result includes automatic focus changes.

```js
const { tasks } = await tools.todo({
  action: "update",
  updates: [
    { action: "done", id: 1 },
    { action: "block", id: 2, reason: "Waiting for review" },
  ],
});
return tasks;
```

Codemode receives task objects, not the text summary. For `list`, pass `next_offset` as `offset` to get the next page. Keep the same history setting and restart at zero after any edit.

## Limits

Tasks belong to a session, not a project. Titles, phases and reasons appear in session history and can reach the model. Do not include secrets.

The extension does not verify completion, start agents or continue a run automatically.

## Troubleshooting

**Invalid todo journal.** The extension blocks updates on that branch. Use `/tree` to return to a point before the invalid entry.

## Update, try or remove

```bash
pi update npm:@hugolopes45/pi-todo
pi -e ./packages/pi-todo  # from the repository root
pi remove npm:@hugolopes45/pi-todo
```

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)
