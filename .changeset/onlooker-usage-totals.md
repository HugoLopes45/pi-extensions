---
"pi-onlooker": minor
---

Count the Onlooker's spending in Pi's footer cost and `/session` totals. Each billed response is recorded once, with the provider and model that served it, including failed and cancelled ones. Refreshes of its prompt cache count only when Pi records them: not when they fail, are cancelled, or are still running when the Onlooker's history is compacted.
