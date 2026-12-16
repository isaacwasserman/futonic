/** AES-GCM sealing of small JSON values for cookies, keyed by a host secret. */

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

async function deriveKey(secret: string): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		"HKDF",
		false,
		["deriveKey"],
	);
	return crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new Uint8Array(),
			info: encoder.encode("futonic cookie seal"),
		},
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

export type Sealer = {
	seal: (value: unknown, purpose: string) => Promise<string>;
	unseal: <T>(
		sealed: string | null | undefined,
		purpose: string,
	) => Promise<T | null>;
};

/** `purpose` is authenticated, so a value sealed for one cookie cannot be used as another. */
export function createSealer(secret: string): Sealer {
	if (secret.length < 32) {
		throw new Error("The cookie secret must have at least 32 characters.");
	}
	const key = deriveKey(secret);
	return {
		seal: async (value, purpose) => {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const sealed = await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv, additionalData: encoder.encode(purpose) },
				await key,
				encoder.encode(JSON.stringify(value)),
			);
			return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
		},
		unseal: async (sealed, purpose) => {
			const [iv, data] = sealed?.split(".") ?? [];
			if (!iv || !data) return null;
			try {
				const plain = await crypto.subtle.decrypt(
					{
						name: "AES-GCM",
						iv: fromBase64Url(iv),
						additionalData: encoder.encode(purpose),
					},
					await key,
					fromBase64Url(data),
				);
				return JSON.parse(new TextDecoder().decode(plain));
			} catch {
				return null;
			}
		},
	};
}

export function readCookie(request: Request, name: string): string | null {
	for (const part of request.headers.get("cookie")?.split(";") ?? []) {
		const index = part.indexOf("=");
		if (index > 0 && part.slice(0, index).trim() === name) {
			return part.slice(index + 1).trim();
		}
	}
	return null;
}

export function serializeCookie(
	name: string,
	value: string,
	options: { path: string; maxAge: number; secure: boolean },
): string {
	return [
		`${name}=${value}`,
		`Path=${options.path}`,
		`Max-Age=${options.maxAge}`,
		"HttpOnly",
		"SameSite=Lax",
		...(options.secure ? ["Secure"] : []),
	].join("; ");
}
