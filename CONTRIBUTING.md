# Contributing

Small, focused contributions are welcome. Discuss a large behavior change in an issue before you implement it.

## Setup

Use Node.js 26 LTS, the only version that CI tests. Install `fd` and `rg` (ripgrep) for Onlooker tests. CI sets `PI_OFFLINE=1` to prevent Pi from downloading missing tools. Node.js 26 does not include Corepack, which installs the pnpm version of `package.json`. The `fetch-vscode-js-debug.mjs` script downloads the pinned vscode-js-debug release that the pi-hl-dap tests use, and checks its hash.

```bash
npm install --global corepack@0.37.0
corepack enable pnpm
pnpm install
node packages/pi-hl-dap/scripts/fetch-vscode-js-debug.mjs
pnpm run verify
```

To try a package in Pi, run `pi -e ./packages/<package>` from the repository root. Do not load another copy of the same extension in that session.

## Checks

`pnpm run verify` runs `pnpm check` (oxfmt in check mode, then oxlint with type-aware rules through `oxlint-tsgolint`), then each package's `check` script (TypeScript with the shared root `tsconfig.json`, then Vitest offline tests). The tests use fake providers and never call a real model.

Lint rules apply to source and tests alike, including the `typescript/no-unsafe-*` rules. In `packages/*/test/**`, only `no-console`, `no-base-to-string` and `promise/no-callback-in-promise` are off. In `packages/*/scripts/**`, `no-console` is off. One root `.oxlintrc.json` lints every package. Cyclomatic complexity is limited to 10 in every package. Split a function that is too complex. Inline `oxlint-disable` and `eslint-disable` comments are rejected.

Each package must declare `"type": "module"` in its `package.json`; otherwise, TypeScript `NodeNext` treats its `.ts` files as CommonJS and rejects `import` and `export`.

`.github/workflows/ci.yml` runs `pnpm run verify` on Node 26 LTS, checks that every package targets exactly Pi 1.12.0, and audits the workflows with zizmor. It runs on pull requests and on pushes to `main`.

## Rules

- Write a failing test first. A bug fix comes with a regression test that fails before the fix. Test through Pi's public API; fake only the model provider.
- Do not weaken tests or input validation to pass checks.
- Use Pi's native features and small changes before new dependencies or abstractions. Host-provided peer dependencies stay `"*"`.
- Keep each extension independent of personal paths, prompts and other extensions. Preserve unrelated user instructions and session content.
- Never put credentials, account data or private conversation content in commits, screenshots or logs. Do not commit environment files, session journals or local agent settings.
- pi-claude-pro: offline tests cannot prove that Anthropic accepts subscription requests. `pnpm --filter pi-claude-pro run check:live` sends a real request with your Pi login and consumes account usage; run it only with the account owner's permission. State whether a change was tested offline, live, or both.
- pi-onlooker: the Onlooker stays read-only. Keep a rule in code, not in the Onlooker Prompt, when code can enforce it.

## Documentation

Each package has the same documentation files: `README.md`, `CHANGELOG.md` and `LICENSE`. Contribution and security rules exist only at the repository root. Do not commit internal documents such as plans or design notes: the code, the tests and the git history are the reference. Documentation is in English only.

A package README has these sections, in this order. Leave out a section only when the package has nothing for it.

1. `# <package>: <what it does for the user>`, the badges, a bold one-sentence pitch, the install command and one line about what to do next.
2. `## Why <package>`: the benefits, as a bullet list. Sections that show the package at work, such as an example, come right after it.
3. `## Quick start`: the requirements in one sentence, then numbered steps.
4. `## Footer`: a table of what the footer shows.
5. `## Commands`: the slash commands.
6. `## How it works`. Sections that explain the behavior further come right after it.
7. `## Settings`.
8. `## Limits`: risks, costs, privacy and what the package cannot do.
9. `## Troubleshooting`: a message or symptom in bold, then the fix.
10. `## FAQ`.
11. `## Update, try or remove`.
12. `## Contributing`, `## Author` and `## License`, with the same text in each package.

