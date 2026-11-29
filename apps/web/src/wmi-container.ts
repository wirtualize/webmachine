/**
 * Browser-side reader for single-file `.wmi` containers.
 *
 * The CLI packs `manifest.json` + `layers/<path>` into gzip(ustar). This module
 * streams the gzip through DecompressionStream, validates the tar strictly,
 * checks every layer size/SHA-256 with WebCrypto, verifies an embedded Ed25519
 * signature when present, and returns a read-only block device for the distro
 * layer. No HTTP Range server is needed: Unkernel reads the in-memory image
 * through the BlockDevice interface.
 */

import { parseWmiManifest, verifyWmiManifestSignature, type WmiManifest } from "@wirtualize/webmachine";
import { F_RO, type BlockDevice } from "unkernel";

const BLOCK = 512;
const MAX_ENTRIES = 512;
const MAX_PATH = 255;
const MAX_MANIFEST = 1024 * 1024;
const MAX_LAYER = 1024 * 1024 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;

interface TarEntry {
	path: string;
	data: Uint8Array;
}

export interface WmiImage {
	manifest: WmiManifest;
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

function pathOf(value: string): string {
	if (!value || new TextEncoder().encode(value).byteLength > MAX_PATH) fail("bad entry path length");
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

function readTar(tar: Uint8Array): TarEntry[] {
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
		if (entries.length >= MAX_ENTRIES) fail(`more than ${MAX_ENTRIES} entries`);
		let checksum = 0;
		for (let index = 0; index < BLOCK; index++) checksum += index >= 148 && index < 156 ? 0x20 : header[index]!;
		if (checksum !== octal(header, 148, 8, "checksum")) fail("bad tar checksum");
		if (field(header, 257, 6) !== "ustar" || field(header, 263, 2) !== "00") fail("not a ustar header");
		const type = header[156];
		if (type !== 0 && type !== 0x30) fail("only regular files are allowed");
		if (!header.subarray(157, 257).every((byte) => byte === 0)) fail("link target is not allowed");
		const size = octal(header, 124, 12, "size");
		if (size > MAX_LAYER) fail(`entry exceeds ${MAX_LAYER} bytes`);
		total += size;
		if (total > MAX_TOTAL) fail(`archive exceeds ${MAX_TOTAL} bytes`);
		const name = field(header, 0, 100);
		const prefix = field(header, 345, 155);
		const path = pathOf(prefix ? `${prefix}/${name}` : name);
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

async function sha256(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
	let hex = "";
	for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

export async function openWmiContainer(bytes: Uint8Array): Promise<WmiImage> {
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) fail("not a gzip-compressed .wmi container");
	let tar: Uint8Array;
	try {
		const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
		tar = new Uint8Array(await new Response(stream).arrayBuffer());
	} catch (error) {
		fail(`cannot decompress: ${error instanceof Error ? error.message : String(error)}`);
	}
	const entries = readTar(tar);
	const manifestEntry = entries.find((entry) => entry.path === "manifest.json");
	if (!manifestEntry) fail("missing manifest.json");
	if (manifestEntry.data.byteLength > MAX_MANIFEST) fail("manifest.json is too large");
	const manifest = parseWmiManifest(new TextDecoder().decode(manifestEntry.data));
	if (manifest.provenance?.signature) {
		try {
			await verifyWmiManifestSignature(manifest);
		} catch (error) {
			fail(`signature: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (manifest.machine.backend !== "unkernel") fail(`browser loading supports the unkernel backend, not ${manifest.machine.backend}`);
	if (manifest.layers.some((layer) => layer.role === "kernel")) {
		fail("kernel layers are not supported by the browser loader yet; use the bundled kernel");
	}
	const distro = manifest.layers.find((layer) => layer.role === "distro");
	if (!distro) fail("the image has no distro layer");
	if (distro.path.startsWith("http")) fail("a container must embed its distro layer");
	if (!distro.sha256 || distro.size === undefined) fail("the distro layer has no size/sha256");

	const entry = entries.find((candidate) => candidate.path === `layers/${distro.path}`);
	if (!entry) fail(`missing distro layer layers/${distro.path}`);
	if (entry.data.byteLength !== distro.size) fail("distro layer size mismatch");
	if ((await sha256(entry.data)) !== distro.sha256) fail("distro layer SHA-256 mismatch");
	for (const layer of manifest.layers) {
		const archivePath = `layers/${layer.path}`;
		if (!entries.some((candidate) => candidate.path === archivePath)) fail(`missing layer ${archivePath}`);
	}
	for (const entry of entries) {
		if (entry.path !== "manifest.json" && !manifest.layers.some((layer) => `layers/${layer.path}` === entry.path)) {
			fail(`unreferenced archive entry ${entry.path}`);
		}
	}
	const data = entry.data;
	return {
		manifest,
		distro: {
			name: manifest.name,
			data,
			disk: new MemoryDisk(data),
		},
	};
}
