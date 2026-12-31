/**
 * V64Machine: a real full-system x86-64 PC in the browser.
 *
 * v64 (a v86 fork, BSD-2-Clause) supplies the CPU, PC devices, SeaBIOS boot,
 * serial port and VGA text adapter. This class owns the honest SDK surface:
 * lifecycle, a replayable serial console, serial-shell `exec`, VGA canvas
 * access, timings and capability reporting. It does not simulate boot or
 * fabricate command results.
 */

import { IdbDisk } from "./idb-disk.js";
import { OpfsDisk } from "./opfs-disk.js";
import { parseGeneration, type V64WritebackState } from "./disk-state.js";
import { V64Error, V64IntegrityError, V64StateError, V64TimeoutError, V64UnsupportedError } from "./errors.js";
import { buildExecCommand, createMarkerToken, parseExecOutput, type ParsedExecOutput } from "./exec.js";
import {
	DEFAULT_ISO_VERIFY_BUDGET_MIB,
	fetchArtifactBytes,
	normalizeSha256,
	shortDigest,
	verifyArtifactBytes,
} from "./integrity.js";
import { ReplayBuffer } from "./serial.js";
import {
	V64_SNAPSHOT_FORMAT,
	V64_SNAPSHOT_VERSION,
	checkV64SnapshotDisk,
	compareV64SnapshotArtifacts,
	compareV64SnapshotConfig,
	compareV64SnapshotIso,
	decodeV64Snapshot,
	encodeV64Snapshot,
	sealV64Snapshot,
	specFromV64Snapshot,
	validateV64Snapshot,
	type V64Snapshot,
	type V64SnapshotDiskState,
	type V64SnapshotIsoConfig,
	type V64SnapshotMachineConfig,
} from "./snapshot.js";
import { checkV64Support } from "./support.js";
import type {
	V64ArtifactIntegrity,
	V64Artifacts,
	V64ArtifactUrls,
	V64BootProgress,
	V64BootSpec,
	V64BootTimings,
	V64CanvasStats,
	V64Capabilities,
	V64ExecOptions,
	V64ExecResult,
	V64Frame,
	V64IntegrityReport,
	V64IsoInfo,
	V64IsoSpec,
	V64NetworkInfo,
	V64State,
	V64Stats,
} from "./types.js";

const DEFAULT_MEMORY_MIB = 512;
const DEFAULT_BOOT_TIMEOUT_MS = 300_000;
const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_DISPLAY = { width: 1024, height: 768 };
const DEFAULT_LOGIN_PROMPT = "localhost login:";
const DEFAULT_SHELL_PROMPT = "localhost:~#";
// v64's Wisp adapter answers DHCP itself with these fixed addresses and uses
// the browser's DoH clients for UDP:53 (the adapter's defaults).
const WISP_GUEST_ADDRESS = "192.168.86.100";
const WISP_ROUTER = "192.168.86.1";
// v64's own boot-order constants (src/rtc.js): the digits are devices in
// boot order, 3 = CD, 1 = floppy, 2 = hard disk.
const BOOT_ORDER_CD_FIRST = 0x123;
const BOOT_ORDER_HD_FIRST = 0x312;
const REPLAY_CHARS = 256 * 1024;
const MAX_EXEC_BUFFER = 4 * 1024 * 1024;
const VRAM_BYTES = 8 * 1024 * 1024;
const DEFAULT_CMDLINE =
	"console=ttyS0,115200 earlyprintk=serial,ttyS0,115200 loglevel=7 nokaslr panic=-1 " +
	"modules=loop,squashfs,sd-mod,usb-storage";

const DEFAULT_ARTIFACTS: Required<V64ArtifactUrls> = {
	wasmUrl: "/v64/build/v86.wasm",
	graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
	biosUrl: "/v64/bios/seabios.bin",
	vgaBiosUrl: "/v64/bios/vgabios.bin",
	uefiCodeUrl: "/v64/bios/ovmf-code.fd",
	uefiVarsUrl: "/v64/bios/ovmf-vars.fd",
	uefiSecureCodeUrl: "/v64/bios/ovmf-secure-code.fd",
	uefiSecureVarsUrl: "/v64/bios/ovmf-vars-ms.fd",
	tpmPluginUrl: "/v64/build/v86-tpm.js",
	tpmWasmUrl: "/v64/build/libtpms.wasm",
	netAdapterUrl: "/v64/build/v86-e1000.js",
};

const ARTIFACT_LABELS = {
	wasm: "v86 wasm core",
	graphicsAdapter: "graphics adapter plugin",
	bios: "SeaBIOS",
	vgaBios: "VGA BIOS",
	uefiCode: "OVMF code",
	uefiVars: "OVMF variables",
	uefiSecureCode: "OVMF Secure Boot code",
	uefiSecureVars: "OVMF Secure Boot variables",
	tpmPlugin: "TPM plugin",
	tpmWasm: "libtpms wasm",
	netAdapter: "e1000 network adapter",
} as const;

type SmallArtifactName = keyof typeof ARTIFACT_LABELS;

interface NormalizedArtifacts {
	wasmUrl: string;
	graphicsAdapterUrl: string;
	biosUrl: string;
	vgaBiosUrl: string;
	uefiCodeUrl: string;
	uefiVarsUrl: string;
	uefiSecureCodeUrl: string;
	uefiSecureVarsUrl: string;
	tpmPluginUrl: string;
	tpmWasmUrl: string;
	netAdapterUrl: string;
	wasmSha256?: string;
	graphicsAdapterSha256?: string;
	biosSha256?: string;
	vgaBiosSha256?: string;
	uefiCodeSha256?: string;
	uefiVarsSha256?: string;
	uefiSecureCodeSha256?: string;
	uefiSecureVarsSha256?: string;
	tpmPluginSha256?: string;
	tpmWasmSha256?: string;
	netAdapterSha256?: string;
}

interface ArtifactPlanEntry {
	name: SmallArtifactName;
	label: string;
	url: string;
	sha256?: string;
	delivery: "buffer" | "blob-url";
	/** MIME type for a blob URL; ignored for buffers. */
	blobType?: string;
}

interface PreparedArtifact {
	bytes: ArrayBuffer;
	/** Blob URL holding the same bytes when v64 only accepts a URL. */
	url: string | null;
	integrity: V64ArtifactIntegrity;
}

type PreparedArtifacts = Map<SmallArtifactName, PreparedArtifact>;

function emptyIntegrity(): V64IntegrityReport {
	return {
		verified: [],
		recordedOnly: [],
		unrecorded: [],
		assets: [],
		iso: null,
		verificationMs: null,
	};
}

function normalizeArtifacts(input: V64Artifacts | undefined): NormalizedArtifacts {
	return {
		wasmUrl: input?.wasmUrl ?? DEFAULT_ARTIFACTS.wasmUrl,
		graphicsAdapterUrl: input?.graphicsAdapterUrl ?? DEFAULT_ARTIFACTS.graphicsAdapterUrl,
		biosUrl: input?.biosUrl ?? DEFAULT_ARTIFACTS.biosUrl,
		vgaBiosUrl: input?.vgaBiosUrl ?? DEFAULT_ARTIFACTS.vgaBiosUrl,
		uefiCodeUrl: input?.uefiCodeUrl ?? DEFAULT_ARTIFACTS.uefiCodeUrl,
		uefiVarsUrl: input?.uefiVarsUrl ?? DEFAULT_ARTIFACTS.uefiVarsUrl,
		uefiSecureCodeUrl: input?.uefiSecureCodeUrl ?? DEFAULT_ARTIFACTS.uefiSecureCodeUrl,
		uefiSecureVarsUrl: input?.uefiSecureVarsUrl ?? DEFAULT_ARTIFACTS.uefiSecureVarsUrl,
		tpmPluginUrl: input?.tpmPluginUrl ?? DEFAULT_ARTIFACTS.tpmPluginUrl,
		tpmWasmUrl: input?.tpmWasmUrl ?? DEFAULT_ARTIFACTS.tpmWasmUrl,
		netAdapterUrl: input?.netAdapterUrl ?? DEFAULT_ARTIFACTS.netAdapterUrl,
		wasmSha256: normalizeSha256(input?.wasmSha256, ARTIFACT_LABELS.wasm),
		graphicsAdapterSha256: normalizeSha256(input?.graphicsAdapterSha256, ARTIFACT_LABELS.graphicsAdapter),
		biosSha256: normalizeSha256(input?.biosSha256, ARTIFACT_LABELS.bios),
		vgaBiosSha256: normalizeSha256(input?.vgaBiosSha256, ARTIFACT_LABELS.vgaBios),
		uefiCodeSha256: normalizeSha256(input?.uefiCodeSha256, ARTIFACT_LABELS.uefiCode),
		uefiVarsSha256: normalizeSha256(input?.uefiVarsSha256, ARTIFACT_LABELS.uefiVars),
		uefiSecureCodeSha256: normalizeSha256(input?.uefiSecureCodeSha256, ARTIFACT_LABELS.uefiSecureCode),
		uefiSecureVarsSha256: normalizeSha256(input?.uefiSecureVarsSha256, ARTIFACT_LABELS.uefiSecureVars),
		tpmPluginSha256: normalizeSha256(input?.tpmPluginSha256, ARTIFACT_LABELS.tpmPlugin),
		tpmWasmSha256: normalizeSha256(input?.tpmWasmSha256, ARTIFACT_LABELS.tpmWasm),
		netAdapterSha256: normalizeSha256(input?.netAdapterSha256, ARTIFACT_LABELS.netAdapter),
	};
}

