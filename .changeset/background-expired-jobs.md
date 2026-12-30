---
"pi-hl-background": patch
---

Stop calling a Background job `running` once all its files are gone, for example after macOS cleaned `/tmp`. The list shows `files deleted, result unknown`, the job takes no slot, and `/bg` can remove it. Its command may still be running, so you can still stop it as long as its folder exists. Stopping a job whose folder was deleted now says so.
