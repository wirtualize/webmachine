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
	/**
	 * Graphics devices this machine has. `framebuffer` is always present;
	 * `virgl` when `gl` is requested; `virtio-gpu` when `gpu` is requested.
	 */
	graphics: Array<"framebuffer" | "virgl" | "virtio-gpu">;
	network: Array<"wisp" | "direct">;
	audio: boolean;
	snapshots: boolean;
	/**
	 * `snapshotCompressedBytes()` works in this runtime: gzip through
	 * `CompressionStream`/`DecompressionStream`. Compression is CPU-bound and
	 * the whole raw snapshot is decompressed at once on restore; it does not
	 * change the snapshot format version or the kernel build a restore needs.
	 */
	snapshotCompression: boolean;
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
	/**
	 * An already-open distro disk (a BlockDevice), e.g. a layer read from a
	 * browser `.wmi` container. Takes precedence over `distroUrl`. Read-only
	 * in practice; the caller keeps ownership.
	 */
	distroDisk?: import("unkernel").DistroSource;
	/** Attach the persistent data disk (IndexedDB in browsers). */
	persistence?: boolean;
	/**
	 * Requested data-disk size in MiB. Existing disks only grow, never shrink.
	 * Default: the kernel template's size (4 GiB). Wine/Hangover needs 8 GiB.
	 */
	persistenceSizeMiB?: number;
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
	/**
	 * Guest OpenGL: the guest's Mesa renders through virglrenderer compiled to
	 * wasm on one WebGL2 context of this page (browser only; Node logs and
	 * ignores it). The renderer loads on the guest's first GL use, not at
	 * boot. The module still needs a distro with Mesa's `virpipe` driver
	 * (Debian: `mesa-utils libegl-mesa0 libgles2`). Presenting guest GL in the
	 * page canvas (`machine.gpu`) additionally needs `gpu: true` and a
	 * WebGL2-capable browser. Default false.
	 */
	gl?: boolean;
	/**
	 * A virtio-gpu device: the guest gets `/dev/dri/card0`/`renderD128`
	 * (driver `virtio_gpu`). With `gl` it has 3D on that renderer; without it,
	 * KMS with dumb buffers only. Presenting guest GL in the page canvas
	 * (`machine.gpu` and its `drawFrame()`) needs BOTH `gl: true` and
	 * `gpu: true` plus a WebGL2-capable browser: neither option alone
	 * presents a GL client. Implies a display when `display` is not given.
	 * Default false.
	 */
	gpu?: boolean;
}

/** Where the guest GL renderer is (`machine.gl`). */
export interface MachineGlStatus {
	/** `idle`: not loaded; `loading`; `ready`; `lost` (context dropped); `failed`. */
	state: "idle" | "loading" | "ready" | "lost" | "failed";
	/** WebGL2 contexts lost, and new renderers made after a loss. */
	losses: number;
	renewals: number;
	/** True when the renderer was loaded before boot (`gl.eager`). */
	eager: boolean;
	/** `performance.now()` when the load started, or null. */
	startedAt: number | null;
	/** Module fetch + compile + WebGL2 context + renderer start, in ms. */
	loadMs: number | null;
	/** Why it failed, or null. */
	error: string | null;
	/** Once ready: the renderer, e.g. `virglrenderer (wasm) on WebGL 2.0 ...`. */
	what: string | null;
	/** The page's WebGL2 implementation, once ready. */
	webgl: string | null;
}

/** A guest GL client's picture on the display, in renderer coordinates. */
export interface MachineScanout {
	/** Resource id of the buffer now shown; double buffering changes it per frame. */
	resource: number;
	x: number;
	y: number;
	width: number;
	height: number;
	/** Frames the guest has presented on this scanout. */
	seq: number;
}

export interface MachineGpuStats {
	/** Guest frames that reached the scanout. */
	presents: number;
	/** GPU readbacks the guest asked for (`glReadPixels` and the like). */
	reads: number;
	/** Commands the renderer refused, and WebGL errors guest commands raised. */
	errors: number;
	glErrors: number;
	lastError: string;
	contextLost: boolean;
	losses: number;
	renewals: number;
}

/**
 * The virtio-gpu 3D side (`machine.gpu`): defined only when BOTH `gl: true`
 * and `gpu: true` were requested and the browser has WebGL2.
 */
export interface MachineGpu {
	/** The GL client's scanout, or null while none has the display. */
	readonly scanout: MachineScanout | null;
	/**
	 * The display is still taken by a GL client whose WebGL2 context was lost.
	 * Its frames cannot come back: stop that program. The next guest GL program
	 * gets a new renderer.
	 */
	readonly scanoutLost: boolean;
	readonly stats: MachineGpuStats;
	/**
	 * Draw the latest frame at (0, 0) of a 2D context without a CPU readback.
	 * True when it drew a frame it had not drawn before, false when there is
	 * nothing new, null when no GL client has the display (use `frameView()` or
	 * `frame()`). `force` draws the latest frame again, e.g. after a resize
	 * cleared the canvas.
	 */
	drawFrame(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, force?: boolean): boolean | null;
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
	 * True when a snapshot can record the data disk's store identity and write
	 * generation and a restore can prove they still match. Inline machines hold
	 * the CowDisk in the SDK; worker/SMP machines let Unkernel build it in the
	 * worker and check the same state on restore; inline custom kernels load
	 * their module once to open the disk in the SDK. False when the SDK had to
	 * fall back to a spec-built disk it cannot verify.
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
