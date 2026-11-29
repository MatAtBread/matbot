---
"@matatbread/matbot-function-tools": patch
---

A definition missing its closing `}` says so. The parser reported it as `not valid TypeScript (Expression expected)`, about the wrapper's own `)`, with no position, and a model rewrote one body over a dozen times looking for the fault elsewhere. A definition that parses once a `}` is added is now refused naming the missing brace; any other syntax error is reported as before.
