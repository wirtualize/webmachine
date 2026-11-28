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
	CreateKernelOptions,
	DiskSpec,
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
} from "unkernel";
import { frameViewOf, type FrameView } from "./frame-view.js";
import type {
	BackendId,
	BootOptions,
	BootProgress,
	MachineCapabilities,
	MachineDisplayMode,
	MachineExit,
	MachineFrame,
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

export class WebMachine {
	static readonly version = VERSION;

	readonly spec: Required<Pick<MachineSpec, "backend" | "jit" | "worker" | "persistence" | "network" | "display">> &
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
	private persistenceLock: HeldLock | undefined;

	private constructor(spec: MachineSpec) {
		this.spec = {
			...spec,
			backend: "unkernel",
			jit: spec.jit ?? true,
			worker: spec.worker ?? false,
			persistence: spec.persistence ?? false,
			network: spec.network ?? "none",
			display: spec.display ?? true,
		};
		this.capabilities = {
			backend: "unkernel",
			guestArch: "aarch64",
			kernelExecution: "compiled-wasm",
			userExecution: "emulated-jit",
			smp: true,
			persistence: ["data-disk"],
			graphics: ["framebuffer", "virgl"],
			network: ["wisp", "direct"],
			audio: true,
			snapshots: true,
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
	 */
	async snapshotBytes(options?: SnapshotOptions): Promise<Uint8Array> {
		return encodeSnapshot(await this.snapshot(options));
	}

	/** Resume a snapshot encoded by `snapshotBytes()`. */
	static async restoreBytes(
		bytes: Uint8Array,
		spec: MachineSpec = {},
		options: BootOptions = {},
	): Promise<WebMachine> {
		return this.restore(decodeSnapshot(bytes), spec, options);
	}

	/**
	 * Resume a snapshot taken by `snapshot()` in this session. The same kernel
	 * build and device configuration are required; persistent disks cannot be
	 * restored through this API yet (their identity must match the snapshot).
	 */
	static async restore(
		snapshot: KernelSnapshot,
		spec: MachineSpec = {},
		options: BootOptions = {},
	): Promise<WebMachine> {
		if (spec.persistence) {
			throw new Error("restore with persistence is not supported yet; boot without it or reattach the same disk");
		}
		const machine = new WebMachine({ ...spec, persistence: false });
		machine.restoreSnapshot = snapshot;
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

	/** Settles when the guest stops, halts or fails. */
	get exited(): Promise<MachineExit> {
		return this.exitPromise;
	}

	/** The active framebuffer mode, or null while no program has it open. */
	get displayMode(): MachineDisplayMode | null {
		return this.displayModeValue ?? (this.handle?.display?.mode ? toDisplayMode(this.handle.display.mode) : null);
	}

	/** The latest RGBA frame, or null while nothing draws. */
	frame(out?: Uint8ClampedArray): MachineFrame | null {
		const frame = this.handle?.frame(out);
		return frame ? toFrame(frame) : null;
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
		const frame = await this.handle?.readFrame(out);
		return frame ? toFrame(frame) : null;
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

	get support(): SupportReport | undefined {
		return this.bootSupport;
	}

	/** True when the page has COOP/COEP (SharedArrayBuffer and worker SMP). */
	static crossOriginIsolated(): boolean {
		return typeof globalThis.crossOriginIsolated === "boolean" && globalThis.crossOriginIsolated;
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
		this.setState("booting");
		this.startedAt = performance.now();
		try {
			const support = await checkSupport();
			this.bootSupport = support;
			if (!support.ok) {
				throw new Error(`WebMachine backend unsupported: ${support.problems.join("; ")}`);
			}

			const disks = await this.createPersistenceDisks(options);
			const kernelOptions = this.buildKernelOptions(disks, options);

			if (options.signal?.aborted) throw options.signal.reason ?? new Error("boot aborted");
			const handle = await createKernel(kernelOptions as CreateKernelOptions);
			this.handle = handle;
			this.inputHandle = handle.evdev ? makeInput(handle.evdev) : undefined;
			if (handle.display?.mode) {
				this.displayModeValue = toDisplayMode(handle.display.mode);
				this.displaySeqValue++;
			}
			if (this.persistenceStatus.enabled) await this.verifyPersistence();
			// `output` replays everything since boot (last 1 MiB) and then goes
			// live, so attaching after createKernel resolves loses nothing.
			this.outputReader = handle.output.getReader();
			void this.pumpOutput(this.outputReader);

			void handle.exited.then((exit) => {
				this.exitResult = toExit(exit);
				this.handle = undefined;
				this.releasePersistenceLock();
				this.inputHandle = undefined;
				this.outputReader = undefined;
				this.displayModeValue = null;
				this.displaySeqValue++;
				this.inputStateValue = { keyboard: false, mouse: false, tablet: false };
				for (const listener of this.listeners.display) listener(null);
				this.setState("stopped");
				this.resolveExit(this.exitResult);
				for (const listener of this.exitListeners) listener(this.exitResult);
			});

			this.setState("running");
		} catch (error) {
			this.handle = undefined;
			this.releasePersistenceLock();
			this.setState("failed");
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
		this.exitResult = toExit(exit);
		this.releasePersistenceLock();
		this.setState("stopped");
		this.resolveExit(this.exitResult);
		return this.exitResult;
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
	): Partial<CreateKernelOptions> & { worker?: boolean } {
		const cpus = this.spec.cpus ?? 1;
		if (!Number.isInteger(cpus) || cpus < 1 || cpus > 16) {
			throw new RangeError(`cpus must be an integer between 1 and 16, got ${this.spec.cpus}`);
		}
		if (cpus > 1 && isBrowser() && !this.spec.worker) {
			throw new Error("cpus > 1 requires worker: true (the browser page thread cannot block on another CPU)");
		}
		const kernel: Partial<CreateKernelOptions> & { worker?: boolean; cpus?: number } = {
			jit: this.spec.jit,
			worker: this.spec.worker,
			...(cpus > 1 ? { cpus } : {}),
			...(this.spec.kernelUrl ? { kernel: this.spec.kernelUrl } : {}),
			memoryMiB: clampMemory(this.spec.memoryMiB),
			memoryFallbackMiB: this.spec.memoryFallbackMiB,
			display: this.spec.display,
			...(this.spec.sound !== undefined ? { sound: this.spec.sound } : {}),
			...(this.restoreSnapshot ? { restore: this.restoreSnapshot } : {}),
			onDisplay: (mode) => {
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
		};
		if (this.spec.distroUrl) kernel.distro = this.spec.distroUrl;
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

	private async createPersistenceDisks(options: BootOptions): Promise<Array<DiskSpec | unknown>> {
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
		// The instance builds the IndexedDB-backed CowDisk from this spec,
		// seeding it from the kernel's bundled template. Works in worker mode
		// too, where an inline disk object cannot cross the thread boundary.
		this.persistenceStatus = { enabled: true, kind: "indexeddb" };
		return [{ kind: "data", template: "bundled" } satisfies DiskSpec];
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
					enabled: false,
					kind: "indexeddb",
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
