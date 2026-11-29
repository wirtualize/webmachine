/**
 * Single-file `.wmi` containers.
 *
 * A container is a deterministic gzip stream wrapping a ustar archive:
 *
 *   manifest.json          the `wmi/1` manifest, byte-for-byte unchanged
 *   layers/<layer.path>    one regular file for each local manifest layer
 *
 * Layer paths inside the archive keep the manifest's relative path so the
 * manifest stays usable without rewriting. Every archive member is a regular
 * file with mode 0644, uid/gid 0 and mtime 0. `packContainer` writes the
 * manifest first and the layers sorted by archive path, so identical input
 * produces identical bytes on the same Node/zlib build.
 *
 * Reading is deliberately strict: absolute paths, `..`, empty path segments,
 * backslashes, duplicate names, links, directories, devices and unknown
 * top-level entries are rejected. Declared sizes are checked against the
 * archive bounds before slicing, and entry/total/path limits bound
 * decompression. A manifest may carry an optional Ed25519 signature; this
 * module does not check it, because verification is async and lives in the
 * callers (`wm image inspect|unpack|boot`, the browser loader). Without a
 * signature a container proves integrity against the manifest's SHA-256
 * fields, not authorship.
 */
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseWmiManifest, type WmiLayer, type WmiManifest } from "@wirtualize/webmachine";

const BLOCK = 512;
const MANIFEST_ENTRY = "manifest.json";
const LAYER_PREFIX = "layers/";

export const CONTAINER_LIMITS = {
	/** Maximum archive members, including `manifest.json`. */
	maxEntries: 512,
	/** Maximum UTF-8 bytes in one archive path (ustar name + prefix). */
	maxPathBytes: 255,
	/** Maximum size of the embedded manifest. */
	maxManifestBytes: 1024 * 1024,
	/** Maximum declared or actual size of one layer. */
	maxEntryBytes: 1024 * 1024 * 1024,
	/** Maximum total uncompressed archive size (also the gunzip cap). */
	maxTotalBytes: 2 * 1024 * 1024 * 1024,
} as const;

export interface TarInput {
	/** Archive path, already relative to the archive root. */
	path: string;
	data: Uint8Array;
}

export interface TarEntry {
	path: string;
	size: number;
	data: Uint8Array;
}

export interface ContainerLayer {
	layer: WmiLayer;
	/** Archive path, always `layers/<layer.path>`. */
	archivePath: string;
	data: Uint8Array;
}

export interface OpenedContainer {
	manifest: WmiManifest;
	/** The exact bytes stored in `manifest.json`. */
	manifestBytes: Uint8Array;
	entries: TarEntry[];
	layers: ContainerLayer[];
}

function fail(message: string): never {
	throw new Error(`invalid .wmi container: ${message}`);
}

