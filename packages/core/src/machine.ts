/**
 * WebMachine lifecycle and control API.
 *
 * v0 wraps Unkernel: a real Linux kernel compiled to WebAssembly with an
 * aarch64 user-mode emulator and JIT. The wrapper owns lifecycle, console
 * buffering, event delivery, persistence setup and capability reporting so
 * that applications and future backends share one small contract.
 */

import { checkSupport, createKernel, decodeSnapshot, encodeSnapshot } from "unkernel";
import type {
	CowDisk,
	CreateKernelOptions,
	DiskSpec,
	DiskState,
	DisplayFrame,
	DisplayMode,
	Evdev,
	ExecOptions,
	ExecResult,
	ExitResult,
	InstanceStats,
	KernelHandle,
	KernelSnapshot,
	PipeOptions,
	Pty,
	PtyOptions,
	SnapshotOptions,
	SoundState,
	Subprocess,
	SupportReport,
	WorkerOption,
} from "unkernel";
import { validScanoutSize } from "./display-bounds.js";
import { displayHostOf, frameViewOf, type FrameView } from "./frame-view.js";
import { createGlContextTracker, type GlContextTracker } from "./gl-contexts.js";
import { guardVirtioGpu, virtioGpuOf } from "./gpu-guard.js";
import { GpuScanout } from "./scanout.js";
import { withKernelWorkerGuard } from "./worker-gpu-guard.js";
import {
	compressSnapshotBytes,
	decodeSnapshotBytes,
	decompressSnapshotBytes,
	isCompressedSnapshotBytes,
} from "./snapshot-compression.js";
import type { SnapshotChunkManifest } from "./snapshot-chunks.js";
import {
	readSnapshotChunks,
	releaseSnapshotMemory,
	writeSnapshotChunks,
	type SnapshotChunkReader,
	type SnapshotChunkSink,
	type SnapshotStreamProgress,
	type WriteSnapshotChunksOptions,
} from "./snapshot-stream.js";
import type {
	BackendId,
	BootOptions,
	BootProgress,
	MachineCapabilities,
	MachineDisplayMode,
	MachineExit,
	MachineFrame,
	MachineGlStatus,
	MachineGpu,
	MachineInput,
	MachineInputState,
	MachineSpec,
	MachineState,
	PersistenceStatus,
} from "./types.js";

export const VERSION = "0.1.0";
export const SPEC_VERSION = "0.1";

const CONSOLE_HISTORY_CHARS = 256 * 1024;
const PERSISTENCE_LOCK = "kwdisk:kwdata";
/**
 * How long a stopping streamed save may take before the machine is resumed.
 * Unkernel's own default (30 s) is meant for writing a finished buffer; this
 * covers compressing a full guest on a slow machine.
 */
const SNAPSHOT_COMMIT_TIMEOUT_MS = 10 * 60_000;

interface HeldLock {
	release(): void;
	how: string;
}

/**
 * Hold the data disk for this page's lifetime, if no other tab does. Web
 * Locks in secure contexts; a BroadcastChannel probe otherwise. The caller
 * must release it when the machine exits.
 */
async function acquirePersistenceLock(): Promise<HeldLock | null> {
	const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
	if (locks?.request) {
		return new Promise<HeldLock | null>((resolve) => {
			let release: (() => void) | undefined;
			locks
				.request(PERSISTENCE_LOCK, { ifAvailable: true }, async (lock) => {
					if (!lock) {
						resolve(null);
						return;
					}
					const held = new Promise<void>((done) => {
						release = done;
					});
					resolve({ how: "Web Locks", release: () => release?.() });
					await held;
				})
				.catch(() => resolve(null));
		});
	}
	if (typeof BroadcastChannel !== "function") return { how: "none", release: () => undefined };

	const channel = new BroadcastChannel(PERSISTENCE_LOCK);
	let others = false;
	channel.onmessage = (event: MessageEvent) => {
		if (event.data?.type === "held") others = true;
		else if (event.data?.type === "probe") channel.postMessage({ type: "held" });
	};
	channel.postMessage({ type: "probe" });
	await new Promise((resolve) => setTimeout(resolve, 300));
	if (others) {
		channel.close();
		return null;
	}
	return {
		how: "BroadcastChannel",
		release: () => channel.close(),
	};
}

export interface MachineEventMap {
	state: (state: MachineState) => void;
	output: (bytes: Uint8Array, text: string) => void;
	progress: (progress: BootProgress) => void;
	display: (mode: MachineDisplayMode | null) => void;
	input: (state: MachineInputState) => void;
	exit: (exit: MachineExit) => void;
}

type Listener<K extends keyof MachineEventMap> = MachineEventMap[K];

export interface SnapshotToChunksOptions extends WriteSnapshotChunksOptions {
	/**
	 * Stop the machine once the snapshot is stored. The guest is held at the
	 * snapshot point while the chunks are written; if storing fails, it runs on
	 * and nothing is lost. Default false: the guest runs on during the write.
	 */
	stop?: boolean;
	/** With `stop`: give up and let the guest run on after this long. Default 10 minutes. */
	commitTimeoutMs?: number;
	/** Drop the guest's clean file cache first. Default: true with `stop`. */
	dropCaches?: boolean;
}

export interface RestoreFromChunksOptions extends BootOptions {
	/** Progress of reading and decoding, before `onProgress` reports the boot. */
	onSnapshotProgress?: (progress: SnapshotStreamProgress) => void;
}

export interface UnkernelMachineOptions extends MachineSpec {
	backend?: "unkernel";
}

function isBrowser(): boolean {
	return typeof window !== "undefined" && typeof document !== "undefined";
}

function clampMemory(mib: number | undefined): number | undefined {
	if (mib === undefined) return undefined;
	if (!Number.isFinite(mib) || mib < 64 || mib > 8192) {
		throw new RangeError(`memoryMiB must be between 64 and 8192, got ${mib}`);
	}
	return Math.floor(mib);
}

function toProgress(value: unknown): BootProgress {
	const p = (value ?? {}) as Record<string, unknown>;
	return {
		stage: typeof p.stage === "string" ? p.stage : "loading",
		...(typeof p.loaded === "number" ? { loadedBytes: p.loaded } : {}),
		...(typeof p.total === "number" ? { totalBytes: p.total } : {}),
	};
}

