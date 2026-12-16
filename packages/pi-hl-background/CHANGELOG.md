# Changelog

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
