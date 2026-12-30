# Changelog

## 2.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

## 1.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

### Patch Changes

- Keep the parent and sibling debug sessions alive when a child connection closes unexpectedly. Report the lost child once.

## 0.1.2

### Patch Changes

- Keep output and child failures with their launch across status checks and invalid profiles. Report failed cleanup before profile errors. Apply stack and variable offsets once within the first 1,000 entries, even when adapters ignore paging. Avoid copying all buffered output on each event.

## 0.1.1

### Patch Changes

- Prepare the standalone npm packages with installation instructions for Pi. LSP includes the changelog alongside the compiled extension; DAP includes the debugger skill and uses your configured adapter.

Pi shows the entries newer than your installed version after `pi update`.