/** True when this runtime has the gzip stream classes compressed snapshots use. */
function supportsSnapshotCompression(): boolean {
	return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
}

function persistenceStatusOf(disk: CowDisk): PersistenceStatus {
	return {
		enabled: disk.persistent,
		...(disk.persistent ? { kind: "indexeddb" as const } : {}),
		snapshot: disk.persistent,
		...(disk.notice ? { notice: disk.notice } : {}),
	};
}

function toExit(result: ExitResult): MachineExit {
	return {
		code: result.code,
		...(result.reason !== undefined ? { reason: result.reason } : {}),
		...(result.kind !== undefined ? { kind: result.kind } : {}),
	};
}

function toDisplayMode(mode: DisplayMode): MachineDisplayMode {
	return { width: mode.width, height: mode.height, stride: mode.stride, format: mode.format };
}

/** Which device supplies the displayed source: fb0/2D, 2D KMS or the 3D scanout. */
function displaySourceOf(handle: unknown, mode: DisplayMode | null): string {
	if (!mode) return "none";
	const display = displayHostOf(handle);
	if (display) {
		try {
			if (display.pixels() === null) return "scanout-3d";
		} catch {
			return "unknown";
		}
	}
	if (virtioGpuOf(handle)?.scanoutMode) return "scanout-2d";
	return display ? "framebuffer" : "unknown";
}

/**
 * Track Unkernel's WebGL2 contexts through a per-machine module wrapper so
 * even a machine that never called `gpu.scanout` (or stopped after an
 * unobserved renewal) releases every context it created.
 */
async function createBrowserGlContextTracker(): Promise<GlContextTracker | undefined> {
	if (typeof OffscreenCanvas !== "function") return undefined;
	try {
		const web = await import("unkernel/web");
		if (!web.bundledGlUrl) return undefined;
		return createGlContextTracker(web.bundledGlUrl);
	} catch {
		return undefined;
	}
}

function toFrame(frame: DisplayFrame): MachineFrame {
	return { width: frame.width, height: frame.height, data: frame.data };
}

function makeInput(evdev: Evdev): MachineInput {
	return {
		get keyboardOpen() {
			return evdev.keyboardOpen;
		},
		get mouseOpen() {
			return evdev.mouseOpen;
		},
		get tabletOpen() {
			return evdev.tabletOpen;
		},
		get state() {
			return { keyboard: evdev.keyboardOpen, mouse: evdev.mouseOpen, tablet: evdev.tabletOpen };
		},
		key: (code, down) => evdev.key(code, down),
		button: (code, down) => evdev.button(code, down),
		move: (dx, dy) => evdev.move(dx, dy),
		wheel: (clicks) => evdev.wheel(clicks),
		moveTo: (x, y) => evdev.moveTo(x, y),
		tabletButton: (code, down) => evdev.tabletButton(code, down),
		tabletWheel: (clicks) => evdev.tabletWheel(clicks),
		releaseAll: () => evdev.releaseAll(),
	};
}

const WORKER_DATA_DISK_ERROR =
	"worker mode cannot use an already-open dataDisk: the worker builds the data disk from a spec; pass persistence: true so it reopens the store";

function checkRestoreSpec(spec: MachineSpec): void {
	if (spec.dataDisk && spec.worker) throw new Error(WORKER_DATA_DISK_ERROR);
}

export class WebMachine {
	static readonly version = VERSION;

	readonly spec: Required<
		Pick<MachineSpec, "backend" | "jit" | "worker" | "persistence" | "network" | "display" | "gl" | "gpu">
	> &
		MachineSpec;
	readonly capabilities: MachineCapabilities;

	private readonly listeners: {
		state: Set<Listener<"state">>;
		output: Set<Listener<"output">>;
		progress: Set<Listener<"progress">>;
		display: Set<Listener<"display">>;
		input: Set<Listener<"input">>;
	} = {
		state: new Set(),
		output: new Set(),
		progress: new Set(),
		display: new Set(),
		input: new Set(),
	};
	private readonly exitListeners = new Set<Listener<"exit">>();
	private readonly outputListeners = new Set<(bytes: Uint8Array, text: string) => void>();
	private displayModeValue: MachineDisplayMode | null = null;
	private displaySeqValue = 0;
	private inputStateValue: MachineInputState = { keyboard: false, mouse: false, tablet: false };
	private inputHandle: MachineInput | undefined;
	private gpuScanout: GpuScanout | undefined;
	private glTracker: GlContextTracker | undefined;
	private displaySourceValue = "none";
	private exitEmitted = false;
	private terminalStateEmitted = false;
	private displayFinalized = false;
	private handle: KernelHandle | undefined;
	private currentState: MachineState = "created";
	private history = "";
	private startedAt: number | undefined;
	private exitResult: MachineExit | undefined;
	private bootSupport: SupportReport | undefined;
	private persistenceStatus: PersistenceStatus = { enabled: false };
	private resolveExit!: (exit: MachineExit) => void;
	private readonly exitPromise = new Promise<MachineExit>((resolve) => {
		this.resolveExit = resolve;
	});
	private readonly decoder = new TextDecoder();
	private outputReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	private restoreSnapshot: KernelSnapshot | undefined;
	private ownsRestoreSnapshot = false;
	/** The machine was resumed, and the snapshot it came from was let go. */
	private resumed = false;
	private persistenceLock: HeldLock | undefined;
	private dataDiskValue: CowDisk | undefined;
	private kernelModule: WebAssembly.Module | undefined;

	private constructor(spec: MachineSpec) {
		this.spec = {
			...spec,
			backend: "unkernel",
			jit: spec.jit ?? true,
			worker: spec.worker ?? false,
			persistence: spec.persistence ?? false,
			network: spec.network ?? "none",
			display: spec.display ?? true,
			gl: spec.gl ?? false,
			gpu: spec.gpu ?? false,
		};
		this.capabilities = {
			backend: "unkernel",
			guestArch: "aarch64",
			kernelExecution: "compiled-wasm",
			userExecution: "emulated-jit",
			smp: true,
			persistence: ["data-disk"],
			graphics: [
				"framebuffer",
				...(this.spec.gl ? (["virgl"] as const) : []),
				...(this.spec.gpu ? (["virtio-gpu"] as const) : []),
			],
			network: ["wisp", "direct"],
			audio: true,
			snapshots: true,
			snapshotCompression: supportsSnapshotCompression(),
			pty: true,
			exec: true,
		};
	}

