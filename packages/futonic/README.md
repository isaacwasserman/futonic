# Futonic 🛋️

**A framework for building services that embed into a host application instead of deploying alongside it.**

A futonic service is a **vertical slice** — API endpoints, input validation, business logic, and database tables — published as an npm package and run *in-process* inside a host app. No extra container, no network hops, no separate database: the service shares the host's process and connection pool, and its tables live in the host's database under a service-id prefix.

This page is the usage reference. For the motivation and design behind embeddable services, see the [repository README](https://github.com/isaacwasserman/futonic).

## Install

```sh
bun add futonic
```

## Two roles

A **service developer** builds a service as its own package (e.g. `@acme/ticketing`) and publishes it. A **host developer** installs that package and runs the service inside their app. The sections below follow that split.

## For service developers

### 1. Define the service

`defineService` captures a service definition; `createFutonicServiceConstructor` turns it into a **constructor** that a host later calls with config and a database connection.

```ts
// @acme/ticketing/src/service.ts
import { type } from "arktype";
import { createFutonicServiceConstructor, defineService } from "futonic";
import { oauthServer } from "futonic/oauth";

// Host-supplied config, validated once at construction (any Standard Schema).
const configSchema = type({
  apiKey: "string",
  oauthSecret: "string",
  "admins?": "string[]",
});

export const ticketingDefinition = defineService({
  // Lowercase-letters-only id. Used to prefix table names (`ticketing_tickets`).
  id: "ticketing",

  // Tables. Keys are camelCase; `name` is the snake_case physical table.
  dbSchema: {
    tables: {
      tickets: {
        name: "tickets",
        columns: {
          id: { type: "string", primaryKey: true },
          title: { type: "string" },
          summary: { type: "string" },
          estimateHours: { type: "float", optional: true },
          details: { type: "string", optional: true },
          status: { type: "enum", enumValues: ["open", "closed"] },
        },
        // Indexes list column keys in order. SQL name: `ticketing_tickets_status_idx`
        // (`_unique` when `unique: true`), or `ticketing_${name}` when `name` is set.
        // On MySQL, keyed string and enum columns are `varchar(255)`, not `text`.
        indexes: [
          { columns: ["status"] },
          { columns: ["title"], unique: true, name: "ticket_title" },
        ],
      },
    },
  },

  configSchema,

  // Opt into blob storage. Surfaces a typed `ctx.storage`, scoped to this
  // service's own key namespace. Defaults to off.
  storage: { enabled: true },

  // Opt into identity. Endpoints get `ctx.identity()` and `ctx.authorize()`, and
  // the host must pass an identity provider. The host says who the user is.
  identity: { enabled: true },

  // The service decides access. `ctx.authorize()` and `oauthServer` both apply it.
  access: (identity, config) => config.admins?.includes(identity.subject) ?? true,

  // Optional: be an OAuth server for external clients. `use` gives each
  // extension this service's config type. See "Let external clients sign in".
  extensions: (use) => [
    use(
      oauthServer({
        resources: { "/feed": { name: "Ticket feed", scopes: ["tickets"] } },
        settings: (config) => ({ secret: config.oauthSecret }),
      }),
    ),
  ],

  // HTTP endpoints. `defineEndpoint` already carries the service middleware, so
  // handlers read `ctx.context.serviceCtx` — typed `{ db, dialect, config, logger,
  // extensions }`, plus `storage` and `identity` for services that declare them.
  endpoints: (defineEndpoint) => ({
    createTicket: defineEndpoint(
      "/tickets",
      {
        method: "POST",
        body: type({ title: "string", summary: "string" }),
        // `output` (any Standard Schema) is compile-time-checked against the
        // handler's return type and emitted as the `200` response schema.
        output: type({ id: "string" }),
      },
      async (ctx) => {
        const { db, config, logger } = ctx.context.serviceCtx;
        logger.info("creating ticket", ctx.body.title);
        // `db` is a Kysely instance typed from `dbSchema`; `ctx.body` is
        // inferred from the arktype schema above.
        await db
          .insertInto("tickets")
          .values({ id: ctx.body.title, ...ctx.body, status: "open" })
          .execute();
        return { id: ctx.body.title };
      },
    ),
    listTickets: defineEndpoint("/tickets", { method: "GET" }, async (ctx) => {
      const { db, authorize } = ctx.context.serviceCtx;
      // 401 when nobody is signed in, 403 when `access` refuses the user.
      await authorize();
      return { items: await db.selectFrom("tickets").selectAll().execute() };
    }),
    // `storage` is a files-sdk `Files` instance; keys are namespaced by service
    // id, so `attachment` lands under `ticketing/`.
    attachmentUploadUrl: defineEndpoint(
      "/tickets/attachment-url",
      { method: "POST", body: type({ contentType: "string" }) },
      async (ctx) => {
        const { storage } = ctx.context.serviceCtx;
        return storage.signedUploadUrl("attachment", {
          expiresIn: 900,
          contentType: ctx.body.contentType,
          maxSize: 5 * 1024 * 1024,
        });
      },
    ),
  }),

  // Optional non-HTTP methods. Context-free at the call site; each receives
  // `{ db, dialect, config, logger }` as its second argument. `dialect` is the
  // host database's `"pg" | "mysql" | "sqlite"`, for SQL that differs per dialect.
  serviceMethods: (define) => ({
    closeStaleTickets: define(
      async (input: { olderThanDays: number }, { db, dialect, logger }) => {
        logger.debug("closing stale tickets on", dialect, input.olderThanDays);
        return { closed: 0 };
      },
    ),
  }),
});

