---
"pi-hl-background": patch
---

Reserve a job slot before starting a managed command so concurrent calls cannot exceed `maxJobs`. Release the slot on startup failure.