	/** Boot a machine. Rejects if the browser cannot run the backend. */
	static async boot(spec: MachineSpec = {}, options: BootOptions = {}): Promise<WebMachine> {
		const machine = new WebMachine(spec);
		await machine.start(options);
		return machine;
	}

	/**
	 * Encode a snapshot into the compact `encodeSnapshot` form (zero 64 KiB
	 * pages omitted), suitable for IndexedDB or a file. A 128 MiB machine
	 * with a small workload encoded to ~16 MB in testing.
	 *
	 * Raw bytes start with `KWSNAP1\n`. For storage, prefer
	 * `snapshotCompressedBytes()`, which wraps this encoding in gzip.
	 */
	async snapshotBytes(options?: SnapshotOptions): Promise<Uint8Array> {
		return encodeSnapshot(await this.snapshot(options));
	}

	/**
	 * `snapshotBytes()` encoded as a gzip container (`KWZIP01\n` header +
	 * version, codec and raw length). The compressed form decompresses to
	 * exactly the raw bytes, so either one resumes the same machine.
	 *
	 * Compression is CPU-bound and runs on this thread; the raw encoding and
	 * the compressed copy are both held in memory while it runs. Restoring
	 * decompresses the whole container, not a stream. Requires
	 * `CompressionStream`/`DecompressionStream`
	 * (`capabilities.snapshotCompression`).
	 */
	async snapshotCompressedBytes(options?: SnapshotOptions): Promise<Uint8Array> {
		return compressSnapshotBytes(await this.snapshotBytes(options));
	}

	/**
	 * Take a snapshot and stream it, compressed, into `sink` in bounded chunks.
	 *
	 * The result is the same `KWZIP01` container and `wmsnap-chunks/1` manifest
	 * as `splitSnapshotChunks(await snapshotCompressedBytes())`, but neither the
	 * raw encoding nor the container ever exists in memory. What remains is
	 * Unkernel's own copy of the guest's used pages (released when this
	 * settles) plus a fixed window of about one chunk.
	 *
	 * With `stop: true` the guest is held until `sink.commit()` has completed
	 * and only then given up. A sink that fails, a timeout or an aborted
	 * `signal` rejects, runs `sink.abort()`, and leaves the machine running.
	 */
	async snapshotToChunks(
		sink: SnapshotChunkSink,
		options: SnapshotToChunksOptions = {},
	): Promise<SnapshotChunkManifest> {
		const { stop = false, commitTimeoutMs = SNAPSHOT_COMMIT_TIMEOUT_MS, dropCaches, signal, ...write } = options;
		const handle = this.requireHandle();
		let image: KernelSnapshot | undefined;
		let writing: Promise<SnapshotChunkManifest> | undefined;
		const store = (snapshot: KernelSnapshot, signals: Array<AbortSignal | undefined>) => {
			image = snapshot;
			const given = signals.filter((entry) => entry !== undefined);
			writing = writeSnapshotChunks(snapshot, sink, {
				...write,
				...(given.length > 0 ? { signal: AbortSignal.any(given) } : {}),
			});
			return writing;
		};
		try {
			if (signal?.aborted) throw signal.reason ?? new Error("snapshot: aborted");
			if (!stop) return await store(await handle.snapshot({ dropCaches }), [signal]);
			await handle.snapshot({
				dropCaches,
				commitTimeoutMs,
				commit: (snapshot, deadline) => store(snapshot, [signal, deadline]),
			});
			if (!writing) throw new Error("snapshot: the backend did not hand over a snapshot to store");
			return await writing;
		} catch (error) {
			// Nothing was written, so writeSnapshotChunks() did not run abort().
			if (!writing) await Promise.resolve(sink.abort?.(error)).catch(() => undefined);
			throw error;
		} finally {
			// After a timeout the writer may still be reading the image.
			await writing?.catch(() => undefined);
			if (image) releaseSnapshotMemory(image);
		}
	}

	/**
	 * Resume a snapshot from its chunks without joining them.
	 *
	 * `read(index)` is called in order for one chunk at a time. Every chunk is
	 * verified before it is used and the machine is created only after the last
	 * check passed, so a missing, reordered, truncated or corrupt chunk rejects
	 * with its index and never yields a machine. Accepts manifests written by
	 * `snapshotToChunks()` and by `splitSnapshotChunks()`.
	 *
	 * Memory: Unkernel resumes only from a complete guest image, so one exists
	 * until the machine is up and is then released; on top of it there is one
	 * chunk plus the decompressor's queues.
	 */
	static async restoreFromChunks(
		manifest: unknown,
		read: SnapshotChunkReader,
		spec: MachineSpec = {},
		options: RestoreFromChunksOptions = {},
	): Promise<WebMachine> {
		const { onSnapshotProgress, ...boot } = options;
		checkRestoreSpec(spec);
		const snapshot = await readSnapshotChunks(manifest, read, {
			...(onSnapshotProgress ? { onProgress: onSnapshotProgress } : {}),
			...(boot.signal ? { signal: boot.signal } : {}),
		});
		try {
			return await this.resume(snapshot, spec, boot, true);
		} finally {
			releaseSnapshotMemory(snapshot);
		}
	}

	/**
	 * Resume a snapshot encoded by `snapshotBytes()`. Compressed containers
	 * from `snapshotCompressedBytes()` are detected by their magic and
	 * decompressed, so this accepts both formats (including snapshots stored
	 * by older callers as raw bytes).
	 */
	static async restoreBytes(
		bytes: Uint8Array,
		spec: MachineSpec = {},
		options: BootOptions = {},
	): Promise<WebMachine> {
		return this.restore(decodeSnapshot(await decodeSnapshotBytes(bytes)), spec, options);
	}

