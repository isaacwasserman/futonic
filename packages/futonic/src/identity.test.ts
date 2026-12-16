import { expect, test } from "bun:test";
import { type } from "arktype";
import * as sqliteCore from "drizzle-orm/sqlite-core";
import { betterAuth, session } from "./adapters";
import type { ServiceExtension } from "./extension";
import type { Identity, IdentityProvider } from "./identity";
import {
	createFutonicServiceConstructor,
	defineService,
	generateServiceDrizzleSchema,
} from "./service";
import { createSqliteConnection } from "./test-helpers";

const alice: Identity = { subject: "alice", email: "a@x.test", claims: {} };

function fakeProvider(calls: { identify: number }): IdentityProvider {
	return session({
		identify: async (request) => {
			calls.identify++;
			return request.headers.get("x-user") === "alice" ? alice : null;
		},
		refresh: async () => alice,
		signInUrl: "https://host.test/login",
	});
}

const identityDefinition = defineService({
	id: "svc",
	dbSchema: { tables: {} },
	configSchema: type({ "blocked?": "string" }),
	identity: { enabled: true },
	access: (identity, config) => identity.subject !== config.blocked,
	endpoints: (defineEndpoint) => ({
		mine: defineEndpoint("/mine", { method: "GET" }, async (ctx) => ({
			subject: (await ctx.context.serviceCtx.authorize()).subject,
		})),
		me: defineEndpoint("/me", { method: "GET" }, async (ctx) => {
			const { identity } = ctx.context.serviceCtx;
			const first = await identity();
			const second = await identity();
			return { subject: first?.subject ?? null, same: first === second };
		}),
		ping: defineEndpoint("/ping", { method: "GET" }, async () => ({
			ok: true,
		})),
	}),
});

const createIdentityService =
	createFutonicServiceConstructor(identityDefinition);

function build(calls = { identify: 0 }) {
	const service = createIdentityService({
		config: {},
		database: { connection: createSqliteConnection(), provider: "sqlite" },
		identity: fakeProvider(calls),
	});
	return {
		calls,
		handler: service.createHandler({ basePath: "/api/svc", openApi: false }),
	};
}

test("an endpoint gets the identity once per request, only when it asks", async () => {
	const { calls, handler } = build();
	const me = await handler.handle(
		new Request("http://app.test/api/svc/me", {
			headers: { "x-user": "alice" },
		}),
	);
	expect(await me.json()).toEqual({ subject: "alice", same: true });
	expect(calls.identify).toBe(1);

	await handler.handle(new Request("http://app.test/api/svc/ping"));
	expect(calls.identify).toBe(1);

	const anonymous = await handler.handle(
		new Request("http://app.test/api/svc/me"),
	);
	expect(await anonymous.json()).toEqual({ subject: null, same: true });
});

test("authorize applies the service's access rule", async () => {
	const handlerFor = (blocked?: string) =>
		createIdentityService({
			config: blocked ? { blocked } : {},
			database: { connection: createSqliteConnection(), provider: "sqlite" },
			identity: fakeProvider({ identify: 0 }),
		}).createHandler({ basePath: "/api/svc" });
	const get = (blocked?: string, user?: string) =>
		handlerFor(blocked).handle(
			new Request("http://app.test/api/svc/mine", {
				headers: user ? { "x-user": user } : {},
			}),
		);
	expect(await (await get(undefined, "alice")).json()).toEqual({
		subject: "alice",
	});
	expect((await get()).status).toBe(401);
	expect((await get("alice", "alice")).status).toBe(403);
});

test("the mount path comes from baseUrl, and basePath must agree", async () => {
	const make = (baseUrl?: string) =>
		createIdentityService({
			config: {},
			database: { connection: createSqliteConnection(), provider: "sqlite" },
			baseUrl,
			identity: fakeProvider({ identify: 0 }),
		});
	const response = await make("http://app.test/api/svc/")
		.createHandler()
		.handle(new Request("http://app.test/api/svc/ping"));
	expect(await response.json()).toEqual({ ok: true });
	expect(() =>
		make("http://app.test/api/svc").createHandler({ basePath: "/other" }),
	).toThrow(/not the path of baseUrl/);
	expect(() => make().createHandler()).toThrow(/pass baseUrl/);
	expect(() => make("/api/svc")).toThrow(/"svc": baseUrl "\/api\/svc" must be/);
	expect(() => make("ftp://app.test/svc")).toThrow(/absolute http/);
});

