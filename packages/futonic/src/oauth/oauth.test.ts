import { expect, test } from "bun:test";
import { type } from "arktype";
import type { APIError } from "better-call";
import { session } from "../adapters/index.js";
import type { Identity } from "../identity.js";
import { createFutonicServiceConstructor, defineService } from "../service.js";
import { createSqliteConnection } from "../test-helpers.js";
import { oauthServer } from "./index.js";

const ORIGIN = "http://app.test";
const BASE = `${ORIGIN}/api/svc`;
const REDIRECT = "http://127.0.0.1:7777/callback";

const definition = defineService({
	id: "svc",
	dbSchema: { tables: {} },
	configSchema: type({ secret: "string", blocked: "string[]" }),
	identity: { enabled: true },
	access: (identity, config) => !config.blocked.includes(identity.subject),
	extensions: (use) => [
		use(
			oauthServer({
				resources: {
					"/mcp": { name: "Test MCP", scopes: ["read"] },
					"/other": {},
				},
				settings: (config) => ({ secret: config.secret }),
			}),
		),
	],
	endpoints: (defineEndpoint) => ({
		mcp: defineEndpoint(
			"/mcp",
			{ method: ["GET", "POST"], disableBody: true, requireRequest: true },
			async (ctx) => {
				const { oauth } = ctx.context.serviceCtx.extensions;
				const { identity } = await oauth.authorize(ctx.request, "/mcp");
				return Response.json({
					subject: identity.subject,
					body: await ctx.request.text(),
				});
			},
		),
	}),
});

defineService({
	id: "typed",
	dbSchema: { tables: {} },
	configSchema: type({ secret: "string" }),
	identity: { enabled: true },
	extensions: (use) => [
		use(
			oauthServer({
				resources: { "/mcp": {} },
				// @ts-expect-error the config has no such key
				settings: (config) => ({ secret: config.missing }),
			}),
		),
	],
	endpoints: (defineEndpoint) => ({
		mcp: defineEndpoint(
			"/mcp",
			{ method: "GET", requireRequest: true },
			async (ctx) => {
				await ctx.context.serviceCtx.extensions.oauth.authorize(
					ctx.request,
					// @ts-expect-error not a resource of this service
					"/nope",
				);
				return null;
			},
		),
	}),
});

defineService({
	id: "wrongconfig",
	dbSchema: { tables: {} },
	configSchema: type({ secret: "string" }),
	identity: { enabled: true },
	extensions: (use) => [
		use(
			// @ts-expect-error the extension's config type is not the service's
			oauthServer<{ other: string }, { "/x": object }>({
				resources: { "/x": {} },
				settings: (config) => ({ secret: config.other }),
			}),
		),
	],
	endpoints: () => ({}),
});

function query({ connection }: Setup, sql: string) {
	return (
		connection as unknown as {
			prepare: (sql: string) => { all: () => Record<string, string>[] };
		}
	)
		.prepare(sql)
		.all();
}

async function rejection(promise: Promise<unknown>): Promise<APIError> {
	try {
		await promise;
	} catch (error) {
		return error as APIError;
	}
	throw new Error("expected a rejection");
}

function setup() {
	const users = new Set(["alice", "bob"]);
	const refreshStates: unknown[] = [];
	const connection = createSqliteConnection();
	const exec = (sql: string) =>
		(connection as unknown as { exec: (sql: string) => void }).exec(sql);
	exec(`create table svc_oauth_records (key text primary key, model text not null,
		payload text not null, grant_id text, uid text, user_code text, expires_at integer,
		consumed_at integer)`);
	exec(`create table svc_oauth_identities (subject text primary key, identity text not null,
		state text, updated_at integer not null)`);
	const service = createFutonicServiceConstructor(definition)({
		config: {
			secret: "an-oauth-secret-with-at-least-32-chars",
			blocked: ["bob"],
		},
		database: { connection, provider: "sqlite" },
		baseUrl: BASE,
		identity: session({
			identify: async (request) => {
				const user = /user=(\w+)/.exec(
					request.headers.get("cookie") ?? "",
				)?.[1];
				return user && users.has(user)
					? { subject: user, claims: {}, state: `upstream-${user}` }
					: null;
			},
			refresh: async (subject, state) => {
				refreshStates.push(state);
				return users.has(subject)
					? { subject, claims: { refreshed: true }, state: "rotated" }
					: null;
			},
			signInUrl: `${ORIGIN}/login`,
		}),
	});
	const handler = service.createHandler({ openApi: false });
	return { users, refreshStates, connection, service, handler };
}