	/**
	 * Resume a compressed snapshot from `snapshotCompressedBytes()`. Strict:
	 * raw snapshot bytes are rejected here, so callers cannot mistake which
	 * format they stored; use `restoreBytes()` when either format is possible.
	 */
	static async restoreCompressedBytes(
		bytes: Uint8Array,
		spec: MachineSpec = {},
		options: BootOptions = {},
	): Promise<WebMachine> {
		return this.restore(decodeSnapshot(await decompressSnapshotBytes(bytes)), spec, options);
	}

	/** True when these bytes are a compressed snapshot container (`KWZIP01\n`). */
	static isCompressedSnapshotBytes(bytes: Uint8Array): boolean {
		return isCompressedSnapshotBytes(bytes);
	}

	/**
	 * Resume a snapshot taken by `snapshot()`. The same kernel build and
	 * device configuration are required. With a persistent disk, pass the
	 * CowDisk the snapshot sealed (`machine.dataDisk`) or let the SDK reopen
	 * the same IndexedDB store (`persistence: true`); Unkernel checks the
	 * disk's identity and write generation, and rejects a disk that moved on
	 * instead of resuming it.
	 *
	 * Worker/SMP mode cannot take an already-open `dataDisk` object across the
	 * worker boundary; pass `persistence: true` so the worker rebuilds the disk
	 * from its spec, opens the same IndexedDB store, and lets Unkernel check
	 * the snapshot's disk state. Inline custom kernels (`kernelUrl`) also work:
	 * the SDK loads the module to open the disk and checks it like the bundled
	 * kernel.
	 */
	static async restore(
		snapshot: KernelSnapshot,
		spec: MachineSpec = {},
		options: BootOptions = {},
	): Promise<WebMachine> {
		return this.resume(snapshot, spec, options, false);
	}

	/** `owned`: the image is used once, so a worker may take it instead of copying it. */
	private static async resume(
		snapshot: KernelSnapshot,
		spec: MachineSpec,
		options: BootOptions,
		owned: boolean,
	): Promise<WebMachine> {
		checkRestoreSpec(spec);
		const machine = new WebMachine({
			...spec,
			persistence: spec.persistence ?? spec.dataDisk !== undefined,
		});
		machine.restoreSnapshot = snapshot;
		machine.ownsRestoreSnapshot = owned;
		await machine.start(options);
		return machine;
	}

	get state(): MachineState {
		return this.currentState;
	}

	get booted(): boolean {
		return this.currentState === "running";
	}

	get memoryMiB(): number {
		return this.handle?.memoryMiB ?? this.spec.memoryMiB ?? 0;
	}

	get persistence(): PersistenceStatus {
		return this.persistenceStatus;
	}

	/**
	 * The data disk the SDK opened and handed to Unkernel, when it did (inline
	 * mode with the bundled kernel or an inline custom kernel). Keep this
	 * object to resume a snapshot in session without reopening the IndexedDB
	 * store. Undefined in worker/SMP mode (the worker owns the disk), when the
	 * SDK fell back to a spec-built disk, or when persistence is off.
	 */
	get dataDisk(): CowDisk | undefined {
		return this.dataDiskValue;
	}

	/**
	 * Close the store of the SDK-held data disk. The machine must be stopped.
	 * The disk cannot be used afterwards; do not call this while a snapshot is
	 * suspended if you intend to resume it.
	 */
	async closeDataDisk(): Promise<void> {
		if (this.currentState === "running" || this.currentState === "booting") {
			throw new Error("stop the machine before closing its data disk");
		}
		const disk = this.dataDiskValue;
		this.dataDiskValue = undefined;
		await disk?.store?.close?.();
	}

	/** Settles when the guest stops, halts or fails. */
	get exited(): Promise<MachineExit> {
		return this.exitPromise;
	}

	/** The active framebuffer mode, or null while no program has it open. */
	get displayMode(): MachineDisplayMode | null {
		if (this.displayModeValue) return this.displayModeValue;
		const mode = this.handle?.display?.mode;
		return mode && validScanoutSize(mode.width, mode.height) ? toDisplayMode(mode) : null;
	}

	/** The latest RGBA frame, or null while nothing draws. */
	frame(out?: Uint8ClampedArray): MachineFrame | null {
		const handle = this.handle;
		if (!handle || !this.frameSizeAllowed(handle)) return null;
		const frame = handle.frame(out);
		return frame && validScanoutSize(frame.width, frame.height) ? toFrame(frame) : null;
	}

	/**
	 * A borrowed view of the guest's native XRGB8888 framebuffer, without a
	 * copy or CPU swizzle, or null when there is nothing to show or no
	 * in-thread view exists.
	 *
	 * The view is valid only until the kernel runs again: upload or read it in
	 * the same synchronous turn. Worker mode returns null because frames cross
	 * the thread boundary by message; call `frame()` there instead.
	 */
	frameView(): FrameView | null {
		return frameViewOf(this.handle, this.displaySeqValue);
	}

	/** Wait for a fresh frame (a round trip in worker mode). */
	async readFrame(out?: Uint8ClampedArray): Promise<MachineFrame | null> {
		const handle = this.handle;
		if (!handle || !this.frameSizeAllowed(handle)) return null;
		const frame = await handle.readFrame(out);
		return frame && validScanoutSize(frame.width, frame.height) ? toFrame(frame) : null;
	}

	/**
	 * Refuse a backend frame read before it allocates w*h*4 bytes: check the
	 * raw scanout (when a GPU device exists) or the display host's mode
	 * against the same guest-controlled dimension bound as the page canvas.
	 */
	private frameSizeAllowed(handle: KernelHandle): boolean {
		const scanout = this.gpuScanout?.uncheckedScanout;
		if (scanout) return validScanoutSize(scanout.width, scanout.height);
		const mode = displayHostOf(handle)?.mode ?? handle.display?.mode ?? null;
		return !mode || validScanoutSize(mode.width, mode.height);
	}

	/** Guest keyboard/mouse/tablet, when the backend offers them. */
	get input(): MachineInput | undefined {
		return this.inputHandle;
	}

	/** Guest sound state, when the backend offers an audio device. */
	get sound(): { state: SoundState; playing: boolean } | undefined {
		const sound = this.handle?.sound;
		return sound ? { state: sound.state, playing: sound.playing } : undefined;
	}

