/** The Futonic service constructor, built on better-call. */

import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
	APIError,
	type Endpoint,
	type EndpointContext,
	type EndpointMetadata,
	type EndpointRuntimeOptions,
	type HTTPMethod,
	type Middleware,
	type ResolveBodyInput,
	type ResolveErrorInput,
	type ResolveMetaInput,
	type ResolveQueryInput,
	type Router,
	createEndpoint,
	createMiddleware,
	createRouter,
} from "better-call";
import { Files } from "files-sdk";
import type { ServiceDBSchema, TableDefinition } from "./db-schema.js";
import {
	type DrizzleBuilders,
	type DrizzleDialect,
	type InferDrizzleSchema,
	type InferStorageDrizzleSchema,
	generateDrizzleSchema,
	generateStorageDrizzleSchema,
	storageTableName,
} from "./drizzle.js";
import type {
	AnyServiceExtension,
	ExtensionApis,
	ExtensionRoute,
	ExtensionTables,
	UseExtension,
} from "./extension.js";
import {
	type Identity,
	type IdentityOptions,
	type IdentityProvider,
	sameOriginUrl,
} from "./identity.js";
import { basePathOf } from "./internal.js";
import {
	type DatabaseConnection,
	type DatabaseProvider,
	type KyselyFromServiceDBSchema,
	createKysely,
} from "./kysely.js";
import {
	OUTPUT_METADATA_KEY,
	type OpenApiOptions,
	generateOpenApiDocument,
	openApiReferenceHtml,
} from "./openapi.js";
import { databaseAdapter } from "./storage/db-adapter.js";
import {
	type FutonicStorage,
	type FutonicStorageAdapter,
	type FutonicStorageOptions,
	type ShimmedAdapter,
	type TransferRoute,
	shimSignedUrls,
	withUploadSizeCeiling,
} from "./storage/index.js";

/** A minimal structured logger. `console` satisfies this shape. */
export type Logger = {
	info: (...args: unknown[]) => void;
	warn: (...args: unknown[]) => void;
	error: (...args: unknown[]) => void;
	debug: (...args: unknown[]) => void;
};

/** Default logger: `console`, prefixed with the service id. */
function createDefaultLogger(id: string): Logger {
	const prefix = `[${id}]`;
	return {
		info: (...args) => console.info(prefix, ...args),
		warn: (...args) => console.warn(prefix, ...args),
		error: (...args) => console.error(prefix, ...args),
		debug: (...args) => console.debug(prefix, ...args),
	};
}

// biome-ignore lint/complexity/noBannedTypes: `{}` intentionally allows an empty config
export type ServiceConfig = Record<string, unknown> | {};

/**
 * Resolves a service's declaration into the storage handle exposed on its
 * context: a key-scoped `Files` when the service enables storage, else absent.
 */
export type StorageOf<TStorageDecl> = TStorageDecl extends { enabled: true }
	? FutonicStorage
	: undefined;

/** `true` when a service declares `identity: { enabled: true }`. */
export type IdentityOf<TIdentityDecl> = TIdentityDecl extends { enabled: true }
	? true
	: false;

/**
 * The context handed to every endpoint and service method. `storage` is present
 * only when the service enables it (see {@link StorageOf}); `identity` only on
 * endpoints of a service that enables it.
 */
export type ServiceContext<
	TConfig,
	TDb,
	TStorage = undefined,
	TIdentity = false,
	TExtensionApis = Record<never, never>,
> = {
	db: TDb;
	/** The SQL dialect of the host's database, for queries that differ per dialect. */
	dialect: DatabaseProvider;
	config: TConfig;
	logger: Logger;
	/** Each extension's API, under the extension's name. */
	extensions: TExtensionApis;
} & (TStorage extends FutonicStorage
	? { storage: TStorage }
	: Record<never, never>) &
	(TIdentity extends true
		? {
				/** Who sent the request. Asks the host once per request, on first call. */
				identity: () => Promise<Identity | null>;
				/**
				 * The identity, checked by the service's `access` rule. Throws 401
				 * when nobody is signed in and 403 when `access` refuses the user.
				 */
				authorize: () => Promise<Identity>;
			}
		: Record<never, never>);

/** The better-call middleware type that carries the service context. */
export type ServiceMiddleware<
	TConfig,
	TDb,
	TStorage = undefined,
	TIdentity = false,
	TExtensionApis = Record<never, never>,
> = Middleware<
	// biome-ignore lint/suspicious/noExplicitAny: matches better-call's own middleware handler signature
	(inputCtx: Record<string, any>) => Promise<{
		serviceCtx: ServiceContext<
			TConfig,
			TDb,
			TStorage,
			TIdentity,
			TExtensionApis
		>;
	}>
>;

/** The request an endpoint was called with; in-process calls may carry only headers. */
function requestOf(ctx: {
	request?: unknown;
	headers?: unknown;
}): Request | null {
	if (ctx.request instanceof Request) return ctx.request;
	if (!ctx.headers) return null;
	return new Request("http://futonic.internal/", {
		headers: new Headers(ctx.headers as HeadersInit),
	});
}

