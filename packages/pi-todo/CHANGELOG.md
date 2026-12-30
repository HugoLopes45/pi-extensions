# Changelog

## 2.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

## 1.1.0

### Minor Changes

- Keep pending work idle after blocking, failing or cancelling the active task. Use `start` to continue. Older clients cannot replay new idle journal entries.

## 1.0.1

### Patch Changes

- Show active and next tasks first, limit completed history, and flag changes outside the preview. Remind the model once after twelve successful work rounds without a progress reminder.

## 1.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

### Minor Changes

- Start a new objective with `init` without deleting earlier branches. Pass an empty task list to clear the current objective.

### Patch Changes

- Mark task status after compaction as a snapshot and report when no tasks remain open, so a stale summary does not direct the model to resume closed work.
- Allow Fable to load the Todo tool without changing which titles, phases and reasons are valid.

## 0.2.0

### Minor Changes

- Track progress by phase, inspect all tasks with `/todo expand`, and use Resume or Retry before completing blocked or failed tasks.
- Pi advances within a phase, lets you edit tasks from /todo and gives codemode structured results for grouped edits and paginated lists. If the model skips planning, Pi can remind it once per branch without starting a turn. During long runs, Pi also reminds the model about unfinished work after 12 successful editing calls. The open list, reminders and compaction notes show the active task and its successor first.

### Patch Changes

- Fix Codex rejecting requests when the Todo tool is enabled, even when the model does not call it.
- Show the active phase in compact mode and all original task titles when expanding a batch. Report unfinished work in the interactive UI without starting another model turn.

## 0.1.0

### Minor Changes

- Track work on the current Pi session branch with the todo tool and the /todo command.