	/**
	 * Guest GL renderer state when `gl` was requested, else undefined. `idle`
	 * means the guest has not used GL yet (the renderer loads then); `ready`
	 * means it is loaded. `kernel.gl` is the escape hatch for `ready`,
	 * `loaded`, `stats` and the virtio-gpu side.
	 */
	get gl(): MachineGlStatus | undefined {
		const status = this.handle?.gl?.status;
		if (!status) return undefined;
		return {
			state: status.state,
			losses: status.losses,
			renewals: status.renewals,
			eager: status.eager,
			startedAt: status.startedAt,
			loadMs: status.loadMs,
			error: status.error,
			what: status.what,
			webgl: status.webgl,
		};
	}

	/**
	 * The virtio-gpu 3D scanout, when `gl` and `gpu` were requested and the
	 * browser has WebGL2: a guest KMS client's GL frames, without a readback.
	 */
	get gpu(): MachineGpu | undefined {
		return this.gpuScanout;
	}

	/**
	 * Change the size the guest's display offers. With `gpu` this is a monitor
	 * hotplug whose new preferred mode a KMS client may take (a compositor
	 * does, kmscube does not); `/dev/fb0` uses it the next time a program
	 * opens the device. The shown mode changes only when the guest changes it.
	 */
	setDisplaySize(width: number, height: number): void {
		if (!Number.isInteger(width) || !Number.isInteger(height) || width < 64 || height < 64 || !validScanoutSize(width, height)) {
			throw new RangeError(`invalid display size ${width}x${height}`);
		}
		this.requireHandle().updateDisplaySize({ width, height });
	}

	get support(): SupportReport | undefined {
		return this.bootSupport;
	}

	/** True when the page has COOP/COEP (SharedArrayBuffer and worker SMP). */
	static crossOriginIsolated(): boolean {
		return typeof globalThis.crossOriginIsolated === "boolean" && globalThis.crossOriginIsolated;
	}

	/** The distro image Unkernel read, if any. */
	get distro() {
		return this.handle?.distro;
	}

	/** The raw Unkernel handle. An escape hatch, not the stable API. */
	get kernel(): KernelHandle {
		return this.requireHandle();
	}

	on(event: "state", listener: Listener<"state">): () => void;
	on(event: "output", listener: Listener<"output">): () => void;
	on(event: "progress", listener: Listener<"progress">): () => void;
	on(event: "display", listener: Listener<"display">): () => void;
	on(event: "input", listener: Listener<"input">): () => void;
	on(event: "exit", listener: Listener<"exit">): () => void;
	on(event: keyof MachineEventMap, listener: (...args: never[]) => void): () => void {
		if (event === "exit") {
			const exit = listener as Listener<"exit">;
			this.exitListeners.add(exit);
			return () => this.exitListeners.delete(exit);
		}
		const set = this.listeners[event] as Set<(...args: never[]) => void>;
		set.add(listener);
		return () => set.delete(listener);
	}

	onOutput(listener: (text: string, bytes: Uint8Array) => void): () => void {
		const adapted = (bytes: Uint8Array, text: string) => listener(text, bytes);
		this.outputListeners.add(adapted);
		return () => this.outputListeners.delete(adapted);
	}

	/** Everything the console has printed, capped to the recent 256 KiB. */
	consoleText(): string {
		return this.history;
	}

	async start(options: BootOptions = {}): Promise<void> {
		if (this.currentState === "running" || this.currentState === "booting") {
			throw new Error(`machine is already ${this.currentState}`);
		}
		if (this.resumed) {
			throw new Error("this machine was resumed from a snapshot it no longer holds; restore the snapshot again");
		}
		checkRestoreSpec(this.spec);
		this.setState("booting");
		this.startedAt = performance.now();
		try {
			const support = await checkSupport();
			this.bootSupport = support;
			if (!support.ok) {
				throw new Error(`WebMachine backend unsupported: ${support.problems.join("; ")}`);
			}

			const disks = await this.createPersistenceDisks(options);
			if (this.spec.gl && this.spec.gpu) this.glTracker = await createBrowserGlContextTracker();
			const kernelOptions = this.buildKernelOptions(disks, options);

			if (options.signal?.aborted) throw options.signal.reason ?? new Error("boot aborted");
			const handle = this.spec.worker
				? await withKernelWorkerGuard(() => createKernel(kernelOptions as CreateKernelOptions))
				: await createKernel(kernelOptions as CreateKernelOptions);
			this.handle = handle;
			this.syncPersistenceFromKernel(handle);
			if (kernelOptions.restore) {
				// The guest runs from its own memory now, but the kernel keeps its
				// options, and with them a second copy of that memory, for as long
				// as it lives. The options object is ours; the caller's is not touched.
				kernelOptions.restore.memory = new Uint8Array(0);
				this.restoreSnapshot = undefined;
				this.resumed = true;
			}
			if (this.spec.gl && !handle.gl) {
				// No WebGL2 on this platform (Node) or the backend ignored `gl`:
				// do not keep claiming a renderer this machine does not have.
				this.capabilities.graphics = [
					"framebuffer",
					...(this.spec.gpu ? (["virtio-gpu"] as const) : []),
				];
			}
			this.inputHandle = handle.evdev ? makeInput(handle.evdev) : undefined;
			this.gpuScanout = GpuScanout.of(handle);
			guardVirtioGpu(handle);
			const initialMode = handle.display?.mode;
			if (initialMode && validScanoutSize(initialMode.width, initialMode.height)) {
				this.displayModeValue = toDisplayMode(initialMode);
				this.displaySourceValue = displaySourceOf(handle, initialMode);
				this.displaySeqValue++;
			}
			if (this.persistenceStatus.enabled) await this.verifyPersistence();
			// `output` replays everything since boot (last 1 MiB) and then goes
			// live, so attaching after createKernel resolves loses nothing.
			this.outputReader = handle.output.getReader();
			void this.pumpOutput(this.outputReader);

			void handle.exited.then((exit) => this.onKernelExit(exit));

			this.setState("running");
		} catch (error) {
			const handle = this.handle;
			const message = error instanceof Error ? error.message : String(error);
			// Flip terminal state and release resources before any await: a
			// concurrently exiting kernel must not run the normal stopped
			// teardown and then get a second failed emission on top.
			this.markTerminal("failed");
			this.releaseResources();
			this.finalizeDisplay();
			if (this.dataDiskValue && this.dataDiskValue !== this.spec.dataDisk) {
				try {
					await this.dataDiskValue.store?.close?.();
				} catch {
					// Best effort: the boot already failed.
				}
				this.dataDiskValue = undefined;
			}
			// A late failure happens after the kernel handle exists; stop it so
			// its graphics/WebGL resources are released instead of leaking.
			const stopped = handle
				? await handle.stop({ code: 1, reason: "boot failed" }).catch(() => undefined)
				: undefined;
			if (!this.exitEmitted) {
				this.settleExit(stopped ? toExit(stopped) : { code: 1, reason: message, kind: "fatal" });
			}
			throw error;
		}
	}

