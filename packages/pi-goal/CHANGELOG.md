# Changelog

## 2.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

### Patch Changes

- `goal_status` is now marked read-only, so the Onlooker no longer starts a separate review for a successful turn that only calls it. `goal` is marked neither read-only nor destructive: it changes the goal's session state, can stop the current run and can open a confirmation. Permission extensions can use both hints.

## 1.1.0

### Minor Changes

- Inspect paused goals with `goal_status`, see why work stopped, and get clearer reminders and more reliable evidence and repetition checks.

## 1.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

### Patch Changes

- Require fresh proof when another extension rewrites a command into a previously verified check and the rerun fails.

## 0.2.0

### Minor Changes

- Use /goal in interactive Pi to track deliverables, keep constraints across compaction and set a token budget. Review model reports, observed tool results and optional command or human checks. Repeated work pauses automatically. Each stop includes a local report without an extra model reply.

## 0.1.0

### Minor Changes

- Track a goal on the current Pi branch with a token budget and evidence per deliverable.
