---
"futonic": minor
---

Expose the database dialect (`"pg" | "mysql" | "sqlite"`) as `dialect` on the service context, so endpoints and service methods can branch on dialect-specific SQL.