	/** Prefer a clean guest poweroff; `stop()` is immediate. */
	async shutdown(): Promise<MachineExit> {
		if (!this.handle) return this.exitResult ?? { code: 0, kind: "halt" };
		if (this.currentState === "running") {
			this.setState("stopping");
			// On a distro the shell runs as an unprivileged user with
			// passwordless sudo; the base shell is already root.
			this.write(this.spec.distroUrl ? "sudo poweroff\n" : "poweroff\n");
			const timeout = new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("guest did not power off within 5s")), 5000),
			);
			try {
				await Promise.race([this.handle.exited, timeout]);
			} catch {
				await this.handle.stop({ code: 0, reason: "requested" });
			}
		}
		return this.exitResult ?? { code: 0 };
	}

	/** Stop now, without a clean shutdown. */
	async stop(): Promise<MachineExit> {
		const handle = this.requireHandle();
		this.setState("stopping");
		const exit = await handle.stop({ code: 0, reason: "requested" });
		const result = toExit(exit);
		this.releaseResources();
		this.finalizeDisplay();
		this.markTerminal("stopped");
		this.settleExit(result);
		return this.exitResult ?? result;
	}

	write(data: string | Uint8Array): void {
		this.requireHandle().write(data);
	}

	resize(cols: number, rows: number): void {
		if (!this.handle) return;
		if (cols < 1 || rows < 1) return;
		this.handle.resize(cols, rows);
	}

	exec(file: string, args?: readonly string[], options?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>> {
		return this.requireHandle().exec(file, args, options);
	}

	spawn(file?: string, args?: readonly string[], options?: PtyOptions): Promise<Pty>;
	spawn(file: string | undefined, args: readonly string[] | undefined, options: PipeOptions): Promise<Subprocess>;
	spawn(
		file?: string,
		args?: readonly string[],
		options?: PtyOptions | PipeOptions,
	): Promise<Pty | Subprocess> {
		const handle = this.requireHandle();
		if (options && "pty" in options && options.pty === false) {
			return handle.spawn(file, args, options as PipeOptions);
		}
		return handle.spawn(file, args, options as PtyOptions | undefined);
	}

	async sync(timeout = 10_000): Promise<boolean> {
		return this.requireHandle().sync({ timeout });
	}

	stats(): InstanceStats | undefined {
		return this.handle?.stats();
	}

	async snapshot(options?: SnapshotOptions): Promise<KernelSnapshot> {
		return this.requireHandle().snapshot(options);
	}

	/** Milliseconds since the boot call began. */
	uptimeMs(): number {
		return this.startedAt === undefined ? 0 : performance.now() - this.startedAt;
	}

	private requireHandle(): KernelHandle {
		if (!this.handle) throw new Error(`machine is ${this.currentState}, not running`);
		return this.handle;
	}

	/** Stop/stopped or boot failure, emitted at most once. */
	private markTerminal(state: "stopped" | "failed"): void {
		if (this.terminalStateEmitted) return;
		this.terminalStateEmitted = true;
		this.setState(state);
	}

	/** Resolve machine.exited and notify exit listeners exactly once. */
	private settleExit(exit: MachineExit): void {
		if (this.exitEmitted) return;
		this.exitEmitted = true;
		this.exitResult = exit;
		this.resolveExit(exit);
		for (const listener of [...this.exitListeners]) listener(exit);
	}

	/** Emit the display/input-off transition once on every terminal path. */
	private finalizeDisplay(): void {
		if (this.displayFinalized) return;
		this.displayFinalized = true;
		this.displayModeValue = null;
		this.displaySourceValue = "none";
		this.displaySeqValue++;
		this.inputStateValue = { keyboard: false, mouse: false, tablet: false };
		for (const listener of this.listeners.display) listener(null);
	}

	/** Clear the handle and release its input, output, GPU and WebGL resources. */
	private releaseResources(): void {
		this.handle = undefined;
		this.releasePersistenceLock();
		this.inputHandle = undefined;
		this.gpuScanout?.release();
		this.gpuScanout = undefined;
		this.glTracker?.release();
		this.glTracker = undefined;
		const reader = this.outputReader;
		this.outputReader = undefined;
		if (reader) void reader.cancel().catch(() => undefined);
	}

	/** The kernel handle exited (normal halt, stop or after a boot failure). */
	private onKernelExit(exit: ExitResult): void {
		const result = toExit(exit);
		this.releaseResources();
		this.finalizeDisplay();
		this.markTerminal("stopped");
		this.settleExit(result);
	}

	private setState(state: MachineState): void {
		if (this.currentState === state) return;
		this.currentState = state;
		for (const listener of this.listeners.state) listener(state);
	}

	private async pumpOutput(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				if (value) this.handleOutput(value);
			}
		} catch {
			// The stream closes or errors when the kernel exits; nothing to do.
		}
	}

	private handleOutput(bytes: Uint8Array): void {
		const text = this.decoder.decode(bytes, { stream: true });
		this.history += text;
		if (this.history.length > CONSOLE_HISTORY_CHARS) {
			this.history = this.history.slice(this.history.length - CONSOLE_HISTORY_CHARS);
		}
		for (const listener of this.listeners.output) listener(bytes, text);
		for (const listener of this.outputListeners) listener(bytes, text);
	}

	private buildKernelOptions(
		disks: Array<DiskSpec | unknown>,
		options: BootOptions,
	): Partial<CreateKernelOptions> & { worker?: boolean | WorkerOption } {
		const cpus = this.spec.cpus ?? 1;
		if (!Number.isInteger(cpus) || cpus < 1 || cpus > 16) {
			throw new RangeError(`cpus must be an integer between 1 and 16, got ${this.spec.cpus}`);
		}
		if (cpus > 1 && isBrowser() && !this.spec.worker) {
			throw new Error("cpus > 1 requires worker: true (the browser page thread cannot block on another CPU)");
		}
		const kernel: Partial<CreateKernelOptions> & { worker?: boolean | WorkerOption; cpus?: number } = {
			jit: this.spec.jit,
			worker: this.spec.worker && this.ownsRestoreSnapshot ? { transferRestore: true } : this.spec.worker,
			...(cpus > 1 ? { cpus } : {}),
			...(this.kernelModule
				? { kernel: this.kernelModule }
				: this.spec.kernelUrl
					? { kernel: this.spec.kernelUrl }
					: {}),
			memoryMiB: clampMemory(this.spec.memoryMiB),
			memoryFallbackMiB: this.spec.memoryFallbackMiB,
			display: this.spec.display,
			...(this.spec.gl
				? { gl: this.glTracker ? { module: this.glTracker.moduleUrl } : true }
				: {}),
			...(this.spec.gpu ? { gpu: true } : {}),
			...(this.spec.sound !== undefined ? { sound: this.spec.sound } : {}),
			...(this.restoreSnapshot ? { restore: { ...this.restoreSnapshot } } : {}),
			onDisplay: (mode) => {
				// Refuse an out-of-range guest mode before it reaches the page or
				// becomes machine.displayMode.
				if (mode && !validScanoutSize(mode.width, mode.height)) return;
				const source = displaySourceOf(this.handle, mode);
				// With the GPU device a page-flipping KMS client changes the buffer
				// on the display with every frame, and the backend reports each one.
				// Only there skip a repeat of the same source and shown layout;
				// a same-size source switch (fb0 <-> scanout) is a real change.
				const shown = this.displayModeValue;
				if (
					this.spec.gpu &&
					mode &&
					shown &&
					source === this.displaySourceValue &&
					mode.width === shown.width &&
					mode.height === shown.height &&
					mode.stride === shown.stride &&
					mode.format === shown.format
				) {
					return;
				}
				this.displaySourceValue = source;
				this.displayModeValue = mode ? toDisplayMode(mode) : null;
				this.displaySeqValue++;
				for (const listener of this.listeners.display) listener(this.displayModeValue);
			},
			onInput: (state) => {
				this.inputStateValue = { keyboard: state.keyboard, mouse: state.mouse, tablet: state.tablet };
				for (const listener of this.listeners.input) listener(this.inputStateValue);
			},
			onProgress: (progress) => {
				const mapped = toProgress(progress);
				for (const listener of this.listeners.progress) listener(mapped);
				options.onProgress?.(mapped);
			},
			onDiskError: (_index, error) => {
				const message = error instanceof Error ? error.message : String(error);
				this.persistenceStatus = {
					...this.persistenceStatus,
					enabled: false,
					snapshot: false,
					notice: `the data disk could not be saved: ${message}`,
				};
			},
		};
		if (this.spec.distroDisk) kernel.distro = this.spec.distroDisk;
		else if (this.spec.distroUrl) kernel.distro = this.spec.distroUrl;
		if (this.spec.cmdline) kernel.cmdline = this.spec.cmdline;
		if (disks.length > 0) kernel.disks = disks as DiskSpec[];
		if (this.spec.mounts) kernel.mounts = this.spec.mounts as CreateKernelOptions["mounts"];
		if (this.spec.network === "wisp" && this.spec.wispUrl) {
			kernel.net = { kind: "net", backend: { kind: "wisp", servers: [this.spec.wispUrl] } };
		} else if (this.spec.network === "direct") {
			kernel.net = { kind: "net", backend: { kind: "direct" } };
		}
		return kernel;
	}

	private async createPersistenceDisks(options: BootOptions): Promise<Array<DiskSpec | CowDisk>> {
		if (!this.spec.persistence) {
			this.persistenceStatus = { enabled: false };
			return [];
		}
		if (!isBrowser()) {
			this.persistenceStatus = { enabled: false, notice: "browser persistence requires a browser" };
			return [];
		}
		const lock = await acquirePersistenceLock();
		if (!lock) {
			this.persistenceStatus = {
				enabled: false,
				kind: "indexeddb",
				notice: "another tab holds the persistent disk; this machine uses an in-memory disk",
			};
			options.onProgress?.({ stage: "persistence-unavailable" });
			return [];
		}
		this.persistenceLock = lock;
		if (typeof indexedDB === "undefined") {
			this.releasePersistenceLock();
			this.persistenceStatus = { enabled: false, notice: "IndexedDB is unavailable; the disk is in-memory only" };
			options.onProgress?.({ stage: "persistence-unavailable" });
			return [];
		}
		// Best effort: reduce the chance of eviction. Never required for correctness.
		void navigator.storage?.persist?.().catch(() => undefined);

		// A resumed snapshot can pass the exact disk it sealed; reuse it rather
		// than reopening the store, so its generation is still the snapshot's.
		if (this.spec.dataDisk) {
			if (this.spec.worker) throw new Error(WORKER_DATA_DISK_ERROR);
			this.dataDiskValue = this.spec.dataDisk;
			this.persistenceStatus = persistenceStatusOf(this.spec.dataDisk);
			return [this.spec.dataDisk];
		}

		// Worker mode (including SMP in the browser) builds the disk inside the
		// worker from a spec. Unkernel opens the same IndexedDB store there and
		// checks the snapshot's disk identity and generation on restore, so the
		// SDK does not need the CowDisk object; the worker's DiskState fills in
		// persistence.snapshot after boot.
		if (this.spec.worker) {
			// Filled in from the worker's DiskState after boot; do not claim
			// snapshot support before the worker reports a persistent disk.
			this.persistenceStatus = { enabled: true, kind: "indexeddb", snapshot: false };
			return [{ kind: "data", template: "bundled", ...this.dataDiskSize() } satisfies DiskSpec];
		}

		// Inline mode: load the kernel once (bundled or the custom kernelUrl)
		// and open the data disk in the SDK, so its CowDisk (identity, write
		// generation, store) is available to snapshot and restore. The compiled
		// module goes back to createKernel, so the kernel is not fetched or
		// compiled twice.
		const disk = this.spec.kernelUrl
			? await this.openKernelDataDisk(this.spec.kernelUrl, options)
			: await this.openBundledDataDisk(options);
		if (disk) {
			this.dataDiskValue = disk;
			this.persistenceStatus = persistenceStatusOf(disk);
			return [disk];
		}

		// The dynamic web entry, the kernel source or its bundled template was
		// unavailable. The backend can still build the disk from the spec, but
		// the SDK cannot prove its identity for a snapshot.
		this.persistenceStatus = {
			enabled: true,
			kind: "indexeddb",
			snapshot: false,
			notice: this.spec.kernelUrl
				? "the SDK could not open the data disk for this custom kernel; the backend builds it from a spec, so snapshots with it are not supported"
				: "the SDK could not open the bundled data disk; the backend builds it from a spec, so snapshots with it are not supported",
		};
		return [{ kind: "data", template: "bundled", ...this.dataDiskSize() } satisfies DiskSpec];
	}

	private dataDiskSize(): { size?: number } {
		const mib = this.spec.persistenceSizeMiB;
		if (mib === undefined) return {};
		if (!Number.isSafeInteger(mib) || mib < 64 || mib > 64 * 1024) {
			throw new RangeError("persistenceSizeMiB must be an integer between 64 and 65536");
		}
		return { size: mib * 1024 * 1024 };
	}

	/**
	 * Open the persistent data disk inline from the kernel's bundled template.
	 * Returns undefined when the web entry or bundled template is unavailable
	 * (the caller falls back to the spec path). A mismatched store is honest:
	 * a normal boot keeps running on Unkernel's in-memory fallback with the
	 * reason in `persistence.notice`; a restore rethrows it, because resuming
	 * the snapshot on another disk would corrupt it.
	 */
	private async openBundledDataDisk(options: BootOptions): Promise<CowDisk | undefined> {
		return this.openKernelDataDisk(undefined, options);
	}

	/**
	 * The same for a custom kernel: load its module (or the bundled one) once
	 * to read its unkernel.datadisk section, then hand the compiled module to
	 * createKernel so the kernel is not fetched or compiled twice.
	 */
	private async openKernelDataDisk(
		kernelUrl: string | undefined,
		options: BootOptions,
	): Promise<CowDisk | undefined> {
		let web: typeof import("unkernel/web");
		try {
			web = await import("unkernel/web");
		} catch {
			return undefined;
		}
		let module: WebAssembly.Module;
		try {
			module = await web.loadKernelModule(kernelUrl ?? web.bundledKernelUrl, {
				smp: (this.spec.cpus ?? 1) > 1,
			});
		} catch {
			return undefined;
		}
		// Hand the compiled module to createKernel even when no disk can be
		// opened (no datadisk section or a fallback below), so the kernel is
		// never fetched or compiled a second time.
		this.kernelModule = module;
		const template = web.bundledBoot(module).datadisk;
		if (!template) return undefined;
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("boot aborted");

		try {
			const disk = await web.openDataDisk({
				template,
				...this.dataDiskSize(),
				onError: (error) => {
					const message = error instanceof Error ? error.message : String(error);
					this.persistenceStatus = {
						...this.persistenceStatus,
						enabled: false,
						snapshot: false,
						notice: `the data disk could not be saved: ${message}`,
					};
				},
			});
			return disk;
		} catch (error) {
			const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			if (this.restoreSnapshot) throw new Error(`persistence: ${reason}`);
			// Match the spec path: boot a fresh in-memory disk and say why,
			// rather than failing the page or claiming persistence.
			const disk = await web.openDataDisk({ template, mode: "snapshot", snapshotLimit: 0 });
			disk.notice = `${reason}; this tab's /data is a fresh disk in memory (changes are not saved)`;
			return disk;
		}
	}

	/**
	 * Worker mode builds the data disk from a spec inside the worker, so the
	 * SDK never sees the CowDisk. Its DiskState says whether the disk really
	 * reached IndexedDB and whether a snapshot can seal it.
	 */
	private syncPersistenceFromKernel(handle: KernelHandle): void {
		if (!this.spec.persistence || !this.persistenceStatus.enabled) return;
		const disks = (handle as KernelHandle & { disks?: readonly DiskState[] }).disks;
		if (!disks) return;
		const data = disks.find((disk) => disk.kind === "data");
		if (!data) {
			this.persistenceStatus = {
				enabled: false,
				kind: "indexeddb",
				snapshot: false,
				notice: "the data disk was not attached",
			};
			return;
		}
		if (data.persistent) {
			this.persistenceStatus = {
				enabled: true,
				kind: "indexeddb",
				snapshot: true,
				...(data.notice ? { notice: data.notice } : {}),
			};
		} else {
			this.persistenceStatus = {
				enabled: false,
				kind: "indexeddb",
				snapshot: false,
				notice: data.notice ?? "the data disk is in memory only; changes are not saved",
			};
		}
	}

	/**
	 * The instance built the disk from a spec, so its CowDisk.notice is not
	 * exposed here. Check that the IndexedDB database actually appeared; if
	 * it did not, do not claim durable storage.
	 */
	private async verifyPersistence(): Promise<void> {
		const databases = indexedDB.databases?.bind(indexedDB);
		if (!databases) return;
		try {
			const list = await databases();
			const present = list.some((database) => database.name?.startsWith("kwdisk:"));
			if (!present) {
				this.persistenceStatus = {
					...this.persistenceStatus,
					enabled: false,
					kind: "indexeddb",
					snapshot: false,
					notice: "the IndexedDB store was not created; guest changes are in-memory",
				};
			}
		} catch {
			// Cannot verify; keep the optimistic status but do not fail boot.
		}
	}

	private releasePersistenceLock(): void {
		this.persistenceLock?.release();
		this.persistenceLock = undefined;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.shutdown().catch(() => undefined);
	}
}

/** Boot a WebMachine with the default backend. */
export function boot(spec: MachineSpec = {}, options: BootOptions = {}): Promise<WebMachine> {
	return WebMachine.boot(spec, options);
}

/** The backend ids this build can boot. */
export const backends: readonly BackendId[] = ["unkernel"];
