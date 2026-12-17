import type { ExtensionRoute } from "./extension.js";

/** The host's identity contract: who the user is. Futonic never decides access. */

export interface Identity {
	subject: string;
	email?: string;
	name?: string;
	claims: Record<string, unknown>;
	/**
	 * Opaque, JSON-serializable data that `refresh` needs (for example an
	 * upstream refresh token). Callers store it and pass it back unchanged.
	 */
	state?: unknown;
}

export interface IdentityProvider {
	/** Who sent this request, or null when nobody is signed in. */
	identify(request: Request): Promise<Identity | null>;
	/** A response that starts sign-in and brings the user back to `returnTo`. */
	signIn(request: Request, returnTo: string): Response | Promise<Response>;
	/**
	 * The user's current identity, or null when the user is no longer valid.
	 * Needed by `oauthServer()`, which re-checks the user at each token refresh.
	 */
	refresh?(subject: string, state?: unknown): Promise<Identity | null>;
	routes?: ExtensionRoute[];
}

export type RefreshableIdentityProvider = IdentityProvider &
	Required<Pick<IdentityProvider, "refresh">>;

/** Turns on `ctx.identity()` for a service; the host then must pass an `IdentityProvider`. */
export type IdentityOptions = { enabled: boolean };

/** Resolves `returnTo` against `base` and keeps it only when it is on the same origin. */
export function sameOriginUrl(
	returnTo: string | null | undefined,
	base: string,
	fallback: string,
): string {
	if (returnTo) {
		try {
			const url = new URL(returnTo, base);
			if (url.origin === new URL(base).origin) return url.href;
		} catch {}
	}
	return new URL(fallback, base).href;
}
