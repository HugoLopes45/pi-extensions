---
"pi-hl-background": patch
---

Keep the other Background jobs running when the folder or log of one job can no longer be written. That error ended the process shared by every job of the session, so none of them recorded a result. A foreground command whose folder is deleted now fails with a clear error instead of waiting forever, and a log with missing output says so. If missing output cannot be noted in the log, or the result cannot be saved, the job shows `worker lost` instead of a success or an endless wait.
