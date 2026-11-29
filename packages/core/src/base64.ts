/**
 * Strict base64 (RFC 4648) helpers shared by the image signature code.
 *
 * `atob`/`btoa` are available in browsers and Node >= 16 but accept loose
 * input and throw `InvalidCharacterError` without context. The regex check
 * keeps decoding deterministic: padded, no whitespace, no URL-safe alphabet.
 */

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isBase64(value: string, maxBytes = 4096): boolean {
	if (value.length === 0 || value.length % 4 !== 0) return false;
	if (value.length > Math.ceil(maxBytes / 3) * 4) return false;
	return BASE64.test(value);
}

export function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export function decodeBase64(value: string, maxBytes = 4096): Uint8Array {
	if (!isBase64(value, maxBytes)) throw new Error("invalid base64");
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}
