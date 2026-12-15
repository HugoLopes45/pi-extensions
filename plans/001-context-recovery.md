# 001: Find the original instruction after context compaction

**Commit:** `9926297`  
**Status:** A and B implemented locally. Release pending CI. The commit above identifies the planning baseline, not a released build.

## Why this matters

A user should be able to correct a task once, not repeat the correction each time Pi compacts the conversation. The product goal is to make the exact source easy to retrieve without another model request. This does not guarantee that a model will read or follow it.

## Context

Paths below are relative to `packages/pi-context-kit/` unless marked root. Target the TypeScript Pi extension, not Onlooker. Recheck the source against current `main` before starting. Do not include unrelated branch changes.

| Change                 | Files in scope                                                                            | Existing example                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A. Search ranking      | `src/recall.ts`, `extensions/index.ts`, `test/recall.test.ts`, `test/extension.test.ts`   | `test/recall.test.ts:24-48` uses `Transcript`, real entry IDs and exact page text. |
| B. Recovery references | `extensions/index.ts`, `src/handoff.ts`, `test/handoff.test.ts`, `test/extension.test.ts` | `test/extension.test.ts:835` exercises compaction through Pi with a fake provider. |
| Both                   | Package `README.md` and a root `.changeset/` entry per release                            | Follow root `CONTRIBUTING.md:57,77`.                                               |

Out of scope: changes to Pi, other extensions, storage formats, tool parameters, cross-session history, embeddings, image retrieval, new settings, automatic resets or another model call. Do not change the existing pruning, shaking or native fallback policies.

## Current state

Observed with `searchEntries()` on a synthetic branch: one user message containing `MARKER`, followed by 20 `recall` results quoting it. The default first page contained 20 copies. The user message appeared only at offset 20. This demonstrates displacement, not data loss or its frequency in production.

`src/recall.ts:45-49` walks matching entries in reverse order without considering their source:

```ts
  for (let i = indexed.length - 1; i >= 0; i--) {
    const item = indexed[i];
    const index = indexes[i];
    if (item && index !== undefined && index >= 0)
      hits.push(`${item.entry.id} ${entryLabel(item.entry)}: ${snippet(item.text, index)}`);
```

`extensions/index.ts:257-261` already knows the actual boundary when it assembles a handoff:

```text
    const compaction = (note: Note, firstKeptEntryId: string) => ({
      ...handoffSummary(note.note, branch),
      firstKeptEntryId,
      usage: note.usage,
    });
```

`handoffSummary` also serves the soft summary at `extensions/index.ts:232`. The caller must distinguish the two paths. A background note can retain more entries than a fresh note. Neither a missing instruction in a real summary nor a benefit from adding references has been measured yet.

## Steps

### A. Keep previous recall results available without letting them displace sources

1. Write the displacement regression through Pi's `recall` tool in `test/extension.test.ts` using a synthetic session. Confirm the original is absent from page one before the fix. Add ranking and pagination cases in `test/recall.test.ts` using the existing fixture.
2. In `searchEntries`, partition matched entries before applying `offset` and `limit`. Only `message` entries with role `toolResult` and tool name `recall` belong in the second group. Keep newest first within each group. Preserve all matches, labels, snippets and counts. Do not mutate the branch or alter `readEntry`.
3. Keep assistant text, tool calls, compaction summaries and ordinary tool results in the first group. A prior assistant call can itself contain the search query. This change ranks tool results only, not those calls. Document this limit and the ordering at `extensions/index.ts:664` and in the package README.
4. From the root, run `pnpm --filter pi-context-kit exec vitest run test/recall.test.ts test/extension.test.ts`. Expect AC-1 through AC-3 to pass. Run the release gates below before shipping A.

### B. Include verifiable pointers when a handoff drops user messages

1. First use a fake provider that omits an earlier correction from a note. Verify the resulting handoff lacks a direct pointer. Test the normal and ready-background paths separately. Demonstrate the correction is not already in the retained tail.
2. At handoff assembly, use the actual `firstKeptEntryId` and current branch, not the speculative note's creation time. Select the earliest and latest distinct eligible user entries before that boundary in the window being removed. Use only visible user text with an unambiguous original ID readable by `recall`. Never treat the earliest entry as necessarily the current task. If visibility or provenance cannot be established, omit the reference.
3. Add a single bounded footer to the generated handoff, before accepting it. Use chronological labels, not inferred intent. Example: `Earlier user entries, oldest to newest: abc123, def456. Use recall(entryId) for exact wording. Check later corrections before acting.` Do not copy raw user content or parse IDs from the model's prose. Recompute from the current window rather than accumulating earlier footers.
4. Limit the generated footer to two IDs and 256 characters including separators. Never truncate an ID. Check the full candidate with the existing `fits` calculation. If it fails, retry the same unmodified summary without the footer, not a second model call. If neither fits, preserve existing fallback behavior. Keep the retained boundary, usage and file lists unchanged.
5. From the root, run `pnpm --filter pi-context-kit exec vitest run test/handoff.test.ts test/extension.test.ts`. Expect AC-4 through AC-6 to pass. Run the release gates separately for B.