type Setup = ReturnType<typeof setup>;

async function register({ handler }: Setup) {
	const response = await handler.handle(
		new Request(`${BASE}/oauth/reg`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Test <Client>",
				redirect_uris: [REDIRECT],
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			}),
		}),
	);
	expect(response.status).toBe(201);
	return (await response.json()).client_id as string;
}

/** Follows redirects inside the app like a browser; returns the first page or outside URL. */
async function browse(
	{ handler }: Setup,
	jar: Map<string, string>,
	url: string,
	init: RequestInit = {},
): Promise<{ url: string; response: Response }> {
	let current = url;
	let request = init;
	for (let hops = 0; hops < 10; hops++) {
		if (!current.startsWith(BASE))
			return { url: current, response: new Response() };
		const headers = new Headers(request.headers);
		headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
		const response = await handler.handle(
			new Request(current, { ...request, headers }),
		);
		for (const cookie of response.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const index = pair.indexOf("=");
			jar.set(pair.slice(0, index), pair.slice(index + 1));
		}
		const location = response.headers.get("location");
		if (!location) return { url: current, response };
		current = new URL(location, current).href;
		request = {};
	}
	throw new Error("too many redirects");
}

async function authorize(app: Setup, clientId: string, user: string) {
	const verifier = crypto.randomUUID() + crypto.randomUUID();
	const challenge = new Bun.CryptoHasher("sha256")
		.update(verifier)
		.digest("base64url");
	const url = new URL(`${BASE}/oauth/auth`);
	url.search = new URLSearchParams({
		client_id: clientId,
		response_type: "code",
		redirect_uri: REDIRECT,
		code_challenge: challenge,
		code_challenge_method: "S256",
		scope: "read",
		resource: `${BASE}/mcp`,
		state: "xyz",
	}).toString();

	const jar = new Map<string, string>();
	const toLogin = await browse(app, jar, url.href);
	expect(toLogin.url.startsWith(`${ORIGIN}/login?returnTo=`)).toBe(true);
	const returnTo = new URL(toLogin.url).searchParams.get("returnTo") ?? "";

	jar.set("user", user);
	const consent = await browse(app, jar, returnTo);
	return { verifier, jar, consent };
}

async function token(app: Setup, params: Record<string, string>) {
	const response = await app.handler.handle(
		new Request(`${BASE}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(params),
		}),
	);
	return { status: response.status, body: await response.json() };
}

async function signInAndGetTokens(app: Setup) {
	const clientId = await register(app);
	const { verifier, jar, consent } = await authorize(app, clientId, "alice");
	const page = await consent.response.text();
	expect(page).toContain("Test &lt;Client&gt;");
	expect(page).toContain("Test MCP");

	const done = await browse(app, jar, consent.url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: "decision=allow",
	});
	const callback = new URL(done.url);
	expect(callback.origin + callback.pathname).toBe(REDIRECT);
	expect(callback.searchParams.get("state")).toBe("xyz");

	const tokens = await token(app, {
		grant_type: "authorization_code",
		code: callback.searchParams.get("code") ?? "",
		code_verifier: verifier,
		redirect_uri: REDIRECT,
		client_id: clientId,
		resource: `${BASE}/mcp`,
	});
	expect(tokens.status).toBe(200);
	return { clientId, tokens: tokens.body };
}

const bearer = (value: string) =>
	new Request(`${BASE}/mcp`, { headers: { authorization: `Bearer ${value}` } });

test("serves protected resource and authorization server metadata", async () => {
	const { handler } = setup();
	for (const path of [
		"/.well-known/oauth-protected-resource/api/svc/mcp",
		"/api/svc/.well-known/oauth-protected-resource/mcp",
	]) {
		const response = await handler.handle(new Request(`${ORIGIN}${path}`));
		expect(await response.json()).toMatchObject({
			resource: `${BASE}/mcp`,
			authorization_servers: [`${BASE}/oauth`],
			scopes_supported: ["read"],
		});
	}
	const preflight = await handler.handle(
		new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/svc/mcp`, {
			method: "OPTIONS",
		}),
	);
	expect(preflight.status).toBe(204);
	expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
	const metadata = await handler.handle(
		new Request(
			`${ORIGIN}/.well-known/oauth-authorization-server/api/svc/oauth`,
		),
	);
	const body = await metadata.json();
	expect(body.issuer).toBe(`${BASE}/oauth`);
	expect(body.registration_endpoint).toBe(`${BASE}/oauth/reg`);
	expect(body.code_challenge_methods_supported).toEqual(["S256"]);
});