test("two routes for the same method and path throw, whatever added them", () => {
	const make = (
		endpoints: Parameters<typeof defineService>[0]["endpoints"],
		extensions?: Parameters<typeof defineService>[0]["extensions"],
	) =>
		createFutonicServiceConstructor(
			defineService({
				id: "svc",
				dbSchema: { tables: {} },
				configSchema: type({}),
				identity: { enabled: true },
				extensions,
				endpoints,
			}),
		)({
			config: {},
			database: { connection: createSqliteConnection(), provider: "sqlite" },
			baseUrl: "http://app.test/api/svc",
			identity: fakeProvider({ identify: 0 }),
		}).createHandler();
	const noop = async () => null;

	expect(() =>
		make((defineEndpoint) => ({
			a: defineEndpoint("/items/:id", { method: "GET" }, noop),
			b: defineEndpoint("/items/:itemId", { method: ["POST", "GET"] }, noop),
		})),
	).toThrow(/two routes for GET \/items\/:itemId/);
	expect(() =>
		make((defineEndpoint) => ({
			signIn: defineEndpoint("/signin", { method: "*" }, noop),
		})),
	).toThrow(/two routes for GET \/signin/);
	expect(() =>
		make(
			(defineEndpoint) => ({
				whoami: defineEndpoint("/notes/whoami", { method: "GET" }, noop),
			}),
			(use) => [use(noteExtension)],
		),
	).toThrow(/two routes for GET \/notes\/whoami/);
	expect(() =>
		make((defineEndpoint) => ({
			futonicRoute0: defineEndpoint("/a", { method: "GET" }, noop),
			futonicRoute1: defineEndpoint("/b", { method: "GET" }, noop),
		})),
	).not.toThrow();
});

test("storage.baseUrl must match baseUrl", () => {
	const definition = defineService({
		id: "files",
		dbSchema: { tables: {} },
		configSchema: type({}),
		storage: { enabled: true },
		endpoints: () => ({}),
	});
	const make = (storageBaseUrl: string) =>
		createFutonicServiceConstructor(definition)({
			config: {},
			database: { connection: createSqliteConnection(), provider: "sqlite" },
			baseUrl: "http://app.test/api/files",
			storage: { signingKey: "k".repeat(32), baseUrl: storageBaseUrl },
		});
	expect(() => make("http://app.test/api/files/")).not.toThrow();
	expect(() => make("http://cdn.test/files")).toThrow(/Set only baseUrl/);
});

test("/signin redirects to the host, and keeps only a same-origin returnTo", async () => {
	const { handler } = build();
	const signIn = async (returnTo: string) => {
		const response = await handler.handle(
			new Request(
				`http://app.test/api/svc/signin?returnTo=${encodeURIComponent(returnTo)}`,
			),
		);
		expect(response.status).toBe(302);
		return new URL(response.headers.get("location") ?? "").searchParams.get(
			"returnTo",
		);
	};
	expect(await signIn("/api/svc/portal")).toBe(
		"http://app.test/api/svc/portal",
	);
	expect(await signIn("https://evil.test/steal")).toBe(
		"http://app.test/api/svc",
	);
	expect(await signIn("//evil.test/steal")).toBe("http://app.test/api/svc");
});

test("a service with identity needs a provider", () => {
	expect(() =>
		// @ts-expect-error identity is required when the service declares it
		createIdentityService({
			config: {},
			database: { connection: createSqliteConnection(), provider: "sqlite" },
		}),
	).toThrow(/IdentityProvider/);
});

test("services without identity have no ctx.identity", () => {
	defineService({
		id: "plain",
		dbSchema: { tables: {} },
		configSchema: type({}),
		endpoints: (defineEndpoint) => ({
			ping: defineEndpoint("/ping", { method: "GET" }, async (ctx) => {
				// @ts-expect-error identity is absent on services that don't declare it
				void ctx.context.serviceCtx.identity;
				return {};
			}),
		}),
	});
});

