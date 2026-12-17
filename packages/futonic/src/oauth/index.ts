/**
 * Makes a service an OAuth authorization server for external clients (such as
 * MCP clients). The host stays the identity provider. Node only.
 */

import {
	createECDH,
	createHash,
	createPrivateKey,
	hkdfSync,
} from "node:crypto";
import { APIError } from "better-call";
import type { Kysely } from "kysely";
import Provider, {
	type Account,
	type Configuration,
	type FindAccount,
	type JWK,
	errors,
	interactionPolicy,
} from "oidc-provider";
import { type Sealer, createSealer } from "../adapters/seal.js";
import type {
	ExtensionMethod,
	ExtensionRoute,
	ServiceExtension,
} from "../extension.js";
import type { Identity } from "../identity.js";
import { assertSecret, basePathOf, toBase64Url } from "../internal.js";
import { createAdapterFactory } from "./adapter.js";
import { fromNode, toNode } from "./bridge.js";
import { consentPage, errorPage } from "./pages.js";
import { OAUTH_TABLES, type OAuthDB } from "./tables.js";

export type OAuthServerSettings = {
	/** Key material for cookies and signing keys; at least 32 characters. Keep it stable. */
	secret: string;
	/** Seconds. Defaults to 1 hour; a removed user keeps access for at most this long. */
	accessTokenTtl?: number;
	/** Seconds. Defaults to 30 days. */
	refreshTokenTtl?: number;
};

export type OAuthResource = {
	/** Shown on the consent page and in the protected resource metadata. */
	name?: string;
	scopes?: string[];
};

export type OAuthServerOptions<
	TConfig,
	TResources extends Record<string, OAuthResource>,
> = {
	/** Protected resources, keyed by their path under the service mount (for example `/mcp`). */
	resources: TResources;
	/**
	 * Reads the host's settings from the service's validated config. Return
	 * null to keep the server off: it then serves no routes, and `authorize`
	 * throws 404.
	 */
	settings: (config: TConfig) => OAuthServerSettings | null;
};

export type OAuthAuthorization = {
	identity: Identity;
	clientId: string;
	scopes: string[];
};

export type OAuthServerApi<TPath extends string = string> = {
	/**
	 * Checks the bearer token of a request to the resource at `resourcePath`.
	 * Throws a 401 (or a 403 when `requiredScopes` are missing) with the
	 * `WWW-Authenticate` challenge that OAuth clients follow.
	 */
	authorize: (
		request: Request,
		resourcePath: TPath,
		requiredScopes?: string[],
	) => Promise<OAuthAuthorization>;
};

const METADATA_METHODS: ExtensionMethod[] = ["GET", "OPTIONS"];

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, OPTIONS",
	"access-control-allow-headers":
		"authorization, content-type, mcp-protocol-version",
};

const preflight = () => new Response(null, { status: 204, headers: CORS });

/** RFC 7638 thumbprint over the key's required members. */
function thumbprint(jwk: JWK, members: (keyof JWK)[]): string {
	const required = Object.fromEntries(members.map((m) => [m, jwk[m]]));
	return toBase64Url(
		createHash("sha256").update(JSON.stringify(required)).digest(),
	);
}

/** Every key comes from the one secret, so all instances of the host agree. */
function deriveKeys(secret: string) {
	assertSecret(secret, "The OAuth secret");
	const derive = (info: string) =>
		Buffer.from(hkdfSync("sha256", secret, "", `futonic oauth ${info}`, 32));

	const ecSeed = derive("signing es256");
	const ecdh = createECDH("prime256v1");
	ecdh.setPrivateKey(ecSeed);
	const point = ecdh.getPublicKey();
	const ec: JWK = {
		kty: "EC",
		crv: "P-256",
		x: toBase64Url(point.subarray(1, 33)),
		y: toBase64Url(point.subarray(33)),
		d: toBase64Url(ecSeed),
	};
	const ed = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			derive("signing"),
		]),
		format: "der",
		type: "pkcs8",
	}).export({ format: "jwk" }) as JWK;

	return {
		cookieKey: derive("cookies").toString("hex"),
		stateSealer: createSealer(derive("identity state").toString("hex")),
		jwks: [
			{
				...ec,
				alg: "ES256",
				use: "sig",
				kid: thumbprint(ec, ["crv", "kty", "x", "y"]),
			},
			{
				...ed,
				alg: "EdDSA",
				use: "sig",
				kid: thumbprint(ed, ["crv", "kty", "x"]),
			},
		],
	};
}