test("an endpoint serves a protected resource through ctx.extensions", async () => {
	const app = setup();
	const { tokens } = await signInAndGetTokens(app);
	const call = (headers: Record<string, string>) =>
		app.handler.handle(
			new Request(`${BASE}/mcp`, {
				method: "POST",
				headers,
				body: '{"jsonrpc":"2.0"}',
			}),
		);

	const ok = await call({ authorization: `Bearer ${tokens.access_token}` });
	expect(await ok.json()).toEqual({
		subject: "alice",
		body: '{"jsonrpc":"2.0"}',
	});

	const anonymous = await call({});
	expect(anonymous.status).toBe(401);
	expect(anonymous.headers.get("www-authenticate")).toContain(
		"resource_metadata=",
	);
});

test("DCR, sign-in, consent, code, token and bearer checks", async () => {
	const app = setup();
	const { tokens } = await signInAndGetTokens(app);
	const oauth = app.service.extensions.oauth;

	const ok = await oauth.authorize(bearer(tokens.access_token), "/mcp");
	expect(ok.identity).toEqual({ subject: "alice", claims: {} });
	expect(ok.scopes).toEqual(["read"]);

	const wrongAudience = await rejection(
		oauth.authorize(bearer(tokens.access_token), "/other"),
	);
	expect(wrongAudience.statusCode).toBe(401);

	const missing = await rejection(
		oauth.authorize(new Request(`${BASE}/mcp`), "/mcp"),
	);
	expect(new Headers(missing.headers).get("www-authenticate")).toBe(
		`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", scope="read"`,
	);
	expect(
		(await rejection(oauth.authorize(bearer("nope"), "/mcp"))).statusCode,
	).toBe(401);

	const scope = await rejection(
		oauth.authorize(bearer(tokens.access_token), "/mcp", ["write"]),
	);
	expect(scope.statusCode).toBe(403);
	expect(new Headers(scope.headers).get("www-authenticate")).toContain(
		'error="insufficient_scope"',
	);

	const rows = query(app, "select key, payload from svc_oauth_records");
	const stored = JSON.stringify(rows);
	expect(stored).not.toContain(tokens.access_token);
	expect(stored).not.toContain(tokens.refresh_token);

	const identities = query(app, "select state from svc_oauth_identities");
	expect(identities).toHaveLength(1);
	expect(JSON.stringify(identities)).not.toContain("upstream-alice");
});

test("refresh checks the user again", async () => {
	const app = setup();
	const { clientId, tokens } = await signInAndGetTokens(app);

	const refreshed = await token(app, {
		grant_type: "refresh_token",
		refresh_token: tokens.refresh_token,
		client_id: clientId,
	});
	expect(refreshed.status).toBe(200);
	expect(refreshed.body.refresh_token).not.toBe(tokens.refresh_token);
	expect(app.refreshStates).toEqual(["upstream-alice"]);
	const after = await app.service.extensions.oauth.authorize(
		bearer(refreshed.body.access_token),
		"/mcp",
	);
	expect(after.identity.claims).toEqual({ refreshed: true });

	app.users.delete("alice");
	const denied = await token(app, {
		grant_type: "refresh_token",
		refresh_token: refreshed.body.refresh_token,
		client_id: clientId,
	});
	expect(denied.status).toBe(400);
	expect(denied.body.error).toBe("invalid_grant");
	expect(app.refreshStates).toEqual(["upstream-alice", "rotated"]);
});

