import { type } from "arktype";
import { createClient } from "better-call/client";
import Database from "better-sqlite3";
import * as sqliteCore from "drizzle-orm/sqlite-core";
import { betterAuth } from "./adapters/index.js";
import type { DrizzleBuilders, DrizzleDialect } from "./drizzle.js";
import { oauthServer } from "./oauth/index.js";
import {
	createFutonicServiceConstructor,
	defineService,
	generateServiceDrizzleSchema,
} from "./service.js";

/* IN SERVICE CODEBASE */

const configSchema = type({
	configVarA: "string",
	oauthSecret: "string",
	"admins?": "string[]",
});

const ticketingDefinition = defineService({
	id: "ticketing",
	dbSchema: {
		tables: {
			tickets: {
				name: "tickets",
				columns: {
					id: { type: "string", primaryKey: true },
					title: { type: "string" },
					summary: { type: "string" },
					details: { type: "string", optional: true },
					status: { type: "enum", enumValues: ["open", "closed"] },
				},
			},
		},
	},
	configSchema,
	// Declaring `storage` surfaces a typed `ctx.storage`, scoped to this
	// service's key namespace.
	storage: { enabled: true },
	identity: { enabled: true },
	access: (identity, config) =>
		config.admins?.includes(identity.subject) ?? true,
	extensions: (use) => [
		use(
			oauthServer({
				resources: { "/feed": { name: "Ticket feed", scopes: ["tickets"] } },
				settings: (config) => ({ secret: config.oauthSecret }),
			}),
		),
	],
	endpoints: (defineEndpoint) => ({
		myTickets: defineEndpoint(
			"/tickets/mine",
			{ method: "GET" },
			async (ctx) => {
				const user = await ctx.context.serviceCtx.authorize();
				return { subject: user.subject };
			},
		),
		// For external OAuth clients: a bearer token, not the host's session.
		feed: defineEndpoint(
			"/feed",
			{ method: "GET", requireRequest: true },
			async (ctx) => {
				const { identity } =
					await ctx.context.serviceCtx.extensions.oauth.authorize(
						ctx.request,
						"/feed",
					);
				return { subject: identity.subject, tickets: [] };
			},
		),
		createTicket: defineEndpoint(
			"/tickets",
			{
				method: "POST",
				body: type({
					title: "string",
					summary: "string",
					"details?": "string",
				}),
			},
			async (ctx) => {
				// `db`, `config`, and `logger` are injected by the service middleware.
				const { db, config, logger } = ctx.context.serviceCtx;
				void db;
				void config;
				logger.info("creating ticket", ctx.body.title);
				// `ctx.body` is inferred from the arktype schema.
				return { id: ctx.body.title };
			},
		),
		attachmentUploadUrl: defineEndpoint(
			"/tickets/attachment-url",
			{ method: "POST", body: type({ contentType: "string" }) },
			async (ctx) => {
				const { storage } = ctx.context.serviceCtx;
				// A cap makes this a POST form on providers that sign one, and is
				// enforced by futonic's transfer route on those that don't.
				return storage.signedUploadUrl("attachment", {
					expiresIn: 900,
					contentType: ctx.body.contentType,
					maxSize: 5 * 1024 * 1024,
				});
			},
		),
	}),
	// Non-HTTP methods, resolved to context-free functions on the service.
	serviceMethods: (define) => ({
		closeStaleTickets: define(
			async (input: { olderThanDays: number }, { db, logger }) => {
				void db;
				logger.debug("closing stale tickets", input.olderThanDays);
				return { closed: 0 };
			},
		),
	}),
});

const createTicketingService =
	createFutonicServiceConstructor(ticketingDefinition);

// A service that does NOT declare storage must not expose `ctx.storage`.
const plainDefinition = defineService({
	id: "plain",
	dbSchema: { tables: {} },
	configSchema: type({}),
	endpoints: (defineEndpoint) => ({
		ping: defineEndpoint("/ping", { method: "GET" }, async (ctx) => {
			// @ts-expect-error storage is absent on services that don't declare it.
			void ctx.context.serviceCtx.storage;
			return { ok: true };
		}),
	}),
});
void plainDefinition;

// Wrap the generator so hosts build the tables by passing their own drizzle
// dialect module — the tables come back as the host's drizzle-orm types.
const ticketingDrizzleSchema = (
	dialect: DrizzleDialect,
	drizzle: DrizzleBuilders,
) => generateServiceDrizzleSchema(ticketingDefinition, dialect, drizzle);

/* IN HOST CODEBASE */

const ticketingService = createTicketingService({
	config: {
		configVarA: "something",
		oauthSecret: "dev-oauth-secret-with-at-least-32-chars",
	},
	database: { connection: new Database(":memory:"), provider: "sqlite" },
	baseUrl: "http://localhost/api/ticketing",
	identity: betterAuth(
		{
			api: { getSession: async () => null },
			$context: Promise.resolve({
				internalAdapter: { findUserById: async () => null },
			}),
		},
		{ signInUrl: "/login" },
	),
	// No `provider` given, so futonic backs storage with the DB-backed default;
	// it can't sign URLs, so `signingKey`/`baseUrl` are required and presigned
	// URLs point back at the service's own transfer route.
	storage: { signingKey: "dev-signing-key" },
});

// Drizzle tables for migrations, keyed and SQL-named by the service id.
const drizzleSchema = ticketingDrizzleSchema("sqlite", sqliteCore);

// HTTP entry point. The mount path comes from `baseUrl`.
const handler = ticketingService.createHandler();

// Typesafe client — typed from the service's router, called by method + path.
const client = createClient<typeof ticketingService.router>({
	baseURL: "http://localhost/api/ticketing",
});
const created = await client("@post/tickets", {
	body: { title: "Login broken", summary: "500 on submit" },
});

// Non-HTTP service method — context-free, strongly typed.
const closed = await ticketingService.serviceMethods.closeStaleTickets({
	olderThanDays: 30,
});

void handler;
void created;
void closed;
void drizzleSchema;