interface V86Instance {
	run(): Promise<void>;
	stop(): Promise<void>;
	destroy(): Promise<void>;
	serial0_send(data: string): void;
	add_listener(event: string, listener: (argument: unknown) => void): void;
	keyboard_send_scancodes?(codes: number[]): void;
	keyboard_send_text?(text: string): void;
	/** v64's device bus (the PS/2 mouse and tablet listen on it). */
	bus?: { send(name: string, argument?: unknown): void };
	/** v64's hot-plug SATA attach (ports 3-5), used before `run()` here. */
	attach_sata_drive?(port: number, file: unknown, options?: { cdrom?: boolean }): Promise<void>;
	/** v64's single-buffer snapshot (V8 state, RAM + devices + disk references). */
	save_state?(): Promise<ArrayBuffer>;
	restore_state?(state: ArrayBuffer): Promise<void>;
}

type V86Constructor = new (options: Record<string, unknown>) => V86Instance;

interface NormalizedSpec {
	memoryMiB: number;
	cpus: number;
	smpJit: boolean;
	disableJit: boolean;
	acpi: boolean;
	machineType: "i440fx" | "q35";
	qemuCompatible: boolean;
	cpuFeatures?: "x86-64-v1" | "x86-64-v2" | "x86-64-v3";
	iso: V64IsoSpec;
	bootOrder: "cd" | "hd";
	isoVerify: boolean;
	isoVerifyMaxMiB: number;
	display: { width: number; height: number };
	screenContainer: HTMLElement | null;
	artifacts: NormalizedArtifacts;
	requireIntegrity: boolean;
	firmware: "bios" | "uefi";
	secureBoot: boolean;
	tpm: boolean;
	cmdline: string;
	autoLogin: boolean;
	waitForLogin: boolean;
	loginUser: string;
	loginPrompt: string;
	shellPrompt: string;
	bootTimeoutMs: number;
	shellTimeoutMs: number;
	commandTimeoutMs: number;
	disk?: { sizeMiB: number; backend: "memory" | "idb" | "opfs"; name: string };
	mediaDisks: Array<{ image: ArrayBuffer; name: string | null }>;
	network: "none" | "wisp";
	wispUrl: string | null;
	onProgress?: (progress: V64BootProgress) => void;
}

function nowMs(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function positiveInteger(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError(`${name} must be a positive integer`);
	}
	return value;
}

function timeoutValue(value: number | undefined, fallback: number, name: string): number {
	const resolved = value ?? fallback;
	if (!Number.isFinite(resolved) || resolved <= 0) {
		throw new RangeError(`${name} must be a positive number of milliseconds`);
	}
	return resolved;
}

/**
 * Normalize a Wisp relay URL to the scheme v64's adapter selects on.
 *
 * v64 chooses its Wisp transport only for `wisp://`/`wisps://`; any other
 * string goes to its raw Ethernet WebSocket relay, which is a different
 * protocol. `ws://`/`wss://` are the same endpoint spelled as the WebSocket
 * URL v64 eventually opens, so they are accepted as aliases. The adapter
 * itself replaces `wisp://` with `ws://` when it connects.
 */
function normalizeWispUrl(value: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new RangeError('network: "wisp" requires wispUrl (wisp://host or wisps://host)');
	}
	const raw = value.trim();
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new RangeError(`wispUrl is not a valid URL: ${JSON.stringify(raw)}`);
	}
	const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
	if (scheme !== "wisp" && scheme !== "wisps" && scheme !== "ws" && scheme !== "wss") {
		throw new RangeError(
			`wispUrl must use wisp://, wisps://, ws:// or wss:// (got ${JSON.stringify(parsed.protocol)})`,
		);
	}
	if (!parsed.hostname) {
		throw new RangeError("wispUrl must name a relay host");
	}
	if (parsed.username || parsed.password) {
		// v64's Wisp validator rejects credentials, and they would be visible
		// in stats; refuse instead of forwarding them.
		throw new RangeError("wispUrl must not contain credentials");
	}
	if (parsed.hash) {
		throw new RangeError("wispUrl must not contain a fragment");
	}
	// The URL protocol setter refuses a special↔non-special switch, so build
	// the normalized href from the parsed WebSocket-style URL.
	const secure = scheme === "wisps" || scheme === "wss";
	const normalized = (secure ? "wisps:" : "wisp:") + parsed.href.slice(parsed.href.indexOf(":") + 1);
	return normalized;
}

/**
 * Resolve an ISO URL's size without downloading the image. Prefers HEAD and
 * falls back to a one-byte Range request.
 */
async function probeIsoSize(url: string): Promise<number> {
	try {
		const head = await fetch(url, { method: "HEAD", cache: "no-store" });
		if (head.ok) {
			const length = Number(head.headers.get("content-length"));
			if (Number.isSafeInteger(length) && length > 0) return length;
		}
	} catch {
		// Fall through to the Range probe.
	}

	const response = await fetch(url, { headers: { Range: "bytes=0-0" }, cache: "no-store" });
	const match = /^bytes 0-0\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
	try {
		await response.body?.cancel();
	} catch {
		// The body is irrelevant; the header already has the size.
	}
	if (response.status === 206 && match?.[1]) {
		const size = Number(match[1]);
		if (Number.isSafeInteger(size) && size > 0) return size;
	}
	throw new V64Error(`cannot determine the ISO size for ${url}; pass iso.size explicitly`);
}

function normalizeSpec(spec: V64BootSpec): NormalizedSpec {
	const memoryMiB = spec.memoryMiB ?? DEFAULT_MEMORY_MIB;
	if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 32) {
		throw new RangeError("memoryMiB must be an integer of at least 32 MiB");
	}

	const cpus = spec.cpus ?? 1;
	if (!Number.isSafeInteger(cpus) || cpus < 1 || cpus > 8) {
		throw new RangeError("cpus must be an integer between 1 and 8");
	}
	const smpJit = Boolean(spec.smpJit);
	if (smpJit && cpus < 2) {
		throw new RangeError('smpJit only applies to cpus greater than 1');
	}
	if (spec.disableJit !== undefined && typeof spec.disableJit !== "boolean") {
		throw new RangeError("disableJit must be a boolean");
	}
	const disableJit = Boolean(spec.disableJit);
	const acpi = Boolean(spec.acpi) || cpus > 1;
	const firmware = spec.firmware ?? "bios";
	if (firmware !== "bios" && firmware !== "uefi") {
		throw new RangeError('firmware must be "bios" or "uefi"');
	}
	const machineType = spec.machineType ?? (firmware === "uefi" ? "q35" : "i440fx");
	if (machineType !== "i440fx" && machineType !== "q35") {
		throw new RangeError('machineType must be "i440fx" or "q35"');
	}
	if ((machineType === "q35" || firmware === "uefi") && !acpi) {
		throw new RangeError("q35 and UEFI require ACPI (acpi: true)");
	}
	// OVMF on i440fx requires QEMU's PIIX layout; v64 throws without the flag
	// ("OVMF expects QEMU's PIIX3/PIIX4 functions at 00:01.0 to 00:01.3"), so
	// default it on for that combination instead of exposing a broken spec.
	if (firmware === "uefi" && machineType === "i440fx" && spec.qemuCompatible === false) {
		throw new RangeError('UEFI on i440fx requires qemuCompatible: true (OVMF needs QEMU\'s PIIX layout)');
	}
	const qemuCompatible = spec.qemuCompatible ?? (firmware === "uefi" && machineType === "i440fx");
	if (qemuCompatible && machineType !== "i440fx") {
		// q35 already presents QEMU's layout; v64 ignores the flag there and
		// accepting it would suggest it changes something.
		throw new RangeError('qemuCompatible only applies to machineType: "i440fx"');
	}
	const cpuFeatures = spec.cpuFeatures;
	if (cpuFeatures !== undefined && !["x86-64-v1", "x86-64-v2", "x86-64-v3"].includes(cpuFeatures)) {
		throw new RangeError('cpuFeatures must be "x86-64-v1", "x86-64-v2" or "x86-64-v3"');
	}
	const secureBoot = Boolean(spec.secureBoot);
	if (secureBoot && firmware !== "uefi") {
		throw new RangeError('secureBoot requires firmware: "uefi"');
	}
	if (secureBoot && machineType !== "q35") {
		throw new RangeError("secureBoot requires machineType: \"q35\" (the firmware runs its variable services in SMM)");
	}
	const tpm = Boolean(spec.tpm);
	if (tpm && !acpi) {
		// The guest finds the CRB through ACPI's TPM2 table and MSFT0101
		// device; the firmware logs its measurements in that table too.
		throw new RangeError("tpm requires ACPI (acpi: true)");
	}

	const network = spec.network ?? "none";
	if (network !== "none" && network !== "wisp") {
		throw new RangeError('network must be "none" or "wisp"');
	}
	if (network === "wisp") {
		if (!spec.wispUrl) {
			throw new RangeError('network: "wisp" requires wispUrl (wisp://host or wisps://host)');
		}
	} else if (spec.wispUrl !== undefined) {
		throw new RangeError('wispUrl only applies to network: "wisp"; pass network: "wisp" to attach the NIC');
	}
	const wispUrl = network === "wisp" ? normalizeWispUrl(spec.wispUrl ?? "") : null;

	const display = spec.display ?? DEFAULT_DISPLAY;
	const width = positiveInteger(display.width, "display.width");
	const height = positiveInteger(display.height, "display.height");

	const isoInput = spec.iso ?? "cached";
	let isoVerify = false;
	let isoVerifyMaxMiB = DEFAULT_ISO_VERIFY_BUDGET_MIB;
	let iso: V64IsoSpec = isoInput;
	if (isoInput === "none") {
		// Explicit no-CD boot; it cannot also ask for ISO verification.
		iso = "none";
	} else if (typeof isoInput === "object" && isoInput !== null) {
		const sha256 = normalizeSha256(isoInput.sha256, "ISO");
		isoVerify = Boolean(isoInput.verify);
		if (isoVerify && !sha256) {
			throw new V64IntegrityError("ISO: iso.verify requires iso.sha256; there is no digest to check against");
		}
		if (isoInput.verifyMaxMiB !== undefined) {
			isoVerifyMaxMiB = positiveInteger(isoInput.verifyMaxMiB, "iso.verifyMaxMiB");
		}
		iso = { ...isoInput, sha256 };
	}

	const bootOrder = spec.bootOrder ?? "cd";
	if (bootOrder !== "cd" && bootOrder !== "hd") {
		throw new RangeError('bootOrder must be "cd" or "hd"');
	}
	const mediaInput = spec.mediaDisks ?? [];
	if (!Array.isArray(mediaInput)) {
		throw new RangeError("mediaDisks must be an array");
	}
	if (mediaInput.length > 2) {
		// hda and hdb are the only fixed drive names v64 accepts at start; a
		// third media image would need a hot-plug SATA port and a q35 machine.
		throw new RangeError("mediaDisks accepts at most 2 images (hda and hdb)");
	}
	const mediaDisks = mediaInput.map((media, index) => {
		const image = media?.image;
		if (image === undefined || image === null) {
			throw new RangeError(`mediaDisks[${index}].image is required`);
		}
		const bytes =
			image instanceof ArrayBuffer
				? image
				: image instanceof Uint8Array
					? image.byteOffset === 0 && image.byteLength === image.buffer.byteLength
						? (image.buffer as ArrayBuffer)
						: (image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength) as ArrayBuffer)
					: null;
		if (!bytes || bytes.byteLength === 0) {
			throw new RangeError(`mediaDisks[${index}].image must be a non-empty ArrayBuffer or Uint8Array`);
		}
		return { image: bytes, name: media.name ?? null };
	});
	if (mediaDisks.length === 2 && spec.disk && machineType !== "q35") {
		throw new RangeError('two media disks put the target disk on SATA port 3, which requires machineType: "q35"');
	}
	if (bootOrder === "hd" && !spec.disk && mediaDisks.length === 0) {
		throw new RangeError('bootOrder: "hd" requires a disk or mediaDisks to boot from');
	}

	return {
		memoryMiB,
		cpus,
		smpJit,
		disableJit,
		acpi,
		machineType,
		qemuCompatible,
		cpuFeatures,
		iso,
		bootOrder,
		isoVerify,
		isoVerifyMaxMiB,
		display: { width, height },
		screenContainer: spec.screenContainer ?? null,
		artifacts: normalizeArtifacts(spec.artifacts),
		requireIntegrity: Boolean(spec.requireIntegrity),
		firmware,
		secureBoot,
		tpm,
		network,
		wispUrl,
		cmdline: spec.cmdline ?? DEFAULT_CMDLINE,
		autoLogin: spec.autoLogin ?? true,
		waitForLogin: spec.waitForLogin ?? true,
		loginUser: spec.loginUser ?? "root",
		loginPrompt: spec.loginPrompt ?? DEFAULT_LOGIN_PROMPT,
		shellPrompt: spec.shellPrompt ?? DEFAULT_SHELL_PROMPT,
		bootTimeoutMs: timeoutValue(spec.bootTimeoutMs, DEFAULT_BOOT_TIMEOUT_MS, "bootTimeoutMs"),
		shellTimeoutMs: timeoutValue(spec.shellTimeoutMs, DEFAULT_SHELL_TIMEOUT_MS, "shellTimeoutMs"),
		commandTimeoutMs: timeoutValue(spec.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, "commandTimeoutMs"),
		disk: spec.disk
			? (() => {
					const backend = spec.disk?.backend ?? "memory";
					if (backend !== "memory" && backend !== "idb" && backend !== "opfs") {
						throw new RangeError("disk.backend must be \"memory\", \"idb\" or \"opfs\"");
					}
					const maxMiB = backend === "memory" ? 4096 : 65536;
					const sizeMiB = spec.disk?.sizeMiB ?? 64;
					if (!Number.isSafeInteger(sizeMiB) || sizeMiB < 1 || sizeMiB > maxMiB) {
						throw new RangeError(`disk.sizeMiB must be an integer between 1 and ${maxMiB} for the ${backend} backend`);
					}
					return { sizeMiB, backend, name: spec.disk?.name ?? "v64-hda" };
				})()
			: undefined,
		mediaDisks,
		onProgress: spec.onProgress,
	};
}

