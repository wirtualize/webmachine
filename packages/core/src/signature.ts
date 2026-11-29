/**
 * Ed25519 signatures for `wmi/1` manifests.
 *
 * A signature lives at `provenance.signature`:
 *
 *   { "alg": "Ed25519", "publicKey": "<base64 SPKI>", "signature": "<base64>" }
 *
 * It covers the canonical UTF-8 bytes of the manifest with
 * `provenance.signature` removed and all object keys sorted. The exact
 * canonicalization is documented in `docs/wmi.md` and implemented once, here,
 * so the CLI, Node and the browser loader agree byte for byte.
 *
 * Verification uses the WebCrypto Ed25519 implementation available in both
 * browsers and Node >= 24; no third-party cryptography is involved.
 */
import { decodeBase64, encodeBase64 } from "./base64.js";
import { validateWmiManifest, type WmiManifest, type WmiSignature } from "./image.js";

/** The algorithms this format accepts. A future revision can extend this. */
export const WMI_SIGNATURE_ALGORITHMS = ["Ed25519"] as const;

function subtle(): SubtleCrypto {
	const implementation = globalThis.crypto?.subtle;
	if (!implementation) throw new Error("WebCrypto SubtleCrypto is not available");
	return implementation;
}

function stableStringify(value: unknown): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
			return JSON.stringify(value);
		case "number":
			if (!Number.isFinite(value)) throw new Error("cannot canonicalize a non-finite number");
			return JSON.stringify(value);
		case "boolean":
			return value ? "true" : "false";
		case "object": {
			if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
			const record = value as Record<string, unknown>;
			const keys = Object.keys(record).sort();
			return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
		}
		default:
			throw new Error(`cannot canonicalize a ${typeof value} value`);
	}
}

/**
 * The exact bytes an image signature covers: validated manifest JSON with
 * `provenance.signature` removed, keys sorted, no insignificant whitespace.
 * `provenance` is omitted when no other fields remain, so signing an unsigned
 * manifest and verifying a signed one produce the same bytes.
 */
export function canonicalWmiManifestText(manifest: WmiManifest): string {
	const validated = validateWmiManifest(manifest);
	const clone = JSON.parse(JSON.stringify(validated)) as Record<string, unknown>;
	const provenance = clone.provenance;
	if (typeof provenance === "object" && provenance !== null) {
		const fields = provenance as Record<string, unknown>;
		delete fields.signature;
		if (Object.keys(fields).length === 0) delete clone.provenance;
	}
	return stableStringify(clone);
}

export function canonicalWmiManifestBytes(manifest: WmiManifest): Uint8Array {
	return new TextEncoder().encode(canonicalWmiManifestText(manifest));
}

export async function importEd25519PrivateKey(pkcs8: Uint8Array): Promise<CryptoKey> {
	return subtle().importKey("pkcs8", pkcs8 as Uint8Array<ArrayBuffer>, { name: "Ed25519" }, false, ["sign"]);
}

export async function importEd25519PublicKey(spki: Uint8Array): Promise<CryptoKey> {
	return subtle().importKey("spki", spki as Uint8Array<ArrayBuffer>, { name: "Ed25519" }, false, ["verify"]);
}

/** Generate a fresh Ed25519 keypair as PKCS#8 private and SPKI public DER. */
export async function generateEd25519KeyPair(): Promise<{ privateKeyPkcs8: Uint8Array; publicKeySpki: Uint8Array }> {
	const pair = (await subtle().generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
	const privateKeyPkcs8 = new Uint8Array(await subtle().exportKey("pkcs8", pair.privateKey));
	const publicKeySpki = new Uint8Array(await subtle().exportKey("spki", pair.publicKey));
	return { privateKeyPkcs8, publicKeySpki };
}

/** Sign the canonical manifest bytes and return a copy carrying the signature. */
export async function signWmiManifest(manifest: WmiManifest, privateKey: CryptoKey, publicKeySpki: Uint8Array): Promise<WmiManifest> {
	const signature = new Uint8Array(
		await subtle().sign({ name: "Ed25519" }, privateKey, canonicalWmiManifestBytes(manifest) as Uint8Array<ArrayBuffer>),
	);
	const signed: WmiManifest = {
		...validateWmiManifest(manifest),
		provenance: {
			...(manifest.provenance ?? {}),
			signature: { alg: "Ed25519", publicKey: encodeBase64(publicKeySpki), signature: encodeBase64(signature) },
		},
	};
	return validateWmiManifest(signed);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	let difference = 0;
	for (let index = 0; index < a.byteLength; index++) difference |= a[index]! ^ b[index]!;
	return difference === 0;
}

/**
 * Verify a manifest signature.
 *
 * - No signature and no expected key: unsigned images are accepted, exactly
 *   as before signatures existed.
 * - No signature but an expected key: fails, so `wm image verify --key` can
 *   never report success for an unsigned image.
 * - Signature present: verified against `expectedPublicKeySpki` when given,
 *   otherwise against the key embedded in the manifest itself.
 *
 * Throws `Error` with a caller-facing message on any failure.
 */
export async function verifyWmiManifestSignature(manifest: WmiManifest, expectedPublicKeySpki?: Uint8Array): Promise<void> {
	const signature = manifest.provenance?.signature;
	if (!signature) {
		if (expectedPublicKeySpki) throw new Error("image is not signed");
		return;
	}
	if (!WMI_SIGNATURE_ALGORITHMS.includes(signature.alg)) {
		throw new Error(`unsupported signature algorithm: ${String(signature.alg)}`);
	}
	const embedded = decodeBase64(signature.publicKey, 1024);
	if (expectedPublicKeySpki && !equalBytes(embedded, expectedPublicKeySpki)) {
		throw new Error("signature public key does not match the expected key");
	}
	const key = await importEd25519PublicKey(expectedPublicKeySpki ?? embedded);
	const signatureBytes = decodeBase64(signature.signature, 1024);
	const valid = await subtle().verify("Ed25519", key, signatureBytes as Uint8Array<ArrayBuffer>, canonicalWmiManifestBytes(manifest) as Uint8Array<ArrayBuffer>);
	if (!valid) throw new Error("signature does not match the manifest");
}

export type { WmiSignature };
