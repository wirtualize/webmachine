/**
 * Self-describing v64 snapshots: metadata, persistent-disk references and the
 * emulator state bytes from v64's `save_state()`.
 *
 * What a v64 snapshot captures:
 *   - the emulator's state (CPU, RAM, devices, VGA, firmware variables, TPM
 *     store) as returned by v64 `save_state()`;
 *   - the machine configuration needed to build a matching emulator;
 *   - artifact SHA-256 digests so a restore refuses a different v64 build,
 *     BIOS/OVMF, VGA adapter or plugin;
 *   - the SDK's bounded serial replay text and whether the shell was ready;
 *   - for IdbDisk/OpfsDisk, a write-back reference (identity, generation,
 *     size), never the disk's bytes: the image stays in IndexedDB/OPFS.
 *
 * What it does not capture is refused by V64Machine.snapshot(): Wisp network
 * connections, read-only media disks, and machines over 2048 MiB whose state
 * needs v64's streaming snapshot API.
 */

import { V64IntegrityError, V64StateError, V64UnsupportedError } from "./errors.js";
import { parseGeneration, type V64WritebackState } from "./disk-state.js";
import type { V64BootSpec, V64IsoInfo, V64IsoSource } from "./types.js";

export const V64_SNAPSHOT_FORMAT = "wm-v64-snapshot";
export const V64_SNAPSHOT_VERSION = 1;

const SNAPSHOT_MAGIC = "WMV64SNP";
/** 8-byte magic, version byte, u32 header length, u32 CRC-32 of header + state. */
const FIXED_HEADER_BYTES = 17;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;

export type V64SnapshotCpuFeatures = "x86-64-v1" | "x86-64-v2" | "x86-64-v3";

export interface V64SnapshotIsoConfig {
	mode: "none" | "cached" | "url";
	url: string | null;
	size: number | null;
	sha256: string | null;
	verify: boolean;
	verifyMaxMiB: number | null;
	name: string | null;
}

export interface V64SnapshotDiskConfig {
	backend: "memory" | "idb" | "opfs";
	sizeMiB: number;
	name: string;
}

export interface V64SnapshotMediaDisk {
	name: string | null;
	bytes: number;
}

export interface V64SnapshotMachineConfig {
	memoryMiB: number;
	cpus: number;
	smpJit: boolean;
	disableJit: boolean;
	acpi: boolean;
	machineType: "i440fx" | "q35";
	qemuCompatible: boolean;
	cpuFeatures: V64SnapshotCpuFeatures | null;
	firmware: "bios" | "uefi";
	secureBoot: boolean;
	tpm: boolean;
	network: "none" | "wisp";
	wispUrl: string | null;
	bootOrder: "cd" | "hd";
	iso: V64SnapshotIsoConfig;
	display: { width: number; height: number };
	cmdline: string;
	autoLogin: boolean;
	waitForLogin: boolean;
	loginUser: string;
	loginPrompt: string;
	shellPrompt: string;
	requireIntegrity: boolean;
	disk: V64SnapshotDiskConfig | null;
	mediaDisks: V64SnapshotMediaDisk[];
}

export interface V64SnapshotIsoInfo {
	url: string;
	size: number;
	sha256: string | null;
	name: string | null;
}

export interface V64SnapshotDiskState extends V64SnapshotDiskConfig {
	byteLength: number;
	identity: string | null;
	generation: number | null;
	/** v64 write-back reference for idb/opfs; null for a memory disk or no disk. */
	reference: V64WritebackState | null;
}

export interface V64SnapshotSerial {
	text: string;
	shellReady: boolean;
	bytes: number;
}

export interface V64Snapshot {
	format: typeof V64_SNAPSHOT_FORMAT;
	version: typeof V64_SNAPSHOT_VERSION;
	createdAt: string;
	machine: V64SnapshotMachineConfig;
	disk: V64SnapshotDiskState | null;
	artifacts: Record<string, string>;
	iso: V64SnapshotIsoInfo | null;
	serial: V64SnapshotSerial;
	stateBytes: number;
	/** CRC-32 over the canonical JSON header followed by the state bytes. */
	contentCrc32: number;
	state: ArrayBuffer;
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		table[index] = value >>> 0;
	}
	return table;
})();

