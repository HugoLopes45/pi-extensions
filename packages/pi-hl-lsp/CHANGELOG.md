# pi-hl-lsp

## 3.0.0

### Major Changes

- Use Pi 1.12.0. Other Pi releases are no longer supported.

### Patch Changes

- Every tool now says whether it reads, stops a server or edits files. The Onlooker no longer starts a separate review for a successful turn that only consulted language servers; an error still starts one.

  The reading tools edit nothing themselves, but they can start an approved server, which can run project code or write files. Your consent for this comes from `allowProjectExecution`. A permission extension that relies on the read-only hint will no longer ask before these calls.

- Follow Pi 1.12.0's file paths. A leading `@` and Unicode spaces are part of the name, so the LSP extension formats and checks only the file that Pi changed, and the Onlooker opens the file it was asked for.

## 2.0.1

### Patch Changes

- Check callers of edited declarations in larger files, flag incomplete checks, and distinguish Unicode identifiers and errors with matching message prefixes.

## 2.0.0

### Major Changes

- Use Pi 1.10.0. Other Pi releases are no longer supported.

### Patch Changes

- Drop diagnostics withdrawn by a replacement publication while waiting for a pull result to settle. Keep findings from the pull itself.

## 1.0.0

### Major Changes

- Protect concurrent saves, identify recoverable backups after interruptions and improve error comparisons. Edits now require hard links. Cross-file symbol renames check unversioned edits in temporary buffers. File moves and code actions require versions for additional files.

### Minor Changes

- Require Pi 1.9.0 or later. Check the edited file and direct callers before and after Pi edits and writes. Run bounded caller checks concurrently and report incomplete or uncertain comparisons without attributing them to the edit.

### Patch Changes

- Continue checking interrupted edits when another Pi session finishes an edit during startup.
- Format and check the file Pi actually edits or writes, not a similarly named file with a literal `@` prefix or Unicode space.
- Reuse the diagnostic quiet timer during bursts of server activity and release it when the wait ends.
- Prioritize edited declarations when checking direct callers. Skip reference lookups for plain header comments on otherwise unchanged JavaScript, TypeScript and Python files.
- Cancel queued edits before they write and retain original files for late editor saves. Review the recovery directory before clearing any of its 256 batches.

## 0.1.2

### Patch Changes

- Rename and file move operations check for read-only files before writing. A journal records the planned edits and any move before the first write.
- Apply separate insertions at the same position in server order.
- Preserve editor saves after failed or interrupted edits. Pi reports the files and keeps the journal for manual recovery instead of rewriting the workspace.
- Prepare the standalone npm packages with installation instructions for Pi. LSP includes the changelog alongside the compiled extension; DAP includes the debugger skill and uses your configured adapter.

## 0.1.1

### Patch Changes

- Send no diagnostic summary to the model while the open file has no diagnostics, and drop internal bookkeeping fields from the summary, to save tokens on every request.
  The LSP state no longer appears in the footer; `hl_lsp_status` reports it.
  A language server frame header longer than 4 KiB is rejected.