test("a reused refresh token revokes the grant", async () => {
	const app = setup();
	const { clientId, tokens } = await signInAndGetTokens(app);
	const refresh = (refreshToken: string) =>
		token(app, {
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: clientId,
		});

	const first = await refresh(tokens.refresh_token);
	expect(first.status).toBe(200);
	const reused = await refresh(tokens.refresh_token);
	expect(reused.body.error).toBe("invalid_grant");
	expect(app.refreshStates).toEqual(["upstream-alice"]);
	expect((await refresh(first.body.refresh_token)).body.error).toBe(
		"invalid_grant",
	);
});

test("a user without access gets access_denied", async () => {
	const app = setup();
	const clientId = await register(app);
	const { consent } = await authorize(app, clientId, "bob");
	const callback = new URL(consent.url);
	expect(callback.origin + callback.pathname).toBe(REDIRECT);
	expect(callback.searchParams.get("error")).toBe("access_denied");
});

test("deny on the consent page gives access_denied", async () => {
	const app = setup();
	const clientId = await register(app);
	const { jar, consent } = await authorize(app, clientId, "alice");
	const done = await browse(app, jar, consent.url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: "decision=deny",
	});
	expect(new URL(done.url).searchParams.get("error")).toBe("access_denied");
});

test("the consent page shows each requested scope one time", async () => {
	const app = setup();
	const clientId = await register(app);
	const { consent } = await authorize(app, clientId, "alice");
	const page = await consent.response.text();
	expect(page.match(/<code>read<\/code>/g)).toHaveLength(1);
});

test("oauthServer needs an identity provider with refresh", () => {
	expect(() =>
		createFutonicServiceConstructor(definition)({
			config: { secret: "an-oauth-secret-with-at-least-32-chars", blocked: [] },
			database: { connection: createSqliteConnection(), provider: "sqlite" },
			baseUrl: BASE,
			identity: session({
				identify: async () => null,
				signInUrl: `${ORIGIN}/login`,
			}),
		}),
	).toThrow(/refresh\(\)/);
});

test("settings that return null keep the server off", async () => {
	const off = defineService({
		id: "off",
		dbSchema: { tables: {} },
		configSchema: type({}),
		identity: { enabled: true },
		extensions: (use) => [
			use(oauthServer({ resources: { "/mcp": {} }, settings: () => null })),
		],
		endpoints: (defineEndpoint) => ({
			mcp: defineEndpoint(
				"/mcp",
				{ method: "POST", disableBody: true, requireRequest: true },
				async (ctx) => {
					await ctx.context.serviceCtx.extensions.oauth.authorize(
						ctx.request,
						"/mcp",
					);
					return Response.json({});
				},
			),
		}),
	});
	const handler = createFutonicServiceConstructor(off)({
		config: {},
		database: { connection: createSqliteConnection(), provider: "sqlite" },
		baseUrl: BASE,
		identity: session({ identify: async () => null, signInUrl: "/login" }),
	}).createHandler({ openApi: false });
	const mcp = await handler.handle(
		new Request(`${BASE}/mcp`, { method: "POST" }),
	);
	expect(mcp.status).toBe(404);
	const metadata = await handler.handle(
		new Request(`${BASE}/.well-known/oauth-authorization-server/api/svc/oauth`),
	);
	expect(metadata.status).toBe(404);
});

test("a client can register with the resource scopes it was told about", async () => {
	const { handler } = setup();
	const response = await handler.handle(
		new Request(`${BASE}/oauth/reg`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Scoped",
				redirect_uris: [REDIRECT],
				token_endpoint_auth_method: "none",
				scope: "read",
			}),
		}),
	);
	expect(response.status).toBe(201);
	const metadata = await handler.handle(
		new Request(
			`${ORIGIN}/.well-known/oauth-authorization-server/api/svc/oauth`,
		),
	);
	expect((await metadata.json()).scopes_supported).toContain("read");
});
