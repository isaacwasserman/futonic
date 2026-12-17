import { afterAll, expect, test } from "bun:test";
import Provider from "oidc-provider";
import { fromNode, toNode } from "../oauth/bridge.js";
import { oidc } from "./oidc.js";

const users = new Set(["alice"]);
let handler: (request: Request) => Promise<Response> = async () =>
	new Response(null, { status: 503 });
const server = Bun.serve({ port: 0, fetch: (request) => handler(request) });
afterAll(() => server.stop(true));

const issuer = `http://localhost:${server.port}`;
const upstream = new Provider(issuer, {
	clients: [
		{
			client_id: "futonic",
			client_secret: "upstream-secret",
			redirect_uris: ["http://app.test/api/svc/auth/callback"],
			grant_types: ["authorization_code", "refresh_token"],
		},
	],
	features: { devInteractions: { enabled: false } },
	claims: { openid: ["sub"], email: ["email"] },
	findAccount: async (_ctx, sub) =>
		users.has(sub)
			? { accountId: sub, claims: () => ({ sub, email: `${sub}@x.test` }) }
			: undefined,
	interactions: {
		url: (_ctx, interaction) => `/interaction/${interaction.uid}`,
	},
	issueRefreshToken: async () => true,
	cookies: { keys: ["upstream"] },
});
const callback = upstream.callback();
handler = async (request) => {
	const url = new URL(request.url);
	const { req, res } = await toNode(request, url, "");
	if (url.pathname.startsWith("/interaction/")) {
		const details = await upstream.interactionDetails(req, res);
		const grant = new upstream.Grant({
			accountId: "alice",
			clientId: String(details.params.client_id),
		});
		grant.addOIDCScope(String(details.params.scope));
		await upstream.interactionFinished(
			req,
			res,
			{
				login: { accountId: "alice" },
				consent: { grantId: await grant.save() },
			},
			{ mergeWithLastSubmission: false },
		);
	} else {
		callback(req, res);
	}
	return fromNode(res);
};

const provider = oidc({
	issuer,
	clientId: "futonic",
	clientSecret: "upstream-secret",
	baseUrl: "http://app.test/api/svc",
	secret: "a-cookie-secret-with-at-least-32-chars",
});

function cookieJar() {
	const jar = new Map<string, string>();
	return {
		header: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
		take(response: Response) {
			for (const cookie of response.headers.getSetCookie()) {
				const [pair] = cookie.split(";");
				const index = pair.indexOf("=");
				jar.set(pair.slice(0, index), pair.slice(index + 1));
			}
		},
		get: (name: string) => jar.get(name),
	};
}

async function signIn() {
	const app = cookieJar();
	const browser = cookieJar();
	const start = await provider.signIn(
		new Request("http://app.test/api/svc/signin"),
		"http://app.test/api/svc/portal",
	);
	app.take(start);
	let location = start.headers.get("location") ?? "";
	while (location.startsWith(issuer) || location.startsWith("/")) {
		const response = await fetch(new URL(location, issuer), {
			headers: { cookie: browser.header() },
			redirect: "manual",
		});
		browser.take(response);
		location = response.headers.get("location") ?? "";
	}
	expect(location.startsWith("http://app.test/api/svc/auth/callback?")).toBe(
		true,
	);
	const route = provider.routes?.find((r) => r.path === "/auth/callback");
	const done = await route?.handler(
		new Request(location, { headers: { cookie: app.header() } }),
	);
	app.take(done as Response);
	expect(done?.headers.get("location")).toBe("http://app.test/api/svc/portal");
	return app;
}

test("sign-in sets a session cookie that identify reads", async () => {
	const app = await signIn();
	const identity = await provider.identify(
		new Request("http://app.test/api/svc/x", {
			headers: { cookie: app.header() },
		}),
	);
	expect(identity?.subject).toBe("alice");
	expect(identity?.email).toBe("alice@x.test");
	expect(
		(identity?.state as { refreshToken?: string }).refreshToken,
	).toBeString();

	const [iv, data] = (app.get("futonic_identity") ?? "").split(".");
	const flipped = data[0] === "A" ? "B" : "A";
	const tampered = `futonic_identity=${iv}.${flipped}${data.slice(1)}`;
	expect(
		await provider.identify(
			new Request("http://app.test/api/svc/x", {
				headers: { cookie: tampered },
			}),
		),
	).toBeNull();
});

test("refresh uses the upstream refresh token and fails for a removed user", async () => {
	const app = await signIn();
	const identity = await provider.identify(
		new Request("http://app.test/api/svc/x", {
			headers: { cookie: app.header() },
		}),
	);
	const refreshed = await provider.refresh("alice", identity?.state);
	expect(refreshed?.email).toBe("alice@x.test");

	users.delete("alice");
	expect(await provider.refresh("alice", refreshed?.state)).toBeNull();
	users.add("alice");
	expect(await provider.refresh("alice", undefined)).toBeNull();
});