/** Identity snapshots for token holders; the refresh state is encrypted. */
function createIdentityStore(db: Kysely<OAuthDB>, sealer: Sealer) {
	const purpose = (subject: string) => `oauth identity state ${subject}`;
	const row = (subject: string) =>
		db
			.selectFrom("oauthIdentities")
			.selectAll()
			.where("subject", "=", subject)
			.executeTakeFirst();
	return {
		async load(
			subject: string,
		): Promise<{ identity: Identity; state: unknown } | null> {
			const stored = await row(subject);
			if (!stored) return null;
			return {
				identity: JSON.parse(stored.identity) as Identity,
				state:
					(await sealer.unseal(stored.state, purpose(stored.subject))) ??
					undefined,
			};
		},
		/** An identity without `state` keeps the state that is stored. */
		async save({ state, ...identity }: Identity): Promise<void> {
			const sealedState =
				state === undefined
					? ((await row(identity.subject))?.state ?? null)
					: await sealer.seal(state, purpose(identity.subject));
			await db.transaction().execute(async (trx) => {
				await trx
					.deleteFrom("oauthIdentities")
					.where("subject", "=", identity.subject)
					.execute();
				await trx
					.insertInto("oauthIdentities")
					.values({
						subject: identity.subject,
						identity: JSON.stringify(identity),
						state: sealedState,
						updatedAt: Math.floor(Date.now() / 1000),
					})
					.execute();
			});
		},
		async remove(subject: string): Promise<void> {
			await db
				.deleteFrom("oauthIdentities")
				.where("subject", "=", subject)
				.execute();
		},
	};
}

function accountOf(identity: Identity): Account {
	return {
		accountId: identity.subject,
		claims: () => ({
			sub: identity.subject,
			...(identity.email ? { email: identity.email } : {}),
			...(identity.name ? { name: identity.name } : {}),
		}),
	};
}

/**
 * Pass it through the service's `use`, which gives it the config type:
 * `extensions: (use) => [use(oauthServer({ ... }))]`.
 */
export function oauthServer<
	TConfig,
	const TResources extends Record<string, OAuthResource>,
>(
	options: OAuthServerOptions<TConfig, TResources>,
): ServiceExtension<
	"oauth",
	typeof OAUTH_TABLES,
	OAuthServerApi<keyof TResources & string>,
	TConfig
