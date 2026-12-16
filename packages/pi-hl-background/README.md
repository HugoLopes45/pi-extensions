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
- See elapsed time, progress and an estimated time remaining when the output provides enough percentage samples.
- Resume the same saved Pi session to recover jobs and receive notices for commands that finished while Pi was closed.

Give a Bash job a short, non-sensitive `label` to identify it in the widget and `/bg`. Job numbers span the session, including its branches. An unavailable job keeps its number.

## Quick start

Use Node.js 22.19 or later and the Node.js distribution of Pi 1.10.0 on macOS or Linux. No tmux or external timeout utility is required.

1. Load the extension without another Bash replacement.
2. Ask Pi to run `sleep 45; echo finished` with Bash. After 30 seconds the tool returns a job number.
3. Type a new request or use `/bg` to check the job.

## Commands

| Action                    | Result                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `/bg now`                 | Move the oldest pending direct Bash call to the background.                          |
| Option+G (macOS) or Alt+G | Same as `/bg now` if the terminal sends Alt/Meta.                                    |
| `/bg`                     | Read the last 4 KiB, stop a running job or remove a finished log after confirmation. |

## How it works

The extension uses Pi's Bash tool definition and keeps the `bash` tool name for policy checks. A detached Node worker loads the host Pi SDK once per session. Pi's `createLocalBashOperations()` runs each direct command, streams the output and handles timeouts and cancellation. Moving a command to the background changes who waits, not which process runs. Nested calls from tools such as codemode stay synchronous because scripts can depend on their output. Run long waits such as `gh pr checks --watch` directly with Bash and `background: true`.

A priority message (steer) moves pending direct Bash calls to the background so Pi can act on the message. A follow-up waits. With `background: true`, Bash waits up to 150 ms for an immediate result before returning a job number. The handoff includes recent output, a log path and a reason: requested, threshold, shortcut or steer. The `background` tool lists jobs without arguments, reads one with `id`, or requests cancellation with `id` and `stop: true`.

Pi sends grouped results to the agent without printing them in chat. You get one alert per batch for failures or uncertain results, and one summary for unreported results on resume. Check individual outputs with `/bg`. Stopped jobs and final results the agent inspected before notification are skipped. A completion can trigger another model turn, including a billable request. A newer prompt, a pending message, a restored job or a manual stop suppresses automatic continuation for that job. Open the same saved session to recover jobs. The widget disappears when no jobs run.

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
- Job output stays in private `/tmp/hl-bg-*` directories. Logs can contain sensitive data. Each log retains the first 16 MiB and, on overflow, a truncation marker and up to 3800 trailing bytes at completion. This limit does not apply to files the command writes. Remove old logs through `/bg`. The operating system can remove them. Jobs do not survive a reboot.
- On resume, a missing worker process without a recorded exit yields `worker lost` and frees its job slot. The command may still be running. Inspect its effects before retrying. Older jobs without worker metadata and reused process IDs can still appear running.
- A silent job is not necessarily stuck. Progress requires percentage output. A silent download such as `curl -s` cannot provide an estimate.
- This extension is intended for interactive Pi sessions. SDK hosts must emit `session_shutdown` before disposing a session.

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)

[1 more lines in file. Use offset=273 to continue.]
