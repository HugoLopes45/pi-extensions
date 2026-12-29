---
"pi-hl-lsp": patch
---

Every tool now says whether it reads, stops a server or edits files. The Onlooker no longer starts a separate review for a successful turn that only consulted language servers; an error still starts one.

The reading tools edit nothing themselves, but they can start an approved server, which can run project code or write files. Your consent for this comes from `allowProjectExecution`. A permission extension that relies on the read-only hint will no longer ask before these calls.