function assertSnapshotRestorable(snapshot: V64Snapshot): void {
	if (snapshot.machine.mediaDisks.length > 0) {
		throw new V64UnsupportedError("v64 snapshots do not capture read-only media disks; boot without mediaDisks");
	}
	if (snapshot.machine.network !== "none") {
		throw new V64UnsupportedError("v64 snapshots do not capture the e1000/Wisp host connection");
	}
	if (snapshot.machine.memoryMiB > 2048) {
		throw new V64UnsupportedError(
			"v64 snapshots support at most 2048 MiB of RAM; extended RAM needs v64's save_state_stream",
		);
	}
}

export class V64Machine {
	get capabilities(): V64Capabilities {
		return Object.freeze({
			backend: "v64",
			guestArch: "x86_64",
			execution: "full-system-emulation",
			smp: (this.spec?.cpus ?? 1) > 1,
			cpus: this.spec?.cpus ?? 1,
			display: Object.freeze(["text-vga"] as const),
			persistence: Object.freeze(
				this.spec?.disk
					? ([
							this.spec.disk.backend === "idb" ? "idb-disk" : this.spec.disk.backend === "opfs" ? "opfs-disk" : "memory-disk",
						] as const)
					: ([] as const),
			),
			acpi: Boolean(this.spec?.acpi),
			firmware: this.spec?.firmware ?? "bios",
			secureBoot: Boolean(this.spec?.secureBoot),
			tpm: Boolean(this.spec?.tpm),
			network: Object.freeze(this.spec.network === "wisp" ? (["wisp"] as const) : ([] as const)),
			audio: false,
			snapshots: true,
			pty: false,
			exec: true,
			runtimeResize: false,
		});
	}

	/** Convenience constructor: create, start and return a booted machine. */
	static async boot(spec: V64BootSpec = {}): Promise<V64Machine> {
		const machine = new V64Machine(spec);
		await machine.start();
		return machine;
	}

	/**
	 * Restore a snapshot into a fresh machine. The spec must describe the same
	 * machine (or be omitted to rebuild it from the snapshot); host-only
	 * options such as `artifacts`, `screenContainer` and `onProgress` may be
	 * supplied. Artifact digests and the persistent disk identity/generation
	 * are checked before v64's state is restored.
	 */
	static async restore(snapshot: unknown, spec?: V64BootSpec): Promise<V64Machine> {
		const validated = validateV64Snapshot(snapshot);
		assertSnapshotRestorable(validated);
		const bootSpec = spec ?? specFromV64Snapshot(validated);
		const machine = new V64Machine(bootSpec);
		const mismatch = compareV64SnapshotConfig(validated.machine, machine.snapshotConfig());
		if (mismatch) throw new V64StateError(`snapshot does not match this machine: ${mismatch}`);
		machine.restoreSnapshot = validated;
		await machine.start();
		return machine;
	}

	/** Restore a snapshot encoded by `snapshotBytes()`. */
	static async restoreBytes(bytes: Uint8Array | ArrayBuffer, spec?: V64BootSpec): Promise<V64Machine> {
		return this.restore(decodeV64Snapshot(bytes), spec);
	}

	static checkSupport(): ReturnType<typeof checkV64Support> {
		return checkV64Support();
	}

	private readonly spec: NormalizedSpec;
	private readonly serialBuffer: ReplayBuffer;
	private readonly outputListeners = new Set<(chunk: string) => void>();
	private readonly eventWaiters = new Map<string, Set<(argument: unknown) => void>>();

	private stateValue: V64State = "created";
	private emulator: V86Instance | null = null;
	private screenContainer: HTMLElement | null = null;
	private isoInfo: V64IsoInfo | null = null;
	private objectUrls: string[] = [];
	private integrityValue: V64IntegrityReport = emptyIntegrity();

	private loadStartedAt: number | null = null;
	private loadedAt: number | null = null;
	private startedAt: number | null = null;
	private loginAt: number | null = null;
	private shellAt: number | null = null;
	private runningAt: number | null = null;
	private stoppedAt: number | null = null;

	private errorValue: string | null = null;
	private shellReady = false;
	private everStarted = false;

	private serialBytes = 0;
	private execCalls = 0;
	private execFailures = 0;
	private lastExecDurationMs: number | null = null;

	private execChain: Promise<unknown> = Promise.resolve();
	private execInFlight = 0;
	private snapshotInFlight = false;
	private snapshotDone: Promise<void> | null = null;
	private pausingForSnapshot = false;
	private diskHandle: IdbDisk | OpfsDisk | null = null;
	private restoreSnapshot: V64Snapshot | null = null;

	constructor(spec: V64BootSpec = {}) {
		this.spec = normalizeSpec(spec);
		this.serialBuffer = new ReplayBuffer(REPLAY_CHARS);
	}

	get state(): V64State {
		return this.stateValue;
	}

	/** True only while the machine is running and usable. */
	get booted(): boolean {
		return this.stateValue === "running";
	}

	/** True after a clean stop or a failure. */
	get stopped(): boolean {
		return this.stateValue === "stopped" || this.stateValue === "failed";
	}

	get error(): string | null {
		return this.errorValue;
	}

	get memoryMiB(): number {
		return this.spec.memoryMiB;
	}

	get cpus(): number {
		return this.spec.cpus;
	}

	get iso(): V64IsoInfo | null {
		return this.isoInfo;
	}