function crc32Update(crc: number, bytes: Uint8Array): number {
	for (let index = 0; index < bytes.byteLength; index++) {
		crc = (CRC_TABLE[(crc ^ (bytes[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return crc;
}

/** Standard IEEE CRC-32 (the same polynomial as zlib/v64's stream records). */
export function crc32(bytes: Uint8Array): number {
	return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

function contentCrc32(headerBytes: Uint8Array, stateBytes: Uint8Array): number {
	const crc = crc32Update(crc32Update(0xffffffff, headerBytes), stateBytes);
	return (crc ^ 0xffffffff) >>> 0;
}

type V64SnapshotHeader = Omit<V64Snapshot, "state" | "contentCrc32">;

function snapshotHeader(snapshot: Omit<V64Snapshot, "state" | "contentCrc32">): V64SnapshotHeader {
	return {
		format: snapshot.format,
		version: snapshot.version,
		createdAt: snapshot.createdAt,
		machine: snapshot.machine,
		disk: snapshot.disk,
		artifacts: snapshot.artifacts,
		iso: snapshot.iso,
		serial: snapshot.serial,
		stateBytes: snapshot.stateBytes,
	};
}

function headerBytesOf(header: V64SnapshotHeader): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(header));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value: unknown, minimum: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function isSha256(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function validateIsoConfig(value: unknown): V64SnapshotIsoConfig {
	if (!isRecord(value)) throw new V64StateError("snapshot: machine.iso is not an object");
	const { mode, url, size, sha256, verify, verifyMaxMiB, name } = value;
	if (mode !== "none" && mode !== "cached" && mode !== "url") {
		throw new V64StateError("snapshot: machine.iso.mode is invalid");
	}
	if (mode === "url") {
		if (!isString(url) || !url) throw new V64StateError("snapshot: machine.iso.url is missing");
	} else if (url !== null) {
		throw new V64StateError("snapshot: machine.iso.url must be null unless mode is url");
	}
	if (size !== null && !isInt(size, 1)) throw new V64StateError("snapshot: machine.iso.size is invalid");
	if (sha256 !== null && !isSha256(sha256)) throw new V64StateError("snapshot: machine.iso.sha256 is invalid");
	if (!isBoolean(verify)) throw new V64StateError("snapshot: machine.iso.verify is invalid");
	if (verifyMaxMiB !== null && !isInt(verifyMaxMiB, 1)) {
		throw new V64StateError("snapshot: machine.iso.verifyMaxMiB is invalid");
	}
	if (name !== null && !isString(name)) throw new V64StateError("snapshot: machine.iso.name is invalid");
	return {
		mode,
		url: url as string | null,
		size: size as number | null,
		sha256: sha256 as string | null,
		verify,
		verifyMaxMiB: verifyMaxMiB as number | null,
		name: name as string | null,
	};
}

function validateDiskConfig(value: unknown): V64SnapshotDiskConfig | null {
	if (value === null) return null;
	if (!isRecord(value)) throw new V64StateError("snapshot: machine.disk is not an object");
	const { backend, sizeMiB, name } = value;
	if (backend !== "memory" && backend !== "idb" && backend !== "opfs") {
		throw new V64StateError("snapshot: machine.disk.backend is invalid");
	}
	if (!isInt(sizeMiB, 1)) throw new V64StateError("snapshot: machine.disk.sizeMiB is invalid");
	if (!isString(name) || !name) throw new V64StateError("snapshot: machine.disk.name is invalid");
	return { backend, sizeMiB, name };
}

function validateMachineConfig(value: unknown): V64SnapshotMachineConfig {
	if (!isRecord(value)) throw new V64StateError("snapshot: machine is not an object");
	const machine = value;
	if (!isInt(machine.memoryMiB, 32)) throw new V64StateError("snapshot: machine.memoryMiB is invalid");
	if (!isInt(machine.cpus, 1) || machine.cpus > 8) throw new V64StateError("snapshot: machine.cpus is invalid");
	for (const field of ["smpJit", "disableJit", "acpi", "secureBoot", "tpm", "autoLogin", "waitForLogin", "requireIntegrity"] as const) {
		if (!isBoolean(machine[field])) throw new V64StateError(`snapshot: machine.${field} is invalid`);
	}
	if (machine.machineType !== "i440fx" && machine.machineType !== "q35") {
		throw new V64StateError("snapshot: machine.machineType is invalid");
	}
	if (!isBoolean(machine.qemuCompatible)) throw new V64StateError("snapshot: machine.qemuCompatible is invalid");
	if (
		machine.cpuFeatures !== null &&
		machine.cpuFeatures !== "x86-64-v1" &&
		machine.cpuFeatures !== "x86-64-v2" &&
		machine.cpuFeatures !== "x86-64-v3"
	) {
		throw new V64StateError("snapshot: machine.cpuFeatures is invalid");
	}
	if (machine.firmware !== "bios" && machine.firmware !== "uefi") {
		throw new V64StateError("snapshot: machine.firmware is invalid");
	}
	if (machine.network !== "none" && machine.network !== "wisp") {
		throw new V64StateError("snapshot: machine.network is invalid");
	}
	if (machine.wispUrl !== null && !isString(machine.wispUrl)) {
		throw new V64StateError("snapshot: machine.wispUrl is invalid");
	}
	if (machine.bootOrder !== "cd" && machine.bootOrder !== "hd") {
		throw new V64StateError("snapshot: machine.bootOrder is invalid");
	}
	if (!isRecord(machine.display) || !isInt(machine.display.width, 1) || !isInt(machine.display.height, 1)) {
		throw new V64StateError("snapshot: machine.display is invalid");
	}
	for (const field of ["cmdline", "loginUser", "loginPrompt", "shellPrompt"] as const) {
		if (!isString(machine[field])) throw new V64StateError(`snapshot: machine.${field} is invalid`);
	}
	if (!Array.isArray(machine.mediaDisks)) throw new V64StateError("snapshot: machine.mediaDisks is invalid");
	const mediaDisks = machine.mediaDisks.map((entry) => {
		if (!isRecord(entry) || (entry.name !== null && !isString(entry.name)) || !isInt(entry.bytes, 1)) {
			throw new V64StateError("snapshot: machine.mediaDisks contains an invalid entry");
		}
		return { name: entry.name as string | null, bytes: entry.bytes as number };
	});
	return {
		memoryMiB: machine.memoryMiB,
		cpus: machine.cpus,
		smpJit: machine.smpJit as boolean,
		disableJit: machine.disableJit as boolean,
		acpi: machine.acpi as boolean,
		machineType: machine.machineType,
		qemuCompatible: machine.qemuCompatible,
		cpuFeatures: machine.cpuFeatures as V64SnapshotCpuFeatures | null,
		firmware: machine.firmware,
		secureBoot: machine.secureBoot as boolean,
		tpm: machine.tpm as boolean,
		network: machine.network,
		wispUrl: machine.wispUrl as string | null,
		bootOrder: machine.bootOrder,
		iso: validateIsoConfig(machine.iso),
		display: { width: machine.display.width, height: machine.display.height },
		cmdline: machine.cmdline as string,
		autoLogin: machine.autoLogin as boolean,
		waitForLogin: machine.waitForLogin as boolean,
		loginUser: machine.loginUser as string,
		loginPrompt: machine.loginPrompt as string,
		shellPrompt: machine.shellPrompt as string,
		requireIntegrity: machine.requireIntegrity as boolean,
		disk: validateDiskConfig(machine.disk),
		mediaDisks,
	};
}

function validateDiskState(value: unknown, config: V64SnapshotDiskConfig | null): V64SnapshotDiskState | null {
	if (config === null) {
		if (value !== null) throw new V64StateError("snapshot: disk state exists without a disk in machine.disk");
		return null;
	}
	if (!isRecord(value)) throw new V64StateError("snapshot: disk state is missing");
	if (value.backend !== config.backend || value.sizeMiB !== config.sizeMiB || value.name !== config.name) {
		throw new V64StateError("snapshot: disk state does not match machine.disk");
	}
	if (!isInt(value.byteLength, 1) || value.byteLength !== config.sizeMiB * 1024 * 1024) {
		throw new V64StateError("snapshot: disk state byteLength is invalid");
	}
	if (config.backend === "memory") {
		if (value.identity !== null || value.generation !== null || value.reference !== null) {
			throw new V64StateError("snapshot: a memory disk must not carry a write-back reference");
		}
		return {
			backend: config.backend,
			sizeMiB: config.sizeMiB,
			name: config.name,
			byteLength: value.byteLength,
			identity: null,
			generation: null,
			reference: null,
		};
	}
	if (!isString(value.identity) || !value.identity) throw new V64StateError("snapshot: persistent disk identity is missing");
	if (!isInt(value.generation, 0)) {
		throw new V64StateError("snapshot: persistent disk generation is not a non-negative integer");
	}
	const reference = value.reference;
	if (
		!Array.isArray(reference) ||
		reference.length !== 5 ||
		reference[0] !== "v86-writeback" ||
		reference[1] !== 1 ||
		reference[2] !== value.identity ||
		parseGeneration(reference[3]) !== value.generation ||
		reference[4] !== value.byteLength
	) {
		throw new V64StateError("snapshot: persistent disk reference is invalid");
	}
	return {
		backend: config.backend,
		sizeMiB: config.sizeMiB,
		name: config.name,
		byteLength: value.byteLength,
		identity: value.identity,
		generation: value.generation,
		reference: reference as V64WritebackState,
	};
}

function validateIsoInfo(value: unknown): V64SnapshotIsoInfo | null {
	if (value === null) return null;
	if (!isRecord(value)) throw new V64StateError("snapshot: iso info is invalid");
	if (!isString(value.url) || !value.url) throw new V64StateError("snapshot: iso info url is invalid");
	if (!isInt(value.size, 1)) throw new V64StateError("snapshot: iso info size is invalid");
	if (value.sha256 !== null && !isSha256(value.sha256)) throw new V64StateError("snapshot: iso info sha256 is invalid");
	if (value.name !== null && !isString(value.name)) throw new V64StateError("snapshot: iso info name is invalid");
	return {
		url: value.url,
		size: value.size,
		sha256: value.sha256 as string | null,
		name: value.name as string | null,
	};
}

function normalizeV64Snapshot(value: unknown): Omit<V64Snapshot, "contentCrc32"> {
	if (!isRecord(value)) throw new V64StateError("snapshot: value is not an object");
	if (value.format !== V64_SNAPSHOT_FORMAT) throw new V64StateError("snapshot: unknown format");
	if (value.version !== V64_SNAPSHOT_VERSION) {
		throw new V64StateError(`snapshot: unsupported version ${String(value.version)} (this build reads ${V64_SNAPSHOT_VERSION})`);
	}
	if (!isString(value.createdAt)) throw new V64StateError("snapshot: createdAt is invalid");
	const machine = validateMachineConfig(value.machine);
	const disk = validateDiskState(value.disk, machine.disk);
	if (!isRecord(value.artifacts)) throw new V64StateError("snapshot: artifacts is not an object");
	const artifacts: Record<string, string> = {};
	for (const [name, digest] of Object.entries(value.artifacts)) {
		if (!name || !isSha256(digest)) throw new V64StateError(`snapshot: artifact ${name || "(empty)"} digest is invalid`);
		artifacts[name] = digest;
	}
	const iso = validateIsoInfo(value.iso);
	if (!isRecord(value.serial)) throw new V64StateError("snapshot: serial is not an object");
	if (!isString(value.serial.text) || !isBoolean(value.serial.shellReady) || !isInt(value.serial.bytes, 0)) {
		throw new V64StateError("snapshot: serial state is invalid");
	}
	const serial: V64SnapshotSerial = {
		text: value.serial.text,
		shellReady: value.serial.shellReady,
		bytes: value.serial.bytes,
	};
	if (!(value.state instanceof ArrayBuffer)) throw new V64StateError("snapshot: state must be an ArrayBuffer");
	if (!isInt(value.stateBytes, 1) || value.stateBytes !== value.state.byteLength) {
		throw new V64StateError(
			`snapshot: state is ${value.state.byteLength} bytes but the header says ${String(value.stateBytes)}`,
		);
	}
	return {
		format: V64_SNAPSHOT_FORMAT,
		version: V64_SNAPSHOT_VERSION,
		createdAt: value.createdAt,
		machine,
		disk,
		artifacts,
		iso,
		serial,
		stateBytes: value.stateBytes,
		state: value.state,
	};
}

/** Validate a snapshot object and its header+state CRC before use. */
export function validateV64Snapshot(value: unknown): V64Snapshot {
	const normalized = normalizeV64Snapshot(value);
	const digest = contentCrc32(headerBytesOf(snapshotHeader(normalized)), new Uint8Array(normalized.state));
	const provided = isRecord(value) ? value.contentCrc32 : undefined;
	if (!isInt(provided, 0) || provided !== digest) {
		throw new V64StateError(
			`snapshot: header/state failed its CRC-32 check (header ${String(provided)}, actual ${digest})`,
		);
	}
	return { ...normalized, contentCrc32: provided };
}

/** Validate a snapshot's fields and compute its header+state CRC. */
export function sealV64Snapshot(value: unknown): V64Snapshot {
	const normalized = normalizeV64Snapshot(value);
	const digest = contentCrc32(headerBytesOf(snapshotHeader(normalized)), new Uint8Array(normalized.state));
	return { ...normalized, contentCrc32: digest };
}

/** Serialize a snapshot to one self-describing byte array. */
export function encodeV64Snapshot(snapshot: V64Snapshot): Uint8Array {
	const validated = validateV64Snapshot(snapshot);
	const headerBytes = headerBytesOf(snapshotHeader(validated));
	if (headerBytes.byteLength === 0 || headerBytes.byteLength > MAX_HEADER_BYTES) {
		throw new V64StateError("snapshot: header is too large");
	}
	const stateBytes = new Uint8Array(validated.state);
	const digest = contentCrc32(headerBytes, stateBytes);
	const out = new Uint8Array(FIXED_HEADER_BYTES + headerBytes.byteLength + stateBytes.byteLength);
	out.set(new TextEncoder().encode(SNAPSHOT_MAGIC), 0);
	out[8] = V64_SNAPSHOT_VERSION;
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint32(9, headerBytes.byteLength, true);
	view.setUint32(13, digest, true);
	out.set(headerBytes, FIXED_HEADER_BYTES);
	out.set(stateBytes, FIXED_HEADER_BYTES + headerBytes.byteLength);
	return out;
}

/** Parse and validate a byte snapshot produced by `encodeV64Snapshot`. */
export function decodeV64Snapshot(input: Uint8Array | ArrayBuffer): V64Snapshot {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
	if (bytes.byteLength < FIXED_HEADER_BYTES) {
		throw new V64StateError(`snapshot: truncated (${bytes.byteLength} bytes, header needs ${FIXED_HEADER_BYTES})`);
	}
	const magic = new TextDecoder().decode(bytes.subarray(0, 8));
	if (magic !== SNAPSHOT_MAGIC) {
		throw new V64StateError("snapshot: not a WebMachine v64 snapshot (bad magic)");
	}
	const version = bytes[8];
	if (version !== V64_SNAPSHOT_VERSION) {
		throw new V64StateError(`snapshot: unsupported version ${String(version)} (this build reads ${V64_SNAPSHOT_VERSION})`);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const headerLength = view.getUint32(9, true);
	if (headerLength === 0 || headerLength > MAX_HEADER_BYTES || FIXED_HEADER_BYTES + headerLength > bytes.byteLength) {
		throw new V64StateError(`snapshot: invalid header length ${headerLength}`);
	}
	const storedCrc = view.getUint32(13, true);
	const headerBytes = bytes.subarray(FIXED_HEADER_BYTES, FIXED_HEADER_BYTES + headerLength);
	const stateView = bytes.subarray(FIXED_HEADER_BYTES + headerLength);
	const actualCrc = contentCrc32(headerBytes, stateView);
	if (actualCrc !== storedCrc) {
		throw new V64StateError(
			`snapshot: header/state failed its CRC-32 check (header ${storedCrc}, actual ${actualCrc})`,
		);
	}
	let header: unknown;
	try {
		header = JSON.parse(new TextDecoder().decode(headerBytes));
	} catch {
		throw new V64StateError("snapshot: header is not valid JSON");
	}
	if (!isRecord(header)) throw new V64StateError("snapshot: header is not an object");
	const state = stateView.slice().buffer;
	return validateV64Snapshot({ ...header, contentCrc32: storedCrc, state });
}

/** Rebuild the boot spec a snapshot was taken with (artifacts default unless supplied). */
export function specFromV64Snapshot(snapshot: V64Snapshot): V64BootSpec {
	const machine = snapshot.machine;
	if (machine.mediaDisks.length > 0) {
		throw new V64UnsupportedError("v64 snapshots do not capture read-only media disks; pass the same spec with mediaDisks");
	}
	let iso: V64BootSpec["iso"];
	if (machine.iso.mode === "none") iso = "none";
	else if (machine.iso.mode === "cached") iso = "cached";
	else {
		const source: V64IsoSource = { url: machine.iso.url ?? "" };
		if (machine.iso.size !== null) source.size = machine.iso.size;
		if (machine.iso.sha256 !== null) source.sha256 = machine.iso.sha256;
		if (machine.iso.verify) source.verify = true;
		if (machine.iso.verifyMaxMiB !== null) source.verifyMaxMiB = machine.iso.verifyMaxMiB;
		if (machine.iso.name !== null) source.name = machine.iso.name;
		iso = source;
	}
	return {
		memoryMiB: machine.memoryMiB,
		cpus: machine.cpus,
		smpJit: machine.smpJit as boolean,
		disableJit: machine.disableJit as boolean,
		acpi: machine.acpi as boolean,
		machineType: machine.machineType,
		...(machine.qemuCompatible ? { qemuCompatible: true } : {}),
		...(machine.cpuFeatures ? { cpuFeatures: machine.cpuFeatures } : {}),
		firmware: machine.firmware,
		secureBoot: machine.secureBoot as boolean,
		tpm: machine.tpm as boolean,
		network: machine.network,
		...(machine.wispUrl ? { wispUrl: machine.wispUrl } : {}),
		bootOrder: machine.bootOrder,
		iso,
		display: { ...machine.display },
		cmdline: machine.cmdline as string,
		autoLogin: machine.autoLogin as boolean,
		waitForLogin: machine.waitForLogin as boolean,
		loginUser: machine.loginUser as string,
		loginPrompt: machine.loginPrompt as string,
		shellPrompt: machine.shellPrompt as string,
		requireIntegrity: machine.requireIntegrity as boolean,
		...(machine.disk
			? { disk: { sizeMiB: machine.disk.sizeMiB, backend: machine.disk.backend, name: machine.disk.name } }
			: {}),
	};
}

function isoConfigMismatch(expected: V64SnapshotIsoConfig, actual: V64SnapshotIsoConfig): string | null {
	for (const field of ["mode", "url", "size", "sha256", "verify", "verifyMaxMiB", "name"] as const) {
		if (expected[field] !== actual[field]) {
			return `iso.${field} is ${JSON.stringify(expected[field])} in the snapshot but ${JSON.stringify(actual[field])} here`;
		}
	}
	return null;
}

/** Compare the guest-visible configuration; null when they match. */
export function compareV64SnapshotConfig(
	expected: V64SnapshotMachineConfig,
	actual: V64SnapshotMachineConfig,
): string | null {
	const fields = [
		"memoryMiB",
		"cpus",
		"smpJit",
		"disableJit",
		"acpi",
		"machineType",
		"qemuCompatible",
		"cpuFeatures",
		"firmware",
		"secureBoot",
		"tpm",
		"network",
		"wispUrl",
		"bootOrder",
		"cmdline",
		"autoLogin",
		"waitForLogin",
		"loginUser",
		"loginPrompt",
		"shellPrompt",
	] as const;
	for (const field of fields) {
		if (expected[field] !== actual[field]) {
			return `${field} is ${JSON.stringify(expected[field])} in the snapshot but ${JSON.stringify(actual[field])} here`;
		}
	}
	if (expected.display.width !== actual.display.width || expected.display.height !== actual.display.height) {
		return `display is ${expected.display.width}x${expected.display.height} in the snapshot but ` +
			`${actual.display.width}x${actual.display.height} here`;
	}
	const iso = isoConfigMismatch(expected.iso, actual.iso);
	if (iso) return iso;
	if ((expected.disk === null) !== (actual.disk === null)) return "disk presence differs from the snapshot";
	if (expected.disk && actual.disk) {
		if (expected.disk.backend !== actual.disk.backend) {
			return `disk.backend is ${JSON.stringify(expected.disk.backend)} in the snapshot but ${JSON.stringify(actual.disk.backend)} here`;
		}
		if (expected.disk.sizeMiB !== actual.disk.sizeMiB) {
			return `disk.sizeMiB is ${expected.disk.sizeMiB} in the snapshot but ${actual.disk.sizeMiB} here`;
		}
		if (expected.disk.name !== actual.disk.name) {
			return `disk.name is ${JSON.stringify(expected.disk.name)} in the snapshot but ${JSON.stringify(actual.disk.name)} here`;
		}
	}
	if (JSON.stringify(expected.mediaDisks) !== JSON.stringify(actual.mediaDisks)) {
		return "mediaDisks differ from the snapshot";
	}
	return null;
}

/** Check the artifacts prepared for this boot against the snapshot's digests. */
export function compareV64SnapshotArtifacts(
	expected: Record<string, string>,
	actual: ReadonlyArray<{ name: string; sha256: string }>,
): void {
	const byName = new Map(actual.map((asset) => [asset.name, asset.sha256]));
	for (const [name, digest] of Object.entries(expected)) {
		const actualDigest = byName.get(name);
		if (!actualDigest) {
			throw new V64IntegrityError(`snapshot: artifact ${name} is missing from this boot`);
		}
		if (actualDigest !== digest) {
			throw new V64IntegrityError(
				`snapshot: artifact ${name} has SHA-256 ${actualDigest}, but the snapshot was taken with ${digest}`,
			);
		}
		byName.delete(name);
	}
	if (byName.size > 0) {
		const extra = [...byName.keys()].sort().join(", ");
		throw new V64IntegrityError(`snapshot: this boot prepares artifacts not in the snapshot: ${extra}`);
	}
}

/** Check the resolved ISO against the snapshot's provenance. */
export function compareV64SnapshotIso(expected: V64SnapshotIsoInfo | null, actual: V64IsoInfo | null): void {
	if ((expected === null) !== (actual === null)) {
		throw new V64StateError("snapshot: the ISO attachment differs from the snapshot");
	}
	if (!expected || !actual) return;
	if (expected.url !== actual.url) {
		throw new V64StateError(`snapshot: ISO url is ${actual.url}, but the snapshot used ${expected.url}`);
	}
	if (expected.size !== actual.size) {
		throw new V64StateError(`snapshot: ISO size is ${actual.size}, but the snapshot used ${expected.size}`);
	}
	if (expected.sha256 !== actual.sha256) {
		throw new V64StateError(
			`snapshot: ISO sha256 is ${actual.sha256 ?? "unrecorded"}, but the snapshot used ${expected.sha256 ?? "unrecorded"}`,
		);
	}
}

/** Check the opened persistent disk against the snapshot's write-back reference. */
export function checkV64SnapshotDisk(expected: V64SnapshotDiskState | null, actual: V64WritebackState | null): void {
	if (!expected || expected.reference === null) {
		if (actual !== null) throw new V64StateError("snapshot: this machine has a persistent disk the snapshot did not");
		return;
	}
	if (actual === null) {
		throw new V64StateError(`snapshot: disk ${expected.name} is missing from this machine`);
	}
	if (actual[2] !== expected.identity) {
		throw new V64StateError(`snapshot: disk ${expected.name} is a different image (identity mismatch)`);
	}
	if (expected.generation === null) {
		throw new V64StateError(`snapshot: disk ${expected.name} has no generation`);
	}
	const actualGeneration = parseGeneration(actual[3]);
	if (actualGeneration === null) {
		throw new V64StateError(
			`snapshot: disk ${expected.name} reports an invalid generation ${JSON.stringify(actual[3])}`,
		);
	}
	if (actualGeneration !== expected.generation) {
		const suffix = actualGeneration > expected.generation ? " (the disk was written after the snapshot)" : "";
		throw new V64StateError(
			`snapshot: disk ${expected.name} is at generation ${actualGeneration}, ` +
				`the snapshot has ${expected.generation}${suffix}`,
		);
	}
	if (actual[4] !== expected.byteLength) {
		throw new V64StateError(
			`snapshot: disk ${expected.name} is ${String(actual[4])} bytes, the snapshot has ${expected.byteLength}`,
		);
	}
}
