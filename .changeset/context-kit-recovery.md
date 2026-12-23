---
"pi-context-kit": patch
---

Automatic compaction recovers after a failed or late handoff note: pi-context-kit tries again after the context changes enough, and the agent waits for a late note instead of growing the context up to Pi's own limit. pi-context-kit no longer saves an empty summary when it compacts early.