export function isContainer(bytes: Uint8Array): boolean {
	return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function sha256Bytes(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function isRemote(path: string): boolean {
	return path.startsWith("http://") || path.startsWith("https://");
}

/**
 * Validate one path as it will be stored in (and extracted from) an archive.
 * This is stricter than the manifest's layer-path check because archive
 * extraction touches the filesystem.
 */
export function validateArchivePath(path: string): string {
	const bytes = Buffer.byteLength(path, "utf8");
	if (path.length === 0) fail("empty entry path");
	if (bytes > CONTAINER_LIMITS.maxPathBytes) {
		fail(`entry path exceeds ${CONTAINER_LIMITS.maxPathBytes} bytes: ${path}`);
	}
	if (path.includes("\0")) fail("entry path contains a NUL byte");
	if (path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:/.test(path)) {
		fail(`entry path is absolute: ${path}`);
	}
	if (path.includes("\\")) fail(`entry path contains a backslash: ${path}`);
	for (const segment of path.split("/")) {
		if (segment === "" || segment === "." || segment === "..") fail(`unsafe entry path: ${path}`);
		// eslint-disable-next-line no-control-regex
		if (/[\u0000-\u001f\u007f]/.test(segment)) fail(`entry path contains a control character: ${path}`);
	}
	return path;
}

interface UstarPath {
	name: string;
	prefix: string;
}

function splitUstarPath(path: string): UstarPath {
	if (Buffer.byteLength(path, "utf8") <= 100) return { name: path, prefix: "" };
	// ustar splits long names into a <=155-byte prefix and a <=100-byte name.
	// Choose the last slash that satisfies both bounds so the result is stable.
	let split = -1;
	for (let index = 0; index < path.length; index++) {
		if (path[index] !== "/") continue;
		const prefix = path.slice(0, index);
		const name = path.slice(index + 1);
		if (name.length === 0) continue;
		if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) split = index;
	}
	if (split < 0) fail(`entry path cannot be represented in ustar: ${path}`);
	return { name: path.slice(split + 1), prefix: path.slice(0, split) };
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number, field: string): void {
	const text = value.toString(8);
	if (text.length > length - 1) fail(`${field} does not fit in a ustar header: ${value}`);
	buffer.write(text.padStart(length - 1, "0"), offset, length - 1, "ascii");
	buffer[offset + length - 1] = 0;
}

function tarHeader(path: string, size: number): Buffer {
	const { name, prefix } = splitUstarPath(path);
	const header = Buffer.alloc(BLOCK, 0);
	header.write(name, 0, 100, "utf8");
	writeOctal(header, 100, 8, 0o644, "mode");
	writeOctal(header, 108, 8, 0, "uid");
	writeOctal(header, 116, 8, 0, "gid");
	writeOctal(header, 124, 12, size, "size");
	writeOctal(header, 136, 12, 0, "mtime");
	header.fill(0x20, 148, 156);
	header.write("0", 156, 1, "ascii");
	header.write("ustar\0", 257, 6, "ascii");
	header.write("00", 263, 2, "ascii");
	writeOctal(header, 329, 8, 0, "devmajor");
	writeOctal(header, 337, 8, 0, "devminor");
	header.write(prefix, 345, 155, "utf8");

	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

/** Write a deterministic ustar archive. Paths must already be relative. */
export function writeTar(entries: TarInput[]): Buffer {
	if (entries.length > CONTAINER_LIMITS.maxEntries) {
		fail(`archive has more than ${CONTAINER_LIMITS.maxEntries} entries`);
	}
	const seen = new Set<string>();
	let total = 0;
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		validateArchivePath(entry.path);
		if (seen.has(entry.path)) fail(`duplicate entry: ${entry.path}`);
		seen.add(entry.path);
		if (entry.data.byteLength > CONTAINER_LIMITS.maxEntryBytes) {
			fail(`entry ${entry.path} exceeds ${CONTAINER_LIMITS.maxEntryBytes} bytes`);
		}
		total += entry.data.byteLength;
		if (total > CONTAINER_LIMITS.maxTotalBytes) {
			fail(`uncompressed archive exceeds ${CONTAINER_LIMITS.maxTotalBytes} bytes`);
		}
		const data = Buffer.from(entry.data);
		blocks.push(tarHeader(entry.path, data.byteLength), data);
		const padding = (BLOCK - (data.byteLength % BLOCK)) % BLOCK;
		if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
	}
	blocks.push(Buffer.alloc(BLOCK * 2, 0));
	return Buffer.concat(blocks);
}

function field(header: Buffer, offset: number, length: number): string {
	const slice = header.subarray(offset, offset + length);
	const end = slice.indexOf(0);
	const text = slice.subarray(0, end < 0 ? slice.length : end);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(text);
	} catch {
		fail("archive header contains invalid UTF-8");
	}
}

function octal(header: Buffer, offset: number, length: number, name: string, allowEmpty = false): number {
	const text = field(header, offset, length).trim();
	if (text.length === 0) {
		if (allowEmpty) return 0;
		fail(`empty ${name} field in archive header`);
	}
	if (!/^[0-7]+$/.test(text)) fail(`non-octal ${name} field in archive header`);
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value)) fail(`${name} field is too large in archive header`);
	return value;
}

