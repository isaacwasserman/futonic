import type { Identity, RefreshableIdentityProvider } from "../identity.js";
import { type SignInUrl, session } from "./session.js";

type BetterAuthUser = {
	id: string;
	email?: string | null;
	name?: string | null;
	banned?: boolean | null;
	[field: string]: unknown;
};

/** The part of a better-auth instance that the adapter uses. */
export interface BetterAuthLike {
	api: {
		getSession(options: {
			headers: Headers;
		}): Promise<{ user: BetterAuthUser } | null>;
	};
	$context: Promise<{
		internalAdapter: {
			findUserById(id: string): Promise<BetterAuthUser | null>;
		};
	}>;
}

export type BetterAuthIdentityOptions = {
	/** The host's sign-in page, or a function that builds its URL. */
	signInUrl: SignInUrl;
	/** Query parameter that carries `returnTo` to a string `signInUrl`. Defaults to `returnTo`. */
	returnToParam?: string;
};

function toIdentity(user: BetterAuthUser | null | undefined): Identity | null {
	if (!user?.id || user.banned) return null;
	return {
		subject: user.id,
		email: user.email ?? undefined,
		name: user.name ?? undefined,
		claims: { ...user },
	};
}

/** An identity provider for a better-auth instance in the same process. */
export function betterAuth(
	auth: BetterAuthLike,
	options: BetterAuthIdentityOptions,
): RefreshableIdentityProvider {
	return session({
		...options,
		identify: async (request) =>
			toIdentity(
				(await auth.api.getSession({ headers: request.headers }))?.user,
			),
		refresh: async (subject) =>
			toIdentity(
				await (await auth.$context).internalAdapter.findUserById(subject),
			),
	});
}
