import {
	type Identity,
	type IdentityProvider,
	redirectToSignIn,
} from "../identity";

export type SignInUrl =
	| string
	| ((request: Request, returnTo: string) => string);

export type SessionIdentityOptions = {
	identify: (request: Request) => Promise<Identity | null>;
	refresh: (subject: string, state?: unknown) => Promise<Identity | null>;
	/** The host's sign-in page, or a function that builds its URL. */
	signInUrl: SignInUrl;
	/** Query parameter that carries `returnTo` to a string `signInUrl`. Defaults to `returnTo`. */
	returnToParam?: string;
};

/** An identity provider for any in-process auth (Clerk, NextAuth, custom). */
export function session(options: SessionIdentityOptions): IdentityProvider {
	return {
		identify: options.identify,
		refresh: options.refresh,
		signIn: (request, returnTo) =>
			redirectToSignIn(
				request,
				options.signInUrl,
				returnTo,
				options.returnToParam,
			),
	};
}
