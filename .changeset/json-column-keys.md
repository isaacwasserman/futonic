---
"futonic": patch
---

Reads no longer rename the keys inside JSON columns. Before, on Postgres and MySQL, a key such as `input_tokens` in a stored JSON value came back as `inputTokens`. Column names are still mapped to camelCase. If your code reads the renamed keys, change it to use the stored keys.
