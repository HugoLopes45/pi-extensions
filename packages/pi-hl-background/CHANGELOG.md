# Changelog

## 2.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

### Patch Changes

- Stop calling a Background job `running` once all its files are gone, for example after macOS cleaned `/tmp`. The list shows `files deleted, result unknown`, the job takes no slot, and `/bg` can remove it. Its command may still be running, so you can still stop it as long as its folder exists. Stopping a job whose folder was deleted now says so.
- Keep the other Background jobs running when the folder or log of one job can no longer be written. That error ended the process shared by every job of the session, so none of them recorded a result. A foreground command whose folder is deleted now fails with a clear error instead of waiting forever, and a log with missing output says so. If missing output cannot be noted in the log, or the result cannot be saved, the job shows `worker lost` instead of a success or an endless wait.
- Tell the agent once when Pi can no longer follow a running Background job, for example because its folder or log was deleted. Before, only you saw `monitoring lost`, while the agent kept waiting for a result. The message says that the result is unknown and that the command may still be running, unless the job was stopped or recorded its result first. A job that lost only its log can still be stopped after you reopen the session. A session that cannot be written no longer ends Pi when a job finishes: the result is reported when you reopen the session. The same holds when Pi stops before it saves the message that wakes the agent. An error from a file watcher that already started no longer ends the monitoring: the job stays followed and its real result arrives within about a second.
- Tell the agent about jobs that ended while Pi was closed, including lost workers and jobs whose folder is gone or no longer private to you. It learns the result with your next prompt, without a new turn.

## 1.1.2

### Patch Changes

- Notice the end of a command, or a request to stop it, within about a second when the system loses the file event that announces it. Before, a foreground call could wait until something else interrupted it.

## 1.1.1

### Patch Changes

- Still wake the agent when a job ends after a failed response that another extension continued, for example on another model.

## 1.1.0

### Minor Changes

- Set `background: false` to keep a direct Bash check in the foreground past the automatic threshold. Steering and manual handoff still work for managed commands. Omit the option for automatic handoff.

  Group unread job results before Pi finishes instead of queuing individual follow-ups. Combine failures into one alert per active run and suppress obsolete wakeups after corrections, cancellation or branch navigation.

  Viewing job output in `/bg` now refreshes the running count without consuming the agent notification.

### Patch Changes

- Catch early output missed by file watchers, keep silent jobs visible, and estimate remaining time only from explicit progress updates.

## 1.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

### Minor Changes

- Keep job numbers stable across reloads, even when a saved job is unavailable. Use an optional short label to identify a Bash job.

### Patch Changes

- Reserve a job slot before starting a managed command so concurrent calls cannot exceed `maxJobs`. Release the slot on startup failure.
- Keep agent completion messages out of chat. Group failures and resumed jobs, and keep logs readable when exit data is invalid.
- Report a missing worker when reopening a session without an exit record. Preserve the log and release the job slot without retrying the command.

## 0.2.0

### Minor Changes

- Move long Bash commands to the background without rerunning them. Inspect output, stop a job or resume its session to see the result.

### Patch Changes

- Use `/bg now` to move a running Bash call without a keyboard shortcut. Guide agents to run long waits outside codemode.
