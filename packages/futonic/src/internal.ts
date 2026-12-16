/** Small helpers shared by core, storage and the identity adapters. Not exported from the package. */

export function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/** Decodes to a fresh ArrayBuffer-backed view, which `crypto.subtle` accepts as a `BufferSource`. */
export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
	const bytes = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** The path of a base URL, without a trailing slash (`""` at the root). */
export function basePathOf(baseUrl: string): string {
	return new URL(baseUrl).pathname.replace(/\/+$/, "");
}

export function assertSecret(secret: string, name: string): void {
	if (secret.length < 32) {
		throw new Error(`${name} must have at least 32 characters.`);
	}
}
