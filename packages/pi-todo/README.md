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
- See tasks grouped by phase above the editor. The preview shows the active task first, then its successor, and at most one completed task. It reports blockers and failures and flags the first changed task outside the preview when space permits. A single phase shares the overall counter. Small terminals show the active phase inline after the task ID.
- Distinguish a failed attempt from a blocked task. The preview disappears when no work remains.

## Quick start

Use Node.js 22.19 or later and Pi 1.10.0.

1. Load the extension without another tool named `todo`.
2. Ask Pi: "Reproduce the parser bug, fix it, and add a regression test."
3. Optionally open `/todo` to change an open task. If a rename is invalid, correct the draft or cancel.

## Commands

| Command         | Result                                                  |
| --------------- | ------------------------------------------------------- |
| `/todo`         | Select an open task to change its status or rename it.  |
| `/todo expand`  | Inspect all tasks by phase, including closed tasks.     |
| `/todo start 2` | Focus task 2. The previous active task becomes pending. |
| `/todo done 2`  | Mark task 2 complete. Completed tasks stay closed.      |

## How it works

Use `init` with task titles to replace the current objective, or with `tasks: []` to clear it. Use `add` to continue the same objective. Each `init` restarts IDs at 1. Use the IDs returned for the new objective. An old ID can refer to a different task. Earlier branches remain available through `/tree`.

Pi gives the model one tool, `todo`, and suggests using it for requested checklists or three or more meaningful steps. The model decides when to use it. Expand a grouped change to see all its original titles, even after later edits. The model still receives the compact reply. Errors stay visible.

When a user request finishes, the interactive UI reports actionable, failed and blocked tasks without starting another turn. It shows the next active ID and title when available. It stays silent when all tasks are closed.

If a request starts without open tasks, Pi can send one hidden reminder per branch. It waits for three rounds with at least one successful tool call each. Parallel calls count as one round. Using `todo` suppresses the reminder for that request. The reminder does not start a turn or force a plan.

After 12 successful editing calls (`edit`, `write`, `ast_edit`), Pi reminds the model about active and pending tasks. Each edit counts, including calls in a batch. If no progress reminder has appeared, 12 successful work rounds also trigger one reminder. A round counts once if any non-Todo tool succeeds, including shell or codemode. This fallback shares the same budget and restarts the edit interval. Reading the list restarts both intervals. A task change or a new user request resets the two-reminder limit. Blocked and failed tasks do not trigger reminders.

The first task starts automatically. Completing the active task starts the next pending task in its phase, then the earliest pending task elsewhere.

Blocking, failing or cancelling the active task leaves the plan idle. Adding tasks does not restart it, even after cancelling the last task. Idle plans do not send reminders or suggest a next task. Use `start` before completing pending work, or `init` for a new objective. A grouped update can stop one task and explicitly start another.

Existing journals retain their recorded active task. Older Todo versions cannot replay the new idle entries. Upgrade other clients before sharing these branches.

| State       | Meaning                                                                                 |
| ----------- | --------------------------------------------------------------------------------------- |
| ○ Pending   | Waiting its turn.                                                                       |
| ● Active    | The single task in progress.                                                            |
| ! Blocked   | Waiting for a prerequisite. Use `block` with a reason.                                  |
| ✗ Failed    | An attempt failed. Use `fail` with a reason. Tool errors alone never change task state. |
| ✓ Done      | Marked complete and closed.                                                             |
| ■ Cancelled | Closed and excluded from progress totals.                                               |

Use **Resume** or **Retry** in `/todo`, or `/todo start <id>`, before completing a blocked or failed task. This clears its reason. Both closed states are final. Older versions without the failed state cannot replay a branch containing a failed task.

Pi records only changed tasks in the session journal. Reloading or navigating the session tree replays the selected branch. Manual changes and open tasks after compaction reach the model without starting a new turn.

The open list shows the active task first, then the task that will start next, even across phases. Progress reminders show up to two actionable tasks with IDs. After compaction, Todo records a snapshot of the first two open tasks and the remaining count, or reports that none remain. Later updates take precedence. A closed plan is not proof of delivery. Run `todo list` for the current plan. Each `list` page uses at most 2,048 UTF-16 code units. Set `history: true` to include closed tasks.

## Grouped updates and codemode

Add or edit up to 64 tasks per call. Use `update` to apply changes in order with one journal write. Each ID can appear once. Use only the fields for the requested action. An unexpected field or invalid edit rejects the whole batch. The result includes automatic focus changes.

```js
const { tasks } = await tools.todo({
  action: "update",
  updates: [
    { action: "done", id: 1 },
    { action: "block", id: 2, reason: "Waiting for review" },
    { action: "start", id: 3 },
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