function allZero(bytes: Uint8Array): boolean {
	for (const byte of bytes) if (byte !== 0) return false;
	return true;
}

/** Parse and validate a ustar archive. Data slices alias `tar`. */
export function readTar(tar: Buffer): TarEntry[] {
	const entries: TarEntry[] = [];
	let offset = 0;
	let total = 0;
	let ended = false;

	while (offset + BLOCK <= tar.length) {
		const header = tar.subarray(offset, offset + BLOCK);
		if (allZero(header)) {
			if (tar.length - offset < BLOCK * 2) fail("truncated tar: missing end-of-archive blocks");
			if (!allZero(tar.subarray(offset))) fail("trailing data after end-of-archive blocks");
			ended = true;
			break;
		}
		if (entries.length >= CONTAINER_LIMITS.maxEntries) {
			fail(`archive has more than ${CONTAINER_LIMITS.maxEntries} entries`);
		}

		const storedChecksum = octal(header, 148, 8, "checksum");
		let actualChecksum = 0;
		for (let index = 0; index < BLOCK; index++) {
			actualChecksum += index >= 148 && index < 156 ? 0x20 : header[index]!;
		}
		if (actualChecksum !== storedChecksum) {
			fail(`bad tar checksum at offset ${offset}`);
		}
		if (header.toString("ascii", 257, 263) !== "ustar\0" || header.toString("ascii", 263, 265) !== "00") {
			fail(`not a ustar header at offset ${offset}`);
		}

		const type = header[156]!;
		if (type !== 0 && type !== 0x30) {
			const kind = type === 0x31 ? "hardlink" : type === 0x32 ? "symlink" : type === 0x35 ? "directory" : `type '${String.fromCharCode(type)}'`;
			fail(`unsupported archive entry ${kind} at offset ${offset}`);
		}
		if (!allZero(header.subarray(157, 257))) fail(`archive entry at offset ${offset} has a link target`);

		const mode = octal(header, 100, 8, "mode");
		const uid = octal(header, 108, 8, "uid");
		const gid = octal(header, 116, 8, "gid");
		const mtime = octal(header, 136, 12, "mtime");
		if (mode !== 0o644 || uid !== 0 || gid !== 0 || mtime !== 0) {
			fail(`archive entry at offset ${offset} is not deterministic (mode 0644, uid/gid 0, mtime 0)`);
		}

		const name = field(header, 0, 100);
		const prefix = field(header, 345, 155);
		const path = validateArchivePath(prefix.length > 0 ? `${prefix}/${name}` : name);

		const size = octal(header, 124, 12, "size");
		if (size > CONTAINER_LIMITS.maxEntryBytes) {
			fail(`entry ${path} declares ${size} bytes, above the ${CONTAINER_LIMITS.maxEntryBytes}-byte limit`);
		}
		total += size;
		if (total > CONTAINER_LIMITS.maxTotalBytes) {
			fail(`archive declares more than ${CONTAINER_LIMITS.maxTotalBytes} uncompressed bytes`);
		}
		const dataStart = offset + BLOCK;
		const dataEnd = dataStart + size;
		const paddedEnd = dataStart + Math.ceil(size / BLOCK) * BLOCK;
		if (dataEnd > tar.length || paddedEnd > tar.length) {
			fail(`truncated tar: entry ${path} declares ${size} bytes past the end of the archive`);
		}
		entries.push({ path, size, data: tar.subarray(dataStart, dataEnd) });
		offset = paddedEnd;
	}

	if (!ended) fail("truncated tar: missing end-of-archive marker");
	return entries;
}

function requireManifest(entries: TarEntry[]): TarEntry {
	let manifest: TarEntry | undefined;
	const seen = new Set<string>();
	for (const entry of entries) {
		if (seen.has(entry.path)) fail(`duplicate entry: ${entry.path}`);
		seen.add(entry.path);
		if (entry.path === MANIFEST_ENTRY) {
			manifest = entry;
			continue;
		}
		if (entry.path.startsWith(LAYER_PREFIX) && entry.path.length > LAYER_PREFIX.length) continue;
		fail(`unexpected archive entry: ${entry.path}`);
	}
	if (!manifest) fail("missing manifest.json");
	return manifest;
}

