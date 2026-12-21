---
"pi-hl-background": minor
---

Set `background: false` to keep a direct Bash check in the foreground past the automatic threshold. Steering and manual handoff still work for managed commands. Omit the option for automatic handoff.

Group unread job results before Pi finishes instead of queuing individual follow-ups. Combine failures into one alert per active run and suppress obsolete wakeups after corrections, cancellation or branch navigation.

Viewing job output in `/bg` now refreshes the running count without consuming the agent notification.