/** Builds the middleware instance that injects the resolved service context. */
function createServiceMiddleware<
	TConfig,
	TDb,
	TStorage,
	TIdentity,
	TExtensionApis,
>(
	serviceCtx: ServiceContext<TConfig, TDb, TStorage, false, TExtensionApis>,
	identity: IdentityProvider | undefined,
	access: (identity: Identity) => Promise<boolean>,
): ServiceMiddleware<TConfig, TDb, TStorage, TIdentity, TExtensionApis> {
	type Ctx = ServiceContext<TConfig, TDb, TStorage, TIdentity, TExtensionApis>;
	if (!identity) {
		return createMiddleware(async () => ({
			serviceCtx: serviceCtx as Ctx,
		}));
	}
	return createMiddleware(async (ctx) => {
		const request = requestOf(ctx);
		let resolved: Promise<Identity | null> | undefined;
		const resolveIdentity = () => {
			resolved ??= request ? identity.identify(request) : Promise.resolve(null);
			return resolved;
		};
		return {
			serviceCtx: {
				...serviceCtx,
				identity: resolveIdentity,
				authorize: async () => {
					const user = await resolveIdentity();
					if (!user) throw new APIError("UNAUTHORIZED");
					if (!(await access(user))) throw new APIError("FORBIDDEN");
					return user;
				},
			} as Ctx,
		};
	});
}

/** Resolves the handler's return / endpoint result type from an optional output schema. */
type InferEndpointResult<OutputSchema, R> =
	OutputSchema extends StandardSchemaV1
		? StandardSchemaV1.InferOutput<OutputSchema>
		: R;

/**
 * A pre-bound `createEndpoint` that spreads the service middleware into every
 * endpoint's `use`, so handlers read `ctx.context.serviceCtx` (typed
 * `{ db, dialect, config, logger }`) without wiring middleware per endpoint. The typed
 * `metadata.openapi.security` used per-endpoint comes from better-call itself.
 *
 * Reconstructs better-call's `createEndpoint.create` signature so it can add an
 * `output` option: a Standard Schema whose inferred output the handler's return
 * must match (checked at compile time only) and which is emitted as the `200`
 * response schema in the OpenAPI document.
 */
export type DefineEndpoint<
	TConfig,
	TDb,
	TStorage = undefined,
	TIdentity = false,
	TExtensionApis = Record<never, never>,
> = <
	Path extends string,
	Method extends HTTPMethod | HTTPMethod[] | "*",
	BodySchema extends object | undefined = undefined,
	QuerySchema extends object | undefined = undefined,
	ReqHeaders extends boolean = false,
	ReqRequest extends boolean = false,
	Meta extends EndpointMetadata | undefined = undefined,
	ErrorSchema extends StandardSchemaV1 | undefined = undefined,
	OutputSchema extends StandardSchemaV1 | undefined = undefined,
	R = unknown,
>(
	path: Path,
	options: Omit<
		EndpointRuntimeOptions,
		| "method"
		| "body"
		| "query"
		| "error"
		| "requireHeaders"
		| "requireRequest"
		| "metadata"
	> & {
		method: Method;
		body?: BodySchema;
		query?: QuerySchema;
		requireHeaders?: ReqHeaders;
		requireRequest?: ReqRequest;
		error?: ErrorSchema;
		metadata?: Meta;
		/**
		 * Standard Schema whose inferred output the handler's return must match
		 * (compile-time only, not validated at runtime). Emitted as the `200`
		 * response schema in the OpenAPI document.
		 */
		output?: OutputSchema;
	},
	handler: (
		ctx: EndpointContext<
			Path,
			Method,
			BodySchema,
			QuerySchema,
			[ServiceMiddleware<TConfig, TDb, TStorage, TIdentity, TExtensionApis>],
			ReqHeaders,
			ReqRequest,
			{
				serviceCtx: ServiceContext<
					TConfig,
					TDb,
					TStorage,
					TIdentity,
					TExtensionApis
				>;
			},
			Meta
		>,
	) => Promise<InferEndpointResult<OutputSchema, R>>,
) => Endpoint<
	Path,
	Method,
	ResolveBodyInput<BodySchema, Meta>,
	ResolveQueryInput<QuerySchema, Meta>,
	[ServiceMiddleware<TConfig, TDb, TStorage, TIdentity, TExtensionApis>],
	Awaited<InferEndpointResult<OutputSchema, R>>,
	ResolveMetaInput<Meta>,
	ResolveErrorInput<ErrorSchema, Meta>
>;

// --- Service methods ------------------------------------------------------

/** A service method implementation, with access to the service context. */
export type ServiceMethodImpl<
	TConfig,
	TDb,
	TStorage,
	TInput,
	TOutput,
	TExtensionApis = Record<never, never>,