export const createTicketingService =
  createFutonicServiceConstructor(ticketingDefinition);
```

The Drizzle schema depends only on the definition, dialect, and the host's drizzle-orm module — not on runtime config or a connection — so derive it with `generateServiceDrizzleSchema` and export a wrapper that bakes in the definition, leaving hosts to pass the dialect and their drizzle-orm dialect module (so the tables use the host's own drizzle-orm version):

```ts
// @acme/ticketing/src/service.ts (continued)
import {
  type DrizzleBuilders,
  type DrizzleDialect,
  generateServiceDrizzleSchema,
} from "futonic";

export const ticketingDrizzleSchema = (
  dialect: DrizzleDialect,
  drizzle: DrizzleBuilders,
) => generateServiceDrizzleSchema(ticketingDefinition, dialect, drizzle);
```

### 2. Export the package

Export the constructor and the schema wrapper. Consumers type their client from the service's `router`, so also export a type alias for it:

```ts
// @acme/ticketing/src/index.ts
export { createTicketingService, ticketingDrizzleSchema } from "./service";
export type TicketingRouter = ReturnType<
  typeof import("./service").createTicketingService
>["router"];
```

## For host developers

```sh
bun add @acme/ticketing better-sqlite3
```

Install the service package plus the driver for your database (`better-sqlite3`, `pg`, or `mysql2`); add `drizzle-orm` if you run migrations.

### 1. Instantiate and mount

Construct the service with your config and the shared database connection, then mount its HTTP handler on any route that speaks `Request`/`Response`.

```ts
import Database from "better-sqlite3";
import { betterAuth } from "futonic/identity";
import { createTicketingService } from "@acme/ticketing";
import { auth } from "./auth"; // the host's better-auth instance

const ticketing = createTicketingService({
  config: {
    apiKey: process.env.TICKETING_KEY!,
    oauthSecret: process.env.TICKETING_OAUTH_SECRET!, // 32+ characters
  },
  database: { connection: new Database("app.db"), provider: "sqlite" },
  // Public URL of the mount. Its path is the handler's base path.
  baseUrl: "https://app.example.com/api/ticketing",
  // Who the user is. See "Know who the user is" for other auth libraries.
  identity: betterAuth(auth, { signInUrl: "/login" }),
  // logger?: defaults to `console`, prefixed with the service id.
  // storage?: only for services that declare it. Omit `provider` to store blobs
  // in the connection above. `signingKey` is required whenever the adapter
  // can't sign its own URLs, which includes that default.
  storage: { signingKey: process.env.STORAGE_SIGNING_KEY! },
});