	/**
	 * Start the emulator and, by default, log in on the serial console so that
	 * `exec` is immediately usable. Rejects on unsupported browsers, missing
	 * artifacts, a boot timeout or an emulator error.
	 */
	async start(): Promise<void> {
		if (this.stateValue === "booting" || this.stateValue === "running") {
			throw new V64StateError(`cannot start a machine in state ${this.stateValue}`);
		}
		if (this.emulator) {
			throw new V64StateError("this V64Machine already booted; create a new instance to boot again");
		}

		const support = checkV64Support();
		if (!support.supported) {
			throw new V64UnsupportedError("v64 cannot start here: " + support.reasons.join("; "));
		}
		if (this.everStarted) {
			// A second boot would immediately match the previous boot's login
			// prompt in the replay buffer. Reject instead of reporting a false
			// boot; a fresh instance is the honest path.
			throw new V64StateError("this V64Machine has already run; create a new instance to boot again");
		}
		this.everStarted = true;

		this.stateValue = "booting";
		this.errorValue = null;
		this.progress("validate", "support checks passed");

		try {
			if (this.spec.iso === "none") {
				this.isoInfo = null;
				this.progress("resolve-iso", "no CD attached (iso: \"none\"); booting the disk");
			} else {
				this.progress("resolve-iso", "resolving the CD ISO");
				this.isoInfo = await this.resolveIso(this.spec.iso);
				this.progress(
					"resolve-iso",
					`${this.isoInfo.name ?? "ISO"} (${this.isoInfo.size} bytes, sha256 ` +
						`${this.isoInfo.sha256 ? `${shortDigest(this.isoInfo.sha256)} recorded` : "not recorded"})`,
				);
			}

			this.progress("verify", "fetching and hashing the artifacts v64 will load");
			const prepared = await this.verifySmallArtifacts();
			const isoBytes = this.spec.isoVerify ? await this.verifyIsoBytes() : null;
			if (!isoBytes) this.recordIsoProvenance();
			if (this.restoreSnapshot) {
				compareV64SnapshotIso(this.restoreSnapshot.iso, this.isoInfo);
				compareV64SnapshotArtifacts(this.restoreSnapshot.artifacts, this.integrityValue.assets);
			}

			const V86 = this.emulatorConstructor();
			this.screenContainer = this.ensureScreenContainer();

			this.loadStartedAt = nowMs();
			this.progress("load", "constructing v64 and compiling the wasm module");
			const loaded = this.waitForEvent("emulator-loaded", this.spec.bootTimeoutMs, "v64 emulator load");

			// Verified bytes, not URLs, for every artifact v64 can take as a
			// buffer. The wasm/plugins can only be named by URL, so they get a
			// blob URL over the same verified bytes: nothing is re-fetched.
			const wasm = this.requirePrepared(prepared, "wasm");
			const graphicsAdapter = this.requirePrepared(prepared, "graphicsAdapter");
			const bios = this.spec.firmware === "bios" ? this.requirePrepared(prepared, "bios") : null;
			const vgaBios = this.spec.firmware === "bios" ? this.requirePrepared(prepared, "vgaBios") : null;
			const uefiCode = this.spec.firmware === "uefi"
				? this.requirePrepared(prepared, this.spec.secureBoot ? "uefiSecureCode" : "uefiCode")
				: null;
			const uefiVars = this.spec.firmware === "uefi"
				? this.requirePrepared(prepared, this.spec.secureBoot ? "uefiSecureVars" : "uefiVars")
				: null;
			const tpmPlugin = this.spec.tpm ? this.requirePrepared(prepared, "tpmPlugin") : null;
			const tpmWasm = this.spec.tpm ? this.requirePrepared(prepared, "tpmWasm") : null;
			const netAdapter = this.spec.network === "wisp" ? this.requirePrepared(prepared, "netAdapter") : null;

			// Media disks take the fixed drive names ahead of the target disk:
			// hda is media 1 (or the target when no media is attached), hdb is
			// media 2 (or the target with one media disk). With two media disks
			// the target moves to hot-plug SATA port 3 (q35 only), attached
			// after `emulator-loaded` and before `run()`.
			const media = this.spec.mediaDisks;
			const diskSpec = this.spec.disk;
			const targetDisk: IdbDisk | OpfsDisk | { buffer: ArrayBuffer } | null = !diskSpec
				? null
				: diskSpec.backend === "idb"
					? new IdbDisk(diskSpec.sizeMiB * 1024 * 1024, diskSpec.name)
					: diskSpec.backend === "opfs"
						? new OpfsDisk(diskSpec.sizeMiB * 1024 * 1024, diskSpec.name)
						: { buffer: new ArrayBuffer(diskSpec.sizeMiB * 1024 * 1024) };
			this.diskHandle = diskSpec && diskSpec.backend !== "memory"
				? (targetDisk as IdbDisk | OpfsDisk)
				: null;
			const targetOnSata3 = media.length === 2 && targetDisk !== null;
			const drives: Record<string, unknown> = {};
			if (media[0]) drives.hda = { buffer: media[0].image };
			else if (targetDisk) drives.hda = targetDisk;
			if (media[1]) drives.hdb = { buffer: media[1].image };
			else if (media.length === 1 && targetDisk) drives.hdb = targetDisk;
			if (media.length > 0 || targetDisk) {
				drives.boot_order = this.spec.bootOrder === "hd" ? BOOT_ORDER_HD_FIRST : BOOT_ORDER_CD_FIRST;
			}

			const emulator = new V86({
				// The verified wasm bytes behind a blob: URL. v64's wasm_path
				// only accepts a URL, so a plain path would be a second fetch.
				wasm_path: wasm.url,
				graphics_adapter: "bochs_vga",
				graphics_adapter_path: graphicsAdapter.url,
				...(this.spec.firmware === "uefi" && uefiCode && uefiVars
					? {
							firmware: {
								type: "uefi",
								...(this.spec.secureBoot ? { secure_boot: true } : {}),
								// The verified ArrayBuffer becomes a writable
								// SyncBuffer. UEFI writes NVRAM (boot entries,
								// Secure Boot state); a URL descriptor would be
								// read-only and can crash when the guest writes.
								code: { buffer: uefiCode.bytes },
								vars: { buffer: uefiVars.bytes },
							},
						}
					: {
							bios: { buffer: bios?.bytes },
							vga_bios: { buffer: vgaBios?.bytes },
						}),
				// v64 loads the TPM's device plugin and libtpms module from
				// explicit URLs; blob URLs keep the verified bytes.
				...(this.spec.tpm && tpmPlugin && tpmWasm
					? {
							tpm: {
								version: "2.0",
								interface: "crb",
								plugin_path: tpmPlugin.url,
								wasm_path: tpmWasm.url,
							},
						}
					: {}),
				// With iso.verify the whole image was downloaded, size-checked
				// and hashed, and v64 gets those bytes as a synchronous
				// buffer. Otherwise SeaBIOS streams it with HTTP Range; OVMF's
				// ATAPI driver deadlocks on v64's lazily loaded Range-backed
				// CD (the first 2048-byte read never completes), so UEFI keeps
				// loading the image before boot.
				cdrom: isoBytes
					? { buffer: isoBytes }
					: this.isoInfo
						? {
								url: this.isoInfo.url,
								async: this.spec.firmware !== "uefi",
								size: this.isoInfo.size,
							}
						: undefined,
				// Media disks take the fixed drive names ahead of the target disk.
				...drives,
				// v64 keeps wasm32 memory at <= 2048 MiB and reports more
				// through extended_memory_size (its own Windows test does this).
				memory_size: Math.min(this.spec.memoryMiB, 2048) * 1024 * 1024,
				extended_memory_size:
					this.spec.memoryMiB > 2048 ? (this.spec.memoryMiB - 2048) * 1024 * 1024 : undefined,
				vram_size: VRAM_BYTES,
				cpu_type: "x86_64",
				...(this.spec.cpuFeatures ? { cpu_features: this.spec.cpuFeatures } : {}),
				machine_type: this.spec.machineType,
				// Q35 has an HPET on real hardware and QEMU exposes it; without
				// the ACPI HPET table Windows 11 24H2+ HAL builds an incomplete
				// HAL device list and bugchecks 0x5C (HAL_INITIALIZATION_FAILED).
				...(this.spec.machineType === "q35" ? { hpet: true } : {}),
				...(this.spec.qemuCompatible ? { qemu_compatible: true } : {}),
				cpu_cores: this.spec.cpus,
				...(this.spec.smpJit ? { experimental_smp_jit: true } : {}),
				...(this.spec.disableJit ? { disable_jit: true } : {}),
				...(this.spec.acpi ? { acpi: true } : {}),
				// The release bundle lazily fetches device plugins. This MVP
				// has no sound card; the NIC is attached only on request.
				//
				// e1000 is a plugin (`v86-e1000.js`), not the bundle's built-in
				// virtio-net: Windows has an in-box e1000 driver, so the same
				// option serves Linux and Windows. `relay_url` is what makes
				// v64 instantiate its Wisp adapter (`network_relay_url` is the
				// top-level alias). The verified plugin bytes are passed as a
				// blob URL, like the graphics adapter.
				net_device:
					netAdapter && this.spec.wispUrl
						? { type: "e1000", relay_url: this.spec.wispUrl, plugin_path: netAdapter.url }
						: { type: "none" },
				audio_device: "none",
				screen_container: this.screenContainer,
				autostart: false,
				log_level: 0,
				cmdline: this.spec.cmdline,
			});
			this.emulator = emulator;
			this.attachEmulatorListeners(emulator);

			await loaded;
			this.loadedAt ??= nowMs();
			if (targetOnSata3 && targetDisk) {
				// Port 3 is the first hot-plug AHCI port; attaching before
				// `run()` means the firmware's first scan already sees it.
				if (typeof emulator.attach_sata_drive !== "function") {
					throw new V64Error("this v64 build has no attach_sata_drive; two media disks need it");
				}
				await emulator.attach_sata_drive(3, targetDisk);
			}
			const restore = this.restoreSnapshot;
			if (restore) {
				this.progress("start", "restoring the v64 snapshot state");
				await this.restoreEmulatorState(emulator, restore);
				await emulator.run();
				this.startedAt ??= nowMs();
				this.runningAt = nowMs();
				this.stateValue = "running";
				this.restoreSnapshot = null;
				this.progress("running", "restored snapshot");
			} else {
				this.progress(
					"start",
					`starting ${this.spec.firmware === "uefi" ? "OVMF" : "SeaBIOS"} and the guest kernel`,
				);
				await emulator.run();
				this.startedAt ??= nowMs();

				if (this.spec.waitForLogin) {
					this.progress("login", "waiting for the serial login prompt");
					await this.waitForSerial(this.spec.loginPrompt, this.spec.bootTimeoutMs, "login prompt");
					this.loginAt = nowMs();

					if (this.spec.autoLogin) {
						this.progress("shell", `logging in as ${this.spec.loginUser}`);
						this.write(`${this.spec.loginUser}\n`);
						await this.waitForSerial(this.spec.shellPrompt, this.spec.shellTimeoutMs, "shell prompt");
						this.shellAt = nowMs();
						this.shellReady = true;
					}
				}

				this.runningAt = nowMs();
				this.stateValue = "running";
				this.progress("running", this.shellReady ? "serial shell ready" : "login prompt reached (autoLogin off)");
			}
		} catch (error) {
			// A failed boot must not leave a half-started emulator running:
			// the static boot() helper throws away the instance, so nobody
			// else can stop it.
			const emulator = this.emulator;
			this.emulator = null;
			this.shellReady = false;
			if (emulator) {
				await emulator.stop().catch(() => undefined);
				await emulator.destroy().catch(() => undefined);
			}
			this.releaseObjectUrls();
			this.diskHandle = null;
			this.restoreSnapshot = null;
			this.fail(error);
			throw error;
		}
	}