> {
	return {
		name: "oauth",
		tables: OAUTH_TABLES,
		setup: (runtime) => {
			const settings = options.settings(runtime.config);
			if (!settings) {
				return {
					api: {
						authorize: async () => {
							throw new APIError("NOT_FOUND");
						},
					},
				};
			}
			const { identity, baseUrl } = runtime;
			if (!baseUrl) {
				throw new Error(
					`Service "${runtime.serviceId}" uses oauthServer, which needs the baseUrl option.`,
				);
			}
			if (!identity.refresh) {
				throw new Error(
					`Service "${runtime.serviceId}" uses oauthServer, which needs an identity provider with refresh().`,
				);
			}
			const refresh = identity.refresh.bind(identity);
			const basePath = basePathOf(baseUrl);
			const issuer = `${baseUrl}/oauth`;
			const issuerPath = `${basePath}/oauth`;
			const db = runtime.db as Kysely<OAuthDB>;
			const { cookieKey, stateSealer, jwks } = deriveKeys(settings.secret);
			const identities = createIdentityStore(db, stateSealer);
			const allowed = runtime.access;
			const accessTokenTtl = settings.accessTokenTtl ?? 60 * 60;
			const refreshTokenTtl = settings.refreshTokenTtl ?? 30 * 24 * 60 * 60;

			const resources = new Map(
				Object.entries(options.resources).map(([path, resource]) => [
					`${baseUrl}${path}`,
					{ path, ...resource },
				]),
			);
			const onlyResource =
				resources.size === 1 ? [...resources.keys()][0] : undefined;

			const findAccount: FindAccount = async (_ctx, sub, token) => {
				const stored = await identities.load(sub);
				if (!stored) return undefined;
				// A reused refresh token must reach the provider's reuse check, which revokes the grant.
				if (
					token?.kind !== "RefreshToken" ||
					(token as { consumed?: unknown }).consumed
				) {
					return accountOf(stored.identity);
				}
				const fresh = await refresh(sub, stored.state);
				if (!fresh || fresh.subject !== sub) {
					await identities.remove(sub);
					return undefined;
				}
				if (!(await allowed(fresh))) return undefined;
				await identities.save(fresh);
				return accountOf(fresh);
			};

			const policy = interactionPolicy.base();
			policy
				.get("consent")
				?.checks.add(
					new interactionPolicy.Check(
						"futonic_consent",
						"each authorization needs the user's consent",
						(ctx) =>
							ctx.oidc.result?.consent
								? interactionPolicy.Check.NO_NEED_TO_PROMPT
								: interactionPolicy.Check.REQUEST_PROMPT,
					),
				);

			const configuration: Configuration = {
				adapter: createAdapterFactory(db),
				findAccount,
				cookies: { keys: [cookieKey] },
				jwks: { keys: jwks },
				enabledJWA: { idTokenSigningAlgValues: ["ES256", "EdDSA"] },
				clientDefaults: {
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
					token_endpoint_auth_method: "none",
					id_token_signed_response_alg: "ES256",
				},
				clientBasedCORS: (_ctx, origin, client) =>
					origin !== "null" &&
					client.redirectUris?.some(
						(uri) => URL.parse(uri)?.origin === origin,
					) === true,
				features: {
					devInteractions: { enabled: false },
					dPoP: { enabled: false },
					registration: { enabled: true },
					revocation: { enabled: true },
					resourceIndicators: {
						enabled: true,
						defaultResource: (_ctx, _client, oneOf) =>
							oneOf ?? onlyResource ?? [],
						useGrantedResource: () => true,
						getResourceServerInfo: (_ctx, indicator) => {
							const resource = resources.get(indicator);
							if (!resource) throw new errors.InvalidTarget();
							return {
								scope: (resource.scopes ?? []).join(" "),
								audience: indicator,
								accessTokenFormat: "opaque",
								accessTokenTTL: accessTokenTtl,
							};
						},
					},
				},
				pkce: { required: () => true },
				responseTypes: ["code"],
				// Clients send the resource scopes in registration, as the challenge and metadata advertise them.
				scopes: [
					...new Set([
						"openid",
						"offline_access",
						...Object.values(options.resources).flatMap(
							(resource) => resource.scopes ?? [],
						),
					]),
				],
				rotateRefreshToken: true,
				issueRefreshToken: async (_ctx, client) =>
					client.grantTypeAllowed("refresh_token"),
				expiresWithSession: async () => false,
				interactions: {
					policy,
					url: (_ctx, interaction) =>
						`${issuerPath}/interaction/${interaction.uid}`,
				},
				ttl: {
					AccessToken: accessTokenTtl,
					AuthorizationCode: 60,
					Grant: refreshTokenTtl,
					IdToken: 60 * 60,
					Interaction: 10 * 60,
					RefreshToken: refreshTokenTtl,
					Session: 10 * 60,
				},
			};
			const provider = new Provider(issuer, configuration);
			provider.proxy = true;
			provider.on("server_error", (_ctx, error) =>
				runtime.logger.error("oauth server error", error),
			);
			const callback = provider.callback();

			/** The stripped request (`/oauth/...`) at its public URL under the issuer. */
			const publicUrl = (request: Request) => {
				const url = new URL(request.url);
				return new URL(
					`${issuer}${url.pathname.slice("/oauth".length)}${url.search}`,
				);
			};

			const serveProvider = async (
				request: Request,
				url = publicUrl(request),
			) => {
				const { req, res } = await toNode(request, url, issuerPath);
				callback(req, res);
				return fromNode(res);
			};

			const interaction = async (request: Request): Promise<Response> => {
				const url = publicUrl(request);
				const form =
					request.method === "POST" ? await request.clone().formData() : null;
				const { req, res } = await toNode(request, url, issuerPath);
				const finish = async (
					result: Parameters<typeof provider.interactionFinished>[2],
					mergeWithLastSubmission: boolean,
				) => {
					await provider.interactionFinished(req, res, result, {
						mergeWithLastSubmission,
					});
					return fromNode(res);
				};

				let details: Awaited<ReturnType<typeof provider.interactionDetails>>;
				try {
					details = await provider.interactionDetails(req, res);
				} catch {
					return errorPage(
						400,
						"This authorization request expired or is not valid. Start again from your app.",
					);
				}

				const user = await identity.identify(request);
				if (!user) return identity.signIn(request, url.href);
				if (!(await allowed(user))) {
					return finish(
						{
							error: "access_denied",
							error_description: "The user has no access.",
						},
						false,
					);
				}
				await identities.save(user);
				if (
					details.prompt.name === "login" ||
					details.session?.accountId !== user.subject
				) {
					return finish({ login: { accountId: user.subject } }, false);
				}

				const missing = details.prompt.details as {
					missingOIDCScope?: string[];
					missingOIDCClaims?: string[];
					missingResourceScopes?: Record<string, string[]>;
				};
				const clientId = String(details.params.client_id);
				if (!form) {
					const client = await provider.Client.find(clientId);
					const resource = details.params.resource;
					const resourceUrls = (
						Array.isArray(resource)
							? resource
							: resource
								? [resource]
								: onlyResource
									? [onlyResource]
									: []
					).map(String);
					return consentPage({
						action: url.href,
						user: user.email ?? user.name ?? user.subject,
						clientName: client?.clientName ?? clientId,
						redirectUri: String(details.params.redirect_uri),
						resources: resourceUrls.map(
							(target) => resources.get(target)?.name ?? target,
						),
						scopes: [
							...new Set([
								...(missing.missingOIDCScope ?? []),
								...Object.values(missing.missingResourceScopes ?? {}).flat(),
							]),
						],
					});
				}
				if (form.get("decision") !== "allow") {
					return finish(
						{
							error: "access_denied",
							error_description: "The user denied access.",
						},
						false,
					);
				}
				const grant =
					(details.grantId && (await provider.Grant.find(details.grantId))) ||
					new provider.Grant({ accountId: user.subject, clientId });
				if (missing.missingOIDCScope) {
					grant.addOIDCScope(missing.missingOIDCScope.join(" "));
				}
				if (missing.missingOIDCClaims) {
					grant.addOIDCClaims(missing.missingOIDCClaims);
				}
				for (const [indicator, scopes] of Object.entries(
					missing.missingResourceScopes ?? {},
				)) {
					grant.addResourceScope(indicator, scopes.join(" "));
				}
				const grantId = await grant.save();
				return finish({ consent: { grantId } }, true);
			};

			const metadataUrl = (path: string) =>
				`${baseUrl}/.well-known/oauth-protected-resource${path}`;

			const deny = (
				path: string,
				error?: "invalid_token" | "insufficient_scope",
				scopes = options.resources[path]?.scopes,
			) => {
				const params = [`resource_metadata="${metadataUrl(path)}"`];
				if (scopes?.length) params.push(`scope="${scopes.join(" ")}"`);
				if (error) params.push(`error="${error}"`);
				return new APIError(
					error === "insufficient_scope" ? "FORBIDDEN" : "UNAUTHORIZED",
					{
						code: error ?? "unauthorized",
						message:
							error === "insufficient_scope"
								? "The access token does not have the required scopes."
								: "Send an OAuth access token as Authorization: Bearer.",
					},
					{ "www-authenticate": `Bearer ${params.join(", ")}` },
				);
			};

			const authorize = async (
				request: Request,
				resourcePath: string,
				requiredScopes: string[] = [],
			): Promise<OAuthAuthorization> => {
				const resource = `${baseUrl}${resourcePath}`;
				if (!resources.has(resource)) {
					throw new Error(
						`"${resourcePath}" is not an OAuth resource of this service.`,
					);
				}
				const [scheme, token] =
					request.headers.get("authorization")?.split(" ") ?? [];
				if (scheme?.toLowerCase() !== "bearer" || !token) {
					throw deny(resourcePath);
				}
				const accessToken = await provider.AccessToken.find(token);
				const audience = [accessToken?.aud ?? []].flat();
				const stored =
					accessToken && !accessToken.isExpired && audience.includes(resource)
						? await identities.load(accessToken.accountId)
						: null;
				if (!accessToken?.clientId || !stored) {
					throw deny(resourcePath, "invalid_token");
				}
				const scopes = accessToken.scope?.split(" ").filter(Boolean) ?? [];
				if (requiredScopes.some((scope) => !scopes.includes(scope))) {
					throw deny(resourcePath, "insufficient_scope", requiredScopes);
				}
				return {
					identity: stored.identity,
					clientId: accessToken.clientId,
					scopes,
				};
			};

			const protectedResourceMetadata =
				(path: string, resource: OAuthResource) => async (request: Request) =>
					request.method === "OPTIONS"
						? preflight()
						: Response.json(
								{
									resource: `${baseUrl}${path}`,
									resource_name: resource.name,
									authorization_servers: [issuer],
									scopes_supported: resource.scopes,
									bearer_methods_supported: ["header"],
								},
								{ headers: CORS },
							);

			const serverMetadata = (request: Request) =>
				request.method === "OPTIONS"
					? Promise.resolve(preflight())
					: serveProvider(
							request,
							new URL(`${issuer}/.well-known/openid-configuration`),
						);

			const metadataRoutes = Object.entries(options.resources).flatMap(
				([path, resource]) => {
					const handler = protectedResourceMetadata(path, resource);
					const paths = new Set([
						`/.well-known/oauth-protected-resource${path}`,
						`/.well-known/oauth-protected-resource${basePath}${path}`,
					]);
					return [...paths].map((routePath) => ({
						path: routePath,
						method: METADATA_METHODS,
						handler,
					}));
				},
			);
			const routes: ExtensionRoute[] = [
				{
					path: "/oauth/interaction/:uid",
					method: ["GET", "POST"],
					handler: interaction,
				},
				{
					path: "/oauth/**",
					method: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
					handler: (request) => serveProvider(request),
				},
				...metadataRoutes,
				...[
					`/.well-known/oauth-authorization-server${issuerPath}`,
					`/.well-known/openid-configuration${issuerPath}`,
				].map((path) => ({
					path,
					method: METADATA_METHODS,
					handler: serverMetadata,
				})),
			];

			return { routes, api: { authorize } };
		},
	};
}

export { OAUTH_TABLES } from "./tables.js";