Proposed call flow. No public signature or persisted schema changes:

```diff
 recall(query) -> searchEntries -> match
+  -> group ordinary matches before recall results
   -> paginate
 handoff -> compaction(note, firstKeptEntryId) -> handoffSummary
+  -> [new] optional current-window references
   -> fits
 soft -> handoffSummary -> fits (unchanged)
```

## Test plan and acceptance checks

Use Pi's public API for integration checks. Fake only the provider. Use synthetic messages, no live journals. Run each new regression before and after the change. The following are targets, not results.

1. **The agent finds the original user entry on page one.**
   - Input: one matching user entry and 20 newer matching `recall` results, default page size.
   - Verify A: the original ranks first; the last copy remains retrievable on page two. Direct reads return the original text.
2. **The agent can page across both groups without losing matches.**
   - Input: interleaved user, ordinary tool and `recall` entries; literal and regex searches; page size two; unchanged branch.
   - Verify A: concatenate pages and compare IDs with the expected order. Each appears once. A query matching only recall results still works.
   - Repeat with actual prior assistant calls containing the query. Record the original's rank separately. Assert only that matching recall results follow it. Offset pagination does not guarantee a stable snapshot when the branch grows.
3. **A user cannot retrieve excluded material through the changed ranking.**
   - Input: abandoned branch, excluded shell output, system entries and a pruned ordinary result.
   - Verify A: excluded material stays absent. The pruned result remains readable. Existing regex cancellation and timeout tests pass.
4. **The agent can recover the exact omitted correction.**
   - Input: two older user instructions with conflicting values, a provider note omitting the correction and a newer retained instruction.
   - Verify B: both discarded IDs resolve to the correct messages through `recall`. The retained entry is not repeated. The footer makes no claim about which instruction is authoritative.
   - Add a third discarded instruction after the correction. Expect only the first and last eligible IDs in the footer. Verify the middle correction remains searchable by its distinctive text. Do not claim every correction gets a pointer.
5. **The extension adds only references from the correct window to its generated footer.**
   - Input: late user message after the background leaf, fork, repeated compaction, empty window, single eligible entry and unavailable boundary.
   - Verify B: compare against the supplied provider note. Inspect only the extension-added suffix, not IDs repeated in provider prose. The suffix contains no sibling, retained, duplicate or unverified IDs. One eligible ID appears once. No eligible source means no footer. A soft summary is unchanged.
6. **A user does not pay for another summary because references did not fit.**
   - Input: a note that fits alone but not with the footer, then a note too large even alone.
   - Verify B: compare provider request counts, retained IDs, file lists and fallback choice against the same fixtures without references. No additional provider request. Observe the 256-character cap.

## Done criteria

For each change, from the repository root:

- [ ] Record the focused test command above, the intended pre-change failure and the passing result. Record existing protections separately.
- [ ] `pnpm --filter pi-context-kit run check` passes (`packages/pi-context-kit/package.json:38`: `tsc --noEmit && vitest --run`).
- [ ] `pnpm run verify` passes (root `CONTRIBUTING.md:20`, `package.json:6-7`). It runs `pnpm check` and `pnpm --recursive --workspace-concurrency=1 run check`. Preserve type-aware lint and complexity limits.
- [ ] Update the README and run `pnpm changeset` for the affected package. Review `git diff --check` and the complete diff, including the new changeset.
- [ ] Before merging, require the repository CI checks, including Node 22/24, supported Pi versions and workflow checks (`CONTRIBUTING.md:26`, `.github/workflows/ci.yml`). An unavailable mandatory check blocks completion.

## Maintenance note

Measure first-page source rank, exact text recovery, added footer length and provider request count on identical fixtures. Do not infer agent compliance, lower cost or production success from these checks. Revisit ranking if Pi changes tool names. Recheck visibility and retained boundaries when upgrading Pi.

## Assumptions and open decisions

A assumes callers accept a documented ordering change, not a new filter. B assumes a usable mapping from visible entries to IDs. Validate that mapping on each supported Pi version before shipping B. No user decision blocks A. Decide whether to expand beyond user references only after observing missed evidence in the replay cases.

## Escape hatches

| Scenario                                      | Detection                                                            | Response                                                                            |
| --------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Ranking changes ordinary ordering             | Existing newest-first test fails                                     | Stop A. Fix the grouping, not the expectation.                                      |
| A projected edit points to different raw text | Direct read differs from visible source                              | Omit that ID. Stop B if ordinary eligible entries cannot be distinguished reliably. |
| An optional reference prevents compaction     | Boundary test requests another summary or changes fallback           | Drop the optional footer. Do not raise a threshold.                                 |
| A second compaction appends old pointers      | The extension-added suffix includes an ID outside the current window | Stop B. Resolve provenance without guessing from model prose.                       |
| A required check is unavailable               | Nonzero exit or missing CI result                                    | Report the blocker. Do not waive it or install new dependencies to bypass it.       |