> = (
	input: TInput,
	ctx: ServiceContext<TConfig, TDb, TStorage, false, TExtensionApis>,
) => Promise<TOutput>;

// The context carries `storage` so an impl requiring it stays assignable to
// this constraint; impls that ignore storage are assignable too (extra prop).
// biome-ignore lint/suspicious/noExplicitAny: broad context for the method constraint
type AnyMethodContext = ServiceContext<any, any, FutonicStorage, false, any>;

export type AnyServiceMethodImpl = (
	input: never,
	ctx: AnyMethodContext,
) => Promise<unknown>;

/**
 * The helper passed to the `serviceMethods` factory. It's an identity function
 * at runtime, but as a generic it captures each method's input/output types.
 */
export type ServiceMethodBuilder<
	TConfig,
	TDb,
	TStorage = undefined,
	TExtensionApis = Record<never, never>,
> = <TInput, TOutput>(
	impl: ServiceMethodImpl<
		TConfig,
		TDb,
		TStorage,
		TInput,
		TOutput,
		TExtensionApis
	>,
) => ServiceMethodImpl<TConfig, TDb, TStorage, TInput, TOutput, TExtensionApis>;

/** Resolves an authored method impl to the context-free method on the service. */
export type ResolveServiceMethods<
	T extends Record<string, AnyServiceMethodImpl>,
> = {
	[K in keyof T]: T[K] extends (
		input: infer TInput,
		// biome-ignore lint/suspicious/noExplicitAny: ctx is bound away
		ctx: any,
	) => infer TReturn
		? (input: TInput) => TReturn
		: never;
};

export type ServiceDefinition<
	TDBSchema extends ServiceDBSchema,
	TConfigSchema extends StandardSchemaV1<unknown, ServiceConfig>,
	TEndpoints extends Record<string, Endpoint>,
	TServiceMethods extends Record<string, AnyServiceMethodImpl>,
	TServiceId extends string,
	TStorageDecl extends FutonicStorageOptions | undefined = { enabled: false },
	TConfig = StandardSchemaV1.InferOutput<TConfigSchema>,
	TIdentityDecl extends IdentityOptions | undefined = { enabled: false },
	TExtensions extends readonly AnyServiceExtension[] = [],
> = {
	id: TServiceId;
	dbSchema: TDBSchema;
	configSchema: TConfigSchema;
	/**
	 * Opt into blob storage with `{ enabled: true }`, which surfaces a typed
	 * `ctx.storage` on endpoints and service methods, scoped to this service's
	 * key namespace. Defaults to off.
	 */
	storage?: TStorageDecl;
	/**
	 * Opt into identity with `{ enabled: true }`: endpoints get
	 * `ctx.identity()`, and the host must pass an `IdentityProvider`.
	 */
	identity?: TIdentityDecl;
	/**
	 * Decides if an identity may use the service. `ctx.authorize()` and
	 * extensions (such as `oauthServer()`) apply it. Defaults to allow.
	 */
	access?: (identity: Identity, config: TConfig) => boolean | Promise<boolean>;
	/**
	 * Add-ons such as `oauthServer()`, each passed through `use`, which binds it
	 * to this service's config type: `(use) => [use(oauthServer({ ... }))]`.
	 * They need `identity: { enabled: true }`.
	 */
	extensions?: (use: UseExtension<TConfig>) => TExtensions;
	/**
	 * Define endpoints with the passed `defineEndpoint` helper — a `createEndpoint`
	 * that already carries the service middleware, so handlers can read
	 * `ctx.context.serviceCtx` (typed `{ db, dialect, config, logger }`, plus `storage`
	 * when declared).
	 */
	endpoints: (
		defineEndpoint: DefineEndpoint<
			TConfig,
			KyselyFromServiceDBSchema<TDBSchema>,
			StorageOf<TStorageDecl>,
			IdentityOf<TIdentityDecl>,
			ExtensionApis<TExtensions>
		>,
	) => TEndpoints;
	/**
	 * Define non-HTTP methods via the passed `define` helper; each receives the
	 * service context as its second argument. They are resolved to context-free
	 * functions under `service.serviceMethods`.
	 */
	serviceMethods?: (
		define: ServiceMethodBuilder<
			TConfig,
			KyselyFromServiceDBSchema<TDBSchema>,
			StorageOf<TStorageDecl>,
			ExtensionApis<TExtensions>
		>,
	) => TServiceMethods;
};

/**
 * Db-erased view of a {@link ServiceDefinition} returned by `defineService`:
 * the Kysely-typed builder params become `never` so a downstream service that
 * exports its definition doesn't drag `Kysely<Schema>` into its public types.
 */
