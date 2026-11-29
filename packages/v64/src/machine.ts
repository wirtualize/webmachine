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
import { V64Error, V64StateError, V64TimeoutError, V64UnsupportedError } from "./errors.js";
import { buildExecCommand, createMarkerToken, parseExecOutput, type ParsedExecOutput } from "./exec.js";
import { ReplayBuffer } from "./serial.js";
import { checkV64Support } from "./support.js";
import type {
	V64ArtifactUrls,
	V64BootProgress,
	V64BootSpec,
	V64BootTimings,
	V64CanvasStats,
	V64Capabilities,
	V64ExecOptions,
	V64ExecResult,
	V64Frame,
	V64IsoInfo,
	V64IsoSpec,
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
};

interface V86Instance {
	run(): Promise<void>;
	stop(): Promise<void>;
	destroy(): Promise<void>;
	serial0_send(data: string): void;
	add_listener(event: string, listener: (argument: unknown) => void): void;
	keyboard_send_scancodes?(codes: number[]): void;
	keyboard_send_text?(text: string): void;
}

type V86Constructor = new (options: Record<string, unknown>) => V86Instance;

interface NormalizedSpec {
	memoryMiB: number;
	cpus: number;
	acpi: boolean;
	machineType: "i440fx" | "q35";
	qemuCompatible: boolean;
	cpuFeatures?: "x86-64-v1" | "x86-64-v2" | "x86-64-v3";
	iso: V64IsoSpec;
	display: { width: number; height: number };
	screenContainer: HTMLElement | null;
	artifacts: Required<V64ArtifactUrls>;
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
	disk?: { sizeMiB: number; backend: "memory" | "idb"; name: string };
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

	const display = spec.display ?? DEFAULT_DISPLAY;
	const width = positiveInteger(display.width, "display.width");
	const height = positiveInteger(display.height, "display.height");

