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

/** A route an identity provider needs, relative to the service's base path. */
export interface IdentityRoute {
	path: string;
	method: "GET" | "POST";
	handler: (request: Request) => Promise<Response>;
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
	routes?: IdentityRoute[];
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

/** A 302 to the host's sign-in page, with `returnTo` in the query. */
export function redirectToSignIn(
	request: Request,
	signInUrl: string | ((request: Request, returnTo: string) => string),
	returnTo: string,
	returnToParam = "returnTo",
): Response {
	let location: string;
	if (typeof signInUrl === "function") {
		location = signInUrl(request, returnTo);
	} else {
		const url = new URL(signInUrl, request.url);
		url.searchParams.set(returnToParam, returnTo);
		location = url.href;
	}
	return new Response(null, { status: 302, headers: { location } });
}
