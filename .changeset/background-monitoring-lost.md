---
"pi-hl-background": patch
---

Tell the agent once when Pi can no longer follow a running Background job, for example because its folder or log was deleted. Before, only you saw `monitoring lost`, while the agent kept waiting for a result. The message says that the result is unknown and that the command may still be running, unless the job was stopped or recorded its result first. A job that lost only its log can still be stopped after you reopen the session. A session that cannot be written no longer ends Pi when a job finishes: the result is reported when you reopen the session. The same holds when Pi stops before it saves the message that wakes the agent. An error from a file watcher that already started no longer ends the monitoring: the job stays followed and its real result arrives within about a second.
