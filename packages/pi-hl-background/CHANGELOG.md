# Changelog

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
