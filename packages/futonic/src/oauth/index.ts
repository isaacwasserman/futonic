/**
 * Makes a service an OAuth authorization server for external clients (such as
 * MCP clients). The host stays the identity provider. Node only.
 */

import { createPrivateKey, hkdfSync } from "node:crypto";
import type { Kysely } from "kysely";
import Provider, {
	type Account,
	type Configuration,
	type FindAccount,
	type JWK,
	errors,
	interactionPolicy,
} from "oidc-provider";
import type {
	ExtensionMethod,
	ExtensionRoute,
	ServiceExtension,
} from "../extension";
import type { Identity, IdentityProvider } from "../identity";
import { createAdapterFactory } from "./adapter";
import { fromNode, toNode } from "./bridge";
import { consentPage, errorPage } from "./pages";
import { OAUTH_TABLES, type OAuthDB } from "./tables";

export type OAuthServerSettings = {
	/** Public URL of the service mount, for example `https://app.example.com/api/barnacle`. */
	baseUrl: string;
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

export type OAuthServerOptions<TConfig> = {
	/** Protected resources, keyed by their path under the service mount (for example `/mcp`). */
	resources: Record<string, OAuthResource>;
	/** Decides if an identity may get tokens. Runs at authorization and at each refresh. */
	access?: (identity: Identity, config: TConfig) => boolean | Promise<boolean>;
	/** Reads the host's settings from the service's validated config. */
	settings: (config: TConfig) => OAuthServerSettings;
};

export type Authentication =
	| { ok: true; identity: Identity; clientId: string; scopes: string[] }
	| { ok: false; response: Response };

export type OAuthServerApi = {
	issuer: string;
	/** Checks the bearer token of a request to the resource at `resourcePath`. */
	authenticate: (
		request: Request,
		resourcePath: string,
	) => Promise<Authentication>;
};

const METADATA_METHODS: ExtensionMethod[] = ["GET", "OPTIONS"];

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, OPTIONS",
	"access-control-allow-headers":
		"authorization, content-type, mcp-protocol-version",
};

function deriveKeys(secret: string): { cookieKey: string; jwk: JWK } {
	if (secret.length < 32) {
		throw new Error("The OAuth secret must have at least 32 characters.");
	}
	const derive = (info: string) =>
		Buffer.from(hkdfSync("sha256", secret, "", `futonic oauth ${info}`, 32));
	const seed = derive("signing");
	const pkcs8 = Buffer.concat([
		Buffer.from("302e020100300506032b657004220420", "hex"),
		seed,
	]);
	const jwk = createPrivateKey({
		key: pkcs8,
		format: "der",
		type: "pkcs8",
	}).export({
		format: "jwk",
	}) as JWK;
	return {
		cookieKey: derive("cookies").toString("hex"),
		jwk: {
			...jwk,
			alg: "EdDSA",
			use: "sig",
			kid: seed.toString("hex").slice(0, 16),
		},
	};
}

