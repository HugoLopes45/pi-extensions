# Context Kit improvement plan

Baseline: `9926297`. Goal: recover exact instructions after compaction without asking the user to repeat them. Keep progressive context reduction. Treat the current session branch as the source of truth.

| Order | Work                                                                | Evidence and release decision                                           | Status      |
| ----- | ------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------- |
| 1     | [001 A: rank recall results last](001-context-recovery.md#steps)    | Literal and regex tests cover ordering, pagination and direct reads.    | Implemented |
| 2     | [001 B: link discarded instructions](001-context-recovery.md#steps) | Tests cover draft edits, retained messages, branches and tight budgets. | Implemented |

Both changes are implemented locally. Release is pending CI on the isolated change. The references use direct lookup and do not depend on search ranking.

## Later decisions, not implementation commitments

| Opportunity             | Evidence required before planning                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Recovery without an LLM | Reproduce an interrupted task where the existing fallback loses a necessary result. Compare a bounded record with the existing fallback. |
| Explicit task notes     | Show a decision that cannot be recovered reliably from the branch and references. Define who updates and invalidates a note.             |
| Voluntary reset         | Demonstrate a supported Pi boundary that preserves the journal and leaves the context unchanged on failure.                              |

## Considered and dismissed

- Do not remove all recall results. A search may match only a prior result.
- Keep existing summaries. Measure recovery on Context Kit sessions before changing the compaction strategy.
- Do not add shared memory, an external index or a vector database. The reproduced issue occurs within one branch and needs no new storage.
- Do not treat an old user message as a current instruction. Later corrections may supersede it.
