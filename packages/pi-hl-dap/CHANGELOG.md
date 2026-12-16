# Changelog

## 0.1.2

### Patch Changes

- Keep output and child failures with their launch across status checks and invalid profiles. Report failed cleanup before profile errors. Apply stack and variable offsets once within the first 1,000 entries, even when adapters ignore paging. Avoid copying all buffered output on each event.

## 0.1.1

### Patch Changes

- Prepare the standalone npm packages with installation instructions for Pi. LSP includes the changelog alongside the compiled extension; DAP includes the debugger skill and uses your configured adapter.

Pi shows the entries newer than your installed version after `pi update`.