function createIdentityStore(db: Kysely<OAuthDB>) {
	return {
		async load(subject: string): Promise<Identity | null> {
			const row = await db
				.selectFrom("oauthIdentities")
				.selectAll()
				.where("subject", "=", subject)
				.executeTakeFirst();
			if (!row) return null;
			return {
				...(JSON.parse(row.identity) as Identity),
				state: row.state === null ? undefined : JSON.parse(row.state),
			};
		},
		async save(identity: Identity): Promise<void> {
			const { state, ...rest } = identity;
			await db.transaction().execute(async (trx) => {
				await trx
					.deleteFrom("oauthIdentities")
					.where("subject", "=", identity.subject)
					.execute();
				await trx
					.insertInto("oauthIdentities")
					.values({
						subject: identity.subject,
						identity: JSON.stringify(rest),
						state: state === undefined ? null : JSON.stringify(state),
						updatedAt: Math.floor(Date.now() / 1000),
					})
					.execute();
			});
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

export function oauthServer<TConfig>(
	options: OAuthServerOptions<TConfig>,
): ServiceExtension<"oauth", typeof OAUTH_TABLES, OAuthServerApi> {
	return {
		name: "oauth",
		tables: OAUTH_TABLES,
		setup: (runtime) => {
			const config = runtime.config as TConfig;
			const settings = options.settings(config);
			const baseUrl = settings.baseUrl.replace(/\/+$/, "");
			const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");
			const issuer = `${baseUrl}/oauth`;
			const issuerPath = `${basePath}/oauth`;
			const db = runtime.db as Kysely<OAuthDB>;
			const identities = createIdentityStore(db);
			const identity: IdentityProvider = runtime.identity;
			const allowed = async (candidate: Identity) =>
				!options.access || (await options.access(candidate, config));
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
				if (token?.kind !== "RefreshToken") return accountOf(stored);
				const fresh = await identity.refresh(sub, stored.state);
				if (!fresh || fresh.subject !== sub || !(await allowed(fresh))) {
					return undefined;
				}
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

			const { cookieKey, jwk } = deriveKeys(settings.secret);
			const configuration: Configuration = {
				adapter: createAdapterFactory(db),
				findAccount,
				cookies: { keys: [cookieKey] },
				jwks: { keys: [jwk] },
				enabledJWA: { idTokenSigningAlgValues: ["EdDSA"] },
				clientDefaults: {
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
					token_endpoint_auth_method: "none",
					id_token_signed_response_alg: "EdDSA",
				},
				clientBasedCORS: (_ctx, origin, client) =>
					origin !== "null" &&
					client.redirectUris?.some(
						(uri) => URL.parse(uri)?.origin === origin,
					) === true,
				features: {
					devInteractions: { enabled: false },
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
				scopes: ["openid", "offline_access"],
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
							...(missing.missingOIDCScope ?? []),
							...Object.values(missing.missingResourceScopes ?? {}).flat(),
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

			const challenge = (path: string, error?: string) => {
				const resource = options.resources[path];
				const params = [`resource_metadata="${metadataUrl(path)}"`];
				if (resource?.scopes?.length)
					params.push(`scope="${resource.scopes.join(" ")}"`);
				if (error) params.push(`error="${error}"`);
				return Response.json(
					{
						error: error ?? "unauthorized",
						message: "Send an OAuth access token as Authorization: Bearer.",
					},
					{
						status: 401,
						headers: { "www-authenticate": `Bearer ${params.join(", ")}` },
					},
				);
			};

			const authenticate = async (
				request: Request,
				resourcePath: string,
			): Promise<Authentication> => {
				const resource = `${baseUrl}${resourcePath}`;
				if (!resources.has(resource)) {
					throw new Error(
						`"${resourcePath}" is not an OAuth resource of this service.`,
					);
				}
				const [scheme, token] =
					request.headers.get("authorization")?.split(" ") ?? [];
				if (scheme?.toLowerCase() !== "bearer" || !token) {
					return { ok: false, response: challenge(resourcePath) };
				}
				const accessToken = await provider.AccessToken.find(token);
				const audience = [accessToken?.aud ?? []].flat();
				const user =
					accessToken && !accessToken.isExpired && audience.includes(resource)
						? await identities.load(accessToken.accountId)
						: null;
				if (!accessToken?.clientId || !user) {
					return {
						ok: false,
						response: challenge(resourcePath, "invalid_token"),
					};
				}
				return {
					ok: true,
					identity: user,
					clientId: accessToken.clientId,
					scopes: accessToken.scope?.split(" ").filter(Boolean) ?? [],
				};
			};

			const protectedResourceMetadata =
				(path: string, resource: OAuthResource) => async (request: Request) =>
					request.method === "OPTIONS"
						? new Response(null, { status: 204, headers: CORS })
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
					? Promise.resolve(new Response(null, { status: 204, headers: CORS }))
					: serveProvider(
							request,
							new URL(`${issuer}/.well-known/openid-configuration`),
						);

			const routes = (mountPath: string): ExtensionRoute[] => {
				if (mountPath !== basePath) {
					throw new Error(
						`The OAuth baseUrl path "${basePath}" must be the handler's basePath "${mountPath}".`,
					);
				}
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
				return [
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
			};

			return { routes, api: { issuer, authenticate } };
		},
	};
}

export { OAUTH_TABLES } from "./tables";
