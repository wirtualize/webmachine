/**
 * Browser-side reader for single-file `.wmi` containers.
 *
 * The CLI packs `manifest.json` + `layers/<path>` into gzip(ustar). This module
 * streams the gzip through DecompressionStream with a hard output cap, validates
 * the tar strictly, checks every layer size/SHA-256 with WebCrypto, verifies an
 * embedded Ed25519 signature when present, and returns a read-only block device
 * for the distro layer. No HTTP Range server is needed: Unkernel reads the
 * in-memory image through the BlockDevice interface.
 *
 * A valid signature still only proves "signed by the key in this manifest".
 * The caller may pass a trusted key set (from the browser trust store) and a
 * `requireTrusted` policy; the loader reports the signer fingerprint and the
 * matched trusted name. Trust decisions never feed into layer hashing: every
 * layer is checked against the manifest regardless of who signed it.
 */

import {
	decodeBase64,
	encodeBase64,
	parseWmiManifest,
	verifyWmiManifestSignature,
	type WmiManifest,
} from "@wirtualize/webmachine";
import { F_RO, type BlockDevice } from "unkernel";
import { matchTrustedKey, publicKeyFingerprint, type TrustedKeyInput } from "./trust-store.ts";

const BLOCK = 512;

export interface WmiContainerLimits {
	/** Maximum archive members, including `manifest.json`. */
	maxEntries: number;
	/** Maximum UTF-8 bytes in one archive path. */
	maxPathBytes: number;
	/** Maximum size of the embedded manifest. */
	maxManifestBytes: number;
	/** Maximum declared or actual size of one layer. */
	maxLayerBytes: number;
	/** Maximum total decompressed bytes. Production default: 2 GiB. */
	maxTotalBytes: number;
}

/** Production limits; tests may lower them through `openWmiContainer`. */
export const WMI_CONTAINER_LIMITS: Readonly<WmiContainerLimits> = {
	maxEntries: 512,
	maxPathBytes: 255,
	maxManifestBytes: 1024 * 1024,
	maxLayerBytes: 1024 * 1024 * 1024,
	maxTotalBytes: 2 * 1024 * 1024 * 1024,
};

interface TarEntry {
	path: string;
	data: Uint8Array;
}

/**
 * What the loader learned about the manifest signature.
 *
 * `present` means a signature was present **and verified against its embedded
 * key**. When the signing key matches `trustedKeys`, `trustedName` names the
 * pinned entry and `trustStatus` says whether that key currently satisfies
 * trust: an expired or revoked key matches by bytes but is never "trusted".
 */
export interface WmiSignerInfo {
	present: boolean;
	/** SHA-256 of the SPKI DER, lowercase hex. Recomputed from the key. */
	fingerprint?: string;
	/** Standard base64 SPKI DER of the signing key. */
	publicKey?: string;
	/** Name of the matching trusted key, when one matched. */
	trustedName?: string;
	/** Current state of the matched key; absent when no key matched. */
	trustStatus?: "trusted" | "expired" | "revoked";
}

export interface WmiContainerOptions extends Partial<WmiContainerLimits> {
	/** Keys this page trusts. Matched by SPKI bytes, never by a supplied fingerprint. */
	trustedKeys?: readonly TrustedKeyInput[];
	/**
	 * Reject unsigned and untrusted images. A present-but-invalid signature is
	 * always rejected, with or without this policy.
	 */
	requireTrusted?: boolean;
}

export interface WmiImage {
	manifest: WmiManifest;
	signer: WmiSignerInfo;
	distro: { name: string; data: Uint8Array; disk: BlockDevice };
}

class MemoryDisk implements BlockDevice {
	readonly size: number;
	readonly readOnly = true;
	readonly flags = F_RO;
	private readonly bytes: Uint8Array;

	constructor(bytes: Uint8Array) {
		this.bytes = bytes;
		this.size = bytes.byteLength;
	}

	read(offset: number, views: Uint8Array[]): void {
		let position = offset;
		for (const view of views) {
			const available = Math.max(0, Math.min(view.byteLength, this.bytes.byteLength - position));
			if (available > 0) view.set(this.bytes.subarray(position, position + available));
			if (available < view.byteLength) view.fill(0, available);
			position += view.byteLength;
		}
	}

	write(): never {
		throw new Error("the image distro is read-only");
	}
}