export type ServiceBlueprint<
	TDBSchema extends ServiceDBSchema,
	TConfigSchema extends StandardSchemaV1<unknown, ServiceConfig>,
	TEndpoints extends Record<string, Endpoint>,
	TServiceMethods extends Record<string, AnyServiceMethodImpl>,
	TServiceId extends string,
	TStorageDecl extends FutonicStorageOptions | undefined = { enabled: false },
	TIdentityDecl extends IdentityOptions | undefined = { enabled: false },
	TExtensions extends readonly AnyServiceExtension[] = [],
> = {
	id: TServiceId;
	dbSchema: TDBSchema;
	configSchema: TConfigSchema;
	storage?: TStorageDecl;
	identity?: TIdentityDecl;
	access?: (identity: Identity, config: never) => boolean | Promise<boolean>;
	extensions?: (use: never) => TExtensions;
	endpoints: (defineEndpoint: never) => TEndpoints;
	serviceMethods?: (define: never) => TServiceMethods;
};

/** The mount path without a trailing slash (`""` at the root); `basePath` and `baseUrl` must agree. */
function resolveBasePath(
	serviceId: string,
	basePath: string | undefined,
	baseUrl: string | undefined,
): string {
	const fromUrl = baseUrl === undefined ? undefined : basePathOf(baseUrl);
	const fromOption = basePath?.replace(/\/+$/, "");
	if (fromOption === undefined && fromUrl === undefined) {
		throw new Error(
			`Service "${serviceId}": pass baseUrl to the constructor, or basePath to createHandler.`,
		);
	}
	if (
		fromOption !== undefined &&
		fromUrl !== undefined &&
		fromOption !== fromUrl
	) {
		throw new Error(
			`Service "${serviceId}": basePath "${basePath}" is not the path of baseUrl "${baseUrl}".`,
		);
	}
	return (fromOption ?? fromUrl) as string;
}

/** Strips the host's mount path so the router's root-defined endpoints match. */
function stripBasePath(request: Request, basePath: string): Request {
	if (basePath === "" || basePath === "/") return request;
	const url = new URL(request.url);
	if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
		return request;
	}
	url.pathname = url.pathname.slice(basePath.length) || "/";
	return new Request(url, request);
}

/** Checks a host's `baseUrl` and returns it without a trailing slash. */
function normalizeBaseUrl(
	serviceId: string,
	baseUrl: string | undefined,
): string | undefined {
	if (baseUrl === undefined) return undefined;
	const url = URL.parse(baseUrl);
	if (
		!url ||
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.search ||
		url.hash
	) {
		throw new Error(
			`Service "${serviceId}": baseUrl "${baseUrl}" must be an absolute http(s) URL with no query or fragment.`,
		);
	}
	return url.href.replace(/\/+$/, "");
}

/** The extensions of a definition; `use` only binds types, so it returns its argument. */
function extensionsOf(definition: {
	extensions?: (use: never) => readonly AnyServiceExtension[];
}): readonly AnyServiceExtension[] {
	return (
		definition.extensions?.(
			((extension: AnyServiceExtension) => extension) as never,
		) ?? []
	);
}

/** The service's tables plus every extension's tables; refuses duplicate keys or names. */
function withExtensionTables(
	dbSchema: ServiceDBSchema,
	extensions: readonly AnyServiceExtension[],
): ServiceDBSchema {
	const tables: Record<string, TableDefinition> = { ...dbSchema.tables };
	const names = new Set(Object.values(tables).map((table) => table.name));
	for (const extension of extensions) {
		for (const [key, table] of Object.entries(
			(extension.tables ?? {}) as Record<string, TableDefinition>,
		)) {
			if (key in tables || names.has(table.name)) {
				throw new Error(
					`Extension "${extension.name}" adds table "${key}" (${table.name}), which the service already has.`,
				);
			}
			tables[key] = table;
			names.add(table.name);
		}
	}
	return { tables };
}

/** Validates the static definition once, up front. */
function validateDefinition(id: string, dbSchema: ServiceDBSchema): void {
	if (!/^[a-z]+$/.test(id)) {
		throw new Error(
			`Invalid service id "${id}": must contain only lowercase letters (a-z).`,
		);
	}
	for (const [tableKey, tableDef] of Object.entries(dbSchema.tables)) {
		if (!/^[a-z][a-zA-Z]*$/.test(tableKey)) {
			throw new Error(
				`Invalid schema key "${tableKey}": table keys must be camelCase (letters only, starting with a lowercase letter).`,
			);
		}
		if (!/^[a-z]+(?:_[a-z]+)*$/.test(tableDef.name)) {
			throw new Error(
				`Invalid table name "${tableDef.name}" for key "${tableKey}": table names must be snake_case (lowercase letters separated by underscores).`,
			);
		}
	}
}

