/**
 * Integrity checks for the v64 artifacts.
 *
 * The SDK fetches each small artifact itself, hashes the exact bytes it will
 * hand to v64, and compares them with the recorded SHA-256. BIOS, VGA BIOS,
 * OVMF and a verified ISO are passed as ArrayBuffers; options that v64 only
 * accepts as a URL (the CPU wasm, JS device plugins, libtpms.wasm) are passed
 * as `blob:` URLs built from the same bytes, so nothing is re-fetched between
 * verification and use.
 */

import { V64IntegrityError } from "./errors.js";

const SHA256_HEX = /^[a-f0-9]{64}$/i;

/** Default memory budget for `iso.verify: true`, in MiB. */
export const DEFAULT_ISO_VERIFY_BUDGET_MIB = 128;

export interface ArtifactVerification {
	/** Digest computed from the bytes. */
	sha256: string;
	/** Normalised recorded digest, or null when none was supplied. */
	recordedSha256: string | null;
	/** True only when a recorded digest was present and matched. */
	verified: boolean;
	bytes: number;
}

/**
 * Validate and normalise a SHA-256 pin. An absent pin returns undefined (the
 * caller reports the artifact as unverified); a malformed one is an error
 * naming the artifact, never an accidental pass.
 */
export function normalizeSha256(value: string | null | undefined, label: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || !SHA256_HEX.test(value)) {
		throw new V64IntegrityError(
			`${label}: sha256 must be a 64-character hexadecimal digest` +
				(typeof value === "string" ? ` (got ${JSON.stringify(value)})` : ` (got ${typeof value})`),
		);
	}
	return value.toLowerCase();
}

/** SHA-256 of a byte buffer as lowercase hex, through WebCrypto/Node's crypto.subtle. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle || typeof subtle.digest !== "function") {
		throw new V64IntegrityError(
			"SHA-256 verification needs crypto.subtle (serve the page from HTTPS or localhost in a modern browser)",
		);
	}
	const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	// WebCrypto accepts any ArrayBufferView; the DOM lib's BufferSource type
	// narrows the backing store to ArrayBuffer, which a caller-owned view may
	// not spell. v64 never passes a SharedArrayBuffer here.
	const digest = await subtle.digest("SHA-256", source as BufferSource);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Hash bytes and compare them with an optional pin.
 *
 * - absent pin: succeeds with `verified: false` unless `require` is true;
 * - malformed pin: rejected by `normalizeSha256`;
 * - mismatch: `V64IntegrityError` naming the artifact, before v64 starts.
 */
export async function verifyArtifactBytes(
	label: string,
	bytes: ArrayBuffer | Uint8Array,
	recordedSha256?: string | null,
	options: { require?: boolean } = {},
): Promise<ArtifactVerification> {
	const recorded = normalizeSha256(recordedSha256, label);
	if (!recorded && options.require) {
		throw new V64IntegrityError(`${label}: no SHA-256 recorded, but requireIntegrity is set`);
	}
	const actual = await sha256Hex(bytes);
	if (recorded && actual !== recorded) {
		throw new V64IntegrityError(
			`${label}: SHA-256 mismatch (recorded ${recorded}, got ${actual}); refusing to start v64`,
		);
	}
	return {
		sha256: actual,
		recordedSha256: recorded ?? null,
		verified: Boolean(recorded && actual === recorded),
		bytes: bytes instanceof Uint8Array ? bytes.byteLength : bytes.byteLength,
	};
}

/** Fetch a whole artifact without reusing an HTTP cache, for hashing. */
export async function fetchArtifactBytes(
	label: string,
	url: string,
	init: { cache?: RequestCache } = {},
): Promise<ArrayBuffer> {
	let response: Response;
	try {
		response = await fetch(url, { cache: init.cache ?? "no-store" });
	} catch (error) {
		throw new V64IntegrityError(
			`${label}: could not fetch ${url} (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (!response.ok) {
		throw new V64IntegrityError(`${label}: ${url} returned HTTP ${response.status}`);
	}
	return response.arrayBuffer();
}

/** One-line digest for progress messages. */
export function shortDigest(sha256: string): string {
	return `${sha256.slice(0, 12)}…`;
}
