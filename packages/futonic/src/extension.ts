/** Opt-in add-ons (such as `futonic/oauth`) that bring their own tables, routes and API. */

import type { HTTPMethod } from "better-call";
import type { Kysely } from "kysely";
import type { TableDefinition } from "./db-schema";
import type { Identity, IdentityProvider } from "./identity";
import type { DatabaseProvider } from "./kysely";

type ExtensionLogger = {
	info: (...args: unknown[]) => void;
	warn: (...args: unknown[]) => void;
	error: (...args: unknown[]) => void;
	debug: (...args: unknown[]) => void;
};

/**
 * A route an extension serves. `path` is relative to the service's base path;
 * a path outside it (such as a root `/.well-known/...` URL) only matches when
 * the host sends that path to the handler too.
 */
export type ExtensionMethod = HTTPMethod | "OPTIONS";

export interface ExtensionRoute {
	path: string;
	method: ExtensionMethod | ExtensionMethod[];
	handler: (request: Request) => Promise<Response>;
}

export interface ExtensionRuntime<TConfig = unknown> {
	serviceId: string;
	config: TConfig;
	/** The service's database, with its table prefix. Extension tables use their schema keys. */
	// biome-ignore lint/suspicious/noExplicitAny: extensions type their own tables
	db: Kysely<any>;
	dialect: DatabaseProvider;
	identity: IdentityProvider;
	/** The service's `access` rule. */
	access: (identity: Identity) => Promise<boolean>;
	/** The host's `baseUrl` for the service mount, without a trailing slash. */
	baseUrl?: string;
	logger: ExtensionLogger;
}

export interface ExtensionInstance<TApi> {
	/** Called by `createHandler` with its base path (`""` at the root). */
	routes?: (basePath: string) => ExtensionRoute[];
	api: TApi;
}

export interface ServiceExtension<
	TName extends string = string,
	TTables extends Record<string, TableDefinition> = Record<
		string,
		TableDefinition
	>,
	TApi = unknown,
	TConfig = unknown,
> {
	name: TName;
	/** Added to the service's tables (same prefix, same Drizzle generation). */
	tables?: TTables;
	setup: (runtime: ExtensionRuntime<TConfig>) => ExtensionInstance<TApi>;
}

// biome-ignore lint/suspicious/noExplicitAny: broad constraint for any extension
export type AnyServiceExtension = ServiceExtension<string, any, any, any>;

/**
 * Binds an extension to the service's config type, so the compiler checks
 * (and infers) what the extension reads from the config.
 */
export type UseExtension<TConfig> = <
	TName extends string,
	TTables extends Record<string, TableDefinition>,
	TApi,
>(
	extension: ServiceExtension<TName, TTables, TApi, TConfig>,
) => ServiceExtension<TName, TTables, TApi, TConfig>;

/** `service.extensions`: each extension's API under its name. */
export type ExtensionApis<T extends readonly AnyServiceExtension[]> = {
	[E in T[number] as E["name"]]: ReturnType<E["setup"]>["api"];
};

type UnionToIntersection<U> = (
	U extends unknown
		? (arg: U) => void
		: never
) extends (arg: infer I) => void
	? I
	: never;

/** The tables that a list of extensions adds. */
export type ExtensionTables<T extends readonly AnyServiceExtension[]> =
	T extends readonly []
		? Record<never, never>
		: UnionToIntersection<NonNullable<T[number]["tables"]>>;