	return {
		memoryMiB,
		cpus,
		acpi,
		machineType,
		qemuCompatible,
		cpuFeatures,
		iso: spec.iso ?? "cached",
		display: { width, height },
		screenContainer: spec.screenContainer ?? null,
		artifacts: {
			wasmUrl: spec.artifacts?.wasmUrl ?? DEFAULT_ARTIFACTS.wasmUrl,
			graphicsAdapterUrl: spec.artifacts?.graphicsAdapterUrl ?? DEFAULT_ARTIFACTS.graphicsAdapterUrl,
			biosUrl: spec.artifacts?.biosUrl ?? DEFAULT_ARTIFACTS.biosUrl,
			vgaBiosUrl: spec.artifacts?.vgaBiosUrl ?? DEFAULT_ARTIFACTS.vgaBiosUrl,
			uefiCodeUrl: spec.artifacts?.uefiCodeUrl ?? "/v64/bios/ovmf-code.fd",
			uefiVarsUrl: spec.artifacts?.uefiVarsUrl ?? "/v64/bios/ovmf-vars.fd",
			uefiSecureCodeUrl: spec.artifacts?.uefiSecureCodeUrl ?? "/v64/bios/ovmf-secure-code.fd",
			uefiSecureVarsUrl: spec.artifacts?.uefiSecureVarsUrl ?? "/v64/bios/ovmf-vars-ms.fd",
			tpmPluginUrl: spec.artifacts?.tpmPluginUrl ?? "/v64/build/v86-tpm.js",
			tpmWasmUrl: spec.artifacts?.tpmWasmUrl ?? "/v64/build/libtpms.wasm",
		},
		firmware,
		secureBoot,
		tpm,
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
					if (backend !== "memory" && backend !== "idb") {
						throw new RangeError("disk.backend must be \"memory\" or \"idb\"");
					}
					const maxMiB = backend === "idb" ? 65536 : 4096;
					const sizeMiB = spec.disk?.sizeMiB ?? 64;
					if (!Number.isSafeInteger(sizeMiB) || sizeMiB < 1 || sizeMiB > maxMiB) {
						throw new RangeError(`disk.sizeMiB must be an integer between 1 and ${maxMiB} for the ${backend} backend`);
					}
					return { sizeMiB, backend, name: spec.disk?.name ?? "v64-hda" };
				})()
			: undefined,
		onProgress: spec.onProgress,
	};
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
				this.spec?.disk ? ([this.spec.disk.backend === "idb" ? "idb-disk" : "memory-disk"] as const) : ([] as const),
			),
			acpi: Boolean(this.spec?.acpi),
			firmware: this.spec?.firmware ?? "bios",
			secureBoot: Boolean(this.spec?.secureBoot),
			tpm: Boolean(this.spec?.tpm),
			network: Object.freeze([] as const),
			audio: false,
			snapshots: false,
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
			this.progress("resolve-iso", "resolving the Alpine ISO");
			this.isoInfo = await this.resolveIso(this.spec.iso);
			this.progress(
				"resolve-iso",
				`${this.isoInfo.name ?? "ISO"} (${this.isoInfo.size} bytes, sha256 ${this.isoInfo.sha256?.slice(0, 12) ?? "unrecorded"})`,
			);

			const V86 = this.emulatorConstructor();
			this.screenContainer = this.ensureScreenContainer();

			this.loadStartedAt = nowMs();
			this.progress("load", "constructing v64 and compiling the wasm module");
			const loaded = this.waitForEvent("emulator-loaded", this.spec.bootTimeoutMs, "v64 emulator load");

			const emulator = new V86({
				// Pinned release build, served by the experiment server.
				wasm_path: this.spec.artifacts.wasmUrl,
				graphics_adapter: "bochs_vga",
				graphics_adapter_path: this.spec.artifacts.graphicsAdapterUrl,
				...(this.spec.firmware === "uefi"
					? {
							firmware: {
								type: "uefi",
								...(this.spec.secureBoot ? { secure_boot: true } : {}),
								code: {
									url: this.spec.secureBoot
										? this.spec.artifacts.uefiSecureCodeUrl
										: this.spec.artifacts.uefiCodeUrl,
								},
								// UEFI writes NVRAM (boot entries, Secure Boot state).
								// A synchronous load becomes a writable SyncBuffer;
								// a URL descriptor would be read-only and can crash
								// the machine when the guest writes vars.
								vars: {
									url: this.spec.secureBoot
										? this.spec.artifacts.uefiSecureVarsUrl
										: this.spec.artifacts.uefiVarsUrl,
									async: false,
								},
							},
						}
					: {
							bios: { url: this.spec.artifacts.biosUrl },
							vga_bios: { url: this.spec.artifacts.vgaBiosUrl },
						}),
				// v64 loads the TPM's device plugin and libtpms module from
				// explicit URLs; without them it looks beside libv86.js,
				// which is the same pinned build directory here.
				...(this.spec.tpm
					? {
							tpm: {
								version: "2.0",
								interface: "crb",
								plugin_path: this.spec.artifacts.tpmPluginUrl,
								wasm_path: this.spec.artifacts.tpmWasmUrl,
							},
						}
					: {}),
				// Streamed with HTTP Range, never downloaded whole. OVMF's
				// ATAPI driver deadlocks on v64's lazily loaded Range-backed
				// CD (the first 2048-byte read never completes and Bds waits
				// at the TianoCore logo), so UEFI loads the image into memory
				// before boot. SeaBIOS keeps the streaming path.
				cdrom: {
					url: this.isoInfo.url,
					async: this.spec.firmware !== "uefi",
					size: this.isoInfo.size,
				},
				// Optional in-memory IDE disk. v64 accepts an ArrayBuffer as a
				// writable SyncBuffer (`{ buffer }`); it is not persisted across stops yet.
				...(this.spec.disk
					? {
							hda:
								this.spec.disk.backend === "idb"
									? new IdbDisk(this.spec.disk.sizeMiB * 1024 * 1024, this.spec.disk.name)
									: { buffer: new ArrayBuffer(this.spec.disk.sizeMiB * 1024 * 1024) },
							boot_order: 0x123,
						}
					: {}),
				// v64 keeps wasm32 memory at <= 2048 MiB and reports more
				// through extended_memory_size (its own Windows test does this).
				memory_size: Math.min(this.spec.memoryMiB, 2048) * 1024 * 1024,
				extended_memory_size:
					this.spec.memoryMiB > 2048 ? (this.spec.memoryMiB - 2048) * 1024 * 1024 : undefined,
				vram_size: VRAM_BYTES,
				cpu_type: "x86_64",
				...(this.spec.cpuFeatures ? { cpu_features: this.spec.cpuFeatures } : {}),
				machine_type: this.spec.machineType,
				...(this.spec.qemuCompatible ? { qemu_compatible: true } : {}),
				cpu_cores: this.spec.cpus,
				...(this.spec.acpi ? { acpi: true } : {}),
				// The release bundle lazily fetches device plugins. This MVP
				// attaches no NIC or sound card, so leave them out.
				net_device: { type: "none" },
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

		const emulator = this.emulator;
		try {
			if (emulator) {
				await emulator.stop().catch(() => undefined);
				await emulator.destroy().catch(() => undefined);
			}
		} finally {
			this.emulator = null;
			this.stoppedAt = nowMs();
			this.stateValue = "stopped";
			this.progress("stopped", "stopped");
		}
	}

	/** Append text to the guest's first serial port. */
	write(data: string): void {
		if (!data) return;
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
		if (!this.emulator?.keyboard_send_scancodes) {
			throw new V64StateError("the v64 keyboard controller is not available");
		}
		this.emulator.keyboard_send_scancodes(codes);
	}

	private async execNow(file: string, args: string[], options: V64ExecOptions): Promise<V64ExecResult> {
		if (!file) throw new V64StateError("exec file must not be empty");
		if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string")) {
			throw new V64StateError("exec args must be an array of strings");
		}
		if (this.stateValue !== "running" || !this.shellReady) {
			throw new V64StateError("exec needs a running machine with a ready serial shell");
		}

		const timeoutMs = timeoutValue(options.timeoutMs, this.spec.commandTimeoutMs, "timeoutMs");
		const token = createMarkerToken();
		const command = buildExecCommand(file, args, token);
		const started = nowMs();
		this.execCalls++;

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
				sha256: meta.iso?.sha256 ?? null,
				name: meta.iso?.name ?? null,
			};
		}

		if (typeof spec === "string") {
			return { url: spec, size: await probeIsoSize(spec), sha256: null, name: null };
		}

		const size = spec.size ?? (await probeIsoSize(spec.url));
		if (!Number.isSafeInteger(size) || size <= 0) {
			throw new V64Error("iso.size must be a positive integer");
		}
		return {
			url: spec.url,
			size,
			sha256: spec.sha256 ?? null,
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
			this.startedAt = nowMs();
			this.emitEvent("emulator-started");
		});
		emulator.add_listener("emulator-stopped", () => {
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