/** Throws when two routes answer the same method and path, whatever added them. */
function assertUniqueRoutes(
	serviceId: string,
	routes: readonly { path: string; options: { method?: unknown } }[],
): void {
	const methodsByPath = new Map<string, Set<string>>();
	for (const route of routes) {
		const path = route.path.replace(/:[^/]+/g, ":");
		const taken = methodsByPath.get(path) ?? new Set<string>();
		for (const method of [route.options.method ?? "*"].flat() as string[]) {
			if (
				taken.has(method) ||
				taken.has("*") ||
				(method === "*" && taken.size > 0)
			) {
				throw new Error(
					`Service "${serviceId}" has two routes for ${method} ${route.path}.`,
				);
			}
			taken.add(method);
		}
		methodsByPath.set(path, taken);
	}
}

const DEFAULT_OPENAPI_OPTIONS: OpenApiOptions = {
	disabled: false,
	path: "/reference",
};

export type HandlerOptions = {
	/**
	 * Mount path to strip before routing (e.g. `/api/servicedesk`, or `/` at root).
	 * Defaults to the path of the service's `baseUrl`.
	 */
	basePath?: string;
	/**
	 * Configure the OpenAPI reference route. Enabled at `/reference` by default;
	 * pass `false` to disable it, or override individual fields.
	 */
	openApi?: OpenApiOptions | false;
};

export type FutonicHandler = {
	/** HTTP entry point for a configured handler. */
	handle: (request: Request) => Promise<Response>;
};

export type FutonicService<
	TEndpoints extends Record<string, Endpoint> = Record<string, Endpoint>,
	TServiceMethods extends Record<string, AnyServiceMethodImpl> = Record<
		string,
		never
	>,
	TExtensionApis = Record<never, never>,
> = {
	/** Builds a configured HTTP handler. */
	createHandler: (options?: HandlerOptions) => FutonicHandler;
	/**
	 * The better-call endpoints — directly callable in-process, and the source
	 * for the typesafe client: `createClient<typeof service.endpoints>()`.
	 */
	endpoints: TEndpoints;
	/** The better-call router (e.g. for mounting the service). */
	router: Router;
	/** Non-HTTP methods, resolved to context-free functions. */
	serviceMethods: ResolveServiceMethods<TServiceMethods>;
	/** Each extension's API, under the extension's name. */
	extensions: TExtensionApis;
};

/**
 * The service factory returned by {@link createFutonicServiceConstructor}.
 *
 * Its call signature takes an optional `TEndpointsOverride` type argument that
 * re-types the returned `endpoints` (and therefore the typesafe client derived
 * from them). It defaults to the endpoints inferred from the definition, so
 * plain calls are unaffected. A downstream service that parameterizes an
 * endpoint's schema by a caller-supplied type (e.g. a typed metadata payload)
 * passes the matching re-typed endpoints here to surface that type end-to-end
 * without an `as`-cast at the call site — the runtime endpoints are identical.
 */
/**
 * Host-supplied storage wiring. Only consulted for services that declare
 * `storage`. `provider` overrides the DB-backed default adapter;
 * `signingKey`/`baseUrl` are required when that adapter can't sign its own URLs,
 * and let futonic presign against a transfer route it mounts instead.
 */
export type StorageOptions = {
	provider?: FutonicStorageAdapter;
	signingKey?: string;
	/** Defaults to the service's `baseUrl`. */
	baseUrl?: string;
};

/** What the host passes to a service constructor. */
export type ServiceOptions<TConfig, TIdentityDecl = { enabled: false }> = {
	config: TConfig;
	database: { connection: DatabaseConnection; provider: DatabaseProvider };
	/**
	 * Public URL of the service's mount, for example
	 * `https://app.example.com/api/ticketing`. Its path is the default `basePath`;
	 * storage and extensions use it for absolute URLs.
	 */
	baseUrl?: string;
	storage?: StorageOptions;
	logger?: Logger;
} & (IdentityOf<TIdentityDecl> extends true
	? {
			/** Tells the service who the user is (for example `betterAuth(auth, ...)`). */
			identity: IdentityProvider;
		}
	: { identity?: undefined });

export type FutonicServiceConstructor<
	TConfig,
	TEndpoints extends Record<string, Endpoint>,
	TServiceMethods extends Record<string, AnyServiceMethodImpl>,
	TIdentityDecl = { enabled: false },
	TExtensions extends readonly AnyServiceExtension[] = [],
> = <TEndpointsOverride extends Record<string, Endpoint> = TEndpoints>(
	options: ServiceOptions<TConfig, TIdentityDecl>,
) => FutonicService<
	TEndpointsOverride,
	TServiceMethods,
	ExtensionApis<TExtensions>
>;

/**
 * Identity helper that captures a service definition's types so the same
 * definition can be shared between `createFutonicServiceConstructor` and
 * `generateServiceDrizzleSchema`.
 */
export function defineService<
	const TDBSchema extends ServiceDBSchema,
	TConfigSchema extends StandardSchemaV1<
		unknown,
		ServiceConfig
	> = StandardSchemaV1<unknown, Record<string, never>>,
	TEndpoints extends Record<string, Endpoint> = Record<string, Endpoint>,
	TServiceMethods extends Record<string, AnyServiceMethodImpl> = Record<
		string,
		never
	>,
	TServiceId extends string = string,
	const TStorageDecl extends FutonicStorageOptions | undefined = {
		enabled: false;
	},
	const TIdentityDecl extends IdentityOptions | undefined = {
		enabled: false;
	},
	const TExtensions extends readonly AnyServiceExtension[] = [],
