---
"@matatbread/matbot-frontend-web": patch
---

The Files panel uploads files over 1MB. It sends a file as base64 in a `workspace_action write` call, and `POST /tools/:name` (and `/stream/tools/:name`) refused a body over 1MB, so anything over about 750KB failed with `Request body too large`. Both routes now take up to 64MB, the same as a submission. A stopgap until the panel has an upload route that streams bytes into the `FileStore`.