	/** Stop and destroy the emulator. Safe to call more than once. */
	async stop(): Promise<void> {
		if (this.stateValue === "stopped") return;
		if (this.stateValue === "stopping") return;

		this.stateValue = "stopping";
		this.shellReady = false;
		this.progress("stopping", "stopping v64");

		// A snapshot briefly pauses the emulator and resumes it before its
		// finally clears snapshotDone; wait for that to finish before destroying
		// the emulator and disk it is still using.
		const pendingSnapshot = this.snapshotDone;
		if (pendingSnapshot) await pendingSnapshot;

		const emulator = this.emulator;
		try {
			if (emulator) {
				await emulator.stop().catch(() => undefined);
				await emulator.destroy().catch(() => undefined);
			}
		} finally {
			this.emulator = null;
			this.diskHandle = null;
			this.restoreSnapshot = null;
			this.releaseObjectUrls();
			this.stoppedAt = nowMs();
			this.stateValue = "stopped";
			this.progress("stopped", "stopped");
		}
	}

	/** Append text to the guest's first serial port. */
	write(data: string): void {
		if (!data) return;
		if (this.snapshotInFlight) throw new V64StateError("cannot write while a snapshot is in progress");
		if (!this.emulator) throw new V64StateError("the machine is not running");
		if (this.stateValue !== "booting" && this.stateValue !== "running") {
			throw new V64StateError(`cannot write while the machine is ${this.stateValue}`);
		}
		this.emulator.serial0_send(data);
	}

	/** Subscribe to future serial output. Returns an unsubscribe function. */
	onOutput(listener: (chunk: string) => void): () => void {
		this.outputListeners.add(listener);
		return () => {
			this.outputListeners.delete(listener);
		};
	}

	/** The bounded serial replay buffer (oldest bytes are dropped first). */
	getSerial(): string {
		return this.serialBuffer.toString();
	}

	/** Alias for `getSerial`, matching the core SDK's console text accessor. */
	consoleText(): string {
		return this.getSerial();
	}

