# futonic

## 0.4.3

### Patch Changes

- 2d1ff8d: Reads no longer rename the keys inside JSON columns. Before, on Postgres and MySQL, a key such as `input_tokens` in a stored JSON value came back as `inputTokens`. Column names are still mapped to camelCase. If your code reads the renamed keys, change it to use the stored keys.

## 0.4.2

### Patch Changes

- fdf279e: The OAuth consent page now shows each requested scope one time. Before, a resource scope was shown two times.

## 0.4.1

### Patch Changes

- 3e47e62: Fix the type declarations under `moduleResolution: "node16"` and `"nodenext"`. Before, the `.d.ts` files used relative imports with no file extension, so these projects saw no exports from `futonic` (#41).

  Remove the `futonic/s3` export. Its files were removed in 0.3.0, so the export resolved to nothing. Use `files-sdk/s3`.

## 0.4.0

### Minor Changes

- 0a2ad12: Add auth-agnostic identity. A service declares `identity: { enabled: true }`, the host passes an `IdentityProvider`, and endpoints call `ctx.context.serviceCtx.identity()`. `createHandler` mounts `GET /signin`. Adapters: `betterAuth` and `session` (`futonic/identity`), and `oidc` (`futonic/oidc`, with an encrypted session cookie).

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

## 0.3.0

### Minor Changes

- b0fd21f: **Breaking:** storage is now built on [files-sdk](https://files-sdk.dev) instead of futonic's own `StorageProvider` interface. `ctx.storage` is a `Files` instance scoped to the service, so a host can back storage with any of files-sdk's 40-plus adapters instead of only the two futonic shipped.

  Migrating:

  - `ctx.storage` methods are files-sdk's and **throw a `FilesError`** instead of returning a `ServiceResult`. `put`/`get` become `upload`/`download`, `generatePresignedUploadUrl`/`generatePresignedDownloadUrl` become `signedUploadUrl`/`url`, and `copy`, `move`, `exists`, and `listAll` come along for free. A `download`/`head` of a missing key now throws `FilesError` with `code: "NotFound"` rather than resolving to `null`.
  - `storage.provider` takes a files-sdk adapter. `createS3Storage` and the `futonic/s3` entry point are removed — use `s3({ bucket, region })` from `files-sdk/s3`, which also drops futonic's four `@aws-sdk` optional peer dependencies. A host-supplied `S3Client` is no longer expressible; configure the adapter instead.
  - A service now opts in with `storage: { enabled: true }` rather than by declaring an options object; omitting it, or `{ enabled: false }`, leaves `ctx.storage` off. `storage.constraints` and the service declaration's `constraints` are removed, along with `UploadConstraints`, `resolveConstraints`, and `DEFAULT_UPLOAD_CONSTRAINTS`. Pass `maxSize`/`minSize`/`contentType` per call to `signedUploadUrl`, which is where a provider can actually enforce them.
  - `signingKey` and `baseUrl` are now **required** whenever the adapter can't sign its own URLs (the database default, the filesystem, in-memory); constructing the service throws otherwise. Given them, futonic mints HMAC-signed URLs and mounts a transfer route that serves them through the adapter, so `url()`/`signedUploadUrl()` behave the same on every backend.
  - The DB store is now a files-sdk adapter over a **per-service** table (`ticketing_storage_objects`) with `key` as its sole primary key, replacing the shared, `owner`-scoped `futonic_storage_objects`. Existing rows need migrating. `generateStorageDrizzleSchema` now takes a service id, and `generateServiceDrizzleSchema` returns the storage table alongside the service's own tables for any service that declares storage — so hosts no longer call it separately. `createDatabaseStorage` and `createInMemoryStorage` are gone; use `databaseAdapter` or files-sdk's `memory()`/`fs()` adapters.
  - Presigned uploads always carry a size ceiling, defaulting to 5 GiB (S3's own per-object limit) with `minSize: 0`. An uncapped presign would otherwise fall back to a signed `PUT` that enforces no limit.

  `bun run test:s3` runs the storage suite against a real S3 implementation (a throwaway Garage container), covering the streaming, capped-upload, and presigned paths that a mocked client can't.

- 1080324: Add a `float` column type for non-whole numbers. It maps to `double precision` on Postgres, `double` on MySQL and `real` on SQLite, and Kysely types it as `number`.
- fc39df0: Add a ready-made S3 storage provider at `futonic/s3`: `createS3Storage({ bucket, client })` takes a bucket and an AWS SDK `S3Client` (defaulting to `new S3Client({})`) and implements the full `StorageProvider` interface. Presigned downloads and uncapped uploads are signed URLs; a capped upload returns a POST form whose policy carries a `content-length-range`, so the framework's `maxSizeBytes` is enforced at the edge. The AWS SDK packages (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `@aws-sdk/s3-presigned-post`) are optional peer dependencies, needed only by hosts that import `futonic/s3`.

  Server-side `put` no longer buffers a `ReadableStream` body to measure it: constraint enforcement counts bytes as they flow and errors the stream once `maxSizeBytes` is passed (still reported as `TOO_LARGE`), and the S3 provider uploads streams in parts via `@aws-sdk/lib-storage` so memory stays bounded by the part size instead of the object size.

  Presigned `PUT` URLs drop the AWS SDK's default flexible checksum, which would otherwise hoist a checksum of the (absent) request body into the URL and make every real upload fail with `InvalidDigest`.

  List cursors are now opaque: the per-service key-prefix wrapper passes them through untouched instead of prefixing them, which would corrupt a cloud store's pagination token.

- 9be707c: Expose the database dialect (`"pg" | "mysql" | "sqlite"`) as `dialect` on the service context, so endpoints and service methods can branch on dialect-specific SQL.
- 3afd2c8: Add `indexes` to table definitions. Each index lists column keys and can set `unique: true` and a `name`. The Drizzle schema generator creates them as `${prefix}_${table}_${columns}_idx` (or `_unique`), or `${prefix}_${name}` when a name is set, on every dialect. On MySQL, string and enum columns that are primary keys, foreign keys or indexed are now `varchar(255)` instead of `text`, so MySQL can key them.

## 0.2.0

### Minor Changes

- b528377: Endpoint validators are now converted to JSON Schema through the Standard Schema vendor interface, so zod/arktype request bodies and query parameters render accurately in the OpenAPI reference instead of falling back to a bare object. `defineEndpoint` gains an `output` option — a Standard Schema whose inferred type constrains the handler's return at compile time (not validated at runtime) and is emitted as the `200` response schema. `generateOpenApiDocument` is now async (the reference document is built lazily on first request, so `createHandler` remains synchronous).
- a7b3fdb: `defineService` now returns a db-erased `ServiceBlueprint` instead of the full `ServiceDefinition`, and `createFutonicServiceConstructor` accepts that blueprint. Authoring keeps full `Kysely<Schema>` typing on `ctx.db` via `defineService`'s input, but the returned/exported definition no longer surfaces `Kysely<Schema>` — so a downstream service that exports its definition doesn't drag Kysely's full type surface into its published declarations. Callers must now go through `defineService` before `createFutonicServiceConstructor`.
- 063ab81: Let the service constructor take a call-time endpoints-override type argument. `createFutonicServiceConstructor(...)` now returns a constructor whose call signature accepts an optional `TEndpointsOverride` type parameter that re-types the returned `endpoints` (and therefore the typesafe client derived from them), defaulting to the endpoints inferred from the definition so existing calls are unchanged. A downstream service that parameterizes an endpoint's schema by a caller-supplied type (e.g. a typed metadata payload) can surface that type end-to-end by passing the matching re-typed endpoints, without an `as`-cast at the call site — the runtime endpoints are identical.
- a1a7dc8: Decouple Drizzle schema generation from service construction. The Drizzle schema depends only on the service definition and dialect, not on runtime config or a database connection, so `drizzleSchema` is removed from the constructor output and replaced by a standalone `generateServiceDrizzleSchema(definition, dialect)`. A new `defineService` identity helper captures a definition once so it can be shared between `createFutonicServiceConstructor` and the schema generator; downstream services wrap `generateServiceDrizzleSchema` to bake in their definition, leaving hosts to pass just the dialect.
- 75d2b1a: Replace the `endpoints` `use` argument with a `defineEndpoint` helper. Services now define endpoints with a `createEndpoint` that already carries the service middleware, instead of receiving a `use` middleware array to spread into each endpoint. This mirrors the existing `serviceMethods(define)` pattern and removes per-endpoint middleware wiring, while handlers keep reading `ctx.context.serviceCtx` (typed `{ db, config, logger }`).
- 55aeaaa: Add a Drizzle schema generator. The new `futonic/drizzle` entry point exports `generateSchema(schema, dialect, serviceId)`, which converts a service's `ServiceDBSchema` into a record of Drizzle tables for the `postgres`, `mysql`, or `sqlite` dialect. The return type is fully inferred from the schema (pass it as a `const`/`satisfies ServiceDBSchema` binding), so each table carries its real column types and services can export typed rows via `typeof tables.users.$inferSelect`. Downstream services wrap it so hosts can feed the tables into their own Drizzle schema and generate migrations. `drizzle-orm` is added as an optional peer dependency.
- e6eb5c5: Rebuild Code by Hand
- 2eed891: `generateServiceDrizzleSchema` (and the underlying `generateDrizzleSchema`) now take the host's drizzle dialect module as an argument — e.g. `generateServiceDrizzleSchema(def, "pg", pgCore)` where `pgCore` is `import * as pgCore from "drizzle-orm/pg-core"`. futonic no longer imports `drizzle-orm` itself, so the generated tables are built from and typed against the _host's_ drizzle-orm: there is no version coupling, the tables are nameable through the host's own package, and no `drizzle-orm` peer dependency is required. Column SQL names are snake_cased to match the runtime Kysely instance's `CamelCasePlugin` (a logical `userId` column becomes `user_id`), so the host-created tables line up with the service's queries. Tables come back as the host's base table type (`PgTable`/`MySqlTable`/`SQLiteTable`); drizzle-kit reads the runtime objects for migrations.
- 1687ef1: The OpenAPI reference is now generated by Futonic itself rather than better-call's built-in generator, producing a spec-accurate document: every method on a shared path is kept (no more dropped `POST` when a `GET` is registered on the same path), all HTTP verbs are emitted, and `:id` route segments are templated as `{id}` path parameters. Authentication is document-driven and auth-agnostic — declare `securitySchemes` and a document-wide `security` requirement via the `openApi` handler option; no scheme is asserted by default. New exports: `generateOpenApiDocument`, `openApiReferenceHtml`, and `OpenApiOptions`/`SecurityScheme`/`SecurityRequirement`.
- 6dce6b9: Move `better-call` and `kysely` from dependencies to peer dependencies so hosts control their versions, and make the package's emitted type declarations portable under `--isolatedDeclarations` (the Drizzle column-builder factories now carry explicit return types).
- d2ce7cf: Type a service's `database` config as a Drizzle instance instead of `any`. Hosts now pass the value returned by `drizzle(...)`; futonic reads the underlying driver off the instance's `$client` and opens its own Kysely connection, so dialect auto-detection is unchanged. The exported `DatabaseConnection` type (the extracted driver) is also tightened from `any` to a structural union, and a new `DrizzleDatabase` type is exported.
- 3639dd4: Remove lifecycle methods

### Patch Changes

- 2eed891: Infer a service's config type from its `configSchema`'s **output** type. `defineService`/`createFutonicServiceConstructor` are now generic over the config _schema_ (`TConfigSchema extends StandardSchemaV1<unknown, ServiceConfig>`) and derive `TConfig = StandardSchemaV1.InferOutput<TConfigSchema>`, instead of inferring `TConfig` from a `StandardSchemaV1<TConfig>` position (which collapsed to `Record<string, never>` because a schema's input and output types differ). Downstream services now get a correctly-typed `config` parameter with no manual annotation.
- 1a59860: Handler creation is now split from request handling: `service.createHandler({ basePath, openApi })` returns a `{ handle(request) }` handler instead of calling `service.handler(request, options)` per request. The OpenAPI reference is now enabled by default at `/reference`; pass `openApi: false` to disable it, or override better-call's router OpenAPI fields.
- b70e687: Show the homepage link and README on the npm package page by adding a `homepage` field and including `README.md` in the published files.
- 8523ff6: Add a package README covering the service-developer and host-developer workflow. The typesafe client is better-call's `createClient`, re-exported from `futonic/client` and typed from the service `router` (`client("@post/tickets", { body })`).
- 46f5b16: The service `handler` now takes a **required** second argument `{ basePath }` and strips it from the request URL before routing. Endpoints are defined at root paths, so a host mounting the service under a prefix passes `handler(req, { basePath: "/api/servicedesk" })` (or `{ basePath: "/" }` when mounted at root) instead of rewriting the URL itself. The mount path is supplied per request — not at construction — and it's required so a forgotten mount fails loudly rather than silently 404-ing every route.
- f8d7b4b: The service `handler` now accepts an optional `openapi` option alongside `basePath` to configure the better-call router's OpenAPI reference route. It maps directly to better-call's router OpenAPI config (e.g. `{ disabled: false, path, scalar }`) and defaults to disabled, so `handler(req, { basePath: "/api/billing", openapi: { disabled: false } })` exposes the reference without changing existing behavior.
- 237459b: Apply the service's table prefix to Kysely queries at runtime. The Drizzle generator names physical tables `${serviceId}_${name}`, but Kysely queried the bare logical name and so hit the wrong (unprefixed) table. The service id is now threaded through to `createKysely` as a prefix, and a `TablePrefixPlugin` rewrites each table reference to its physical `${serviceId}_${name}` name at query time. Endpoints keep querying the bare logical name, so the Kysely schema type is unchanged.
- 2eed891: Re-export the `better-call` surface types futonic exposes through its public API (`export type * from "better-call"`). A downstream service that re-exports futonic (`export type * from "futonic"`) then makes every type appearing in its service factory's signature nameable to _its_ consumers via its own package path — so the service can ship portable declarations from a plain `tsc` build, with no declaration bundler and no `better-call` peer dependency.