>(
	definition: ServiceDefinition<
		TDBSchema,
		TConfigSchema,
		TEndpoints,
		TServiceMethods,
		TServiceId,
		TStorageDecl,
		StandardSchemaV1.InferOutput<TConfigSchema>,
		TIdentityDecl,
		TExtensions
	>,
): ServiceBlueprint<
	TDBSchema,
	TConfigSchema,
	TEndpoints,
	TServiceMethods,
	TServiceId,
	TStorageDecl,
	TIdentityDecl,
	TExtensions
> {
	return definition;
}

export function createFutonicServiceConstructor<
	TDBSchema extends ServiceDBSchema,
	TConfigSchema extends StandardSchemaV1<
		unknown,
		ServiceConfig
	> = StandardSchemaV1<unknown, Record<string, never>>,
	TEndpoints extends Record<string, Endpoint> = Record<string, Endpoint>,
	TServiceMethods extends Record<string, AnyServiceMethodImpl> = Record<
		string,
		never
	>,
	TServiceId extends string = string,
	TStorageDecl extends FutonicStorageOptions | undefined = { enabled: false },
	TConfig = StandardSchemaV1.InferOutput<TConfigSchema>,
	TIdentityDecl extends IdentityOptions | undefined = { enabled: false },
	TExtensions extends readonly AnyServiceExtension[] = [],
>(
	definition: ServiceBlueprint<
		TDBSchema,
		TConfigSchema,
		TEndpoints,
		TServiceMethods,
		TServiceId,
		TStorageDecl,
		TIdentityDecl,
		TExtensions
	>,
): FutonicServiceConstructor<
	TConfig,
	TEndpoints,
	TServiceMethods,
	TIdentityDecl,
	TExtensions