function fail(message: string): never {
	throw new Error(`invalid .wmi image: ${message}`);
}

function limitsWith(options: Partial<WmiContainerLimits> | undefined): WmiContainerLimits {
	const limits = { ...WMI_CONTAINER_LIMITS };
	// Pick only known limit keys: the same options object also carries trust
	// policy fields, which are not numeric limits.
	for (const name of Object.keys(WMI_CONTAINER_LIMITS) as Array<keyof WmiContainerLimits>) {
		const value = options?.[name];
		if (value === undefined) continue;
		if (!Number.isSafeInteger(value) || value <= 0) fail(`invalid ${name} limit: ${String(value)}`);
		limits[name] = value;
	}
	return limits;
}

function pathOf(value: string, limits: WmiContainerLimits): string {
	if (!value || new TextEncoder().encode(value).byteLength > limits.maxPathBytes) fail("bad entry path length");
	if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) fail(`unsafe entry path: ${value}`);
	for (const segment of value.split("/")) {
		if (!segment || segment === "." || segment === "..") fail(`unsafe entry path: ${value}`);
	}
	return value;
}

function field(header: Uint8Array, offset: number, length: number): string {
	let end = offset;
	while (end < offset + length && header[end] !== 0) end++;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(header.subarray(offset, end));
	} catch {
		fail("tar header is not UTF-8");
	}
}

function octal(header: Uint8Array, offset: number, length: number, name: string): number {
	const text = field(header, offset, length).trim();
	if (!/^[0-7]+$/.test(text)) fail(`bad tar ${name}`);
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value)) fail(`tar ${name} is too large`);
	return value;
}

function readTar(tar: Uint8Array, limits: WmiContainerLimits): TarEntry[] {
	const entries: TarEntry[] = [];
	let offset = 0;
	let total = 0;
	while (offset + BLOCK <= tar.byteLength) {
		const header = tar.subarray(offset, offset + BLOCK);
		if (header.every((byte) => byte === 0)) {
			if (tar.byteLength - offset < BLOCK * 2 || !tar.subarray(offset).every((byte) => byte === 0)) {
				fail("truncated or trailing tar data");
			}
			return entries;
		}
		if (entries.length >= limits.maxEntries) fail(`more than ${limits.maxEntries} entries`);
		let checksum = 0;
		for (let index = 0; index < BLOCK; index++) checksum += index >= 148 && index < 156 ? 0x20 : header[index]!;
		if (checksum !== octal(header, 148, 8, "checksum")) fail("bad tar checksum");
		if (field(header, 257, 6) !== "ustar" || field(header, 263, 2) !== "00") fail("not a ustar header");
		const type = header[156];
		if (type !== 0 && type !== 0x30) fail("only regular files are allowed");
		if (!header.subarray(157, 257).every((byte) => byte === 0)) fail("link target is not allowed");
		const size = octal(header, 124, 12, "size");
		if (size > limits.maxLayerBytes) fail(`entry exceeds ${limits.maxLayerBytes} bytes`);
		total += size;
		if (total > limits.maxTotalBytes) fail(`archive exceeds ${limits.maxTotalBytes} bytes`);
		const name = field(header, 0, 100);
		const prefix = field(header, 345, 155);
		const path = pathOf(prefix ? `${prefix}/${name}` : name, limits);
		const start = offset + BLOCK;
		const end = start + size;
		const padded = start + Math.ceil(size / BLOCK) * BLOCK;
		if (end > tar.byteLength || padded > tar.byteLength) fail(`truncated entry ${path}`);
		if (entries.some((entry) => entry.path === path)) fail(`duplicate entry ${path}`);
		entries.push({ path, data: tar.subarray(start, end) });
		offset = padded;
	}
	fail("missing tar end marker");
}

/**
 * Decompress the gzip stream with a running byte counter. The output is never
 * allowed to grow past `maxTotalBytes`: a bomb is rejected as soon as the next
 * chunk would cross the limit, instead of buffering the whole expansion first.
 */