// HTTP entry point: createHandler().handle(request) => Promise<Response>.
// The mount path (`/api/ticketing`) comes from `baseUrl` and is stripped before
// routing. Without `baseUrl`, pass `createHandler({ basePath })`.
const handler = ticketing.createHandler();
export const route = (req: Request) => handler.handle(req);
```

A constructed service exposes `createHandler`, `endpoints`, `router`, `serviceMethods`, and `extensions`. An OpenAPI reference is served at `/reference` by default; pass `openApi` to override the document's `info`, `servers`, `path`, `theme`, or `securitySchemes`/`security`, or `openApi: false` to disable it.

### 2. Migrate

`ticketingDrizzleSchema(dialect, drizzle)` returns a Drizzle table set (keyed and SQL-named by the service id) built with the drizzle-orm dialect module you pass. Re-export its tables from the schema file your drizzle-kit config points at, and migrations create them — with their declared indexes — against the host database alongside your own tables:

```ts
// schema.ts
import * as sqliteCore from "drizzle-orm/sqlite-core";
import { ticketingDrizzleSchema } from "@acme/ticketing";

export const { ticketingTickets, ticketingOauthRecords, ticketingOauthIdentities } =
  ticketingDrizzleSchema("sqlite", sqliteCore);
```

Prefer another migration tool? A service only declares its tables in `dbSchema` — create the matching prefixed tables (`ticketing_tickets`) and indexes with whatever tooling you already use. Futonic doesn't impose one.

### 3. Call it from a client

`futonic/client` re-exports better-call's typesafe `createClient`. Type it from the service router (a type-only import, so no server code is bundled) and call endpoints by method + path — `GET` is the bare path, others are prefixed `@method`:

```ts
import { createClient } from "futonic/client";
import type { TicketingRouter } from "@acme/ticketing"; // type-only

const client = createClient<TicketingRouter>({ baseURL: "/api/ticketing" });
const res = await client("@post/tickets", { body: { title: "x", summary: "y" } });
res.data; // { id: string } — inferred from the router
```

## More features

### Let hosts pin open endpoint types

Some endpoints can't name a type up front — they accept or return an opaque payload (arbitrary metadata, a host-defined document body) whose shape only the host knows. The constructor takes an optional **endpoints-override** type argument for exactly this: `constructor<Override>(options)` re-types the returned `endpoints` — and therefore the typed client derived from them — to `Override`, defaulting to the types inferred from the definition so plain `constructor(options)` calls are unchanged.

The runtime endpoints are identical; the override is a compile-time view the caller vouches for — validation still runs the definition's real schemas. A service usually wraps it so hosts pass a domain type instead of a whole endpoints record:

```ts
// @acme/ticketing — the definition leaves an endpoint payload open; the wrapper
// lets a host pin its shape end-to-end. `TicketingEndpoints<Meta>` is a type the
// service author derives from its own generic endpoints factory.
export function createTicketing<
  Meta extends Record<string, unknown> = Record<string, unknown>,
