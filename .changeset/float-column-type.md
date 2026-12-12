---
"futonic": minor
---

Add a `float` column type for non-whole numbers. It maps to `double precision` on Postgres, `double` on MySQL and `real` on SQLite, and Kysely types it as `number`.
