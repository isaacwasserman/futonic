---
"futonic": minor
---

Add auth-agnostic identity. A service declares `identity: { enabled: true }`, the host passes an `IdentityProvider`, and endpoints call `ctx.context.serviceCtx.identity()`. `createHandler` mounts `GET /signin`. Adapters: `betterAuth` and `session` (`futonic/identity`), and `oidc` (`futonic/oidc`, with an encrypted session cookie).

A service declares one `access(identity, config)` rule in `defineService`. Endpoints apply it with `ctx.authorize()` (401 or 403), and `oauthServer` applies it at authorization and at each refresh.

Add service extensions: `extensions: (use) => [use(extension)]` in `defineService`. `use` binds each extension to the service's config type. Extensions add tables, routes, and an API on `ctx.context.serviceCtx.extensions` and `service.extensions`.

Add `oauthServer()` (`futonic/oauth`, Node only): the service becomes an OAuth authorization server for external clients, with dynamic client registration, PKCE, resource-bound opaque tokens stored as hashes, refresh token rotation, a consent page, and encrypted identity state. A protected resource is an ordinary endpoint that calls `oauth.authorize(request, path, scopes?)`. When `settings` returns `null`, the server is off.

The host gives the public mount URL once as the `baseUrl` constructor option. `createHandler()` takes its path as the default `basePath`, and storage and `oauthServer` use it for absolute URLs. `storage.baseUrl` is optional.

Breaking changes:

- Two routes with the same method and path now throw, whatever added them (endpoints, `/reference`, `/signin`, identity routes, extension routes, the storage transfer route). Before, one route replaced the other.
- A `baseUrl` (constructor or `storage.baseUrl`) that is not an absolute http(s) URL now throws, and `storage.baseUrl` must be the same as `baseUrl` when both are set.
- `ServiceContext` and `FutonicService` have a new `extensions` property, so code that builds these types by hand must add it.
- The parameter of `createHandler` is optional. Types such as `Parameters<typeof service.createHandler>[0]` now include `undefined`.
- A service that uses `oauthServer()` has two more tables (`oauth_records` and `oauth_identities`). Hosts must migrate them.
