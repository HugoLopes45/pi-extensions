# pi-hl-lsp: navigate and edit code with language servers in Pi

[![CI](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HugoLopes45/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-hl-lsp)](https://www.npmjs.com/package/pi-hl-lsp)
[![Pi package](https://img.shields.io/badge/pi.dev-package-blue)](https://pi.dev/packages/pi-hl-lsp)
[![Node.js](https://img.shields.io/node/v/pi-hl-lsp)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/pi-hl-lsp)](LICENSE)

**Ask Pi to find definitions, inspect diagnostics, and apply edits from your project's language server.**

```bash
pi install npm:pi-hl-lsp
```

## Why pi-hl-lsp

- Follow a symbol across files instead of searching for matching text.
- See which diagnostics the server reported and which files it checked.
- Preview code actions before asking Pi to apply one. A failed multi-file edit may need manual recovery.

## Quick start

1. Install the package with Pi 1.12.0 and Node.js 22.19 or later.
2. Open a trusted project, run `/hl-lsp-setup`, and select a language server you trust.
3. Open `/hl-lsp` to review settings. Enable LSP and allow project execution only if you trust the server and project.
4. Ask Pi for the definition of a symbol in a source file. Use `hl_lsp_status` to inspect the server.

## How it works

The extension provides 16 tools. Ten tools read: `hl_lsp_hover`, `hl_lsp_definition`, `hl_lsp_type_definition`, `hl_lsp_implementation`, `hl_lsp_references`, `hl_lsp_incoming_calls`, `hl_lsp_outgoing_calls`, `hl_lsp_symbols`, `hl_lsp_workspace_symbols`, and `hl_lsp_diagnostics`. `hl_lsp_code_actions` lists the code actions at a position. Three tools edit files on disk: `hl_lsp_rename`, `hl_lsp_rename_file`, and `hl_lsp_apply_code_action`. `hl_lsp_status` and `hl_lsp_reload` manage servers. Navigation tools take a 1-based line and either a symbol name on that line or a 1-based column. Call tools use the first item that the server prepares for the position, and name it when the server prepares several. `hl_lsp_workspace_symbols` takes a query and finds matching symbols across the project of any file you pass. `hl_lsp_diagnostics` takes one file, or up to 20 paths checked one after another.

Each tool carries MCP-style annotations. The ten reading tools, `hl_lsp_code_actions` and `hl_lsp_status` are read-only. `hl_lsp_reload` is neither read-only nor destructive. The three editing tools are destructive. Permission extensions can use these hints, and pi-onlooker groups successful read-only turns into its next review.

Read-only means that the tool edits nothing itself. Except for `hl_lsp_status`, a read-only tool may start an approved server, and that server can run project code or write files. Your consent for this comes from `allowProjectExecution`. A permission extension that relies on the read-only hint will no longer ask before these calls.

The edit tools validate the whole edit before writing. Pi holds the file mutation queues for every target and both move paths. Pi temporarily opens additional files with fresh versions and requests the edit again. The server must return the same edits. A conflicting version stops the operation. File moves and code actions require matching versions for additional files.

For a symbol rename without versions on additional files, Pi repeats the request with blank lines added to those files in memory. Every edit must shift by exactly that amount in those files and stay unchanged in the initiating file. Pi writes only the original edits. This check detects a repeated stale response, not every possible server error. A server that cannot follow the temporary changes may refuse the rename. If this happens, use `hl_lsp_references` to locate the uses, review each change and check the edited files with `hl_lsp_diagnostics`.

Writes require hard links. Pi moves the original to a journaled backup, checks its bytes and links the replacement into place without overwriting a competing save. The path can briefly be absent. File permissions are preserved. Cancelling a queued edit prevents it from writing. After the first project change, Pi finishes the batch or reports a partial edit.

### Recover an editor save

An editor with an open file handle can still write to the displaced original. Pi retains originals even after successful text edits in numbered directories under `~/.pi/agent/hl-lsp/recovery/` (or `$PI_CODING_AGENT_DIR/hl-lsp/recovery/`). This private storage must be outside the project on the same filesystem as the edited files. Pi accepts at most 4 MiB of originals per edit and 256 batches. Later saves can increase their size. Pi never purges batches automatically.

Close editors and stop Pi sessions before clearing a batch. Read its `paths.json` to match each backup to its project file. Compare both copies and preserve any newer saves. Remove only batches you have reviewed. When storage is full, Pi refuses further text edits.

A failure can leave a multi-file edit or move incomplete. Before writing, Pi records the paths, original text, proposed text and any move in a journal under `~/.pi/agent/hl-lsp/journal/`. Success removes the journal. After a failure or interrupted session, Pi reports the journal without rewriting or moving project files. Compare the named files and any remaining `.hl-lsp-*.bak` backups with the journal. Keep newer saves. If the original path is missing, recover the backup before removing the journal. `hl_lsp_rename_file` moves the file with a hard link and an unlink, so it never replaces an existing file; a file system that refuses the link fails with `The file system refuses the hard link that moving the file needs (<code>)`. `hl_lsp_apply_code_action` takes the index and title from a fresh `hl_lsp_code_actions` list; it never runs a server command. If the files changed but the server could not be told, the result ends with `the server was not updated: <reason>`.

`hl_lsp_status` lists each configured server key with its state, root, open document count and supported tools. It starts no server. `hl_lsp_reload` takes one configured server key and stops its running instances; the next request starts a fresh one. Both tools obey the same enablement, trust and consent gate as the others.

Each session owns its server processes. Servers start only when a tool needs them. Pi runs the tools sequentially through its native execution mechanism.

Diagnostics use push publications, and pull requests when the server offers them. A pull answer is provisional: for one quiet window of 1 second, a publication joins it, and a refresh request makes the extension pull again. The answer joins the pull result with the publications settled for the same document version, errors first. A publication for a file that is not open is kept with the file's text on disk, and joins the answer when the file opens with the same text. Results carry one of four `evidence` values. Matching versions never certify the whole project.

| `evidence`            | Meaning                                                                   | `outcome`   |
| --------------------- | ------------------------------------------------------------------------- | ----------- |
| `revision_correlated` | The publication carries the document version.                             | `completed` |
| `settled_unversioned` | An unversioned publication, with no newer one for 500 ms.                 | `partial`   |
| `unchanged_empty`     | After an edit, no publication for 1 s, and the previous result was empty. | `partial`   |
| `server_busy`         | A progress token is still open at the end of the wait; nothing settled.   | `partial`   |

If no result settles before the request deadline, the tool fails with `No settled diagnostics before the timeout`. An empty `partial` result is never counted as clean: a server without versions can send errors after an empty list.

Natural model requests can receive one transient summary of the latest settled observation. The summary includes its `evidence`. The extension rereads the file first. Automatic summaries exclude diagnostic prose.

Before Pi runs `edit` or `write`, the extension checks the existing file. After success, it checks the saved text after any formatting. Each phase has one 3-second diagnostic budget. Pi pairs observations by tool call ID and discards them when the call ends. Overlapping calls and unversioned results cannot establish which edit introduced an error. Without a reliable comparison, findings are not labeled new. Overlapping edits share pending push diagnostics, but each reader can cancel independently. Pi suppresses identical error lists for the same file only while calls overlap.

When the server supports document symbols and references, Pi also checks direct references to touched declarations. The outline displays up to 200 symbols. Caller checks inspect up to 2,000 symbols and prioritize edited lines over unchanged context. Touched functions, methods, constants and variables precede their children unless they contain direct properties, methods or fields. Other containers follow their children. Pi requests references for up to 10 declarations and checks at most 9 other files in the same project and server. If traversal stops at the size or depth limit, Pi warns that caller checks are incomplete. A declaration beyond the limit can be missed. The edited file takes priority. Missing capabilities, timeouts and omitted callers can leave coverage incomplete. These checks do not certify the workspace. Files changed through `bash` are not checked.

After an edit tool of this extension, each changed file is checked in turn, at most 10 files; a note counts the others. Those checks use the last settled observation of the same file. Matching uses the code, message, diagnostic span and position. An unchanged span can shift when lines are inserted or removed above it. Identical spans and simultaneous edits above and below an error can make the comparison ambiguous. A check that does not finish says `<file> was not checked for errors: <reason>`, for example `the server reported more errors than are compared` or `the server is still busy`. A server that sends nothing when its diagnostics stay the same and offers no pull gives `the server reported nothing after the edit` for each clean edit of a clean file: in local runs, typescript-language-server did this for each such edit (10 of 10 through the edit tool). An empty list without a version is not evidence either, because such a server can send the type errors later (up to 1410 ms later in a loaded local run), so it gives `the server gave no version, so its errors may still arrive`. The extension never executes server-requested commands.

## Output

Each result starts with a header: `hl-lsp <operation> <file>: <outcome>`. The file is relative to the session cwd when it is inside that directory, otherwise absolute.

Locations print as `path:line:col`, 1-based, followed by two spaces and the trimmed source line. Source lines appear only for readable files inside the session cwd.

`hl_lsp_status` prints one line per configured server key, for example `typescript: running root=/project open=1 tools=hover definition diagnostics`. A key without a running instance reads `not started`. A failed instance shows its reason. Tools read `unknown` until the server initializes.

Outcomes other than `completed` and `partial` set `isError: true`.

Output is capped. Hover is limited to 8 KiB and 100 lines. Other bodies are limited to 16 KiB and 250 lines. If a location falls outside the current text of a readable project file, the result warns that the index may be stale. Output lists at most 50 locations after de-duplication, 200 symbol lines and 20 diagnostics. Omitted items end with `... N more`.

## Configuration

The `hl-lsp` namespace uses shared layered settings backed by Pi. `servers`, `allowProjectExecution`, `timeoutMs`, `formatOnWrite`, and `ignoredLanguages` are global-only. Trusted project settings and session overrides may change `enabled` and `name`. Untrusted project settings are ignored.

LSP runs only when all three conditions hold. A refusal names each failed condition and its fix.

- LSP is on: run `/hl-lsp on`.
- The project is trusted: run `/trust`, then restart Pi.
- Project execution is allowed: run `/hl-lsp set allowProjectExecution true --global`.

Example global settings fragment:

```json
{
  "hl-lsp": {
    "enabled": true,
    "name": "HL LSP",
    "allowProjectExecution": true,
    "timeoutMs": 5000,
    "servers": {
      "typescript": {
        "command": "/absolute/path/to/typescript-language-server",
        "args": ["--stdio"]
      }
    }
  }
}
```

Commands must be absolute paths. Built-in keys are `typescript`, `python`, `rust`, and `swift`. Other keys configure custom servers; see Servers. No server is downloaded.

`/hl-lsp-setup` detects the project's languages that have no server, and offers the server found in the project or on `PATH`, with an install hint when none is found. It needs a trusted project and the interactive terminal. A chosen server is started once as a check; a server that starts is saved to the global `servers`, and a failed one stays offered. In a trusted project and the interactive terminal, the same dialog opens at startup. The languages dismissed there are saved to `ignoredLanguages` and not offered again at startup; `/hl-lsp-setup` still offers them. Control characters in the dialog's paths and errors are shown escaped.

`set servers` replaces the whole `servers` map, so include every server in the same JSON value.

Servers receive only `HOME` and `PATH` from the environment.

`allowProjectExecution` acknowledges that an approved server may execute project-controlled code. Project trust is also required. This is not a sandbox.

`formatOnWrite` (default `false`) formats the file after a successful edit or write, when its server offers formatting. The server's edits use the same validation as rename. The tool result names the formatted file. Only the file that Pi changed is formatted: `write` uses the path as written, and `edit` may find another spelling of it, such as a macOS screenshot name. Indentation is two spaces, or tabs when the file's first indented line starts with a tab. Formatting can rewrite lines that the model did not change.

`/hl-lsp` opens the shared settings menu. It shows `enabled` and `name`, plus `timeoutMs`, `allowProjectExecution`, and `formatOnWrite` in global scope. Configure servers through `/hl-lsp-setup` or JSON commands, not the menu.

```text
/hl-lsp status
/hl-lsp on
/hl-lsp off --project
/hl-lsp set name "HL LSP"
/hl-lsp set servers {"typescript":{"command":"/absolute/path/to/typescript-language-server","args":["--stdio"]}} --global
/hl-lsp inherit enabled --global
/reload
```

Commands default to session scope; `--global` and `--project` select persistent settings. `inherit` removes the selected key without changing other fields. `status` uses Pi notifications without adding model or session context. Native Pi `/reload` stops the previous servers and reloads external settings changes.

Session overrides use versioned entries in native Pi history. Development `hlLsp` settings and unversioned history entries are not migrated. Start a new session for older development history.

Session overrides cannot approve executables or bypass project trust. All writes are validated before persistence. Invalid settings disable LSP without interrupting Pi or other extensions.

## Servers

A server key must match `^[a-z][a-z0-9-]{0,39}$`. Up to 32 servers can be configured.

A built-in key needs only `command` and `args`. A custom key also needs `fileTypes` and `rootMarkers`, because it has no built-in routing.

Two servers that claim one file type are refused. The error names both servers and the file type.

| Field                   | Required    | Meaning                                                                                                                  |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| `command`               | yes         | Absolute path to the server executable. Wrappers use `args`, for example `/usr/bin/xcrun` with `sourcekit-lsp`.          |
| `args`                  | yes         | Command-line arguments, at most 32.                                                                                      |
| `fileTypes`             | custom only | Extensions with a leading dot, 1 to 32. Replaces the built-in list.                                                      |
| `rootMarkers`           | custom only | File or directory names, 1 to 32. A leading `*` matches a suffix, for example `*.xcodeproj`. Replaces the built-in list. |
| `dependencyDirs`        | no          | Directory names of installed dependencies, 1 to 32. A root marker inside one is passed over. Replaces the built-in list. |
| `languageId`            | no          | Map from extension to LSP language id. Default: the built-in table, else the server key.                                 |
| `initializationOptions` | no          | JSON object sent in `initialize`.                                                                                        |
| `settings`              | no          | JSON object answered to `workspace/configuration` by section, and sent in `workspace/didChangeConfiguration`.            |

TypeScript, built-in:

```json
"typescript": { "command": "/absolute/path/to/typescript-language-server", "args": ["--stdio"] }
```

Python with basedpyright, built-in:

```json
"python": { "command": "/absolute/path/to/basedpyright-langserver", "args": ["--stdio"] }
```

Rust with rust-analyzer, built-in:

```json
"rust": { "command": "/absolute/path/to/rust-analyzer", "args": [] }
```

Swift with sourcekit-lsp through SwiftPM, built-in:

```json
"swift": { "command": "/usr/bin/xcrun", "args": ["sourcekit-lsp"] }
```

Swift with an iOS app project is not yet proven. The planned path is to generate `buildServer.json` with xcode-build-server, then use the Swift entry above. This path has not been run.

clangd, custom:

```json
"clangd": { "command": "/usr/bin/clangd", "args": [], "fileTypes": [".c"], "rootMarkers": ["compile_commands.json"] }
```

The matrix lists the probes that ran. Each probe ran the built `dist` on the local machine, not the packed artifact.

| Key          | Server and version                                   | Probe                 | Result                                                                                                                               |
| ------------ | ---------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `typescript` | typescript-language-server 6.0.3                     | ts-smoke, 3 runs      | Hover, definition and diagnostics pass.                                                                                              |
| `python`     | basedpyright 1.39.9                                  | py-pull, 3 runs       | Diagnostics pass. Two environments are refused, 3 runs.                                                                              |
| `rust`       | rust-analyzer 1.99.1                                 | rust-pull, 3 runs     | Errors arrive after a delay. The first pull can return `no result`, an open issue.                                                   |
| `swift`      | sourcekit-lsp, Swift 6.4.2, through `/usr/bin/xcrun` | swift-spm, 3 runs     | Diagnostics, definition, references, workspace symbols, call hierarchy and rename complete without error. The probe expects no text. |
| clangd       | clangd 21.0.0 (custom)                               | clangd-custom, 3 runs | Diagnostics and definition pass.                                                                                                     |
| iOS app      | sourcekit-lsp with xcode-build-server                | none                  | Not yet proven.                                                                                                                      |

## Limits

- Routing recognizes local project markers and exposes `local-marker` coverage.
- Escaped file symlinks are rejected during routing. This does not provide atomic protection against concurrent filesystem changes.
- One in-boundary `.venv` or `venv` routes; the server picks its interpreter. Two environments are ambiguous. An environment outside the boundary is blocked.
- Python projects are marked by `pyproject.toml`, `pyrightconfig.json`, `setup.py`, or `setup.cfg`. `requirements.txt` marks a project only when none of these is found up to the boundary.
- A Cargo crate routes to the nearest in-boundary `[workspace]` manifest at or above it, passing over package manifests. Manifests over 64 KiB, symlinks and directories are not read.
- If no readable workspace manifest is found, the crate routes to itself when no parent `Cargo.toml` exists. A parent `Cargo.toml` makes the file `ambiguous`, including a symlink or one over 64 KiB.
- Files under `node_modules` route to the project that contains `node_modules`.
- Virtual documents and unmarked files are unsupported.
- Each file snapshot is limited to 1 MiB. Each session keeps at most eight server/root pairs running. A ninth pair stops the least recently used one first; a request still running on the stopped server fails with "LSP instance is closed".
- Incoming server data that is not yet handled is limited to 8 MiB per instance. Bytes are released when the connection takes their message off its queue. Total traffic over a session is not limited.
- Explicit output includes at most 20 diagnostics, errors first, with bounded messages and omission counts. Diagnostic codes are kept as strings or safe integers.
- A publication for a file that is not open is kept only for a regular file inside the server root. At most 128 such files are read at once, and at most 128 publications are kept per instance.
- Each server instance gets its root as its only workspace folder.
- Output is bounded as described under Output. It remains untrusted server data.
- Transport requests and notification writes have cancellation deadlines. A request timeout, a cancel or an LSP error response leaves the server running. Server start has its own 60-second budget; a request that arrives while the server is still starting fails with "LSP server is still starting; retry the request", and the start continues.
- On POSIX, each server runs in its own process group. Disposal first sends `shutdown` and then `exit` to a healthy initialized server. It then sends SIGTERM to the group, and SIGKILL if a member remains two seconds after disposal started. If SIGKILL is refused, disposal fails with "LSP process group did not stop". A descendant that leaves the group, for example by starting a new session, is not stopped. On Windows, only the server process is stopped, and process cleanup is not certified.
- Executable identity binding, CPU limits, and resident-memory limits are not certified.

## Verification

From the workspace root:

```sh
pnpm --filter pi-hl-lsp run check
pnpm check
```

The package check builds `dist`, runs strict type checks, and then runs tests. The root check runs formatting and lint. Cyclomatic complexity is limited to 10.

Tests use temporary homes, controlled stdio servers, public Pi SDK lifecycle APIs, in-memory model services, and a faux provider. They make no external model calls.

Real-server checks must run against the packed artifact. Spike results are not acceptance evidence for this runtime.

## Unsupported features

Full TypeScript project-reference routing, Python interpreter binding, and virtual documents remain unimplemented.

Post-edit background analysis, configuration migration, and whole-project diagnostic coverage remain unimplemented.

Global resource bounds and real-agent effectiveness remain unverified.

## Conventions

The package reuses public Pi APIs and `vscode-jsonrpc` framing. Settings writes are the exception: they go through Pi's private settings storage via `pi-hl-utils`. It has no separate extension host, watcher, scheduler, or mutation engine.

## Update, try or remove

```bash
pi update --extensions
pi -e npm:pi-hl-lsp
pi remove npm:pi-hl-lsp
```

## Contributing

See [CONTRIBUTING.md](https://github.com/HugoLopes45/pi-extensions/blob/main/CONTRIBUTING.md) for setup, checks and releases. Report bugs on [GitHub Issues](https://github.com/HugoLopes45/pi-extensions/issues), and vulnerabilities through [SECURITY.md](https://github.com/HugoLopes45/pi-extensions/blob/main/SECURITY.md).

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.

## License

[MIT](LICENSE)
