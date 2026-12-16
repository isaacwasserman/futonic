---
"futonic": minor
---

Add auth-agnostic identity. A service declares `identity: { enabled: true }`, the host passes an `IdentityProvider`, and endpoints call `ctx.context.serviceCtx.identity()`. `createHandler` mounts `GET /signin`. Adapters: `betterAuth` and `session` (`futonic/identity`), and `oidc` (`futonic/oidc`, with an encrypted session cookie).

Add service extensions (`extensions: [...]` in `defineService`), which add tables, routes, and an API on `service.extensions`.

Add `oauthServer()` (`futonic/oauth`, Node only): the service becomes an OAuth authorization server for external clients such as MCP clients, with dynamic client registration, PKCE, resource-bound opaque tokens stored as hashes, refresh token rotation, a consent page, and an access check at authorization and at each refresh.

Endpoints and service methods get each extension's API on `ctx.context.serviceCtx.extensions`, so a protected resource such as `/mcp` is an ordinary endpoint.
