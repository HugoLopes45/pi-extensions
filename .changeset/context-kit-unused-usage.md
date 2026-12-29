---
"pi-context-kit": minor
---

Count the handoff notes and summaries that pi-context-kit requests but does not use in Pi's token and cost totals, when the provider reports their usage. A request that failed, was stopped, came too late or was too long to use was missing, because Pi counts only the ones that a saved compaction carries. Those now appear under their model in `/session`. A request still in progress at `/reload` or when the session closes is not counted.