>(options: Parameters<typeof createTicketingService>[0]) {
  return createTicketingService<TicketingEndpoints<Meta>>(options);
}
```

```ts
// host — the payload is now typed on requests and responses, no cast in sight
const ticketing = createTicketing<{ source: "email" | "web"; sla: number }>({ ... });
```

### Skip networking on the backend

When the host's own backend code needs the service, there's no HTTP round-trip — endpoints and service methods are directly callable in-process, sharing the same connection pool:

```ts
await ticketing.endpoints.createTicket({ body: { title: "x", summary: "y" } });
await ticketing.serviceMethods.closeStaleTickets({ olderThanDays: 30 });
```

### Store and serve files

A service that sets `storage: { enabled: true }` gets a typed `ctx.storage` — a [files-sdk](https://files-sdk.dev) `Files` instance scoped to that service, so `upload`, `download`, `head`, `exists`, `delete`, `copy`, `move`, `list`, `url`, and `signedUploadUrl` all work against keys namespaced by service id. Services can't read each other's objects, and methods throw a `FilesError` (with a `code` of `NotFound`, `Unauthorized`, `Conflict`, `ReadOnly`, or `Provider`) rather than returning an error value.

The host chooses the backing at construction by passing any files-sdk adapter as `provider` — S3, R2, GCS, Azure, Supabase, the local filesystem, in-memory, and [40-odd more](https://files-sdk.dev/docs/providers):

```ts
import { s3 } from "files-sdk/s3";

