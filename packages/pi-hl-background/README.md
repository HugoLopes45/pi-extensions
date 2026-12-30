# pi-hl-background: keep working during long Bash commands

**Pi can continue a conversation while a download, build or test runs.**

Install the published extension:

```bash
pi install npm:pi-hl-background
```

Alternatively, try the local checkout from the repository root without installing it:

```bash
pi -e ./packages/pi-hl-background
```

Ask Pi to run a long command in the background. Open `/bg` to see the result.

## Why pi-hl-background

- Send a running Bash command to the background with `/bg now`. The command keeps its original deadline and does not restart.
- See elapsed time and the latest percentage. Estimates require rising, explicitly marked samples such as `progress 30%` and `progress 75%` at least one second apart. Other percentages, such as coverage, do not produce estimates.
- Resume the same saved Pi session to recover jobs and receive notices for commands that finished while Pi was closed.

Give a Bash job a short, non-sensitive `label` to identify it in the widget and `/bg`. Job numbers span the session, including its branches. An unavailable job keeps its number.

## Quick start

Use Node.js 22.19 or later and the Node.js distribution of Pi 1.12.0 on macOS or Linux. No tmux or external timeout utility is required.

1. Load the extension without another Bash replacement.
2. Ask Pi to run `sleep 45; echo finished` with Bash and omit `background`. By default, Bash returns a job number after 30 seconds.
3. Type a new request or use `/bg` to check the job.

## Commands

| Action                    | Result                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `/bg now`                 | Move the oldest pending direct Bash call to the background.                          |
| Option+G (macOS) or Alt+G | Same as `/bg now` if the terminal sends Alt/Meta.                                    |
| `/bg`                     | Read the last 4 KiB, stop a running job or remove a finished log after confirmation. |

## How it works

The extension uses Pi's Bash tool definition and keeps the `bash` tool name for policy checks. A detached Node worker loads the host Pi SDK once per session. Pi's `createLocalBashOperations()` runs each direct command, streams the output and handles timeouts and cancellation. Moving a command to the background changes who waits, not which process runs. Nested calls from tools such as codemode stay synchronous because scripts can depend on their output.

Choose the mode for each direct Bash call:

- Set `background: true` to continue independent work while the command runs.
- Set `background: false` with a timeout when the next decision needs the original Bash result. The automatic threshold no longer applies.
- Omit `background` or pass `null` to use the configured threshold.

Even with `false`, a steer or `/bg now` can move a managed command. A job number does not prove a check passed.

A priority message (steer) moves pending direct Bash calls to the background so Pi can act on the message. A follow-up waits. With `background: true`, Bash waits up to 150 ms for an immediate result before returning a job number. The handoff includes recent output, a log path and a reason: requested, threshold, shortcut or steer. The `background` tool lists jobs without arguments, reads one with `id`, or requests cancellation with `id` and `stop: true`.

While Pi works, Background holds completed results until the agent would otherwise finish. Pi receives one hidden summary of unread results at that point. Reading a finished job with the agent tool removes it from the summary. Opening `/bg` yourself does not. A later result can still trigger another model request, including a billable one.

You get one alert for failures or uncertain results accumulated during a run. Idle completions are grouped over 100 ms. Use `/bg` for details. A correction, branch change or cancellation prevents old jobs from waking the agent. An editor draft or queued message also takes priority. Restored and stopped jobs never request a new turn. Open the same saved session to recover jobs and see one summary of unreported results. The agent receives those results once, with your next prompt. If a job's folder is gone or no longer private to you, you and the agent are told once that its status is unknown. If Pi can no longer follow a running job, for example because its folder or log was deleted, you and the agent are told once that its result is unknown and that the command may still be running. Pi does not follow that job again, even when you reopen the session. The job list shows `monitoring lost` while it runs, and you can still stop it as long as its folder exists. After `/reload` or a restart, a job with no files left shows `files deleted, result unknown` instead, even if its command still runs. After you reopen the session, a job whose whole folder is gone shows `unavailable`. A result counts as reported once its message is saved in the session. If it cannot be saved, it is reported again when you reopen the session. If its status cannot be determined on reopening because its files are unreadable, only you are told, each time you reopen the session. The widget shows up to two jobs and prioritizes a job silent for ten minutes. Short terminals show IDs and percentages as space permits. The widget disappears when no jobs run.

## Settings

Set `afterSeconds` from 0.01 to 86400 seconds and `maxJobs` from 1 to 64. Each direct Bash call reserves one slot until it exits. At capacity, explicit background requests fail before launch. Other calls use native synchronous Bash.

```json
{
  "pi-hl-background": { "afterSeconds": 30, "maxJobs": 16 }
}
```

A Bash timeout still applies from launch. For example, a 2400-second timeout does not restart after the 30-second handoff. Background deadlines appear as `exit 124 (timeout)`. A command returning 124 on its own remains an ordinary exit.

## Limits

- The first direct Bash call starts the worker. After Pi exits, the worker stays alive until its jobs finish. Use non-interactive commands. The extension cannot take over a command that started before it loaded.
- Job output stays in private `/tmp/hl-bg-*` directories. Logs can contain sensitive data. Each log retains the first 16 MiB and, on overflow, a truncation marker and up to 3800 trailing bytes at completion. This limit does not apply to files the command writes. Remove old logs through `/bg`. If the operating system removes them, as macOS does after more than three unused days, the job shows `files deleted, result unknown` and `/bg` can remove it. The number of a removed job shows `unavailable`. Jobs do not survive a reboot.
- On resume, a missing worker process without a recorded exit yields `worker lost` and frees its job slot. The command may still be running. Inspect its effects before retrying. Older jobs without worker metadata and reused process IDs can still appear running.
- If a job's folder is deleted, its command keeps running but can no longer be followed or stopped. If its result cannot be saved, for example in a read-only folder, the job shows `worker lost`. After `/reload` or a restart, a job in a read-only folder can stay shown as running and keep its slot. A job in a read-only folder cannot be stopped either. Other jobs are not affected. If a log is deleted before its command moves to the background, Bash returns a missing file error and the command may still be running. A log that could not be written in full ends with `[log incomplete: …]`. If even that line cannot be written, the job shows `worker lost` instead of its exit status.
- File watchers report output, completion, and stop requests at once. They can lose events, or fail after they start, so each running command is also rechecked every second. Redrawing the widget never reads logs. A silent job is not necessarily stuck. Progress requires percentage output. A silent download such as `curl -s` cannot provide an estimate.
- Open a saved session in one Pi process at a time. Two processes on the same session can report the same results twice.
- This extension is intended for interactive Pi sessions. SDK hosts must emit `session_shutdown` before disposing a session.

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)

[1 more lines in file. Use offset=273 to continue.]
