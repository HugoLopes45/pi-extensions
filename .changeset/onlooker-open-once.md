---
"pi-onlooker": patch
---

Close a gap in the Onlooker's read-only boundary. A file replaced between the path check and the read could expose a denied file or one outside the project. The Onlooker now reads from the one open file that it checked, and a search of a single file returns only lines found in that file. It also refuses files with several hard links, because another name can be a denied one: with a package manager that hard-links `node_modules`, it cannot read those dependencies. The same rules apply to project `ONLOOKER.md` files. A folder search no longer drops matches in files that start with a byte order mark.
