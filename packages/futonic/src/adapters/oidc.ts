/** An identity provider for a host that is a remote OpenID Connect provider. */

import * as oauth from "oauth4webapi";
import {
	type Identity,
	type RefreshableIdentityProvider,
	sameOriginUrl,
} from "../identity.js";
import { basePathOf } from "../internal.js";
import { createSealer, readCookie, serializeCookie } from "./seal.js";

export type OidcIdentityOptions = {
	/** The host's issuer URL. */
	issuer: string;
	clientId: string;
	clientSecret: string;
	/** Public URL of the service mount, for example `https://app.example.com/api/barnacle`. */
	baseUrl: string;
	/** Key for the session cookie; at least 32 characters. */
	secret: string;
	/** Defaults to `openid email profile offline_access`. */
	scopes?: string[];
	/** Session lifetime in seconds. Defaults to 8 hours. */
	sessionTtl?: number;
	/** Defaults to `futonic_identity`. */
	cookieName?: string;
	/** Extra authorization request parameters, for example `{ prompt: "consent" }`. */
	authorizationParams?: Record<string, string>;
};

type Session = {
	claims: Record<string, unknown>;
	refreshToken?: string;
	exp: number;
};

type Flow = {
	verifier: string;
	state: string;
	nonce: string;
	returnTo: string;
};

type RefreshState = { refreshToken?: string };

const FLOW_TTL = 600;
const CALLBACK_PATH = "/auth/callback";

function identityFrom(
	claims: Record<string, unknown>,
	refreshToken: string | undefined,
): Identity {
	return {
		subject: String(claims.sub),
		email: typeof claims.email === "string" ? claims.email : undefined,
		name: typeof claims.name === "string" ? claims.name : undefined,
		claims,
		state: { refreshToken } satisfies RefreshState,
	};
}

