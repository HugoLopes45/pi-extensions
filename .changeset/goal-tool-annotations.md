---
"@hugolopes45/pi-goal": patch
---

`goal_status` is now marked read-only, so the Onlooker no longer starts a separate review for a successful turn that only calls it. `goal` is marked neither read-only nor destructive: it changes the goal's session state, can stop the current run and can open a confirmation. Permission extensions can use both hints.
