---
"pi-context-kit": patch
---

Handoff notes and the summaries of `soft` are less likely to be cut short. These summaries use at most medium thinking, or the next higher level if the model has no medium. Handoff notes do the same on models that keep the cached conversation when the thinking level changes, such as Claude Opus 5.6 with the Anthropic provider. pi-context-kit now skips a request when its estimates leave too little room for a useful text, below the threshold or in the model's window. Pi's working line now shows when the agent waits for a compaction.