const noteExtension: ServiceExtension<
	"notes",
	{
		notes: {
			name: "notes";
			columns: { id: { type: "string"; primaryKey: true } };
		};
	},
	{ count: () => Promise<number> }
> = {
	name: "notes",
	tables: {
		notes: {
			name: "notes",
			columns: { id: { type: "string", primaryKey: true } },
		},
	},
	setup: ({ db, identity }) => ({
		routes: (basePath) => [
			{
				path: "/notes/whoami",
				method: "GET",
				handler: async (request) =>
					Response.json({
						basePath,
						subject: (await identity.identify(request))?.subject ?? null,
					}),
			},
		],
		api: {
			count: async () =>
				(await db.selectFrom("notes").selectAll().execute()).length,
		},
	}),
};

test("an extension adds tables, routes and an API", async () => {
	const definition = defineService({
		id: "svc",
		dbSchema: { tables: {} },
		configSchema: type({}),
		identity: { enabled: true },
		extensions: (use) => [use(noteExtension)],
		endpoints: () => ({}),
	});
	const schema = generateServiceDrizzleSchema(definition, "sqlite", sqliteCore);
	expect(Object.keys(schema)).toEqual(["svcNotes"]);

	const connection = createSqliteConnection();
	(connection as unknown as { exec: (sql: string) => void }).exec(
		"create table svc_notes (id text primary key)",
	);
	const service = createFutonicServiceConstructor(definition)({
		config: {},
		database: { connection, provider: "sqlite" },
		identity: fakeProvider({ identify: 0 }),
	});
	expect(await service.extensions.notes.count()).toBe(0);

	const response = await service.createHandler({ basePath: "/api/svc" }).handle(
		new Request("http://app.test/api/svc/notes/whoami", {
			headers: { "x-user": "alice" },
		}),
	);
	expect(await response.json()).toEqual({
		basePath: "/api/svc",
		subject: "alice",
	});
});

test("extensions need identity, and their tables must not collide", () => {
	expect(() =>
		createFutonicServiceConstructor(
			defineService({
				id: "svc",
				dbSchema: { tables: {} },
				configSchema: type({}),
				extensions: (use) => [use(noteExtension)],
				endpoints: () => ({}),
			}),
		),
	).toThrow(/identity/);
	expect(() =>
		createFutonicServiceConstructor(
			defineService({
				id: "svc",
				dbSchema: {
					tables: {
						notes: { name: "notes", columns: { id: { type: "string" } } },
					},
				},
				configSchema: type({}),
				identity: { enabled: true },
				extensions: (use) => [use(noteExtension)],
				endpoints: () => ({}),
			}),
		),
	).toThrow(/already has/);
});

test("betterAuth maps sessions and refreshes users", async () => {
	const users: Record<string, { id: string; email: string; banned?: boolean }> =
		{
			u1: { id: "u1", email: "u1@x.test" },
			u2: { id: "u2", email: "u2@x.test", banned: true },
		};
	const provider = betterAuth(
		{
			api: {
				getSession: async ({ headers }) => {
					const user = users[headers.get("x-user") ?? ""];
					return user ? { user } : null;
				},
			},
			$context: Promise.resolve({
				internalAdapter: { findUserById: async (id) => users[id] ?? null },
			}),
		},
		{ signInUrl: "/login", returnToParam: "callbackURL" },
	);
	const request = (user: string) =>
		new Request("http://app.test/x", { headers: { "x-user": user } });

	expect((await provider.identify(request("u1")))?.email).toBe("u1@x.test");
	expect(await provider.identify(request("u2"))).toBeNull();
	expect(await provider.identify(request("nobody"))).toBeNull();
	expect((await provider.refresh("u1"))?.subject).toBe("u1");
	expect(await provider.refresh("u2")).toBeNull();
	expect(await provider.refresh("gone")).toBeNull();

	const signIn = await provider.signIn(request("u1"), "http://app.test/back");
	expect(signIn.headers.get("location")).toBe(
		"http://app.test/login?callbackURL=http%3A%2F%2Fapp.test%2Fback",
	);
});
