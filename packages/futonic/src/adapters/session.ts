import type { Identity, IdentityProvider } from "../identity.js";

export type SignInUrl =
	| string
	| ((request: Request, returnTo: string) => string);

export type SessionIdentityOptions = {
	identify: (request: Request) => Promise<Identity | null>;
	/** Needed by `oauthServer()`, which re-checks the user at each token refresh. */
	refresh?: (subject: string, state?: unknown) => Promise<Identity | null>;
	/** The host's sign-in page, or a function that builds its URL. */
	signInUrl: SignInUrl;
	/** Query parameter that carries `returnTo` to a string `signInUrl`. Defaults to `returnTo`. */
	returnToParam?: string;
};

/** An identity provider for any in-process auth (Clerk, NextAuth, custom). */
export function session<TOptions extends SessionIdentityOptions>(
	options: TOptions,
): IdentityProvider & Pick<TOptions, "refresh"> {
	return {
		identify: options.identify,
		refresh: options.refresh,
		signIn: (request, returnTo) => {
			const { signInUrl } = options;
			let location: string;
			if (typeof signInUrl === "function") {
				location = signInUrl(request, returnTo);
			} else {
				const url = new URL(signInUrl, request.url);
				url.searchParams.set(options.returnToParam ?? "returnTo", returnTo);
				location = url.href;
			}
			return new Response(null, { status: 302, headers: { location } });
		},
	};
}