createTicketingService({
  config,
  database,
  storage: {
    provider: s3({ bucket: "ticket-attachments", region: "us-east-1" }),
  },
});
```

Each adapter brings its own optional peer dependencies — `files-sdk/s3` needs the `@aws-sdk/*` packages, for instance. With **no** `provider`, futonic stores blobs in the database connection it already has, in a per-service `ticketing_storage_objects` table. That's for development and small objects; point a real adapter at production.

Adapters that can't mint their own URLs — the database default, the filesystem, in-memory — need a `signingKey` and the service's `baseUrl`, or construction throws. Given those, futonic mints HMAC-signed URLs itself and mounts a transfer route (`createHandler` wires it up automatically) that serves them through the adapter, so `url()` and `signedUploadUrl()` work the same on every backend.

Two behaviors worth knowing when you presign an upload:

- **A size ceiling is always applied.** Omit `maxSize` and futonic fills in 5 GiB (S3's own per-object limit for a direct upload). An uncapped presign would otherwise fall back to a signed `PUT` that enforces no limit at all — and that files-sdk's S3 adapter currently signs with a checksum of the empty body, so no real upload to it can succeed.
- **A cap turns the upload into a `POST` form** on providers that sign one (`{ method: "POST", url, fields }`) — post the fields plus the file **last** as `multipart/form-data`. files-sdk defaults `minSize` to `1`, so pass `minSize: 0` if you need to allow empty files; futonic does that for you when it injects the ceiling.

The database store's table is created on first use, so it works with no migration at all. To put it in your migration history instead, it comes back from `generateServiceDrizzleSchema` alongside the service's own tables, for any service with storage enabled:

```ts
// schema.ts
import * as sqliteCore from "drizzle-orm/sqlite-core";
import { ticketingDrizzleSchema } from "@acme/ticketing";

export const { ticketingTickets, ticketingStorageObjects } =
  ticketingDrizzleSchema("sqlite", sqliteCore);
```

### Know who the user is

A service with `identity: { enabled: true }` never reads an auth library. The host passes an `IdentityProvider`, and endpoints call `ctx.context.serviceCtx.identity()`, which gives `{ subject, email?, name?, claims } | null`. The service decides access with one `access` rule in `defineService`; `ctx.authorize()` applies it and gives the identity, or throws 401 or 403. Service methods have no request, so they get neither `identity()` nor `authorize()`. `createHandler` also mounts `GET /signin?returnTo=…`, which sends the browser to the host's sign-in page (only a same-origin `returnTo` is kept).

Pick the adapter that matches the host's auth:

```ts
import { betterAuth, session } from "futonic/identity";
import { oidc } from "futonic/oidc"; // needs `oauth4webapi`

// better-auth in the same process.
betterAuth(auth, { signInUrl: "/login" });

// Any other in-process auth (Clerk, NextAuth, custom).
const toIdentity = (user: User | null) =>
  user ? { subject: user.id, email: user.email, claims: user } : null;
session({
  identify: async (request) => toIdentity(await getUser(request)),
  refresh: async (subject) => toIdentity(await findUser(subject)), // null when removed
  signInUrl: "/login",
});

// A remote OpenID Connect host. Mounts `/auth/callback` and keeps an encrypted session cookie.
oidc({
  issuer: "https://id.example.com",
  clientId: "ticketing",
  clientSecret: process.env.OIDC_CLIENT_SECRET!,
  baseUrl: "https://app.example.com/api/ticketing",
  secret: process.env.TICKETING_COOKIE_SECRET!, // 32+ characters
});
```

### Let external clients sign in

`oauthServer()` from `futonic/oauth` makes the service its own OAuth 2.1 authorization server for external clients (such as MCP clients), while the host stays the identity provider. The identity provider must have `refresh`. It needs `oidc-provider` and `fetch-to-node`, and it runs on Node only.

Under the service's base path it serves `/oauth/*` (dynamic client registration, PKCE S256, resource indicators, refresh token rotation, revocation) and `/.well-known/oauth-protected-resource/<resource>`. Sign-in goes to the host through the identity provider, then the user sees a consent page on each authorization. The service's `access` rule runs at authorization and again at each refresh, after the provider's `refresh(subject)`, so a removed user loses access within one access-token lifetime. Access tokens are opaque, bound to the resource URL, and stored only as hashes. When `settings` returns `null`, the server is off: it serves no routes, and `authorize` throws 404. The host migrates two tables for the service: `oauth_records` and `oauth_identities` (they are in `generateServiceDrizzleSchema`).

Serve a protected resource as an ordinary endpoint. Extensions are on `ctx.context.serviceCtx.extensions` (and on `service.extensions` for host code). `authorize` gives the token's identity, or throws a 401 (a 403 when required scopes are missing) with the `WWW-Authenticate` challenge that clients follow:

```ts
feed: defineEndpoint(
  "/feed",
  { method: "GET", requireRequest: true },
  async (ctx) => {
    const { oauth } = ctx.context.serviceCtx.extensions;
    const { identity } = await oauth.authorize(ctx.request, "/feed", ["tickets"]);
    return { tickets: await ticketsFor(identity.subject) };
  },
),
```

Some clients look for metadata at the root of the host, outside the base path (`/.well-known/oauth-authorization-server/api/ticketing/oauth` and `/.well-known/oauth-protected-resource/api/ticketing/feed`). Send those paths to the same handler, and it answers them.

### Return any web-standard response

Endpoints aren't limited to JSON. Serve full HTML pages for embedded UIs, server-sent event streams for real-time updates, file downloads, redirects — whatever `Response` supports. Build an entire admin dashboard that lives inside the host app.

## Database support

Futonic works with whatever database the host already runs — pass the driver connection and its provider:

- **PostgreSQL** via `pg`
- **MySQL** via `mysql2`
- **SQLite** via `better-sqlite3` or Bun's built-in `bun:sqlite`

## Entry points

| Import | Exports you'll use | Browser-safe |
| --- | --- | --- |
| `futonic` | `createFutonicServiceConstructor`, `defineService`, `generateServiceDrizzleSchema`, db-schema types, storage types (`FutonicStorage`, `FutonicStorageAdapter`), and identity types (`Identity`, `IdentityProvider`) | No |
| `futonic/client` | `createClient`, `ClientOptions` | Yes |
| `futonic/drizzle` | `generateDrizzleSchema`, `generateStorageDrizzleSchema`, `storageTableName`, `DrizzleDialect`, and Drizzle types | No |
| `futonic/identity` | `betterAuth`, `session` | No |
| `futonic/oidc` | `oidc` (needs `oauth4webapi`) | No |
| `futonic/oauth` | `oauthServer` (needs `oidc-provider` and `fetch-to-node`; Node only) | No |

## License

MIT