/**
 * Read and fully verify a container: gzip, tar structure, entry paths,
 * manifest schema, and every layer's declared size and SHA-256.
 */
export function openContainer(bytes: Uint8Array): OpenedContainer {
	if (!isContainer(bytes)) fail("not a gzip-compressed .wmi container");
	let tar: Buffer;
	try {
		tar = gunzipSync(bytes, { maxOutputLength: CONTAINER_LIMITS.maxTotalBytes });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ERR_BUFFER_TOO_LARGE") {
			fail(`uncompressed data exceeds ${CONTAINER_LIMITS.maxTotalBytes} bytes`);
		}
		fail(`cannot decompress: ${error instanceof Error ? error.message : String(error)}`);
	}
	const entries = readTar(tar);
	const manifestEntry = requireManifest(entries);
	if (manifestEntry.size > CONTAINER_LIMITS.maxManifestBytes) {
		fail(`manifest.json exceeds ${CONTAINER_LIMITS.maxManifestBytes} bytes`);
	}
	let manifestText: string;
	try {
		manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestEntry.data);
	} catch {
		fail("manifest.json is not valid UTF-8");
	}
	const manifest = parseWmiManifest(manifestText);

	const byPath = new Map(entries.map((entry) => [entry.path, entry]));
	const layers: ContainerLayer[] = [];
	const referenced = new Set<string>();
	for (const layer of manifest.layers) {
		if (isRemote(layer.path)) fail(`manifest layer ${layer.path} is remote; a container must embed its layers`);
		const archivePath = `${LAYER_PREFIX}${layer.path}`;
		if (referenced.has(archivePath)) fail(`manifest references the same layer twice: ${layer.path}`);
		referenced.add(archivePath);
		const entry = byPath.get(archivePath);
		if (!entry) fail(`missing layer in archive: ${archivePath}`);
		if (layer.size === undefined || layer.sha256 === undefined) {
			fail(`manifest layer ${layer.path} has no size/sha256; refusing to trust it`);
		}
		if (entry.size !== layer.size) {
			fail(`layer ${layer.path}: size ${entry.size}, expected ${layer.size}`);
		}
		const digest = sha256Bytes(entry.data);
		if (digest !== layer.sha256) {
			fail(`layer ${layer.path}: sha256 ${digest}, expected ${layer.sha256}`);
		}
		layers.push({ layer, archivePath, data: entry.data });
	}
	for (const entry of entries) {
		if (entry.path !== MANIFEST_ENTRY && !referenced.has(entry.path)) {
			fail(`archive entry is not referenced by the manifest: ${entry.path}`);
		}
	}
	return { manifest, manifestBytes: manifestEntry.data, entries, layers };
}

/**
 * Build a container from an unchanged manifest and already-verified layer
 * bytes. Callers must validate the manifest and layers (the CLI does) before
 * calling this; the archive itself is validated for path safety.
 */
export function packContainer(manifestBytes: Uint8Array, layers: Array<{ path: string; data: Uint8Array }>): Buffer {
	if (manifestBytes.byteLength > CONTAINER_LIMITS.maxManifestBytes) {
		fail(`manifest.json exceeds ${CONTAINER_LIMITS.maxManifestBytes} bytes`);
	}
	const sorted = [...layers].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const entries: TarInput[] = [{ path: MANIFEST_ENTRY, data: manifestBytes }];
	const seen = new Set<string>();
	for (const layer of sorted) {
		if (isRemote(layer.path)) fail(`remote layer cannot be packed: ${layer.path}`);
		const archivePath = `${LAYER_PREFIX}${layer.path}`;
		validateArchivePath(archivePath);
		if (seen.has(archivePath)) fail(`duplicate layer path: ${layer.path}`);
		seen.add(archivePath);
		entries.push({ path: archivePath, data: layer.data });
	}
	return gzipSync(writeTar(entries), { level: 9 });
}