async function decompressBounded(bytes: Uint8Array, maxTotalBytes: number): Promise<Uint8Array> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxTotalBytes) {
				await reader.cancel().catch(() => undefined);
				fail(`decompressed data exceeds ${maxTotalBytes} bytes`);
			}
			chunks.push(value);
		}
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("invalid .wmi image:")) throw error;
		fail(`cannot decompress: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		reader.releaseLock();
	}
	const tar = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		tar.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return tar;
}

async function sha256(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
	let hex = "";
	for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

export async function openWmiContainer(
	bytes: Uint8Array,
	options?: WmiContainerOptions,
): Promise<WmiImage> {
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) fail("not a gzip-compressed .wmi container");
	const limits = limitsWith(options);
	const tar = await decompressBounded(bytes, limits.maxTotalBytes);
	const entries = readTar(tar, limits);
	const manifestEntry = entries.find((entry) => entry.path === "manifest.json");
	if (!manifestEntry) fail("missing manifest.json");
	if (manifestEntry.data.byteLength > limits.maxManifestBytes) fail("manifest.json is too large");
	const manifest = parseWmiManifest(new TextDecoder().decode(manifestEntry.data));

	let signer: WmiSignerInfo = { present: false };
	if (manifest.provenance?.signature) {
		const signature = manifest.provenance.signature;
		try {
			await verifyWmiManifestSignature(manifest);
		} catch (error) {
			fail(`signature: ${error instanceof Error ? error.message : String(error)}`);
		}
		let publicKeySpki: Uint8Array;
		try {
			publicKeySpki = decodeBase64(signature.publicKey, 1024);
		} catch (error) {
			fail(`signature: invalid public key: ${error instanceof Error ? error.message : String(error)}`);
		}
		const fingerprint = await publicKeyFingerprint(publicKeySpki);
		const match = matchTrustedKey(options?.trustedKeys, publicKeySpki);
		signer = {
			present: true,
			fingerprint,
			publicKey: encodeBase64(publicKeySpki),
			...(match ? { trustedName: match.key.name, trustStatus: match.status } : {}),
		};
	}
	if (options?.requireTrusted) {
		if (!signer.present) {
			fail("image is not signed and this page requires a trusted signer (?requireTrusted=1)");
		}
		if (signer.trustStatus === "expired") {
			fail(
				`the signing key trusted as "${signer.trustedName}" has expired and this page requires a currently-trusted signer (?requireTrusted=1)`,
			);
		}
		if (signer.trustStatus === "revoked") {
			fail(
				`the signing key trusted as "${signer.trustedName}" is revoked and this page requires a currently-trusted signer (?requireTrusted=1)`,
			);
		}
		if (signer.trustedName === undefined) {
			fail(
				`the signer ${signer.fingerprint} is not trusted and this page requires a trusted signer (?requireTrusted=1)`,
			);
		}
	}
	if (manifest.machine.backend !== "unkernel") fail(`browser loading supports the unkernel backend, not ${manifest.machine.backend}`);
	if (manifest.layers.some((layer) => layer.role === "kernel")) {
		fail("kernel layers are not supported by the browser loader yet; use the bundled kernel");
	}
	const distro = manifest.layers.find((layer) => layer.role === "distro");
	if (!distro) fail("the image has no distro layer");

	// Verify every accepted layer, not just the distro. A container cannot use
	// remote layers, so each one must have an embedded entry whose size and
	// SHA-256 match the manifest.
	for (const layer of manifest.layers) {
		if (layer.path.startsWith("http")) fail(`a container must embed its ${layer.role} layer`);
		if (layer.size === undefined || !layer.sha256) fail(`the ${layer.role} layer has no size/sha256`);
		const archivePath = `layers/${layer.path}`;
		const entry = entries.find((candidate) => candidate.path === archivePath);
		if (!entry) fail(`missing ${layer.role} layer ${archivePath}`);
		if (entry.data.byteLength !== layer.size) fail(`${layer.role} layer size mismatch`);
		if ((await sha256(entry.data)) !== layer.sha256) fail(`${layer.role} layer SHA-256 mismatch`);
	}
	for (const entry of entries) {
		if (entry.path !== "manifest.json" && !manifest.layers.some((layer) => `layers/${layer.path}` === entry.path)) {
			fail(`unreferenced archive entry ${entry.path}`);
		}
	}
	const distroEntry = entries.find((candidate) => candidate.path === `layers/${distro.path}`)!;
	const data = distroEntry.data;
	return {
		manifest,
		signer,
		distro: {
			name: manifest.name,
			data,
			disk: new MemoryDisk(data),
		},
	};
}
