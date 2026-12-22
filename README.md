# Pi Extensions

Personal extensions for the [Pi](https://pi.dev) coding agent, built and maintained by Hugo Lopes for his own work. Each extension installs on its own and targets Pi 1.10.0 only.

> **Security:** Pi extensions run with your full system permissions and can execute any code. Install only extensions you trust, and read their source if you can.

## Extensions

The commands below install the latest npm releases, not necessarily the code on `main`. For LSP and DAP, [check version availability](#lsp-and-dap) first.

| Extension                                            | What it does                                                       | Install                               |
| ---------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------- |
| [pi-context-kit](packages/pi-context-kit#readme)     | Keeps long sessions clear by putting old, unneeded context aside.  | `pi install npm:pi-context-kit`       |
| [pi-claude-pro](packages/pi-claude-pro#readme)       | Lets Pi use a Claude Pro, Max or Ultra plan instead of an API key. | `pi install npm:pi-claude-pro`        |
| [pi-onlooker](packages/pi-onlooker#readme)           | A second model checks the agent's work while it runs.              | `pi install npm:pi-onlooker`          |
| [pi-hl-lsp](packages/pi-hl-lsp#readme)               | Navigate code and apply edits from configured language servers.    | `pi install npm:pi-hl-lsp`            |
| [pi-hl-dap](packages/pi-hl-dap#readme)               | Configured Debug Adapter Protocol sessions for Pi.                 | `pi install npm:pi-hl-dap`            |
| [pi-hl-background](packages/pi-hl-background#readme) | Runs long Bash commands in the background and reports completion.  | `pi install npm:pi-hl-background`     |
| [pi-hl-fallback](packages/pi-hl-fallback#readme)     | Continues the task on your next model when one is unavailable.     | `pi install npm:pi-hl-fallback`       |
| [@hugolopes45/pi-todo](packages/pi-todo#readme)      | Tracks unfinished work on the current session branch.              | `pi install npm:@hugolopes45/pi-todo` |
| [@hugolopes45/pi-goal](packages/pi-goal#readme)      | Keeps Pi working until each deliverable has reported evidence.     | `pi install npm:@hugolopes45/pi-goal` |

### LSP and DAP

The Pi 1.10.0 releases start at `pi-hl-lsp` 2.0.0 and `pi-hl-dap` 1.0.0. Check the version you need before installing:

```bash
npm view pi-hl-lsp@2.0.0 version
npm view pi-hl-dap@1.0.0 version
```

If npm cannot find the requested version, check the [releases](https://github.com/HugoLopes45/pi-extensions/releases) before proceeding. The older 0.x packages do not contain the code documented here. Read the package README for server or adapter setup.

## Get started

These extensions require Pi **1.10.0** and Node.js **22.19.0 or later**. Check your versions in a terminal:

```bash
node --version
pi --version
```

If Pi is missing, install the supported version with npm:

```bash
npm install --global @earendil-works/pi-coding-agent@1.10.0
```

If you already use another Pi version, avoid replacing it until you have checked your other extensions.

## Install an extension

1. Quit Pi if it is open: press <kbd>Ctrl</kbd> + <kbd>C</kbd> two times.
2. Copy the install line of the extension from the [Extensions](#extensions) table, paste it into the terminal, then press <kbd>Enter</kbd>.
3. Run `pi list` to confirm the package is configured, then start `pi` and check for loading errors.
4. On first use, run `/login` in Pi to connect your model provider.

## Manage your extensions

Quit Pi first. Then type one of these lines and press <kbd>Enter</kbd>. Replace `<extension>` with the name from the table, for example `pi-context-kit`.

```bash
pi list                         # show the installed extensions
pi update npm:<extension>       # get the newest version
pi remove npm:<extension>       # remove the extension
```

Start Pi again to use the change. Use `pi update --extensions` to update packages without upgrading Pi itself.

## Get help

If something does not work, [open an issue](https://github.com/HugoLopes45/pi-extensions/issues). Tell us which extension you use, what you did and what you saw, and add your Pi version: type `pi --version` to find it. Do not include passwords, API keys or private conversations.

To report a security problem, read [SECURITY.md](SECURITY.md).

## Contributing

Each extension lives in `packages/<extension>/` with its own README, changelog, license, source and tests. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build, test and release an extension.

## Author

Built by [Hugo Lopes](https://github.com/HugoLopes45), a senior frontend developer based in Paris, passionate about AI and agent harnesses.