> {
	const extensions = extensionsOf(definition);
	validateDefinition(
		definition.id,
		withExtensionTables(definition.dbSchema, extensions),
	);
	if (extensions.length > 0 && !definition.identity?.enabled) {
		throw new Error(
			`Service "${definition.id}" uses extensions, which need identity: { enabled: true }.`,
		);
	}

	// Recover the erased builder params to invoke the callbacks.
	const authored = definition as unknown as ServiceDefinition<
		TDBSchema,
		TConfigSchema,
		TEndpoints,
		TServiceMethods,
		TServiceId,
		TStorageDecl,
		TConfig,
		TIdentityDecl,
		TExtensions
	>;

	return <TEndpointsOverride extends Record<string, Endpoint> = TEndpoints>(
		options: ServiceOptions<TConfig, TIdentityDecl>,
	): FutonicService<
		TEndpointsOverride,
		TServiceMethods,
		ExtensionApis<TExtensions>
	> => {
		const { connection, provider } = options.database;
		const baseUrl = normalizeBaseUrl(definition.id, options.baseUrl);

		const configResult = authored.configSchema["~standard"].validate(
			options.config,
		);
		if (configResult instanceof Promise) {
			throw new Error(
				`Service "${definition.id}" has an async config schema; only synchronous validation is supported.`,
			);
		}
		if (configResult.issues) {
			throw new Error(
				`Invalid config for service "${definition.id}": ${configResult.issues
					.map((issue) => issue.message)
					.join(", ")}`,
			);
		}
		const config = configResult.value as TConfig;

		const db = createKysely<TDBSchema>(connection, provider, definition.id);
		const logger = options.logger ?? createDefaultLogger(definition.id);

		const identity: IdentityProvider | undefined = authored.identity?.enabled
			? options.identity
			: undefined;
		if (authored.identity?.enabled && !identity) {
			throw new Error(
				`Service "${definition.id}" uses identity; pass an IdentityProvider as the identity option.`,
			);
		}

		let storage: FutonicStorage | undefined;
		let transferRoute: TransferRoute | undefined;
		if (authored.storage?.enabled) {
			const base =
				options.storage?.provider ??
				databaseAdapter({
					connection,
					provider,
					table: storageTableName(definition.id),
				});
			const signingKey = options.storage?.signingKey;
			const storageBaseUrl = normalizeBaseUrl(
				definition.id,
				options.storage?.baseUrl,
			);
			if (storageBaseUrl && baseUrl && storageBaseUrl !== baseUrl) {
				throw new Error(
					`Service "${definition.id}": storage.baseUrl "${storageBaseUrl}" is not baseUrl "${baseUrl}". Set only baseUrl.`,
				);
			}
			const transferBaseUrl = storageBaseUrl ?? baseUrl;
			// An adapter that can't sign presigns against a route futonic hosts, which
			// it can only point at once the host says where the service is reachable.
			if (!base.signedUrl?.supported && !(signingKey && transferBaseUrl)) {
				throw new Error(
					`Service "${definition.id}" uses a storage adapter that cannot sign URLs (${base.name}); set storage.signingKey and baseUrl so futonic can presign against its own transfer route`,
				);
			}
			const shimmed: ShimmedAdapter =
				signingKey && transferBaseUrl
					? shimSignedUrls(base, { signingKey, baseUrl: transferBaseUrl })
					: { adapter: base };
			transferRoute = shimmed.transferRoute;
			// The prefix namespaces this service's keys; the transfer route bypasses
			// it deliberately, since the tokens it verifies already carry prefixed keys.
			storage = new Files({
				adapter: withUploadSizeCeiling(shimmed.adapter),
				prefix: definition.id,
			});
		}

		const access = async (user: Identity) =>
			!authored.access || (await authored.access(user, config));
		const extensionInstances = extensions.map((extension) => ({
			name: extension.name,
			instance: extension.setup({
				serviceId: definition.id,
				config,
				db,
				dialect: provider,
				identity: identity as IdentityProvider,
				access,
				baseUrl,
				logger,
			}),
		}));
		const extensionApis = Object.fromEntries(
			extensionInstances.map(({ name, instance }) => [name, instance.api]),
		) as ExtensionApis<TExtensions>;

		const serviceCtx = {
			db,
			dialect: provider,
			config,
			logger,
			extensions: extensionApis,
			...(storage ? { storage } : {}),
		} as ServiceContext<
			TConfig,
			KyselyFromServiceDBSchema<TDBSchema>,
			StorageOf<TStorageDecl>,
			false,
			ExtensionApis<TExtensions>
		>;

		const baseDefineEndpoint = createEndpoint.create({
			use: [createServiceMiddleware(serviceCtx, identity, access)],
		});
		// better-call rebuilds its runtime options from a fixed key set, dropping
		// unknown ones — so relocate `output` onto `metadata` (which it preserves)
		// where the OpenAPI generator reads it.
		const defineEndpoint = ((
			path: string,
			options: Record<string, unknown>,
			handler: unknown,
		) => {
			const { output, metadata, ...rest } = options as {
				output?: unknown;
				metadata?: Record<string, unknown>;
			};
			const resolved = output
				? { ...rest, metadata: { ...metadata, [OUTPUT_METADATA_KEY]: output } }
				: options;
			// better-call drops a thrown APIError's headers (such as WWW-Authenticate) from the response.
			const keepErrorHeaders = async (ctx: {
				setHeader: (key: string, value: string) => void;
			}) => {
				try {
					return await (handler as (ctx: unknown) => unknown)(ctx);
				} catch (error) {
					if (error instanceof APIError) {
						new Headers(error.headers).forEach((value, key) => {
							ctx.setHeader(key, value);
						});
					}
					throw error;
				}
			};
			// biome-ignore lint/suspicious/noExplicitAny: forwarding to better-call's generic factory
			return (baseDefineEndpoint as any)(path, resolved, keepErrorHeaders);
		}) as DefineEndpoint<
			TConfig,
			KyselyFromServiceDBSchema<TDBSchema>,
			StorageOf<TStorageDecl>,
			IdentityOf<TIdentityDecl>,
			ExtensionApis<TExtensions>
		>;
		const endpoints = authored.endpoints(defineEndpoint);

		assertUniqueRoutes(
			definition.id,
			Object.values(endpoints as Record<string, Endpoint>),
		);
		const router = createRouter(endpoints, { openapi: { disabled: true } });

		const define = ((impl: AnyServiceMethodImpl) =>
			impl) as unknown as ServiceMethodBuilder<
			TConfig,
			KyselyFromServiceDBSchema<TDBSchema>,
			StorageOf<TStorageDecl>,
			ExtensionApis<TExtensions>
		>;
		const methodImpls = (authored.serviceMethods?.(define) ?? {}) as Record<
			string,
			AnyServiceMethodImpl
		>;
		const serviceMethods = Object.fromEntries(
			Object.entries(methodImpls).map(([name, impl]) => [
				name,
				(input: unknown) =>
					impl(
						input as never,
						serviceCtx as Parameters<AnyServiceMethodImpl>[1],
					),
			]),
		) as ResolveServiceMethods<TServiceMethods>;

		return {
			createHandler: (handlerOptions: HandlerOptions = {}): FutonicHandler => {
				const basePath = resolveBasePath(
					definition.id,
					handlerOptions.basePath,
					baseUrl,
				);
				const openApi: OpenApiOptions =
					handlerOptions.openApi === false
						? { disabled: true }
						: { ...DEFAULT_OPENAPI_OPTIONS, ...handlerOptions.openApi };

				const requestRoutes: ExtensionRoute[] = [];
				if (!openApi.disabled) {
					let rendered: Promise<{ json: string; html: string }> | null = null;
					const render = () => {
						rendered ??= generateOpenApiDocument(endpoints, openApi).then(
							(doc) => ({
								json: JSON.stringify(doc),
								html: openApiReferenceHtml(doc, openApi.theme),
							}),
						);
						return rendered;
					};
					requestRoutes.push({
						path: openApi.path ?? "/reference",
						method: "GET",
						handler: async (request) => {
							const { json, html } = await render();
							return (request.headers.get("accept") ?? "").includes(
								"application/json",
							)
								? new Response(json, {
										headers: { "Content-Type": "application/json" },
									})
								: new Response(html, {
										headers: { "Content-Type": "text/html" },
									});
						},
					});
				}
				if (identity) {
					requestRoutes.push(
						{
							path: "/signin",
							method: "GET",
							handler: async (request) =>
								identity.signIn(
									request,
									sameOriginUrl(
										new URL(request.url).searchParams.get("returnTo"),
										request.url,
										basePath || "/",
									),
								),
						},
						...(identity.routes ?? []),
					);
				}
				requestRoutes.push(
					...extensionInstances.flatMap(
						({ instance }) => instance.routes ?? [],
					),
				);
				if (transferRoute) {
					requestRoutes.push({
						...transferRoute,
						method: ["GET", "PUT", "POST"],
					});
				}

				const routeEndpoints = { ...endpoints } as Record<string, Endpoint>;
				requestRoutes.forEach((route, index) => {
					let key = `futonicRoute${index}`;
					while (key in routeEndpoints) key = `_${key}`;
					routeEndpoints[key] = createEndpoint(
						route.path,
						{ method: route.method as HTTPMethod[], disableBody: true },
						async (ctx) => {
							const request = (ctx as { request?: Request }).request;
							return request
								? route.handler(request)
								: new Response("no request", { status: 400 });
						},
					) as unknown as Endpoint;
				});
				assertUniqueRoutes(definition.id, Object.values(routeEndpoints));

				const configuredRouter = createRouter(routeEndpoints, {
					openapi: { disabled: true },
				});
				return {
					handle: (request: Request): Promise<Response> =>
						configuredRouter.handler(stripBasePath(request, basePath)),
				};
			},
			// The runtime endpoints are the definition's; `TEndpointsOverride` is a
			// caller-supplied re-typing (identical shape, narrowed payload types).
			endpoints: endpoints as unknown as TEndpointsOverride,
			router,
			serviceMethods,
			extensions: extensionApis,
		};
	};
}