Write one paragraph per line. Use `bash` for shell code blocks. Link to files outside the package with absolute GitHub URLs, because npm shows the README without the repository. When behavior changes, update the README and add a changeset in the same pull request (see [Releases](#releases)).

## Add an extension

1. Create `packages/<extension>/` with the same layout as the other packages: `extensions/index.ts` as the entry, modules in `src/`, tests in `test/`, and `README.md`, `CHANGELOG.md` and `LICENSE`.
2. Copy `package.json` from another package, then change `name`, `description`, `keywords`, `homepage` and `repository.directory`. Keep `"version": "0.1.0"`, `"type": "module"`, the `check` and `prepublishOnly` scripts, `files`, the `pi` manifest and the Pi peer dependencies at `"*"`. Set `engines.pi` and all Pi development dependencies to `1.12.0`.
3. Add `tsconfig.json` with `{"extends": "../../tsconfig.json", "include": ["extensions", "src", "test"]}`, and adjust `include` to the folders of the package.
4. In the root `README.md`, add one row to the Extensions table, with `pi install npm:<extension>` in the Install column. Include the same command on its own line in the package README. CI checks both locations.
5. Run `pnpm install` and `pnpm run verify`.

The first npm version of a new package is published by hand, because the trusted publisher is configured in the package settings on npmjs.com, which exist only after a first publication. After it, configure the trusted publisher as described in [Releases](#releases); later versions are published by CI. CI also creates the missing tag and GitHub release of the version published by hand.

## Pull requests

Open a branch or fork, then submit a pull request against `main`. Explain the problem, the minimal fix and the checks you ran. Keep unrelated changes in separate pull requests. Give the pull request a title that describes the change.

## Releases

Versions and changelogs are managed with [Changesets](https://github.com/changesets/changesets). Each package is released on its own.

1. In each pull request that changes what users get, run `pnpm changeset`. Select the packages, the bump (`patch` for a fix, `minor` for a new feature, `major` for a breaking change) and write one sentence a user understands. Commit the file it creates in `.changeset/`. Pi shows this sentence to users after `pi update`.
2. After the merge, CI on `main` opens or updates the `Version Packages` pull request. It bumps each `package.json` version and writes the `CHANGELOG.md` entries from the changesets.
3. Merge the `Version Packages` pull request when you want to release.
4. Approve the `npm` environment deployment in the CI run on `main`.

After the checks pass on `main`, the `Plan releases` job of `.github/workflows/ci.yml` lists each package whose `package.json` version is not on npm or has no tag. A package with `"private": true`, such as shared code bundled into the extensions, is never released. For each one, the `Release` job publishes it with trusted publishing if npm does not have it yet, then creates the tag `<package>@vX.Y.Z` and a GitHub release with its changelog entry. Do not edit versions or `CHANGELOG.md` entries by hand.

Configure each package's npm trusted publisher with this repository, `ci.yml` and the `npm` environment. That environment allows the `main` branch and requires the owner's approval. A published version cannot be replaced: fix a bad release with a new version.

To release one package, run `CI` manually on `main` and enter its exact public npm name. Check the planned package before approving the `npm` environment. A blank manual input runs checks only. Pushes to `main` still plan all pending releases.

### Recover a failed release

Check the failing step before retrying. A registry lookup returning 404 means the version was not found. A 404 on `PUT` during `npm publish` means publication failed, not that retrying is safe.

1. Check the exact release with `npm view <package>@<version> dist.integrity`. Compare it with the approved archive before creating a tag.
2. If the version is absent, confirm package ownership and run `npm trust list <package> --json` as a maintainer.
3. Verify `HugoLopes45/pi-extensions`, workflow `ci.yml`, environment `npm` and the publish permission (`createPackage` in npm CLI JSON).
4. Check the publisher's validation status on npmjs.com. A matching configuration alone does not prove that it is active.

A [new trusted publisher](https://docs.npmjs.com/trusted-publishers/) must publish successfully within two days. An expired configuration requires replacement by the package owner. Do not retry an unchanged authorization failure.

After fixing the cause, retry only the affected jobs. If npm already has the verified version, CI skips publication and creates the missing GitHub release and tag. Stop if the published archive differs.

## Provenance

Imported packages are snapshots of tracked files at a source commit, without lockfiles, nested workspace files or `.github/`, then formatted with oxfmt. Their earlier history stays in the source repositories, which are frozen after the import.

| Package          | Source                       | Commit                                     | License |
| ---------------- | ---------------------------- | ------------------------------------------ | ------- |
| `pi-context-kit` | `HugoLopes45/pi-context-kit` | `3b8199ae051a346f23935002ec594bbe356b0c0e` | MIT     |
| `pi-onlooker`    | `HugoLopes45/pi-onlooker`    | `eb626e20579cce9f65f8a725bdd7c5449eebe0dc` | MIT     |
| `pi-claude-pro`  | `HugoLopes45/pi-claude-pro`  | `0d68b46ccff704477421a24ff9a8db2340ba80e6` | MIT     |

`pi-context-kit` commit `6d7330ff09b61ae801c90735a920beb26e506aa4` is ported afterward by cherry-pick.
