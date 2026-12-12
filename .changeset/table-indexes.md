---
"futonic": minor
---

Add `indexes` to table definitions. Each index lists column keys and can set `unique: true` and a `name`. The Drizzle schema generator creates them as `${prefix}_${table}_${columns}_idx` (or `_unique`), or `${prefix}_${name}` when a name is set, on every dialect. On MySQL, string and enum columns that are primary keys, foreign keys or indexed are now `varchar(255)` instead of `text`, so MySQL can key them.