export function oidc(
	options: OidcIdentityOptions,
): RefreshableIdentityProvider {
	const issuer = new URL(options.issuer);
	const baseUrl = options.baseUrl.replace(/\/+$/, "");
	const basePath = basePathOf(baseUrl) || "/";
	const redirectUri = `${baseUrl}${CALLBACK_PATH}`;
	const secure = baseUrl.startsWith("https:");
	const cookieName = options.cookieName ?? "futonic_identity";
	const flowCookie = `${cookieName}_flow`;
	const sessionTtl = options.sessionTtl ?? 8 * 60 * 60;
	const scopes = options.scopes ?? [
		"openid",
		"email",
		"profile",
		"offline_access",
	];
	const sealer = createSealer(options.secret);
	const client: oauth.Client = { client_id: options.clientId };
	const clientAuth = oauth.ClientSecretPost(options.clientSecret);
	const httpOptions = {
		[oauth.allowInsecureRequests]: issuer.protocol === "http:",
	};

	let discovered: Promise<oauth.AuthorizationServer> | undefined;
	const server = () => {
		discovered ??= oauth
			.discoveryRequest(issuer, { ...httpOptions, algorithm: "oidc" })
			.then((response) => oauth.processDiscoveryResponse(issuer, response))
			.catch((error) => {
				discovered = undefined;
				throw error;
			});
		return discovered;
	};

	const redirect = (location: string, cookies: string[]) => {
		const headers = new Headers({ location });
		for (const cookie of cookies) headers.append("set-cookie", cookie);
		return new Response(null, { status: 302, headers });
	};

	const userInfo = async (
		as: oauth.AuthorizationServer,
		subject: string,
		accessToken: string,
	): Promise<Record<string, unknown>> => {
		if (!as.userinfo_endpoint) return { sub: subject };
		return (await oauth.processUserInfoResponse(
			as,
			client,
			subject,
			await oauth.userInfoRequest(as, client, accessToken, httpOptions),
		)) as Record<string, unknown>;
	};

	const signIn = async (_request: Request, returnTo: string) => {
		const as = await server();
		if (!as.authorization_endpoint) {
			throw new Error(`${options.issuer} has no authorization endpoint.`);
		}
		const flow: Flow = {
			verifier: oauth.generateRandomCodeVerifier(),
			state: oauth.generateRandomState(),
			nonce: oauth.generateRandomNonce(),
			returnTo,
		};
		const url = new URL(as.authorization_endpoint);
		url.search = new URLSearchParams({
			client_id: options.clientId,
			response_type: "code",
			redirect_uri: redirectUri,
			scope: scopes.join(" "),
			state: flow.state,
			nonce: flow.nonce,
			code_challenge: await oauth.calculatePKCECodeChallenge(flow.verifier),
			code_challenge_method: "S256",
			...options.authorizationParams,
		}).toString();
		return redirect(url.href, [
			serializeCookie(flowCookie, await sealer.seal(flow, "flow"), {
				path: `${basePath === "/" ? "" : basePath}${CALLBACK_PATH}`,
				maxAge: FLOW_TTL,
				secure,
			}),
		]);
	};

	const callback = async (request: Request): Promise<Response> => {
		const flow = await sealer.unseal<Flow>(
			readCookie(request, flowCookie),
			"flow",
		);
		if (!flow)
			return new Response("Sign-in expired. Try again.", { status: 400 });
		const as = await server();
		const params = oauth.validateAuthResponse(
			as,
			client,
			new URL(request.url).searchParams,
			flow.state,
		);
		const tokens = await oauth.processAuthorizationCodeResponse(
			as,
			client,
			await oauth.authorizationCodeGrantRequest(
				as,
				client,
				clientAuth,
				params,
				redirectUri,
				flow.verifier,
				httpOptions,
			),
			{ expectedNonce: flow.nonce, requireIdToken: true },
		);
		const idToken = oauth.getValidatedIdTokenClaims(tokens) as Record<
			string,
			unknown
		>;
		const claims = {
			...idToken,
			...(await userInfo(as, String(idToken.sub), tokens.access_token)),
		};
		const session: Session = {
			claims,
			refreshToken: tokens.refresh_token,
			exp: Math.floor(Date.now() / 1000) + sessionTtl,
		};
		return redirect(sameOriginUrl(flow.returnTo, baseUrl, baseUrl), [
			serializeCookie(cookieName, await sealer.seal(session, "session"), {
				path: basePath,
				maxAge: sessionTtl,
				secure,
			}),
			serializeCookie(flowCookie, "", {
				path: `${basePath === "/" ? "" : basePath}${CALLBACK_PATH}`,
				maxAge: 0,
				secure,
			}),
		]);
	};

	const identify = async (request: Request): Promise<Identity | null> => {
		const session = await sealer.unseal<Session>(
			readCookie(request, cookieName),
			"session",
		);
		if (!session || session.exp <= Date.now() / 1000) return null;
		return identityFrom(session.claims, session.refreshToken);
	};

	const refresh = async (
		subject: string,
		state?: unknown,
	): Promise<Identity | null> => {
		const refreshToken = (state as RefreshState | undefined)?.refreshToken;
		if (!refreshToken) return null;
		const as = await server();
		let tokens: oauth.TokenEndpointResponse;
		try {
			tokens = await oauth.processRefreshTokenResponse(
				as,
				client,
				await oauth.refreshTokenGrantRequest(
					as,
					client,
					clientAuth,
					refreshToken,
					httpOptions,
				),
			);
		} catch (error) {
			if (
				error instanceof oauth.ResponseBodyError &&
				error.error === "invalid_grant"
			) {
				return null;
			}
			throw error;
		}
		return identityFrom(
			await userInfo(as, subject, tokens.access_token),
			tokens.refresh_token ?? refreshToken,
		);
	};

	return {
		identify,
		signIn,
		refresh,
		routes: [{ path: CALLBACK_PATH, method: "GET", handler: callback }],
	};
}