	/**
	 * Run a program in the guest through the serial shell.
	 *
	 * This is an honest transport, not an RPC channel: it types one shell line,
	 * frames its output with random marker lines, waits for the exit-status
	 * marker, and rejects on timeout or emulator failure. stderr is merged into
	 * `stdout` because the serial shell has one stream. Calls are serialised so
	 * two execs cannot interleave on the console.
	 */
	async exec(file: string, args: string[] = [], options: V64ExecOptions = {}): Promise<V64ExecResult> {
		const run = () => this.execNow(file, args, options);
		const next = this.execChain.then(run, run);
		this.execChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/**
	 * Capture a snapshot of the running machine.
	 *
	 * The emulator is briefly stopped so the guest is at a consistent point
	 * and persistent disks flush; v64's `save_state()` then records CPU, RAM,
	 * devices, VGA, firmware variables and TPM state plus a write-back
	 * reference for IdbDisk/OpfsDisk. The machine resumes before this resolves.
	 *
	 * Refused: machines with a Wisp NIC (the host relay connection is not in
	 * v64's state), read-only media disks (v64 copies every SyncBuffer in full)
	 * and machines over 2048 MiB (extended RAM needs v64's streaming API).
	 */
	async snapshot(): Promise<V64Snapshot> {
		if (this.stateValue !== "running" || !this.emulator) {
			throw new V64StateError("snapshot needs a running machine");
		}
		if (this.snapshotInFlight) throw new V64StateError("a snapshot is already in progress");
		if (this.execInFlight > 0) throw new V64StateError("cannot snapshot while an exec is in flight");
		if (this.spec.network === "wisp") {
			throw new V64UnsupportedError(
				"v64 snapshots do not capture the e1000/Wisp host connection; boot without network to snapshot",
			);
		}
		if (this.spec.mediaDisks.length > 0) {
			throw new V64UnsupportedError(
				"v64 snapshots do not support read-only media disks: save_state copies every SyncBuffer in full",
			);
		}
		if (this.spec.memoryMiB > 2048) {
			throw new V64UnsupportedError(
				"v64 single-buffer save_state cannot snapshot more than 2048 MiB of RAM; extended RAM needs save_state_stream",
			);
		}
		const emulator = this.emulator;
		if (typeof emulator.save_state !== "function") {
			throw new V64UnsupportedError("this v64 build does not expose save_state()");
		}

		this.snapshotInFlight = true;
		let finishSnapshot!: () => void;
		this.snapshotDone = new Promise<void>((resolve) => {
			finishSnapshot = resolve;
		});
		const releaseSnapshot = () => {
			this.pausingForSnapshot = false;
			this.snapshotInFlight = false;
			this.snapshotDone = null;
			finishSnapshot();
		};
		this.pausingForSnapshot = true;
		let paused = false;
		try {
			await emulator.stop();
			paused = true;
			let state: ArrayBuffer;
			try {
				state = await emulator.save_state();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (error instanceof RangeError || /single-buffer|save_state_stream|2 GiB/i.test(message)) {
					throw new V64UnsupportedError(`v64 save_state cannot snapshot this machine: ${message}`);
				}
				throw error;
			}
			if (!(state instanceof ArrayBuffer)) {
				throw new V64Error("v64 save_state did not return an ArrayBuffer");
			}
			return sealV64Snapshot({
				format: V64_SNAPSHOT_FORMAT,
				version: V64_SNAPSHOT_VERSION,
				createdAt: new Date().toISOString(),
				machine: this.snapshotConfig(),
				disk: this.captureDiskState(),
				artifacts: this.artifactDigests(),
				iso: this.isoInfo
					? {
							url: this.isoInfo.url,
							size: this.isoInfo.size,
							sha256: this.isoInfo.sha256,
							name: this.isoInfo.name,
						}
					: null,
				serial: {
					text: this.serialBuffer.toString(),
					shellReady: this.shellReady,
					bytes: this.serialBytes,
				},
				stateBytes: state.byteLength,
				state,
			});
		} finally {
			let resumeError: unknown = null;
			if (paused) {
				try {
					await emulator.run();
				} catch (error) {
					resumeError = error;
				}
			}
			releaseSnapshot();
			if (resumeError !== null) {
				this.fail(resumeError);
				throw resumeError;
			}
		}
	}

	/** Serialize a snapshot to one byte array (`WMV64SNP` container). */
	async snapshotBytes(): Promise<Uint8Array> {
		return encodeV64Snapshot(await this.snapshot());
	}

	private snapshotIsoConfig(): V64SnapshotIsoConfig {
		const iso = this.spec.iso;
		if (iso === "none") {
			return { mode: "none", url: null, size: null, sha256: null, verify: false, verifyMaxMiB: null, name: null };
		}
		if (iso === "cached") {
			return { mode: "cached", url: null, size: null, sha256: null, verify: false, verifyMaxMiB: null, name: null };
		}
		if (typeof iso === "string") {
			return { mode: "url", url: iso, size: null, sha256: null, verify: false, verifyMaxMiB: null, name: null };
		}
		return {
			mode: "url",
			url: iso.url,
			size: iso.size ?? null,
			sha256: iso.sha256 ?? null,
			verify: this.spec.isoVerify,
			verifyMaxMiB: this.spec.isoVerify ? this.spec.isoVerifyMaxMiB : null,
			name: iso.name ?? null,
		};
	}

	private snapshotConfig(): V64SnapshotMachineConfig {
		return {
			memoryMiB: this.spec.memoryMiB,
			cpus: this.spec.cpus,
			smpJit: this.spec.smpJit,
			disableJit: this.spec.disableJit,
			acpi: this.spec.acpi,
			machineType: this.spec.machineType,
			qemuCompatible: this.spec.qemuCompatible,
			cpuFeatures: this.spec.cpuFeatures ?? null,
			firmware: this.spec.firmware,
			secureBoot: this.spec.secureBoot,
			tpm: this.spec.tpm,
			network: this.spec.network,
			wispUrl: this.spec.wispUrl,
			bootOrder: this.spec.bootOrder,
			iso: this.snapshotIsoConfig(),
			display: { ...this.spec.display },
			cmdline: this.spec.cmdline,
			autoLogin: this.spec.autoLogin,
			waitForLogin: this.spec.waitForLogin,
			loginUser: this.spec.loginUser,
			loginPrompt: this.spec.loginPrompt,
			shellPrompt: this.spec.shellPrompt,
			requireIntegrity: this.spec.requireIntegrity,
			disk: this.spec.disk
				? { backend: this.spec.disk.backend, sizeMiB: this.spec.disk.sizeMiB, name: this.spec.disk.name }
				: null,
			mediaDisks: this.spec.mediaDisks.map((media) => ({ name: media.name, bytes: media.image.byteLength })),
		};
	}

	private artifactDigests(): Record<string, string> {
		const artifacts: Record<string, string> = {};
		for (const asset of this.integrityValue.assets) artifacts[asset.name] = asset.sha256;
		return artifacts;
	}

	private captureDiskState(): V64SnapshotDiskState | null {
		const disk = this.spec.disk;
		if (!disk) return null;
		const byteLength = disk.sizeMiB * 1024 * 1024;
		if (disk.backend === "memory") {
			return {
				backend: disk.backend,
				sizeMiB: disk.sizeMiB,
				name: disk.name,
				byteLength,
				identity: null,
				generation: null,
				reference: null,
			};
		}
		const handle = this.diskHandle;
		if (!handle) throw new V64Error(`internal: the ${disk.backend} disk handle is missing`);
		let reference: V64WritebackState;
		try {
			reference = handle.get_state();
		} catch (error) {
			throw new V64StateError(
				`snapshot: disk ${disk.name} cannot be referenced: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const generation = parseGeneration(reference[3]);
		if (generation === null) {
			throw new V64StateError(
				`snapshot: disk ${disk.name} reported an invalid generation ${JSON.stringify(reference[3])}`,
			);
		}
		return {
			backend: disk.backend,
			sizeMiB: disk.sizeMiB,
			name: disk.name,
			byteLength,
			identity: String(reference[2]),
			generation,
			reference,
		};
	}

	private async restoreEmulatorState(emulator: V86Instance, snapshot: V64Snapshot): Promise<void> {
		if (typeof emulator.restore_state !== "function") {
			throw new V64UnsupportedError("this v64 build does not expose restore_state()");
		}
		if (snapshot.disk && snapshot.disk.backend !== "memory") {
			const disk = this.diskHandle;
			if (!disk) throw new V64StateError(`snapshot: disk ${snapshot.disk.name} is missing from this machine`);
			let reference: V64WritebackState;
			try {
				reference = disk.get_state();
			} catch (error) {
				throw new V64StateError(
					`snapshot: disk ${snapshot.disk.name} cannot be referenced: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			checkV64SnapshotDisk(snapshot.disk, reference);
		} else {
			checkV64SnapshotDisk(snapshot.disk, null);
		}
		this.serialBuffer.clear();
		this.serialBuffer.append(snapshot.serial.text);
		this.serialBytes = snapshot.serial.bytes;
		this.shellReady = snapshot.serial.shellReady;
		this.bootPromptHandled = true;
		await emulator.restore_state(snapshot.state);
	}

	/** Uptime, boot timings, console and exec counters, ISO provenance. */
	stats(): V64Stats {
		const end = this.stoppedAt ?? nowMs();
		const canvas = this.getCanvas();
		return {
			backend: "v64",
			state: this.stateValue,
			guestArch: "x86_64",
			memoryMiB: this.spec.memoryMiB,
			cpus: this.spec.cpus,
			smp: this.spec.cpus > 1,
			mediaDisks: this.spec.mediaDisks.map((media, index) => ({
				name: media.name,
				bytes: media.image.byteLength,
				port: index === 0 ? ("hda" as const) : ("hdb" as const),
			})),
			uptimeMs: this.startedAt === null ? null : Math.max(0, end - this.startedAt),
			boot: this.bootTimings(),
			serial: {
				bytes: this.serialBytes,
				bufferedChars: this.serialBuffer.length,
			},
			exec: {
				calls: this.execCalls,
				failures: this.execFailures,
				lastDurationMs: this.lastExecDurationMs,
			},
			iso: this.isoInfo,
			integrity: this.integrityValue,
			network: this.networkInfo(),
			display: canvas
				? { mode: "text-vga", canvasWidth: canvas.width, canvasHeight: canvas.height }
				: null,
		};
	}

	/** Pixel facts for the live VGA canvas. This reads the whole canvas. */
	canvasStats(): V64CanvasStats {
		const canvas = this.getCanvas();
		if (!canvas || !canvas.width || !canvas.height) {
			return { width: 0, height: 0, lit: 0, colours: 0 };
		}
		const context = canvas.getContext("2d", { willReadFrequently: true });
		if (!context) return { width: canvas.width, height: canvas.height, lit: 0, colours: 0 };
		const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
		const colours = new Set<number>();
		let lit = 0;
		for (let index = 0; index + 2 < pixels.length; index += 4) {
			const red = pixels[index] ?? 0;
			const green = pixels[index + 1] ?? 0;
			const blue = pixels[index + 2] ?? 0;
			if (red || green || blue) {
				lit++;
				colours.add((red << 16) | (green << 8) | blue);
			}
		}
		return { width: canvas.width, height: canvas.height, lit, colours: colours.size };
	}

	/** The live canvas as a PNG data URL. */
	screenshot(): string {
		const canvas = this.getCanvas();
		if (!canvas) throw new V64StateError("no VGA canvas is attached");
		return canvas.toDataURL("image/png");
	}

	/** A copied RGBA frame of the live canvas. */
	frame(): V64Frame {
		const canvas = this.getCanvas();
		if (!canvas) throw new V64StateError("no VGA canvas is attached");
		const context = canvas.getContext("2d", { willReadFrequently: true });
		if (!context) throw new V64StateError("the canvas has no 2D context");
		const image = context.getImageData(0, 0, canvas.width, canvas.height);
		return {
			width: image.width,
			height: image.height,
			data: new Uint8ClampedArray(image.data),
		};
	}

	/**
	 * Type text through v64's PS/2 keyboard controller (US layout). This is a
	 * thin pass-through: the keyboard sends to the guest's VGA console, not to
	 * the serial console used by `exec`. It is not exercised by the x86 gate.
	 */
	typeText(text: string): void {
		if (this.snapshotInFlight) throw new V64StateError("cannot send input while a snapshot is in progress");
		if (!this.emulator?.keyboard_send_text) {
			throw new V64StateError("the v64 keyboard controller is not available");
		}
		this.emulator.keyboard_send_text(text);
	}

	/**
	 * Send raw PS/2 scancodes. Like `typeText`, this is a pass-through to the
	 * guest's keyboard controller and is not part of the serial `exec` path.
	 */
	sendScancodes(codes: number[]): void {
		if (this.snapshotInFlight) throw new V64StateError("cannot send input while a snapshot is in progress");
		if (!this.emulator?.keyboard_send_scancodes) {
			throw new V64StateError("the v64 keyboard controller is not available");
		}
		this.emulator.keyboard_send_scancodes(codes);
	}

	/**
	 * Relative PS/2 mouse movement in guest pixels. v64's keyboard controller
	 * forwards `mouse-delta` to `mouse_send_delta`, and the guest's mouse driver
	 * must have enabled the device (Windows does after boot).
	 */
	sendMouseDelta(dx: number, dy: number): void {
		const bus = this.emulator?.bus;
		if (!bus?.send) throw new V64StateError("the v64 mouse is not available");
		bus.send("mouse-delta", [Math.round(dx), Math.round(dy)]);
	}

	/**
	 * PS/2 mouse button state. v64 packs `mouse-click` args as
	 * `left | right << 1 | middle << 2` (the PS/2 packet's bit order), so the
	 * bus order is left, middle, right.
	 */
	sendMouseClick(left: boolean, middle = false, right = false): void {
		const bus = this.emulator?.bus;
		if (!bus?.send) throw new V64StateError("the v64 mouse is not available");
		bus.send("mouse-click", [left ? 1 : 0, middle ? 1 : 0, right ? 1 : 0]);
	}

	private async execNow(file: string, args: string[], options: V64ExecOptions): Promise<V64ExecResult> {
		if (!file) throw new V64StateError("exec file must not be empty");
		if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string")) {
			throw new V64StateError("exec args must be an array of strings");
		}
		if (this.snapshotInFlight) {
			throw new V64StateError("exec is unavailable while a snapshot is in progress");
		}
		if (this.stateValue !== "running" || !this.shellReady) {
			throw new V64StateError("exec needs a running machine with a ready serial shell");
		}

		const timeoutMs = timeoutValue(options.timeoutMs, this.spec.commandTimeoutMs, "timeoutMs");
		const token = createMarkerToken();
		const command = buildExecCommand(file, args, token);
		const started = nowMs();
		this.execCalls++;
		this.execInFlight++;

		try {
			const parsed = await this.runSerialCommand(command, token, timeoutMs);
			const durationMs = nowMs() - started;
			this.lastExecDurationMs = durationMs;
			return {
				file,
				args: [...args],
				command,
				stdout: parsed.stdout,
				exitCode: parsed.exitCode,
				durationMs,
			};
		} catch (error) {
			this.execFailures++;
			throw error;
		} finally {
			this.execInFlight--;
		}
	}

	private runSerialCommand(command: string, token: string, timeoutMs: number): Promise<ParsedExecOutput> {
		return new Promise<ParsedExecOutput>((resolve, reject) => {
			let buffer = "";
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | null = null;
			let interval: ReturnType<typeof setInterval> | null = null;
			let unsubscribe: () => void = () => undefined;

			const cleanup = () => {
				if (timer !== null) clearTimeout(timer);
				if (interval !== null) clearInterval(interval);
				unsubscribe();
			};

			const succeed = (value: ParsedExecOutput) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			};

			const fail = (error: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error instanceof Error ? error : new Error(String(error)));
			};

			const check = (chunk?: string) => {
				if (settled) return;
				if (chunk) buffer += chunk;
				if (buffer.length > MAX_EXEC_BUFFER) {
					fail(new V64Error(`exec output exceeded ${MAX_EXEC_BUFFER} characters`));
					return;
				}
				if (this.errorValue) {
					fail(new V64Error(`emulator error during exec: ${this.errorValue}`));
					return;
				}
				if (this.stateValue !== "running") {
					fail(new V64StateError(`machine left the running state during exec (${this.stateValue})`));
					return;
				}
				const parsed = parseExecOutput(buffer, token);
				if (parsed) succeed(parsed);
			};

			unsubscribe = this.onOutput(check);
			timer = setTimeout(() => {
				// Best-effort interrupt for a command that is still reading or
				// looping. A timeout is still reported as a failure.
				try {
					this.write("\u0003");
				} catch {
					// The machine may already be gone.
				}
				const tail = buffer.slice(-600).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
				fail(new V64TimeoutError(`exec timed out after ${timeoutMs} ms; serial tail: ${tail}`, timeoutMs));
			}, timeoutMs);
			interval = setInterval(() => check(), 100);

			try {
				this.write(command + "\n");
			} catch (error) {
				fail(error);
			}
		});
	}

	private artifactPlan(): ArtifactPlanEntry[] {
		const artifacts = this.spec.artifacts;
		const plan: ArtifactPlanEntry[] = [
			{
				name: "wasm",
				label: ARTIFACT_LABELS.wasm,
				url: artifacts.wasmUrl,
				sha256: artifacts.wasmSha256,
				delivery: "blob-url",
				blobType: "application/wasm",
			},
			{
				name: "graphicsAdapter",
				label: ARTIFACT_LABELS.graphicsAdapter,
				url: artifacts.graphicsAdapterUrl,
				sha256: artifacts.graphicsAdapterSha256,
				delivery: "blob-url",
				blobType: "text/javascript",
			},
		];

		if (this.spec.firmware === "uefi") {
			plan.push(
				this.spec.secureBoot
					? {
							name: "uefiSecureCode",
							label: ARTIFACT_LABELS.uefiSecureCode,
							url: artifacts.uefiSecureCodeUrl,
							sha256: artifacts.uefiSecureCodeSha256,
							delivery: "buffer",
						}
					: {
							name: "uefiCode",
							label: ARTIFACT_LABELS.uefiCode,
							url: artifacts.uefiCodeUrl,
							sha256: artifacts.uefiCodeSha256,
							delivery: "buffer",
						},
				this.spec.secureBoot
					? {
							name: "uefiSecureVars",
							label: ARTIFACT_LABELS.uefiSecureVars,
							url: artifacts.uefiSecureVarsUrl,
							sha256: artifacts.uefiSecureVarsSha256,
							delivery: "buffer",
						}
					: {
							name: "uefiVars",
							label: ARTIFACT_LABELS.uefiVars,
							url: artifacts.uefiVarsUrl,
							sha256: artifacts.uefiVarsSha256,
							delivery: "buffer",
						},
			);
		} else {
			plan.push(
				{
					name: "bios",
					label: ARTIFACT_LABELS.bios,
					url: artifacts.biosUrl,
					sha256: artifacts.biosSha256,
					delivery: "buffer",
				},
				{
					name: "vgaBios",
					label: ARTIFACT_LABELS.vgaBios,
					url: artifacts.vgaBiosUrl,
					sha256: artifacts.vgaBiosSha256,
					delivery: "buffer",
				},
			);
		}

		if (this.spec.tpm) {
			plan.push(
				{
					name: "tpmPlugin",
					label: ARTIFACT_LABELS.tpmPlugin,
					url: artifacts.tpmPluginUrl,
					sha256: artifacts.tpmPluginSha256,
					delivery: "blob-url",
					blobType: "text/javascript",
				},
				{
					name: "tpmWasm",
					label: ARTIFACT_LABELS.tpmWasm,
					url: artifacts.tpmWasmUrl,
					sha256: artifacts.tpmWasmSha256,
					delivery: "blob-url",
					blobType: "application/wasm",
				},
			);
		}

		if (this.spec.network === "wisp") {
			plan.push({
				name: "netAdapter",
				label: ARTIFACT_LABELS.netAdapter,
				url: artifacts.netAdapterUrl,
				sha256: artifacts.netAdapterSha256,
				delivery: "blob-url",
				blobType: "text/javascript",
			});
		}

		return plan;
	}

	/**
	 * Fetch and hash every small artifact the selected firmware/TPM path needs,
	 * before v64 is constructed. A recorded mismatch rejects the boot here.
	 * The returned bytes are what v64 receives: buffers directly, or blob URLs
	 * for options v64 only accepts as URLs.
	 */
	private async verifySmallArtifacts(): Promise<PreparedArtifacts> {
		const started = nowMs();
		const plan = this.artifactPlan();
		const prepared: PreparedArtifacts = new Map();
		const assets: V64ArtifactIntegrity[] = [];
		const verified: string[] = [];
		const recordedOnly: string[] = [];
		const unrecorded: string[] = [];

		for (const entry of plan) {
			this.progress("verify", `${entry.label}: fetching and hashing ${entry.url}`);
			const bytes = await fetchArtifactBytes(entry.label, entry.url);
			const check = await verifyArtifactBytes(entry.label, bytes, entry.sha256, {
				require: this.spec.requireIntegrity,
			});
			const url =
				entry.delivery === "blob-url"
					? this.createBlobUrl(bytes, entry.blobType ?? "application/octet-stream")
					: null;
			const integrity: V64ArtifactIntegrity = {
				name: entry.name,
				label: entry.label,
				sha256: check.sha256,
				recordedSha256: check.recordedSha256,
				verified: check.verified,
				bytes: check.bytes,
				delivery: entry.delivery,
			};
			assets.push(integrity);
			prepared.set(entry.name, { bytes, url, integrity });

			if (check.verified) verified.push(entry.name);
			else if (check.recordedSha256) recordedOnly.push(entry.name);
			else unrecorded.push(entry.name);

			this.integrityValue = {
				...this.integrityValue,
				verified: [...verified],
				recordedOnly: [...recordedOnly],
				unrecorded: [...unrecorded],
				assets: [...assets],
				verificationMs: nowMs() - started,
			};
			this.progress(
				"verify",
				`${entry.label}: ${shortDigest(check.sha256)} ` +
					(check.verified
						? "verified against the recorded digest"
						: check.recordedSha256
							? "recorded digest present but not checked"
							: "no digest recorded (unverified)"),
			);
		}

		const elapsedMs = nowMs() - started;
		this.integrityValue = { ...this.integrityValue, verificationMs: elapsedMs };
		this.progress(
			"verify",
			`${verified.length}/${plan.length} artifacts verified in ${elapsedMs.toFixed(0)} ms` +
				(unrecorded.length ? `; ${unrecorded.length} unrecorded` : ""),
		);
		return prepared;
	}

	/**
	 * Opt-in `iso.verify: true`: download the ISO, check its declared size and
	 * SHA-256, and return the bytes v64 will boot. Refuses an image over the
	 * documented memory budget unless the caller raised `verifyMaxMiB`.
	 */
	private async verifyIsoBytes(): Promise<ArrayBuffer> {
		const info = this.isoInfo;
		if (!info) throw new V64Error("internal: the ISO was not resolved before verification");
		const recorded = normalizeSha256(info.sha256, "ISO");
		if (!recorded) {
			throw new V64IntegrityError("ISO: iso.verify requires a recorded sha256; there is nothing to compare");
		}
		const budgetBytes = this.spec.isoVerifyMaxMiB * 1024 * 1024;
		if (info.size > budgetBytes) {
			throw new V64IntegrityError(
				`ISO ${info.name ?? ""}: ${info.size} bytes exceeds the ${this.spec.isoVerifyMaxMiB} MiB ` +
					"verification budget; raise iso.verifyMaxMiB to buffer and verify this image",
			);
		}

		const started = nowMs();
		this.progress(
			"verify",
			`ISO: downloading ${info.size} bytes to verify ${shortDigest(recorded)} ` +
				`(budget ${this.spec.isoVerifyMaxMiB} MiB)`,
		);
		const bytes = await fetchArtifactBytes("ISO", info.url);
		if (bytes.byteLength !== info.size) {
			throw new V64IntegrityError(
				`ISO ${info.name ?? ""}: downloaded ${bytes.byteLength} bytes, expected ${info.size}`,
			);
		}
		const check = await verifyArtifactBytes("ISO", bytes, recorded, { require: true });
		const verificationMs = nowMs() - started;
		this.isoInfo = { ...info, sha256: recorded, sha256Verified: true };
		this.integrityValue = {
			...this.integrityValue,
			verified: [...this.integrityValue.verified.filter((name) => name !== "iso"), "iso"],
			recordedOnly: this.integrityValue.recordedOnly.filter((name) => name !== "iso"),
			unrecorded: this.integrityValue.unrecorded.filter((name) => name !== "iso"),
			iso: {
				name: info.name,
				size: bytes.byteLength,
				recordedSha256: recorded,
				sha256: check.sha256,
				verified: true,
				delivery: "buffer",
				verificationMs,
			},
		};
		this.progress(
			"verify",
			`ISO: ${shortDigest(check.sha256)} verified in ${verificationMs.toFixed(0)} ms`,
		);
		return bytes;
	}

	/** Record a streamed ISO as provenance only; it is never called "verified". */
	private recordIsoProvenance(): void {
		const info = this.isoInfo;
		if (!info) return;
		const recorded = normalizeSha256(info.sha256, "ISO") ?? null;
		const verified = this.integrityValue.verified.filter((name) => name !== "iso");
		const recordedOnly = this.integrityValue.recordedOnly.filter((name) => name !== "iso");
		const unrecorded = this.integrityValue.unrecorded.filter((name) => name !== "iso");
		if (recorded) recordedOnly.push("iso");
		else unrecorded.push("iso");
		this.integrityValue = {
			...this.integrityValue,
			verified,
			recordedOnly,
			unrecorded,
			iso: {
				name: info.name,
				size: info.size,
				recordedSha256: recorded,
				sha256: null,
				verified: false,
				delivery: "streamed",
				verificationMs: null,
			},
		};
	}

	private requirePrepared(prepared: PreparedArtifacts, name: SmallArtifactName): PreparedArtifact {
		const artifact = prepared.get(name);
		if (!artifact) throw new V64Error(`internal: ${name} was not prepared for this boot`);
		return artifact;
	}

	private createBlobUrl(bytes: ArrayBuffer, type: string): string {
		if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
			throw new V64IntegrityError(
				"this runtime cannot create an in-memory URL for a verified artifact; a Blob/URL implementation is required",
			);
		}
		const url = URL.createObjectURL(new Blob([bytes], { type }));
		this.objectUrls.push(url);
		return url;
	}

	private releaseObjectUrls(): void {
		if (!this.objectUrls.length) return;
		if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
			for (const url of this.objectUrls) URL.revokeObjectURL(url);
		}
		this.objectUrls = [];
	}

	private async resolveIso(spec: V64IsoSpec): Promise<V64IsoInfo> {
		if (spec === "cached") {
			const response = await fetch("/meta.json", { cache: "no-store" });
			if (!response.ok) {
				throw new V64Error(
					`cached ISO metadata is unavailable (/meta.json HTTP ${response.status}); run \`pnpm setup:v64\``,
				);
			}
			const meta = (await response.json()) as {
				iso?: { name?: string; size?: number; sha256?: string };
			};
			const size = meta.iso?.size;
			if (!Number.isSafeInteger(size) || !size || size <= 0) {
				throw new V64Error("/meta.json does not contain a valid iso.size");
			}
			return {
				url: "/image/alpine.iso",
				size,
				sha256: normalizeSha256(meta.iso?.sha256, "ISO") ?? null,
				sha256Verified: false,
				name: meta.iso?.name ?? null,
			};
		}

		if (typeof spec === "string") {
			return { url: spec, size: await probeIsoSize(spec), sha256: null, sha256Verified: false, name: null };
		}

		const size = spec.size ?? (await probeIsoSize(spec.url));
		if (!Number.isSafeInteger(size) || size <= 0) {
			throw new V64Error("iso.size must be a positive integer");
		}
		return {
			url: spec.url,
			size,
			sha256: normalizeSha256(spec.sha256, "ISO") ?? null,
			sha256Verified: false,
			name: spec.name ?? null,
		};
	}

	private emulatorConstructor(): V86Constructor {
		const constructor = (globalThis as { V86?: unknown }).V86;
		if (typeof constructor !== "function") {
			throw new V64UnsupportedError(
				"v64's libv86.js is not loaded; add <script src=\"/v64/build/libv86.js\"></script> before the SDK",
			);
		}
		return constructor as V86Constructor;
	}

	private ensureScreenContainer(): HTMLElement {
		const doc = document;
		let container = this.spec.screenContainer;
		if (!container) {
			const existing = doc.getElementById("v64-screen");
			if (existing) {
				container = existing;
			} else {
				container = doc.createElement("div");
				container.id = "v64-screen";
				const body = doc.body ?? doc.documentElement;
				if (!body) throw new V64StateError("the document has no body to attach the VGA canvas to");
				body.appendChild(container);
			}
		}

		if (container.tagName !== "CANVAS" && !container.querySelector("canvas")) {
			container.appendChild(doc.createElement("canvas"));
		}

		container.style.width = `${this.spec.display.width}px`;
		container.style.height = `${this.spec.display.height}px`;
		container.style.background = container.style.background || "#000";

		const canvas = this.canvasOf(container);
		if (canvas) {
			canvas.style.display = "block";
			canvas.style.width = `${this.spec.display.width}px`;
			canvas.style.height = `${this.spec.display.height}px`;
			canvas.style.imageRendering = "pixelated";
		}
		return container;
	}

	private canvasOf(container: HTMLElement | null): HTMLCanvasElement | null {
		if (!container) return null;
		if (container.tagName === "CANVAS") return container as HTMLCanvasElement;
		return container.querySelector("canvas");
	}

	private getCanvas(): HTMLCanvasElement | null {
		return this.canvasOf(this.screenContainer);
	}

	private networkInfo(): V64NetworkInfo | null {
		if (this.spec.network !== "wisp" || !this.spec.wispUrl) return null;
		return {
			mode: "wisp",
			relay: this.spec.wispUrl,
			nic: "e1000",
			guestAddress: WISP_GUEST_ADDRESS,
			router: WISP_ROUTER,
			dns: WISP_ROUTER,
			dnsMethod: "doh",
		};
	}

	private bootTimings(): V64BootTimings {
		return {
			loadMs:
				this.loadStartedAt !== null && this.loadedAt !== null
					? Math.max(0, this.loadedAt - this.loadStartedAt)
					: null,
			startToLoginMs:
				this.startedAt !== null && this.loginAt !== null ? Math.max(0, this.loginAt - this.startedAt) : null,
			loginToShellMs:
				this.loginAt !== null && this.shellAt !== null ? Math.max(0, this.shellAt - this.loginAt) : null,
			bootMs:
				this.startedAt !== null && this.runningAt !== null
					? Math.max(0, this.runningAt - this.startedAt)
					: null,
		};
	}

	private attachEmulatorListeners(emulator: V86Instance): void {
		emulator.add_listener("serial0-output-byte", (byte) => {
			this.onSerialByte(byte);
		});
		emulator.add_listener("emulator-loaded", () => {
			this.loadedAt = nowMs();
			this.emitEvent("emulator-loaded");
		});
		emulator.add_listener("emulator-started", () => {
			if (this.pausingForSnapshot) return;
			this.startedAt = nowMs();
			this.emitEvent("emulator-started");
		});
		emulator.add_listener("emulator-stopped", () => {
			if (this.pausingForSnapshot) return;
			this.stoppedAt = nowMs();
			this.emitEvent("emulator-stopped");
		});
		emulator.add_listener("emulator-error", (error) => {
			this.errorValue = error instanceof Error ? error.message : String(error);
			this.emitEvent("emulator-error", error);
		});
	}

	private bootPromptHandled = false;

	private onSerialByte(byte: unknown): void {
		const value = typeof byte === "number" ? byte : Number(byte);
		if (!Number.isFinite(value)) return;
		const chunk = String.fromCharCode(value & 0xff);
		this.serialBytes++;
		this.serialBuffer.append(chunk);
		// ISOLINUX stops at "boot:" and Windows setup at "Press any key to
		// boot from CD" when a hard disk is attached. One Enter continues;
		// without this the machine waits forever at the prompt.
		if (!this.bootPromptHandled && this.emulator && this.stateValue === "booting") {
			const recent = this.serialBuffer.toString().slice(-192);
			if (/(?:^|\n)boot:\s*$/.test(recent) || /Press any key to boot from CD/i.test(recent)) {
				this.bootPromptHandled = true;
				this.emulator.serial0_send("\r");
			}
		}
		for (const listener of [...this.outputListeners]) {
			try {
				listener(chunk);
			} catch (error) {
				// A listener must not break the console pump.
				console.error("v64 serial listener failed", error);
			}
		}
	}

	private emitEvent(name: string, argument?: unknown): void {
		const waiters = this.eventWaiters.get(name);
		if (!waiters) return;
		for (const waiter of [...waiters]) waiter(argument);
	}

	private waitForEvent(name: string, timeoutMs: number, label: string): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | null = null;
			let interval: ReturnType<typeof setInterval> | null = null;
			let waiters: Set<(argument: unknown) => void> | null = null;

			const cleanup = () => {
				if (timer !== null) clearTimeout(timer);
				if (interval !== null) clearInterval(interval);
				waiters?.delete(listener);
			};
			const succeed = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve();
			};
			const fail = (error: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error instanceof Error ? error : new Error(String(error)));
			};
			const listener = () => succeed();

			waiters = this.eventWaiters.get(name) ?? null;
			if (!waiters) {
				waiters = new Set();
				this.eventWaiters.set(name, waiters);
			}
			waiters.add(listener);

			timer = setTimeout(() => fail(new V64TimeoutError(`${label} timed out after ${timeoutMs} ms`, timeoutMs)), timeoutMs);
			interval = setInterval(() => {
				if (this.errorValue) fail(new V64Error(`${label} failed: ${this.errorValue}`));
			}, 100);
		});
	}

	private waitForSerial(needle: string, timeoutMs: number, label: string): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | null = null;
			let interval: ReturnType<typeof setInterval> | null = null;
			let unsubscribe: () => void = () => undefined;

			const cleanup = () => {
				if (timer !== null) clearTimeout(timer);
				if (interval !== null) clearInterval(interval);
				unsubscribe();
			};
			const succeed = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve();
			};
			const fail = (error: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error instanceof Error ? error : new Error(String(error)));
			};
			const check = () => {
				if (settled) return;
				if (this.serialBuffer.toString().includes(needle)) {
					succeed();
					return;
				}
				if (this.errorValue) {
					fail(new V64Error(`${label} failed: ${this.errorValue}`));
					return;
				}
				if (this.stateValue === "stopped" || this.stateValue === "failed") {
					fail(new V64StateError(`${label} failed: the machine is ${this.stateValue}`));
				}
			};

			unsubscribe = this.onOutput(check);
			timer = setTimeout(() => {
				const tail = this.serialBuffer
					.toString()
					.slice(-800)
					.replace(/\r/g, "\\r")
					.replace(/\n/g, "\\n");
				fail(new V64TimeoutError(`${label} timed out after ${timeoutMs} ms; serial tail: ${tail}`, timeoutMs));
			}, timeoutMs);
			interval = setInterval(check, 100);
			// Check the replay after the timer exists so an immediate match
			// cleans up everything instead of leaving an interval behind.
			check();
		});
	}

	private fail(error: unknown): void {
		this.errorValue = error instanceof Error ? error.message : String(error);
		this.shellReady = false;
		this.stoppedAt = nowMs();
		this.stateValue = "failed";
		this.progress("failed", this.errorValue);
	}

	private progress(stage: V64BootProgress["stage"], message?: string): void {
		const base = this.loadStartedAt ?? this.startedAt ?? nowMs();
		try {
			this.spec.onProgress?.({ stage, message, elapsedMs: Math.max(0, nowMs() - base) });
		} catch {
			// Progress reporting is diagnostic; it must not fail the boot.
		}
	}
}
