---
"@matatbread/matbot-core": patch
---

Media a provider refuses is withdrawn and the model is told, rather than ending the turn. What an endpoint decodes cannot be known in advance (DeepSeek's Anthropic-compatible endpoint refuses a base64 PDF that Anthropic accepts), so a refusal ended the turn with an error the model never saw, and every later turn of that session failed the same way while the file stayed inside the residency budget. Now a provider call refused as `invalid` before anything streamed, on a request carrying session or tool media, is made again once with each item replaced by a note quoting the refusal (`withdrawMedia`). The next turn sends the media again, so an endpoint that starts accepting it is used.
