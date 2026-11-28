/**
 * Public WebMachine types.
 *
 * These describe the stable, backend-neutral surface of a machine. They are
 * deliberately small: they exist because the SDK needs them, not to predict
 * every future backend.
 */

export type BackendId = "unkernel";

export type MachineState =
	| "created"
	| "booting"
	| "running"
	| "stopping"
	| "stopped"
	| "failed";

/** Where the machine's code executes. */
export interface MachineCapabilities {
	backend: BackendId;
	/** Instruction set seen by guest user programs. */
	guestArch: "aarch64";
	/** How the kernel runs. */
	kernelExecution: "compiled-wasm";
	/** How user programs run. */
	userExecution: "emulated-jit";
	/** Symmetric multiprocessing. Currently false with the bundled kernel. */
	smp: boolean;
	/** Persistent storage mechanisms the runtime can provide. */
	persistence: Array<"data-disk">;
	graphics: Array<"framebuffer" | "virgl">;
	network: Array<"wisp" | "direct">;
	audio: boolean;
	snapshots: boolean;
	pty: boolean;
	exec: boolean;
}

export interface MachineSpec {
	/** Execution backend. Only `unkernel` is implemented today. */
	backend?: BackendId;
	/** Guest RAM in MiB. Defaults to the backend's device-aware choice. */
	memoryMiB?: number;
	/**
	 * Offer a framebuffer (`/dev/fb0`) and evdev input. `true` gives 640x480;
	 * a size picks it. Default true. `false` gives the guest no display.
	 */
	display?: boolean | { width: number; height: number };
	/** Enable the aarch64 -> wasm JIT for hot guest code. Default true. */
	jit?: boolean;
	/** Run the kernel off the page's main thread. */
	worker?: boolean;
	/** CPUs to boot. Values above 1 need an SMP kernel bundle and worker mode in browsers. */
	cpus?: number;
	/** Kernel wasm URL/bytes override (e.g. the SMP bundle). Default: bundled kernel. */
	kernelUrl?: string;
	/**
	 * URL of a distro image (erofs/ext4) served with HTTP Range support.
	 * Without one, the bundled base shell boots (busybox + kw tools).
	 */
	distroUrl?: string;
	/** Attach the persistent data disk (IndexedDB in browsers). */
	persistence?: boolean;
	/**
	 * An already-open data disk to use instead of building one from the
	 * kernel's bundled template (inline browsers only; `persistence` must not
	 * be false). The caller keeps ownership: the SDK never closes it. This is
	 * how an in-session resume reuses the exact CowDisk a snapshot sealed,
	 * rather than reopening the IndexedDB store and hoping the generation
	 * still matches.
	 */
	dataDisk?: import("unkernel").CowDisk;
	/** Offer an ALSA sound card; `true` discards PCM, or pass a sink. */
	sound?: boolean | import("unkernel").SoundSink;
	/** Guest memory sizes to try if `memoryMiB` cannot be allocated. */
	memoryFallbackMiB?: number[];
	/** Networking transport. `none` gives the guest no eth0. */
	network?: "none" | "wisp" | "direct";
	/** Wisp relay URL when `network` is `wisp`. */
	wispUrl?: string;
	/** Host file systems to mount in the guest, keyed by guest path. */
	mounts?: Record<string, unknown>;
	/** Extra kernel command-line arguments. */
	cmdline?: string;
}

export interface BootProgress {
	stage: string;
	loadedBytes?: number;
	totalBytes?: number;
}

export interface BootOptions {
	signal?: AbortSignal;
	onProgress?: (progress: BootProgress) => void;
}

export interface MachineExit {
	code: number;
	reason?: string;
	kind?: string;
}

export interface PersistenceStatus {
	enabled: boolean;
	kind?: "indexeddb" | "data-disk";
	/** Set when persistence was requested but could not be attached. */
	notice?: string;
	/**
	 * True when the SDK holds the data disk object, so a snapshot records the
	 * store's identity and write generation and a restore can prove they still
	 * match. False when Unkernel builds the disk from a spec (worker mode or a
	 * custom kernel): the SDK cannot inspect it, and snapshots with that disk
	 * stay unsupported.
	 */
	snapshot?: boolean;
}

export interface MachineDisplayMode {
	width: number;
	height: number;
	stride: number;
	/** Guest pixel format (XRGB8888 by default). */
	format: number;
}

export interface MachineFrame {
	width: number;
	height: number;
	/** RGBA, ready for ImageData / putImageData. */
	data: Uint8ClampedArray;
}

export interface MachineInputState {
	keyboard: boolean;
	mouse: boolean;
	tablet: boolean;
}

/**
 * Guest input devices. Key codes are Linux input codes (see
 * `domCodeToLinux()` from Unkernel); pointer coordinates are normalized.
 */
export interface MachineInput {
	readonly keyboardOpen: boolean;
	readonly mouseOpen: boolean;
	readonly tabletOpen: boolean;
	readonly state: MachineInputState;
	key(code: number, down: boolean): boolean;
	button(code: number, down: boolean): boolean;
	move(dx: number, dy: number): boolean;
	wheel(clicks: number): boolean;
	moveTo(x: number, y: number): boolean;
	tabletButton(code: number, down: boolean): boolean;
	tabletWheel(clicks: number): boolean;
	releaseAll(): void;
}