/**
 * Builds a service's Drizzle tables from its definition and a target dialect —
 * independent of any runtime config or database connection. Downstream services
 * can wrap this and bake in their own definition so callers pass only a dialect;
 * host applications then create the service's tables in Drizzle from the dialect.
 */
/** The storage table a service contributes, present only when it declares storage. */
type StorageSchemaOf<
	TStorageDecl,
	TServiceId extends string,
	D extends DrizzleDialect,
	TDrizzle extends DrizzleBuilders,
> = TStorageDecl extends { enabled: true }
	? InferStorageDrizzleSchema<TServiceId, D, TDrizzle>
	: Record<never, never>;

export function generateServiceDrizzleSchema<
	const TDBSchema extends ServiceDBSchema,
	TServiceId extends string,
	D extends DrizzleDialect,
	TDrizzle extends DrizzleBuilders,
	TStorageDecl extends FutonicStorageOptions | undefined = { enabled: false },
	TExtensions extends readonly AnyServiceExtension[] = [],
>(
	definition: {
		id: TServiceId;
		dbSchema: TDBSchema;
		storage?: TStorageDecl;
		extensions?: (use: never) => TExtensions;
	},
	dialect: D,
	drizzle: TDrizzle,
): InferDrizzleSchema<TDBSchema, D, TServiceId, TDrizzle> &
	InferDrizzleSchema<
		{ tables: ExtensionTables<TExtensions> },
		D,
		TServiceId,
		TDrizzle
	> &
	StorageSchemaOf<TStorageDecl, TServiceId, D, TDrizzle> {
	const tables = generateDrizzleSchema({
		serviceSchema: withExtensionTables(
			definition.dbSchema,
			extensionsOf(definition),
		),
		dialect,
		prefix: definition.id,
		drizzle,
	});
	// The storage table only exists for services that enable storage, and is
	// per-service, so a host can export every service's schema side by side.
	const storage = definition.storage?.enabled
		? generateStorageDrizzleSchema(definition.id, dialect, drizzle)
		: {};
	return { ...tables, ...storage } as InferDrizzleSchema<
		TDBSchema,
		D,
		TServiceId,
		TDrizzle
	> &
		InferDrizzleSchema<
			{ tables: ExtensionTables<TExtensions> },
			D,
			TServiceId,
			TDrizzle
		> &
		StorageSchemaOf<TStorageDecl, TServiceId, D, TDrizzle>;
}

/** Re-export better-call's typesafe client for consumers. */
export { createClient } from "better-call/client";
