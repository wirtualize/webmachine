import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
	VERSION,
	WebMachine,
	boot as bootMachine,
	validScanoutSize,
	SNAPSHOT_CHUNK_BYTES as DEFAULT_SNAPSHOT_CHUNK_BYTES,
	SNAPSHOT_CHUNK_MAX_BYTES,
	SNAPSHOT_CHUNK_MIN_BYTES,
	type BootProgress,
	type MachineDisplayMode,
	type MachineState,
	type SnapshotChunkManifest,
	type SnapshotStreamProgress,
} from "@wirtualize/webmachine";
import { BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, MemoryFs, createAudioOut, domCodeToLinux, type CowDisk } from "unkernel";
import { WebGpuPresenter, type WebGpuPresenterStats } from "./present-webgpu";
import { Canvas2dPresenter } from "./present-2d";
import { ScanoutPresenter } from "./present-scanout";
import { SnapshotStore, storedBytes, storedManifest } from "./snapshot-store";
import {
	buildDiagnostics,
	classifyError,
	type DiagnosticFailure,
	type DiagnosticsInput,
	type WebMachineDiagnostics,
} from "./diagnostics";
import { openWmiContainer, type WmiSignerInfo } from "./wmi-container";
import { requestPersistentStorage, type PersistentStorageState } from "./storage";
import {
	TRUST_NAME_RULE,
	evaluateTrustedKey,
	isTrustName,
	openTrustStore,
	type TrustedKey,
	type TrustStore,
} from "./trust-store";
import { initTrustPanel } from "./trust-panel";
import { missingImage, recordedOrigin, resumeRefusal, type MachineOrigin } from "./snapshot-origin";
import {
	MemoryBackend,
	SharedFolder,
	joinSharedPath,
	openSharedFolder,
	type SharedFolderPreference,
	type SharedFolderStatus,
} from "./shared-folder";
import type { DistroSource } from "unkernel";
import "./style.css";

const params = new URLSearchParams(location.search);

const $ = <T extends HTMLElement>(selector: string): T => {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
};

function parseDisplay(value: string | null): false | { width: number; height: number } {
	if (value === "0") return false;
	const size = /^(\d{2,4})x(\d{2,4})$/.exec(value ?? "");
	const [width, height] = size ? [Number(size[1]), Number(size[2])] : [640, 480];
	return width >= 64 && height >= 64 ? { width, height } : { width: 640, height: 480 };
}

const terminalEl = $<HTMLDivElement>("#terminal");
const stateEl = $<HTMLDivElement>('[data-testid="machine-state"]');
const stateLabel = stateEl.querySelector<HTMLSpanElement>(".state-label");
const sourceEl = $<HTMLSpanElement>("#machine-source");
const signerBadge = $<HTMLButtonElement>("#signer-badge");
const requireTrustedInput = $<HTMLInputElement>("#require-trusted");
const trustPanel = $<HTMLDialogElement>("#trust-panel");
const trustClose = $<HTMLButtonElement>("#trust-close");
const trustForm = $<HTMLFormElement>("#trust-form");
const trustName = $<HTMLInputElement>("#trust-name");
const trustExpires = $<HTMLInputElement>("#trust-expires");
const trustStatus = $<HTMLParagraphElement>("#trust-status");
const trustList = $<HTMLUListElement>("#trust-list");
const trustEmpty = $<HTMLParagraphElement>("#trust-empty");
const signerSummary = $<HTMLParagraphElement>("#signer-summary");
const signerFingerprint = $<HTMLElement>("#signer-fingerprint");
const bootStrip = $<HTMLDivElement>("#boot-strip");
const bootStage = $<HTMLSpanElement>("#boot-stage");
const bootBar = $<HTMLElement>("#boot-bar");
const bootPct = $<HTMLSpanElement>("#boot-pct");
const errorEl = $<HTMLDivElement>("#boot-error");
const errorMessage = $<HTMLPreElement>("#boot-error-message");
const diagnosticsOpen = $<HTMLButtonElement>("#btn-diagnostics");
const diagnosticsPanel = $<HTMLDialogElement>("#diagnostics-panel");
const diagnosticsBody = $<HTMLDivElement>("#diagnostics-body");
const diagnosticsClose = $<HTMLButtonElement>("#diagnostics-close");
const diagnosticsRefresh = $<HTMLButtonElement>("#diagnostics-refresh");
const diagnosticsCopy = $<HTMLButtonElement>("#diagnostics-copy");
const diagnosticsDownload = $<HTMLButtonElement>("#diagnostics-download");
const diagnosticsStatus = $<HTMLSpanElement>("#diagnostics-status");
const diagnosticsCopyFallback = $<HTMLDivElement>("#diagnostics-copy-fallback");
const diagnosticsCopyText = $<HTMLTextAreaElement>("#diagnostics-copy-text");
const toastEl = $<HTMLDivElement>("#toast");
const restartBtn = $<HTMLButtonElement>("#btn-restart");
const resetBtn = $<HTMLButtonElement>("#btn-reset");
const retryBtn = $<HTMLButtonElement>("#btn-retry");
const demoBtn = $<HTMLButtonElement>("#btn-demo");
const suspendBtn = $<HTMLButtonElement>("#btn-suspend");
const resumeSavedBtn = $<HTMLButtonElement>("#btn-resume-saved");
const webgpuBtn = $<HTMLButtonElement>("#btn-webgpu");
const filesBtn = $<HTMLButtonElement>("#btn-files");
const imageBtn = $<HTMLButtonElement>("#btn-image");
const imageInput = $<HTMLInputElement>("#image-input");
const filesPanel = $<HTMLElement>("#files-panel");
const filesList = $<HTMLUListElement>("#files-list");
const filesEmpty = $<HTMLDivElement>("#files-empty");
const filesCrumbs = $<HTMLElement>("#files-crumbs");
const filesBackend = $<HTMLSpanElement>("#files-backend");
const filesCoordination = $<HTMLParagraphElement>("#files-coordination");
const filesStatus = $<HTMLSpanElement>("#files-status");
const filesUpload = $<HTMLButtonElement>("#files-upload");
const filesUploadFolder = $<HTMLButtonElement>("#files-upload-folder");
const filesMkdir = $<HTMLFormElement>("#files-mkdir");
const filesMkdirName = $<HTMLInputElement>("#files-mkdir-name");
const filesClose = $<HTMLButtonElement>("#files-close");
const fileInput = $<HTMLInputElement>("#file-input");
const folderInput = $<HTMLInputElement>("#folder-input");
const ttyTab = $<HTMLButtonElement>("#tab-tty");
const displayTab = $<HTMLButtonElement>("#tab-display");
const displayModeEl = $<HTMLSpanElement>("#display-mode");
const ttyView = $<HTMLDivElement>("#view-tty");
const displayView = $<HTMLDivElement>("#view-display");
const canvas = $<HTMLCanvasElement>("#display-canvas");
const webgpuCanvas = $<HTMLCanvasElement>("#display-canvas-webgpu");
const scanoutNotice = $<HTMLDivElement>("#display-notice");
const fpsEl = $<HTMLSpanElement>("#display-fps");
const canvasContext = canvas.getContext("2d", { alpha: false });
let webgpuRequested = params.get("webgpu") === "1" || params.get("webgpu") === "auto";
/** Guest OpenGL via virglrenderer on this page's WebGL2. Off unless asked. */
const glRequested = params.get("gl") === "1";
/** A virtio-gpu device (3D only together with `gl`). Off unless asked. */
const gpuRequested = params.get("gpu") === "1";
/** `?display=0` for none, `?display=1280x720` for the size the guest is offered. */
const displayRequested = parseDisplay(params.get("display"));
const audio = createAudioOut({ holdSeconds: 10 });
/** Host-side folder mounted at /mnt/work in the guest over 9p. */
const workFs = new MemoryFs();
/** Storage behind the shared folder; created before the first boot. */
let sharedFolder: SharedFolder | undefined;
let sharedFolderStatus: SharedFolderStatus | undefined;
/** Resolves once `initSharedFolder()` finished (uploads wait for it). */
let sharedFolderReady: Promise<void> | undefined;
/** The directory shown in the shared-files panel (canonical `/a/b`). */
let currentDir = "/";
let filesToken = 0;
let filesDropActive = false;

/**
 * Durable snapshots are stored in 4 MiB pieces by default (snapshot-store.ts).
 * `?chunkKiB=` lowers it for tests and small stores; the SDK enforces the bounds.
 */
const snapshotChunkKiB = Number(params.get("chunkKiB"));
const SNAPSHOT_CHUNK_SIZE =
	Number.isSafeInteger(snapshotChunkKiB) && snapshotChunkKiB > 0
		? Math.min(Math.max(snapshotChunkKiB * 1024, SNAPSHOT_CHUNK_MIN_BYTES), SNAPSHOT_CHUNK_MAX_BYTES)
		: DEFAULT_SNAPSHOT_CHUNK_BYTES;

interface MachineRuntime {
	worker?: boolean;
	cpus?: number;
	kernelUrl?: string;
}

interface SavedSnapshotMeta {
	createdAt: string;
	memoryMiB: number;
	distroUrl?: string;
	persistence: boolean;
	/** How the guest ran, so a worker/SMP/custom-kernel snapshot resumes the same way. */
	worker?: boolean;
	cpus?: number;
	kernelUrl?: string;
	/** The data disk's write generation at the snapshot, when it had one. */
	diskGen?: number;
	diskIdentity?: string;
	/** What the machine was booted from; absent when that cannot be told. */
	origin?: MachineOrigin;
}

/** The previous single-record format, still read after a reload. */
interface LegacySavedSnapshot extends SavedSnapshotMeta {
	bytes: Uint8Array;
}

/** A manifest under `latest` plus one record per chunk (see snapshot-store.ts). */
interface ChunkedSavedSnapshot extends SavedSnapshotMeta {
	manifest: SnapshotChunkManifest;
	/** The stored record itself: it also says where its chunks are. */
	record: unknown;
}

type SavedSnapshot = LegacySavedSnapshot | ChunkedSavedSnapshot;

let snapshotStoreRequest: Promise<SnapshotStore | undefined> | undefined;

/** The page's one connection to the snapshot store, opened on first use. */
function snapshotStore(): Promise<SnapshotStore | undefined> {
	snapshotStoreRequest ??= SnapshotStore.open();
	return snapshotStoreRequest;
}

function savedSnapshotMeta(value: unknown): SavedSnapshotMeta {
	const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
	const manifest = storedManifest(value);
	const origin = recordedOrigin(value);
	const createdAt =
		typeof record.createdAt === "string"
			? record.createdAt
			: typeof manifest?.createdAt === "string"
				? manifest.createdAt
				: new Date().toISOString();
	return {
		createdAt,
		memoryMiB:
			typeof record.memoryMiB === "number" ? record.memoryMiB : (machine?.memoryMiB ?? Number(params.get("mem") ?? 256)),
		persistence: typeof record.persistence === "boolean" ? record.persistence : params.get("persist") !== "0",
		...(typeof record.distroUrl === "string"
			? { distroUrl: record.distroUrl }
			: currentDistroUrl
				? { distroUrl: currentDistroUrl }
				: {}),
		...(record.worker === true ? { worker: true } : {}),
		...(typeof record.cpus === "number" && Number.isInteger(record.cpus) && record.cpus > 1
			? { cpus: record.cpus }
			: {}),
		...(typeof record.kernelUrl === "string" && record.kernelUrl ? { kernelUrl: record.kernelUrl } : {}),
		...(typeof record.diskGen === "number" ? { diskGen: record.diskGen } : {}),
		...(typeof record.diskIdentity === "string" ? { diskIdentity: record.diskIdentity } : {}),
		...(origin ? { origin } : {}),
	};
}

function runtimeOf(machine: WebMachine): MachineRuntime {
	return {
		...(machine.spec.worker ? { worker: true } : {}),
		...((machine.spec.cpus ?? 1) > 1 ? { cpus: machine.spec.cpus } : {}),
		...(machine.spec.kernelUrl ? { kernelUrl: machine.spec.kernelUrl } : {}),
	};
}

function savedSnapshotOf(value: unknown): SavedSnapshot | undefined {
	if (value === undefined || value === null) return undefined;
	const meta = savedSnapshotMeta(value);
	const manifest = storedManifest(value);
	if (manifest) return { ...meta, manifest, record: value };
	const bytes = storedBytes((value as Record<string, unknown>).bytes) ?? storedBytes(value);
	return bytes?.byteLength ? { ...meta, bytes } : undefined;
}

async function loadSavedSnapshot(): Promise<void> {
	const store = await snapshotStore();
	if (!store) return;
	try {
		// A tab closed in the middle of a suspend leaves chunks nothing points to.
		await store.sweep();
		savedSnapshot = savedSnapshotOf(await store.latest());
	} catch (error) {
		console.error("[webmachine] saved snapshot", error);
	}
}

function savedSnapshotAvailable(saved: SavedSnapshot): boolean {
	// A snapshot of the persistent disk needs that disk; an in-memory snapshot
	// must not silently acquire one on resume.
	if (saved.persistence ? params.get("persist") === "0" : params.get("persist") !== "0") return false;
	return saved.distroUrl === currentDistroUrl;
}

/** Resume the stored snapshot, one verified chunk at a time. */
async function restoreSaved(saved: SavedSnapshot, disk?: CowDisk): Promise<WebMachine> {
	const spec = restoreSpec(saved.persistence, disk, saved.origin, {
		...(saved.worker ? { worker: true } : {}),
		...(saved.cpus ? { cpus: saved.cpus } : {}),
		...(saved.kernelUrl ? { kernelUrl: saved.kernelUrl } : {}),
	});
	if ("bytes" in saved) return WebMachine.restoreBytes(saved.bytes, spec);
	const store = await snapshotStore();
	if (!store) throw new Error("snapshot: IndexedDB is unavailable, so the saved chunks cannot be read");
	const { manifest } = saved;
	return store.load(saved.record, (read, stats) => {
		const started = performance.now();
		return WebMachine.restoreFromChunks(manifest, read, spec, {
			onSnapshotProgress: (progress) => {
				showSnapshotProgress(progress);
				if (progress.rawBytes < progress.totalRawBytes) return;
				const totalMs = performance.now() - started;
				window.__wmSnapshotLoad = {
					chunks: progress.chunks,
					containerBytes: progress.containerBytes,
					readMs: stats.readMs,
					joinMs: totalMs - stats.readMs,
					totalMs,
					transactions: stats.transactions,
				};
			},
		});
	});
}

/** Stream `current` into the store and stop it; the previous snapshot stays until the new one is complete. */
async function suspendToStore(current: WebMachine): Promise<{
	info: NonNullable<Window["__wmSuspend"]>;
	saved: SavedSnapshot;
	release: () => void;
}> {
	const store = await snapshotStore();
	if (!store) throw new Error("IndexedDB is unavailable");
	const persistence = current.persistence.enabled;
	const disk = current.dataDisk;
	const origin = machineOrigins.get(current);
	const createdAt = new Date().toISOString();
	const started = performance.now();
	const fields = (): SavedSnapshotMeta => ({
		createdAt,
		memoryMiB: current.memoryMiB,
		persistence,
		...runtimeOf(current),
		...(currentDistroUrl ? { distroUrl: currentDistroUrl } : {}),
		...(disk ? { diskGen: disk.gen, ...(disk.identity ? { diskIdentity: disk.identity } : {}) } : {}),
		...(origin ? { origin } : {}),
	});
	const { record, manifest, stats, release } = await store.save(
		() => ({ ...fields() }),
		(sink) =>
			current.snapshotToChunks(sink, {
				stop: true,
				chunkBytes: SNAPSHOT_CHUNK_SIZE,
				createdAt,
				onProgress: showSnapshotProgress,
			}),
	);
	const ms = performance.now() - started;
	const saved: SavedSnapshot = { ...savedSnapshotMeta(record), manifest, record };
	const info = {
		bytes: manifest.containerBytes,
		rawBytes: manifest.rawBytes ?? 0,
		compressed: true,
		ms,
		persistence,
		chunked: true,
		chunks: manifest.chunks,
		chunkBytes: manifest.chunkBytes,
		sha256: manifest.sha256,
		writeMs: stats.writeMs,
		transactions: stats.transactions,
		...(disk ? { diskGen: disk.gen, diskIdentity: disk.identity } : {}),
	};
	return { info, saved, release };
}

/**
 * Without a usable store the machine can still be suspended for this session.
 * The chunks are kept in memory: compressed, but not bounded.
 */
async function suspendToMemory(current: WebMachine): Promise<{
	info: NonNullable<Window["__wmSuspend"]>;
	restore: SuspendedMachine["restore"];
}> {
	const disk = current.dataDisk;
	const persistence = current.persistence.enabled;
	const started = performance.now();
	const finish = (bytes: number, rawBytes: number, compressed: boolean): NonNullable<Window["__wmSuspend"]> => ({
		bytes,
		rawBytes,
		compressed,
		ms: performance.now() - started,
		persistence,
		chunked: false,
		...(disk ? { diskGen: disk.gen, diskIdentity: disk.identity } : {}),
	});
	if (!current.capabilities.snapshotCompression) {
		const bytes = await current.snapshotBytes({ stop: true });
		return {
			info: finish(bytes.byteLength, bytes.byteLength, false),
			restore: (spec) => WebMachine.restoreBytes(bytes, spec),
		};
	}
	const chunks: Uint8Array[] = [];
	const manifest = await current.snapshotToChunks(
		{ write: (_, bytes) => void chunks.push(bytes.slice()), commit: () => undefined },
		{ stop: true, chunkBytes: SNAPSHOT_CHUNK_SIZE, onProgress: showSnapshotProgress },
	);
	return {
		info: finish(manifest.containerBytes, manifest.rawBytes ?? 0, true),
		restore: (spec) =>
			WebMachine.restoreFromChunks(manifest, (index) => chunks[index], spec, {
				onSnapshotProgress: showSnapshotProgress,
			}),
	};
}

function showSnapshotProgress(progress: SnapshotStreamProgress): void {
	showBootProgress({
		stage: progress.phase === "save" ? "suspend" : "resume",
		loadedBytes: progress.rawBytes,
		totalBytes: progress.totalRawBytes,
	});
}

async function deleteSavedSnapshot(): Promise<void> {
	savedSnapshot = undefined;
	try {
		await (await snapshotStore())?.clear();
	} catch (error) {
		console.error("[webmachine] delete saved snapshot", error);
	}
}

async function initSharedFolder(): Promise<void> {
	const requested = params.get("shared");
	const preference: SharedFolderPreference =
		requested === "opfs" || requested === "indexeddb" || requested === "memory" ? requested : "auto";
	const coordination = params.get("shared-sync") === "none" ? "none" : "auto";
	try {
		sharedFolder = await openSharedFolder({
			fs: workFs,
			preference,
			coordination,
			notify: (message) => toast(message),
			onStatusChange: () => updateFolderBackend(),
			onRemoteChange: () => {
				if (filesPanel.hidden) return;
				// Wait for the queued reload/guest mirrors, then re-render.
				void (async () => {
					await sharedFolder?.flush();
					if (!filesPanel.hidden) await refreshFiles();
				})();
			},
		});
		sharedFolderStatus = sharedFolder.status;
	} catch (error) {
		// openSharedFolder is written not to reject; this is the last resort so
		// the page still boots with a working (non-durable) folder.
		const message = error instanceof Error ? error.message : String(error);
		console.error("[webmachine] shared folder", error);
		sharedFolder = new SharedFolder({ fs: workFs, backend: new MemoryBackend() });
		await sharedFolder.init();
		sharedFolder.status.notice = `shared folder unavailable: ${message}`;
		sharedFolderStatus = sharedFolder.status;
	}
	updateFolderBackend();
	if (sharedFolderStatus?.notice) toast(`shared folder: ${sharedFolderStatus.notice}`);
	await refreshFiles();
}

const terminal = new Terminal({
	cursorBlink: true,
	cursorStyle: "bar",
	fontFamily: '"SFMono-Regular", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace',
	fontSize: 13,
	lineHeight: 1.25,
	letterSpacing: 0.2,
	scrollback: 10_000,
	theme: {
		background: "#050706",
		foreground: "#d8e2d9",
		cursor: "#b8f36a",
		cursorAccent: "#050706",
		selectionBackground: "rgba(184, 243, 106, 0.22)",
		black: "#0b0f0d",
		red: "#f36a6a",
		green: "#b8f36a",
		yellow: "#f3c46a",
		blue: "#6be7f3",
		magenta: "#d68cf3",
		cyan: "#6be7f3",
		white: "#d8e2d9",
		brightBlack: "#4b5850",
		brightRed: "#ff8a8a",
		brightGreen: "#d0ff96",
		brightYellow: "#ffd98a",
		brightBlue: "#9cf0f8",
		brightMagenta: "#e6b0ff",
		brightCyan: "#9cf0f8",
		brightWhite: "#f2f7f2",
	},
});

const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open(terminalEl);
fit.fit();

let machine: WebMachine | undefined;
let generation = 0;
let booting = false;
let activeTab: "tty" | "display" = "tty";
/**
 * What each machine was booted from, captured when it was created. The loaded
 * image can change afterwards, so the globals do not describe a running guest.
 */
const machineOrigins = new WeakMap<WebMachine, MachineOrigin>();

interface SuspendedMachine {
	origin?: MachineOrigin;
	/** How the guest ran, so a worker/SMP/custom-kernel snapshot resumes the same way. */
	runtime?: MachineRuntime;
	/** The exact CowDisk the snapshot sealed, kept for an in-session resume. */
	disk?: CowDisk;
	persistent: boolean;
	/** Set when the snapshot exists only in this tab's memory. */
	inMemory?: { bytes: number; compressed: boolean };
	/** Otherwise: stop keeping other tabs from replacing the stored snapshot. */
	release?: () => void;
	restore: (spec: ReturnType<typeof restoreSpec>) => Promise<WebMachine>;
}
let suspended: SuspendedMachine | undefined;
let savedSnapshot: SavedSnapshot | undefined;
let currentDistroUrl: string | undefined;
let imageDisk: DistroSource | undefined;
let imageName: string | undefined;
let imageMemoryMiB: number | undefined;
/** Signature facts for the currently loaded image, if any. */
let imageSigner: WmiSignerInfo | undefined;
/** Verified integrity summary of the loaded `.wmi` manifest. */
interface ImageIntegritySummary {
	layers: number;
	bytes: number;
	verified: boolean;
	roles: string[];
}
let imageIntegrity: ImageIntegritySummary | undefined;
/** The most recent boot/upload/resume failure, classified for the drawer. */
let lastFailure: DiagnosticFailure | undefined;
/** `?requireTrusted=1` or the image-UI checkbox: refuse unsigned/untrusted uploads. */
let requireTrusted = params.get("requireTrusted") === "1";
let trustStore: TrustStore | undefined;
let trustStoreRequest: Promise<TrustStore | undefined> | undefined;
let trustRefresh = 0;
let currentWisp = false;
let suspendRequested = false;
let displayRaf: number | undefined;
let displayFrames = 0;
let fpsWindowStart = 0;

/** Counters the page can observe itself; nothing here is inferred. */
const pageCounters = { consoleBytes: 0, consoleChunks: 0, execCalls: 0 };
const utf8Encoder = new TextEncoder();
/** Boot progress stages for the current/last boot, bounded by the assembler. */
let bootTrace: Array<{ stage: string; atMs: number; loadedBytes?: number; totalBytes?: number }> = [];
let bootStartedAt = 0;
let bootRunningAt: number | undefined;

/** What fills the visible canvas: `scanout` is a guest GL client's frames through virtio-gpu. */
type DisplayBackend = "2d" | "webgpu" | "scanout";
type PresenterState = "off" | "starting" | "ready" | "active" | "failed";
let presenter: WebGpuPresenter | undefined;
let canvas2dPresenter: Canvas2dPresenter | undefined;
let scanoutPresenter: ScanoutPresenter | undefined;
let presenterState: PresenterState = webgpuRequested ? "starting" : "off";
let presenterReason: string | undefined = webgpuRequested ? "not started" : "disabled (?webgpu=0)";
let presenterGenerating = false;
let displayBackend: DisplayBackend = "2d";
let lastPresentError: string | undefined;
let frameBuffer: Uint8ClampedArray | undefined;
let lastFrameBytes: Uint8Array | Uint8ClampedArray | undefined;
let frameViewMisses = 0;
let webgpuVisible = false;

function show2dCanvas(): void {
	if (!webgpuVisible) return;
	webgpuVisible = false;
	webgpuCanvas.hidden = true;
	canvas.hidden = false;
}

function showWebGpuCanvas(): void {
	if (webgpuVisible) return;
	webgpuVisible = true;
	canvas.hidden = true;
	webgpuCanvas.hidden = false;
	webgpuCanvas.focus();
}

function activeCanvas(): HTMLCanvasElement {
	return webgpuVisible ? webgpuCanvas : canvas;
}

function fallBackTo2d(reason: string): void {
	lastPresentError = reason;
	presenterReason = reason;
	presenterState = "failed";
	if (displayBackend === "webgpu") displayBackend = "2d";
	const old = presenter;
	presenter = undefined;
	try {
		old?.destroy();
	} catch {
		// The device may already be gone.
	}
	show2dCanvas();
	// Draw one 2D frame before hiding the WebGPU canvas so the switch never
	// leaves a blank surface.
	const current = machine;
	if (current && displayBackend === "2d") drawFrame2d(current, performance.now());
	console.warn(`[webmachine] WebGPU display unavailable: ${reason}; using 2D canvas`);
}

async function startPresenter(): Promise<void> {
	if (!webgpuRequested || presenter || presenterGenerating) return;
	const current = machine;
	if (!current || current.state !== "running") return;
	if (current.spec.worker) {
		fallBackTo2d("worker mode has no in-thread framebuffer view");
		return;
	}
	if (!navigator.gpu) {
		fallBackTo2d("navigator.gpu is unavailable");
		return;
	}
	presenterGenerating = true;
	presenterState = "starting";
	const startedGeneration = generation;
	let created: WebGpuPresenter | null = null;
	try {
		created = await WebGpuPresenter.create(webgpuCanvas, {
			onLost: (reason) => {
				if (presenter) fallBackTo2d(`WebGPU device lost: ${reason}`);
			},
		});
	} catch (error) {
		fallBackTo2d(`WebGPU presenter failed: ${error instanceof Error ? error.message : String(error)}`);
		return;
	} finally {
		presenterGenerating = false;
	}
	if (startedGeneration !== generation) {
		created?.destroy();
		return;
	}
	if (!created) {
		fallBackTo2d("no WebGPU adapter or device");
		return;
	}
	if ((presenterState as PresenterState) === "failed") {
		created.destroy();
		return;
	}
	presenter = created;
	presenterState = "ready";
	presenterReason = "awaiting first frame";
}

/**
 * Draw one 2D frame. `damage` uses `Canvas2dPresenter` over the borrowed
 * `FrameView`: the damage scan + rectangle swizzle + `putImageData(x, y)` cost
 * proportionally to the pixels that changed, and an unchanged frame does no
 * conversion or canvas write at all. Without `damage` (or without a view, as
 * in worker mode) it keeps the original `machine.frame()` + whole-canvas
 * `putImageData` path, which is the benchmark's full-frame baseline.
 */
function drawFrame2d(current: WebMachine, now: number, reuse = true, damage = false): boolean {
	if (!canvasContext) return false;
	if (damage) {
		const view = current.frameView();
		if (view) {
			if (!canvas2dPresenter) canvas2dPresenter = new Canvas2dPresenter(canvas, canvasContext);
			try {
				canvas2dPresenter.present(view);
				lastFrameBytes = view.data;
				displayFrames++;
				return true;
			} catch {
				// Fall through to the copying path; the canvas still shows the
				// previous frame, and the next one redraws it.
			}
		}
	}
	// Reuse the RGBA buffer and only wrap it in an ImageData descriptor each
	// frame; this is the measured 2D fallback, unchanged in output.
	const frame = current.frame(reuse ? frameBuffer : undefined);
	if (!frame || !validScanoutSize(frame.width, frame.height)) return false;
	if (reuse) frameBuffer = frame.data;
	lastFrameBytes = frame.data;
	if (canvas.width !== frame.width || canvas.height !== frame.height) {
		canvas.width = frame.width;
		canvas.height = frame.height;
	}
	try {
		canvasContext.putImageData(
			new ImageData(frame.data as Uint8ClampedArray<ArrayBuffer>, frame.width, frame.height),
			0,
			0,
		);
	} catch {
		// A frame torn down mid-copy is not fatal; the next one arrives.
	}
	displayFrames++;
	return true;
}

/**
 * Present a guest GL client's scanout, if one has the display. False hands the
 * frame to the framebuffer paths; without `gpu` they are the only ones.
 */
function presentScanout(current: WebMachine): boolean {
	const gpu = current.gpu;
	if (!gpu || !canvasContext) return false;
	const lost = gpu.scanoutLost;
	if (scanoutNotice.hidden === lost) scanoutNotice.hidden = !lost;
	// The client cannot draw again. Leave its last frame under the notice.
	if (lost) return true;
	scanoutPresenter ??= new ScanoutPresenter(canvas, canvasContext);
	const drawn = scanoutPresenter.present(gpu);
	if (drawn === undefined) {
		if (displayBackend === "scanout") endScanout();
		return false;
	}
	if (drawn) displayFrames++;
	if (displayBackend !== "scanout") {
		displayBackend = "scanout";
		show2dCanvas();
	}
	return true;
}

/** Give the canvas back to the framebuffer presenters. */
function endScanout(): void {
	scanoutPresenter?.end();
	scanoutNotice.hidden = true;
	// The canvas holds the scanout's last frame, not the guest framebuffer.
	canvas2dPresenter?.reset();
	displayBackend = presenter && presenterState === "active" ? "webgpu" : "2d";
	if (displayBackend === "webgpu") showWebGpuCanvas();
}

/** Measure one frame of the active presentation path; used by the benchmark. */
function presentOneFrame(current: WebMachine): boolean {
	if (presentScanout(current)) return true;
	if (presenter) {
		const view = current.frameView();
		// A 3D scanout has no pixels in memory, also while its renderer loads.
		if (!view && current.gpu) return false;
		if (!view) {
			frameViewMisses++;
			// A view can disappear when a scanout takes over or the guest
			// closes fb0. A transient miss keeps the last presented frame; a
			// persistent one must not hide a working 2D path.
			if (frameViewMisses > 120) fallBackTo2d("machine.frameView() is no longer available");
			return false;
		}
		frameViewMisses = 0;
		try {
			presenter.present(view);
			if (presenterState !== "active") {
				presenterState = "active";
				presenterReason = undefined;
				displayBackend = "webgpu";
				showWebGpuCanvas();
			}
			displayFrames++;
			return true;
		} catch (error) {
			fallBackTo2d(`present failed: ${error instanceof Error ? error.message : String(error)}`);
			return drawFrame2d(current, performance.now(), true, true);
		}
	}
	return drawFrame2d(current, performance.now(), true, true);
}

interface DisplayVerification {
	ok: boolean;
	reason?: string;
	width?: number;
	height?: number;
	stride?: number;
	/** Largest absolute difference in any one channel, 0 = byte-exact. */
	maxChannelDiff?: number;
	channelsDifferent?: number;
	pixelsDifferent?: number;
	/** Distinct RGB triples sampled from the readback (proves non-blank). */
	sampledColors?: number;
	/** Pixels whose readback alpha is 0; the guest X byte must not leak. */
	transparentPixels?: number;
	backend?: DisplayBackend;
	adapter?: { vendor?: string; architecture?: string; device?: string; fallback: boolean };
	modeSeq?: number;
}

/** Verify the WebGPU path against the SDK's RGBA reference of the same frame. */
async function verifyWebGpu(): Promise<DisplayVerification> {
	const current = machine;
	if (!current) return { ok: false, reason: "no machine" };
	if (!presenter) return { ok: false, reason: presenterReason ?? "WebGPU presenter is not active" };
	const view = current.frameView();
	if (!view) return { ok: false, reason: "machine.frameView() returned null" };
	try {
		// Present first: copy the same view to the page swapchain, then keep an
		// RGBA reference of the very same guest memory for comparison.
		presenter.present(view);
		const reference = current.frame();
		if (!reference) return { ok: false, reason: "machine.frame() returned null" };
		const readback = await presenter.verify(view);
		if (readback.width !== reference.width || readback.height !== reference.height) {
			return { ok: false, reason: `size mismatch ${readback.width}x${readback.height} vs ${reference.width}x${reference.height}` };
		}
		const expected = reference.data;
		const actual = readback.data;
		let maxChannelDiff = 0;
		let channelsDifferent = 0;
		let pixelsDifferent = 0;
		let transparentPixels = 0;
		for (let index = 0; index < expected.length; index += 4) {
			let pixelDiffers = false;
			for (let channel = 0; channel < 4; channel++) {
				const diff = Math.abs(expected[index + channel]! - actual[index + channel]!);
				if (diff > maxChannelDiff) maxChannelDiff = diff;
				if (diff !== 0) {
					channelsDifferent++;
					pixelDiffers = true;
				}
			}
			if (pixelDiffers) pixelsDifferent++;
			if (actual[index + 3] === 0) transparentPixels++;
		}
		const colors = new Set<number>();
		for (let index = 0; index < actual.length; index += 4 * 1021) {
			colors.add((actual[index]! << 16) | (actual[index + 1]! << 8) | actual[index + 2]!);
		}
		return {
			ok: true,
			width: view.width,
			height: view.height,
			stride: view.stride,
			maxChannelDiff,
			channelsDifferent,
			pixelsDifferent,
			sampledColors: colors.size,
			transparentPixels,
			backend: displayBackend,
			adapter: presenter.adapter,
			modeSeq: view.modeSeq,
		};
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

interface DisplayBenchResult {
	path: DisplayBackend;
	variant?: "alloc" | "reuse" | "damage" | "offscreen" | "full";
	frames: number;
	medianMs: number;
	p95Ms: number;
	maxMs: number;
	fps: number;
	distinctHashes: number;
	startedBackend: DisplayBackend;
	/** Presenter-internal CPU averages, WebGPU only. */
	uploadMsAvg?: number;
	drawMsAvg?: number;
	/** Upload accounting over the run (`present()` paths only). */
	partialUploads?: number;
	skippedUploads?: number;
	uploadedPixels?: number;
	presentedPixels?: number;
}

/** Run `frames` rAF turns of the active presentation path and time the work. */
async function benchDisplay(
	frames: number,
	variant: "alloc" | "reuse" | "damage" | "offscreen" | "full" = "reuse",
): Promise<DisplayBenchResult> {
	const current = machine;
	if (!current) throw new Error("no machine");
	stopDisplayLoop();
	const startedBackend = displayBackend;
	const statsBefore = presenter ? { ...presenter.stats } : undefined;
	const twoD =
		!presenter && canvasContext && variant === "damage"
			? (canvas2dPresenter ??= new Canvas2dPresenter(canvas, canvasContext))
			: undefined;
	const twoDBefore = twoD ? { ...twoD.stats } : undefined;
	twoD?.reset();
	const samples: number[] = [];
	let lastHash = -1;
	let distinctHashes = 0;
	let firstNow = 0;
	let lastNow = 0;
	let completed = 0;
	let offscreenUploadMs = 0;
	let offscreenDrawMs = 0;
	const deadline = performance.now() + Math.max(30_000, frames * 100);
	await new Promise<void>((resolve, reject) => {
		const tick = (now: number): void => {
			if (now > deadline) {
				reject(new Error(`benchmark timed out after ${completed}/${frames} frames`));
				return;
			}
			if (completed === 0) firstNow = now;
			lastNow = now;
			const before = performance.now();
			const view = presenter ? current.frameView() : undefined;
			if (view) lastFrameBytes = view.data;
			const ok =
				view && variant === "offscreen"
					? presentOffscreenFrom(view)
					: view
						? presentOneFrameFrom(view, variant === "full")
						: drawFrame2d(current, now, variant !== "alloc", variant === "damage");
			const after = performance.now();
			if (ok) {
				samples.push(after - before);
				const bytes = view ? view.data : lastFrameBytes;
				if (bytes) {
					let hash = 2166136261;
					for (let index = 0; index < bytes.length; index += 4093) {
						hash = Math.imul(hash ^ bytes[index]!, 16777619);
					}
					hash >>>= 0;
					if (hash !== lastHash) {
						distinctHashes++;
						lastHash = hash;
					}
				}
				completed++;
			}
			if (completed < frames) requestAnimationFrame(tick);
			else resolve();
		};
		requestAnimationFrame(tick);
	});
	displayFrames = 0;
	fpsWindowStart = performance.now();
	displayRaf = requestAnimationFrame(renderDisplay);
	const sorted = samples.slice().sort((a, b) => a - b);
	const pick = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
	const statsAfter = presenter ? presenter.stats : undefined;
	const presentedFrames = statsBefore && statsAfter ? Math.max(1, statsAfter.frames - statsBefore.frames) : 1;
	return {
		path: displayBackend,
		variant: presenter ? (variant === "offscreen" ? "offscreen" : variant === "full" ? "full" : undefined) : variant,
		frames: completed,
		medianMs: pick(0.5),
		p95Ms: pick(0.95),
		maxMs: sorted[sorted.length - 1] ?? 0,
		fps: lastNow > firstNow ? ((completed - 1) * 1000) / (lastNow - firstNow) : 0,
		distinctHashes,
		startedBackend,
		...(statsBefore && statsAfter
			? variant === "offscreen"
				? {
						uploadMsAvg: offscreenUploadMs / Math.max(1, completed),
						drawMsAvg: offscreenDrawMs / Math.max(1, completed),
					}
				: {
						uploadMsAvg: (statsAfter.uploadMs - statsBefore.uploadMs) / presentedFrames,
						drawMsAvg: (statsAfter.drawMs - statsBefore.drawMs) / presentedFrames,
						partialUploads: statsAfter.partialUploads - statsBefore.partialUploads,
						skippedUploads: statsAfter.skippedUploads - statsBefore.skippedUploads,
						uploadedPixels: statsAfter.uploadedPixels - statsBefore.uploadedPixels,
						presentedPixels: statsAfter.presentedPixels - statsBefore.presentedPixels,
					}
			: {}),
		...(twoDBefore && twoD
			? {
					partialUploads: twoD.stats.partialUploads - twoDBefore.partialUploads,
					skippedUploads: twoD.stats.skippedUploads - twoDBefore.skippedUploads,
					uploadedPixels: twoD.stats.uploadedPixels - twoDBefore.uploadedPixels,
					presentedPixels: twoD.stats.presentedPixels - twoDBefore.presentedPixels,
				}
			: {}),
	};

	function presentOffscreenFrom(view: NonNullable<ReturnType<WebMachine["frameView"]>>): boolean {
		try {
			const timing = presenter!.renderOffscreen(view);
			offscreenUploadMs += timing.uploadMs;
			offscreenDrawMs += timing.drawMs;
			displayFrames++;
			return true;
		} catch (error) {
			fallBackTo2d(`offscreen render failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	function presentOneFrameFrom(view: NonNullable<ReturnType<WebMachine["frameView"]>>, full = false): boolean {
		try {
			presenter!.present(view, full ? { full: true } : undefined);
			if (presenterState !== "active") {
				presenterState = "active";
				presenterReason = undefined;
				displayBackend = "webgpu";
				showWebGpuCanvas();
			}
			displayFrames++;
			return true;
		} catch (error) {
			fallBackTo2d(`present failed: ${error instanceof Error ? error.message : String(error)}`);
			return drawFrame2d(current!, performance.now());
		}
	}
}

type DisplayView = NonNullable<ReturnType<WebMachine["frameView"]>>;

/** The moving block and step of the damage benchmark, in pixels. */
const DAMAGE_BLOCK = 64;
const DAMAGE_STEP = 3;

/** Solid block colour; the synthetic background provably never produces it. */
const BLOCK_COLOR = { b: 200, g: 40, r: 250 } as const;
/** Patch colour for the small-change probe; also absent from the background. */
const PATCH_COLOR = { b: 113, g: 200, r: 7 } as const;

interface SyntheticScene {
	readonly view: DisplayView;
	/** Paint the solid block at (x, y). */
	drawBlock(x: number, y: number): void;
	/** Restore the background under a block at (x, y). */
	clearBlock(x: number, y: number): void;
	/** Change a small rectangle to a colour nothing else in the scene uses. */
	patch(x: number, y: number, width: number, height: number): void;
	/** The current pixels as tightly packed RGBA (what the shader must produce). */
	expected(): Uint8Array;
}

/**
 * A deterministic XRGB8888 frame that the benchmark and the browser gate can
 * drive without a guest: a smooth background plus one solid block. The
 * background is `r = 3x + 7y + 17`, `g = 5x + 29`, `b = 11y + 41` (mod 256);
 * with 0 <= x < 640 and 0 <= y < 480 it never equals either solid colour, so a
 * drawn block is a real change at every position.
 */
function syntheticScene(width: number, height: number, block: number, pad = 0): SyntheticScene {
	const stride = width * 4 + pad;
	const data = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const at = y * stride + x * 4;
			// Guest XRGB8888 is little-endian B, G, R, X; X is not alpha.
			data[at] = (y * 11 + 41) & 0xff;
			data[at + 1] = (x * 5 + 29) & 0xff;
			data[at + 2] = (x * 3 + y * 7 + 17) & 0xff;
			data[at + 3] = 0;
		}
	}
	const paint = (x: number, y: number, w: number, h: number, color: { b: number; g: number; r: number }): void => {
		for (let row = 0; row < h; row++) {
			for (let column = 0; column < w; column++) {
				const at = (y + row) * stride + (x + column) * 4;
				data[at] = color.b;
				data[at + 1] = color.g;
				data[at + 2] = color.r;
				data[at + 3] = 0;
			}
		}
	};
	const restore = (x: number, y: number, w: number, h: number): void => {
		for (let row = 0; row < h; row++) {
			for (let column = 0; column < w; column++) {
				const px = x + column;
				const py = y + row;
				const at = py * stride + px * 4;
				data[at] = (py * 11 + 41) & 0xff;
				data[at + 1] = (px * 5 + 29) & 0xff;
				data[at + 2] = (px * 3 + py * 7 + 17) & 0xff;
				data[at + 3] = 0;
			}
		}
	};
	return {
		view: { width, height, stride, format: "xrgb8888", data, modeSeq: 1 },
		drawBlock: (x, y) => paint(x, y, block, block, BLOCK_COLOR),
		clearBlock: (x, y) => restore(x, y, block, block),
		patch: (x, y, w, h) => paint(x, y, w, h, PATCH_COLOR),
		expected: () => {
			const rgba = new Uint8Array(width * height * 4);
			for (let y = 0; y < height; y++) {
				for (let x = 0; x < width; x++) {
					const at = y * stride + x * 4;
					const out = (y * width + x) * 4;
					rgba[out] = data[at + 2]!;
					rgba[out + 1] = data[at + 1]!;
					rgba[out + 2] = data[at]!;
					// The shader forces the guest's X byte to opaque alpha.
					rgba[out + 3] = 0xff;
				}
			}
			return rgba;
		},
	};
}

function median(samples: number[]): number {
	if (samples.length === 0) return 0;
	const sorted = samples.slice().sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length * 0.5)] ?? 0;
}

/**
 * Compare the source texture's tightly packed BGRA readback with a view's
 * visible pixels. Every channel counts, including the guest X byte, because
 * the source texture holds exactly the uploaded bytes.
 */
function sourceDiff(
	view: DisplayView,
	source: { width: number; height: number; data: Uint8Array },
): { maxByteDiff: number; pixelsDifferent: number } {
	if (source.width !== view.width || source.height !== view.height) {
		return { maxByteDiff: 255, pixelsDifferent: view.width * view.height };
	}
	const rowBytes = view.width * 4;
	let maxByteDiff = 0;
	let pixelsDifferent = 0;
	for (let y = 0; y < view.height; y++) {
		const from = y * view.stride;
		const to = y * rowBytes;
		for (let x = 0; x < rowBytes; x++) {
			const diff = Math.abs(view.data[from + x]! - source.data[to + x]!);
			if (diff > maxByteDiff) maxByteDiff = diff;
			if (diff !== 0 && (x & 3) === 0) {
				// Count a pixel once even if several of its channels differ.
				pixelsDifferent++;
			}
		}
	}
	return { maxByteDiff, pixelsDifferent };
}

/**
 * Time `frames` rAF turns of a synthetic scene with one 64x64 block moving
 * 3 px per frame, on either presentation path, byte-checked against that
 * path's readback. `width`/`height` are arbitrary, so the same harness
 * measures 640x480, 1280x720 and 1920x1080.
 *
 * variant "partial" presents normally (damage tracking decides the upload);
 * variant "full" forces a whole-frame write every frame and skips the damage
 * scan, which is the cost the tracking has to beat. Generation of the next
 * frame happens before the timer starts, and the timer covers `present()` only
 * (damage scan + write/convert, no GPU wait), exactly like `benchDisplay()`.
 */
type SyntheticPath = "2d" | "webgpu";

interface SyntheticBenchOptions {
	path: SyntheticPath;
	width: number;
	height: number;
	variant: "partial" | "full";
}

interface SyntheticBenchStats {
	uploads: number;
	partialUploads: number;
	skippedUploads: number;
	uploadedPixels: number;
	presentedPixels: number;
	medianUploadPixels: number;
	medianUploadMs: number;
	medianDamageMs: number;
}

interface SyntheticBenchResult {
	path: SyntheticPath;
	width: number;
	height: number;
	variant: "partial" | "full";
	frames: number;
	medianMs: number;
	p95Ms: number;
	maxMs: number;
	fps: number;
	distinctHashes: number;
	block?: { width: number; height: number; step: number };
	stats: SyntheticBenchStats;
	verification: {
		ok: boolean;
		reason?: string;
		maxChannelDiff?: number;
		channelsDifferent?: number;
		transparentPixels?: number;
		/** WebGPU only: bytes of the accumulated source texture that differ. */
		sourceMaxByteDiff?: number;
		sourcePixelsDifferent?: number;
	};
}

interface PresenterStatsLike {
	uploads: number;
	partialUploads: number;
	skippedUploads: number;
	uploadedPixels: number;
	presentedPixels: number;
	lastUploadPixels: number;
	lastUploadMs: number;
	lastDamageMs: number;
}

async function benchSynthetic(frames: number, options: SyntheticBenchOptions): Promise<SyntheticBenchResult> {
	const { path, width, height, variant } = options;
	if (width <= 0 || height <= 0) throw new RangeError(`invalid bench size ${width}x${height}`);
	stopDisplayLoop();

	const scene = syntheticScene(width, height, DAMAGE_BLOCK);
	if (path === "2d" && !canvasContext) throw new Error("no 2D context");
	if (path === "webgpu" && !presenter) throw new Error("no WebGPU presenter");
	const twoD = path === "2d" ? new Canvas2dPresenter(canvas, canvasContext!, { reuseScratch: true }) : undefined;
	const gpu = path === "webgpu" ? presenter : undefined;
	const active: PresenterStatsLike = gpu ? gpu.stats : twoD!.stats;
	// A previous benchmark may have left the source texture holding the same
	// synthetic scene at another block position; force the first frame of this
	// run to be a whole-frame upload so the accounting is deterministic.
	gpu?.resetDamage();
	const statsBefore = { ...active };

	const samples: number[] = [];
	const uploadPixels: number[] = [];
	const uploadTimes: number[] = [];
	const damageTimes: number[] = [];
	let lastHash = -1;
	let distinctHashes = 0;
	let firstNow = 0;
	let lastNow = 0;
	let completed = 0;
	let blockX = 0;
	let blockY = 0;
	let stepX = DAMAGE_STEP;
	let stepY = DAMAGE_STEP;
	scene.drawBlock(blockX, blockY);
	// Large synthetic frames are composited slowly under SwiftShader (the rAF
	// rate, not the measured work, can fall to ~10 fps at 1080p), so the wall
	// deadline has to scale with frames rather than the 100 ms/frame of the
	// 640x480 guest loop.
	const deadline = performance.now() + Math.max(60_000, frames * 500);

	await new Promise<void>((resolve, reject) => {
		const tick = (now: number): void => {
			if (now > deadline) {
				reject(new Error(`synthetic benchmark timed out after ${completed}/${frames} frames`));
				return;
			}
			if (completed === 0) firstNow = now;
			lastNow = now;
			// Advance the scene outside the timed region: the block leaves its
			// old position (the guest would repaint it) and appears at the new one.
			scene.clearBlock(blockX, blockY);
			const maxX = width - DAMAGE_BLOCK;
			const maxY = height - DAMAGE_BLOCK;
			if (blockX + stepX < 0 || blockX + stepX > maxX) stepX = -stepX;
			if (blockY + stepY < 0 || blockY + stepY > maxY) stepY = -stepY;
			blockX += stepX;
			blockY += stepY;
			scene.drawBlock(blockX, blockY);

			const before = performance.now();
			if (gpu) gpu.present(scene.view, variant === "full" ? { full: true } : undefined);
			else twoD!.present(scene.view, variant === "full" ? { full: true } : undefined);
			const after = performance.now();
			samples.push(after - before);
			uploadPixels.push(active.lastUploadPixels);
			uploadTimes.push(active.lastUploadMs);
			damageTimes.push(active.lastDamageMs);

			let hash = 2166136261;
			const bytes = scene.view.data;
			for (let index = 0; index < bytes.length; index += 4093) {
				hash = Math.imul(hash ^ bytes[index]!, 16777619);
			}
			hash >>>= 0;
			if (hash !== lastHash) {
				distinctHashes++;
				lastHash = hash;
			}
			completed++;
			if (completed < frames) requestAnimationFrame(tick);
			else resolve();
		};
		requestAnimationFrame(tick);
	});

	// Byte-exact check of the last frame. This writes once more, so it runs
	// after the timing loop.
	const verification: SyntheticBenchResult["verification"] = { ok: false };
	try {
		const expected = scene.expected();
		let actual: Uint8Array | Uint8ClampedArray;
		if (gpu) {
			// The accumulated source texture must already hold the last frame;
			// read it before `verify()` re-uploads the whole frame.
			const source = await gpu.readSource();
			const accumulated = sourceDiff(scene.view, source);
			verification.sourceMaxByteDiff = accumulated.maxByteDiff;
			verification.sourcePixelsDifferent = accumulated.pixelsDifferent;
			actual = (await gpu.verify(scene.view)).data;
			verification.ok = accumulated.maxByteDiff === 0;
		} else {
			actual = canvasContext!.getImageData(0, 0, width, height).data;
			verification.ok = true;
		}
		let maxChannelDiff = 0;
		let channelsDifferent = 0;
		let transparentPixels = 0;
		for (let index = 0; index < expected.length; index += 4) {
			for (let channel = 0; channel < 4; channel++) {
				const diff = Math.abs(expected[index + channel]! - actual[index + channel]!);
				if (diff > maxChannelDiff) maxChannelDiff = diff;
				if (diff !== 0) channelsDifferent++;
			}
			if (actual[index + 3] === 0) transparentPixels++;
		}
		verification.maxChannelDiff = maxChannelDiff;
		verification.channelsDifferent = channelsDifferent;
		verification.transparentPixels = transparentPixels;
		verification.ok = verification.ok && maxChannelDiff === 0;
	} catch (error) {
		verification.ok = false;
		verification.reason = error instanceof Error ? error.message : String(error);
	}

	displayFrames = 0;
	fpsWindowStart = performance.now();
	displayRaf = requestAnimationFrame(renderDisplay);

	// The canvas now holds the synthetic scene, not the guest frame. Drop the
	// app presenter's baseline so its next frame writes every pixel.
	twoD?.destroy();
	canvas2dPresenter?.reset();
	const sorted = samples.slice().sort((a, b) => a - b);
	return {
		path,
		width,
		height,
		variant,
		frames: completed,
		medianMs: median(samples),
		p95Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
		maxMs: sorted[sorted.length - 1] ?? 0,
		fps: lastNow > firstNow ? ((completed - 1) * 1000) / (lastNow - firstNow) : 0,
		distinctHashes,
		...(path === "webgpu"
			? { block: { width: DAMAGE_BLOCK, height: DAMAGE_BLOCK, step: DAMAGE_STEP } }
			: {}),
		stats: {
			uploads: active.uploads - statsBefore.uploads,
			partialUploads: active.partialUploads - statsBefore.partialUploads,
			skippedUploads: active.skippedUploads - statsBefore.skippedUploads,
			uploadedPixels: active.uploadedPixels - statsBefore.uploadedPixels,
			presentedPixels: active.presentedPixels - statsBefore.presentedPixels,
			medianUploadPixels: median(uploadPixels),
			medianUploadMs: median(uploadTimes),
			medianDamageMs: median(damageTimes),
		},
		verification,
	};
}

/** The synthetic moving-block benchmark at the current guest mode (WebGPU). */
async function benchDamage(frames: number, variant: "partial" | "full" = "partial"): Promise<SyntheticBenchResult> {
	if (!presenter) throw new Error("no WebGPU presenter");
	const mode = machine?.displayMode;
	const width = mode?.width ?? 640;
	const height = mode?.height ?? 480;
	return benchSynthetic(frames, { path: "webgpu", width, height, variant });
}

interface DamageStatsDelta {
	uploads: number;
	partialUploads: number;
	skippedUploads: number;
	uploadedPixels: number;
	rect?: { x: number; y: number; width: number; height: number };
}

function damageStatsDelta(before: WebGpuPresenterStats, after: WebGpuPresenterStats): DamageStatsDelta {
	return {
		uploads: after.uploads - before.uploads,
		partialUploads: after.partialUploads - before.partialUploads,
		skippedUploads: after.skippedUploads - before.skippedUploads,
		uploadedPixels: after.uploadedPixels - before.uploadedPixels,
		...(after.lastUploadRect ? { rect: { ...after.lastUploadRect } } : {}),
	};
}

/**
 * Drive three presents of a synthetic frame through the real page presenter:
 * a first (whole-frame) upload, a 2x2 change (one sub-rectangle) and the same
 * bytes again (no upload). The scene uses a stride padded 64 bytes past
 * `width * 4`, so the gate proves that a partial upload's `bytesPerRow` walks
 * rows by the frame stride rather than assuming tightly packed pixels.
 * Byte-exactness is checked twice: the accumulated source texture must equal
 * the frame, and the offscreen readback must equal the expected RGBA. The
 * browser gate asserts the reported rectangles, so it fails if the damage path
 * silently falls back to whole frames.
 */
async function damageProbe(): Promise<Record<string, unknown>> {
	const current = machine;
	if (!presenter) return { ok: false, reason: "no WebGPU presenter" };
	stopDisplayLoop();
	const mode = current?.displayMode;
	const width = mode?.width ?? 640;
	const height = mode?.height ?? 480;
	const scene = syntheticScene(width, height, 8, 64);
	const copy = (): WebGpuPresenterStats => ({ ...presenter!.stats });
	const state0 = copy();
	presenter.present(scene.view);
	const state1 = copy();
	const patchX = Math.floor(width / 2);
	const patchY = Math.floor(height / 2);
	scene.patch(patchX, patchY, 2, 2);
	presenter.present(scene.view);
	const state2 = copy();
	presenter.present(scene.view);
	const state3 = copy();

	const result: Record<string, unknown> = {
		ok: true,
		width,
		height,
		patch: { x: patchX, y: patchY, width: 2, height: 2 },
		first: damageStatsDelta(state0, state1),
		smallChange: damageStatsDelta(state1, state2),
		identical: damageStatsDelta(state2, state3),
	};
	try {
		// The texture itself must now hold the frame that the partial 2x2
		// upload left behind, byte for byte. `verify()` below re-uploads the
		// whole frame, so this check runs first.
		const source = await presenter.readSource();
		const accumulated = sourceDiff(scene.view, source);
		result.sourceMaxByteDiff = accumulated.maxByteDiff;
		result.sourcePixelsDifferent = accumulated.pixelsDifferent;

		const readback = await presenter.verify(scene.view);
		const expected = scene.expected();
		let maxChannelDiff = 0;
		let channelsDifferent = 0;
		let transparentPixels = 0;
		for (let index = 0; index < expected.length; index += 4) {
			for (let channel = 0; channel < 4; channel++) {
				const diff = Math.abs(expected[index + channel]! - readback.data[index + channel]!);
				if (diff > maxChannelDiff) maxChannelDiff = diff;
				if (diff !== 0) channelsDifferent++;
			}
			if (readback.data[index + 3] === 0) transparentPixels++;
		}
		result.maxChannelDiff = maxChannelDiff;
		result.channelsDifferent = channelsDifferent;
		result.transparentPixels = transparentPixels;
		result.ok = maxChannelDiff === 0 && accumulated.maxByteDiff === 0;
	} catch (error) {
		result.ok = false;
		result.reason = error instanceof Error ? error.message : String(error);
	}
	displayFrames = 0;
	fpsWindowStart = performance.now();
	displayRaf = requestAnimationFrame(renderDisplay);
	return result;
}

/**
 * Draw one 2D frame through the damage-aware path and compare the canvas to
 * the SDK's exact RGBA reference for the same guest frame. Reading the canvas
 * in a separate task would race the live rAF loop and compare two different
 * guest frames.
 */
function verify2d(): Record<string, unknown> {
	const current = machine;
	if (!current || !canvasContext) return { ok: false, reason: "no machine or 2D context" };
	stopDisplayLoop();
	const drew = drawFrame2d(current, performance.now(), true, true);
	const reference = current.frame();
	if (!drew || !reference) return { ok: false, reason: "no frame" };
	const pixels = canvasContext.getImageData(0, 0, canvas.width, canvas.height).data;
	if (pixels.length !== reference.data.length) return { ok: false, reason: "canvas size mismatch" };
	let maxChannelDiff = 0;
	let channelsDifferent = 0;
	for (let index = 0; index < reference.data.length; index++) {
		const diff = Math.abs(reference.data[index]! - pixels[index]!);
		if (diff > maxChannelDiff) maxChannelDiff = diff;
		if (diff) channelsDifferent++;
	}
	const colors = new Set<number>();
	for (let index = 0; index < pixels.length; index += 4 * 1021) {
		colors.add((pixels[index]! << 16) | (pixels[index + 1]! << 8) | pixels[index + 2]!);
	}
	displayFrames = 0;
	fpsWindowStart = performance.now();
	displayRaf = requestAnimationFrame(renderDisplay);
	return {
		ok: true,
		width: canvas.width,
		height: canvas.height,
		maxChannelDiff,
		channelsDifferent,
		sampledColors: colors.size,
		frameView: Boolean(current.frameView()),
		damage: canvas2dPresenter ? { ...canvas2dPresenter.stats } : undefined,
	};
}

function scanoutInfo(): Record<string, unknown> | undefined {
	const gpu = machine?.gpu;
	if (!gpu) return undefined;
	return {
		scanout: gpu.scanout,
		lost: gpu.scanoutLost,
		renderer: gpu.stats,
		presenter: scanoutPresenter ? { active: scanoutPresenter.active, ...scanoutPresenter.stats } : undefined,
	};
}

function displayInfo(): Record<string, unknown> {
	return {
		requested: webgpuRequested,
		backend: displayBackend,
		state: presenterState,
		reason: presenterReason,
		lastPresentError,
		active: presenter?.active ?? false,
		format: presenter?.format,
		adapter: presenter?.adapter,
		// The engine that actually scanned the most recent frame (undefined
		// before any scan, or while the scanout presenter owns the display).
		damageScan:
			displayBackend === "scanout"
				? undefined
				: displayBackend === "webgpu"
					? presenter?.damageScan
					: canvas2dPresenter?.damageScan,
		stats: presenter ? { ...presenter.stats } : undefined,
		swapchainCopy: presenter?.swapchainCopy,
		scanout: scanoutInfo(),
		canvas: {
			"2d": { width: canvas.width, height: canvas.height, hidden: canvas.hidden },
			webgpu: { width: webgpuCanvas.width, height: webgpuCanvas.height, hidden: webgpuCanvas.hidden },
		},
	};
}

function enableWebGpu(): void {
	if (!navigator.gpu) {
		toast("WebGPU is unavailable in this browser");
		return;
	}
	if (webgpuRequested) return;
	webgpuRequested = true;
	presenterState = "starting";
	presenterReason = "requested from the UI";
	void startPresenter();
	toast("starting WebGPU presentation; 2D remains the fallback");
}

/**
 * Present one guest frame, then the very same bytes again in the same task.
 * The second call must skip the upload: the guest cannot run in between.
 */
function presentSameFrame(): { before: WebGpuPresenterStats; after: WebGpuPresenterStats } | undefined {
	const current = machine;
	if (!presenter || !current) return undefined;
	const view = current.frameView();
	if (!view) return undefined;
	presenter.present(view);
	const before = { ...presenter.stats };
	presenter.present(view);
	return { before, after: { ...presenter.stats } };
}

/** Force the device-loss path so the fallback can be tested for real. */
function loseWebGpuDevice(): boolean {
	if (!presenter) return false;
	presenter.gpuDevice.destroy();
	return true;
}

function stopDisplayLoop(): void {
	if (displayRaf !== undefined) cancelAnimationFrame(displayRaf);
	displayRaf = undefined;
}

function setTab(tab: "tty" | "display"): void {
	if (tab === "display" && displayTab.hidden) return;
	activeTab = tab;
	ttyTab.setAttribute("aria-selected", String(tab === "tty"));
	displayTab.setAttribute("aria-selected", String(tab === "display"));
	ttyView.hidden = tab !== "tty";
	displayView.hidden = tab !== "display";
	if (tab === "display") {
		stopDisplayLoop();
		fpsWindowStart = performance.now();
		displayFrames = 0;
		displayRaf = requestAnimationFrame(renderDisplay);
		activeCanvas().focus();
	} else {
		stopDisplayLoop();
		machine?.input?.releaseAll();
		terminal.focus();
	}
}

function renderDisplay(now: number): void {
	displayRaf = undefined;
	if (activeTab !== "display" || !machine) return;
	presentOneFrame(machine);
	if (now - fpsWindowStart >= 500) {
		fpsEl.textContent = `${Math.round((displayFrames * 1000) / (now - fpsWindowStart))} fps`;
		displayFrames = 0;
		fpsWindowStart = now;
	}
	displayRaf = requestAnimationFrame(renderDisplay);
}

function onDisplayMode(mode: MachineDisplayMode | null): void {
	if (!mode) {
		// The render loop stops with the tab, so it cannot notice this itself.
		if (displayBackend === "scanout") endScanout();
		displayTab.hidden = true;
		if (activeTab === "display") setTab("tty");
		displayModeEl.textContent = "";
		return;
	}
	displayTab.hidden = false;
	displayModeEl.textContent = `${mode.width}×${mode.height}`;
	setTab("display");
	if (webgpuRequested) void startPresenter();
}

function resetDisplay(): void {
	stopDisplayLoop();
	const old = presenter;
	presenter = undefined;
	presenterState = webgpuRequested ? "starting" : "off";
	presenterReason = webgpuRequested ? "not started" : "disabled (?webgpu=0)";
	displayBackend = "2d";
	scanoutPresenter = undefined;
	scanoutNotice.hidden = true;
	try {
		old?.destroy();
	} catch {
		// Already gone.
	}
	show2dCanvas();
	displayTab.hidden = true;
	displayModeEl.textContent = "";
	demoBtn.hidden = true;
	activeTab = "tty";
	ttyView.hidden = false;
	displayView.hidden = true;
	ttyTab.setAttribute("aria-selected", "true");
	displayTab.setAttribute("aria-selected", "false");
	canvas.width = 0;
	canvas.height = 0;
	webgpuCanvas.width = 0;
	webgpuCanvas.height = 0;
	fpsEl.textContent = "0 fps";
}

const STAGE_LABELS: Record<string, string> = {
	boot: "starting linux",
	compile: "compiling wasm",
	download: "fetching kernel",
	fetch: "fetching kernel",
	initrd: "loading initramfs",
	kernel: "loading kernel",
	network: "attaching network",
	"persistence-unavailable": "disk unavailable",
	resume: "resuming",
	run: "starting linux",
	start: "starting linux",
	suspend: "saving snapshot",
};

function stageLabel(stage: string): string {
	return STAGE_LABELS[stage] ?? stage.replaceAll("-", " ");
}

function setState(state: MachineState): void {
	stateEl.dataset.state = state;
	if (stateLabel) stateLabel.textContent = state;
	restartBtn.disabled = state === "booting" || state === "stopping";
	resetBtn.disabled = state === "booting" || state === "stopping";
}

function showBootProgress(progress: BootProgress): void {
	bootStrip.hidden = false;
	bootStage.textContent = stageLabel(progress.stage);
	if (progress.loadedBytes !== undefined && progress.totalBytes) {
		const percent = Math.min(100, Math.round((progress.loadedBytes / progress.totalBytes) * 100));
		bootStrip.dataset.indeterminate = "false";
		bootBar.style.width = `${percent}%`;
		bootPct.textContent = `${percent}%`;
	} else {
		bootStrip.dataset.indeterminate = "true";
		bootPct.textContent = "··";
	}
}

function hideBootProgress(): void {
	bootStrip.hidden = true;
	bootPct.textContent = "";
}

let toastTimer: number | undefined;
function toast(message: string): void {
	toastEl.textContent = message;
	toastEl.dataset.show = "true";
	window.clearTimeout(toastTimer);
	toastTimer = window.setTimeout(() => {
		toastEl.dataset.show = "false";
	}, 4200);
}

/** Open (once) the origin's author trust store. `undefined` means unavailable. */
async function readyTrustStore(): Promise<TrustStore | undefined> {
	if (trustStore) return trustStore;
	trustStoreRequest ??= openTrustStore();
	trustStore = await trustStoreRequest;
	return trustStore;
}

/**
 * Resolve trust for a signer against the live store. The store is authoritative
 * once it is open: removing a key immediately makes the badge untrusted again,
 * and an expired or revoked entry is reported with its current status instead
 * of counting as trusted.
 */
async function resolveTrust(signer: WmiSignerInfo): Promise<{ name: string; status: "trusted" | "expired" | "revoked"; reason?: string } | undefined> {
	if (!signer.present || !signer.fingerprint) return undefined;
	const store = await readyTrustStore();
	if (!store) return signer.trustedName ? { name: signer.trustedName, status: signer.trustStatus ?? "trusted" } : undefined;
	try {
		const record = await store.find(signer.fingerprint);
		if (!record) return undefined;
		return { name: record.name, ...evaluateTrustedKey(record) };
	} catch {
		return undefined;
	}
}

async function updateSignerBadge(): Promise<void> {
	const signer = imageSigner;
	if (!signer) {
		signerBadge.hidden = true;
		return;
	}
	signerBadge.hidden = false;
	if (!signer.present) {
		signerBadge.textContent = "unsigned";
		signerBadge.dataset.trust = "unsigned";
		signerBadge.title = "Unsigned image: layer hashes were checked, but no author signed the manifest.";
		return;
	}
	const match = await resolveTrust(signer);
	if (imageSigner !== signer) return;
	signer.trustedName = match?.name;
	signer.trustStatus = match?.status;
	if (!match) {
		signerBadge.textContent = "signed · untrusted";
		signerBadge.dataset.trust = "untrusted";
		signerBadge.title = "Signature verified, but this browser does not trust the signing key.";
	} else if (match.status === "trusted") {
		signerBadge.textContent = `signed · trusted (${match.name})`;
		signerBadge.dataset.trust = "trusted";
		signerBadge.title = `Signature verified; the signing key is trusted as "${match.name}".`;
	} else if (match.status === "expired") {
		signerBadge.textContent = `signed · expired key (${match.name})`;
		signerBadge.dataset.trust = "expired";
		signerBadge.title = `Signature verified, but the key trusted as "${match.name}" ${match.reason ?? "has expired"}. Re-pin or rotate it.`;
	} else {
		signerBadge.textContent = `signed · revoked key (${match.name})`;
		signerBadge.dataset.trust = "revoked";
		signerBadge.title = `Signature verified, but the key trusted as "${match.name}" ${match.reason ?? "is revoked"}. Remove it and pin a new key.`;
	}
	signerBadge.title += `\nfingerprint ${signer.fingerprint}`;
}

function renderTrustRows(records: TrustedKey[]): void {
	for (const record of records) {
		const row = document.createElement("li");
		row.dataset.testid = "trust-row";
		row.dataset.fingerprint = record.fingerprint;

		const name = document.createElement("span");
		name.className = "trust-name";
		name.textContent = record.name;

		const state = evaluateTrustedKey(record);
		const status = document.createElement("span");
		status.className = "trust-key-status";
		status.dataset.status = state.status;
		status.textContent = state.status === "trusted" ? (record.expiresAt ? "trusted · expires" : "trusted") : state.status;
		status.title = state.reason ?? (record.expiresAt ? `expires at ${record.expiresAt}` : "");

		const fingerprint = document.createElement("code");
		fingerprint.className = "trust-fp";
		fingerprint.textContent = `${record.fingerprint.slice(0, 16)}…`;
		fingerprint.title = record.fingerprint;

		const revoke = document.createElement("button");
		revoke.type = "button";
		revoke.className = "btn btn-quiet";
		revoke.textContent = "revoke";
		revoke.setAttribute("aria-label", `Revoke ${record.name}`);
		revoke.disabled = state.status === "revoked";
		revoke.addEventListener("click", () => void revokeTrustedKey(record));

		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "btn btn-quiet";
		remove.textContent = "remove";
		remove.setAttribute("aria-label", `Remove ${record.name}`);
		remove.addEventListener("click", () => void removeTrustedKey(record));

		row.append(name, status, fingerprint, revoke, remove);
		trustList.append(row);
	}
}

async function updateSignerPanel(): Promise<void> {
	const token = ++trustRefresh;
	const signer = imageSigner;
	const store = await readyTrustStore();
	const match = signer?.present ? await resolveTrust(signer) : undefined;

	let summary: string;
	if (!signer) summary = "No image is loaded. Upload a .wmi container to inspect its signer.";
	else if (!signer.present) {
		summary = "This image is unsigned. Its layer hashes are checked, but no author identity is attached.";
	} else if (match?.status === "trusted") {
		summary = `Signature verified. The signing key is trusted as "${match.name}".`;
	} else if (match?.status === "expired") {
		summary = `Signature verified, but the key trusted as "${match.name}" ${match.reason ?? "has expired"}. Re-pin the key with a later expiry or rotate it.`;
	} else if (match?.status === "revoked") {
		summary = `Signature verified, but the key trusted as "${match.name}" ${match.reason ?? "is revoked"}. Remove it and pin a new key.`;
	} else {
		summary = "Signature verified, but the signing key is not trusted in this browser.";
	}
	if (requireTrusted && (!signer || !signer.present || match?.status !== "trusted")) {
		summary += " This page only accepts images signed by a currently-trusted key.";
	}

	let records: TrustedKey[] = [];
	let status = "";
	if (!store) status = "trust store unavailable: this browser has no IndexedDB";
	else {
		try {
			records = await store.list();
		} catch (error) {
			status = `trust store error: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	if (token !== trustRefresh) return;

	signerSummary.textContent = summary;
	signerFingerprint.textContent = signer?.fingerprint ?? "—";
	signerFingerprint.title = signer?.fingerprint ?? "";
	trustForm.hidden = !(store && signer?.present && signer.publicKey && match?.status !== "trusted");
	trustName.disabled = !store;
	trustExpires.disabled = !store;
	trustList.replaceChildren();
	renderTrustRows(records);
	trustEmpty.hidden = records.length > 0;
	trustEmpty.textContent = store ? "no trusted signers in this browser" : "trust store unavailable";
	trustStatus.textContent = status;
}

async function revokeTrustedKey(record: TrustedKey): Promise<void> {
	const store = await readyTrustStore();
	if (!store) {
		toast("trust store unavailable: this browser has no IndexedDB");
		return;
	}
	try {
		const revoked = await store.revoke(record.fingerprint, `revoked in the trust panel (${record.name})`);
		toast(revoked ? `revoked trusted signer ${record.name}` : `not trusted: ${record.name}`);
		await updateSignerBadge();
		await updateSignerPanel();
	} catch (error) {
		toast(`could not revoke trusted signer: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function removeTrustedKey(record: TrustedKey): Promise<void> {
	const store = await readyTrustStore();
	if (!store) {
		toast("trust store unavailable: this browser has no IndexedDB");
		return;
	}
	try {
		const removed = await store.untrust(record.fingerprint);
		toast(removed ? `removed trusted signer ${record.name}` : `not trusted: ${record.name}`);
		await updateSignerBadge();
		await updateSignerPanel();
	} catch (error) {
		toast(`could not remove trusted signer: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function openTrustPanel(): void {
	if (!trustPanel.open) trustPanel.showModal();
	void updateSignerPanel();
}

function trustCurrentSigner(event: SubmitEvent): void {
	event.preventDefault();
	const signer = imageSigner;
	if (!signer?.present || !signer.publicKey) return;
	const name = trustName.value.trim();
	if (!isTrustName(name)) {
		trustName.setCustomValidity(`use ${TRUST_NAME_RULE}`);
		trustName.reportValidity();
		return;
	}
	trustName.setCustomValidity("");
	// An optional expiry; anything the browser's datetime picker produces is a
	// parseable local datetime, normalized to UTC before it is stored.
	let expiresAt: string | undefined;
	if (trustExpires.value) {
		const parsed = new Date(trustExpires.value);
		if (Number.isNaN(parsed.getTime())) {
			trustExpires.setCustomValidity("use a valid date and time");
			trustExpires.reportValidity();
			return;
		}
		expiresAt = parsed.toISOString();
	}
	trustExpires.setCustomValidity("");
	const publicKey = signer.publicKey;
	void (async () => {
		try {
			const store = await readyTrustStore();
			if (!store) throw new Error("this browser has no IndexedDB trust store");
			const record = await store.trust(name, publicKey, { ...(expiresAt ? { expiresAt } : {}) });
			signer.trustedName = record.name;
			signer.trustStatus = "trusted";
			trustName.value = "";
			trustExpires.value = "";
			trustName.setCustomValidity("");
			trustStatus.textContent = "";
			toast(`trusted ${record.name} (${record.fingerprint.slice(0, 16)}…)`);
			await updateSignerBadge();
			await updateSignerPanel();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			trustName.setCustomValidity(message);
			trustName.reportValidity();
		}
	})();
}

function setRequireTrusted(value: boolean): void {
	requireTrusted = value;
	requireTrustedInput.checked = value;
	const url = new URL(location.href);
	if (value) url.searchParams.set("requireTrusted", "1");
	else url.searchParams.delete("requireTrusted");
	history.replaceState(null, "", url);
}

requireTrustedInput.checked = requireTrusted;
requireTrustedInput.addEventListener("change", () => {
	setRequireTrusted(requireTrustedInput.checked);
	toast(
		requireTrusted
			? "uploads must now be signed by a trusted key"
			: "unsigned and untrusted images may load again",
	);
	if (trustPanel.open) void updateSignerPanel();
});
signerBadge.addEventListener("click", openTrustPanel);
trustClose.addEventListener("click", () => trustPanel.close());
trustName.addEventListener("input", () => trustName.setCustomValidity(""));
trustExpires.addEventListener("input", () => trustExpires.setCustomValidity(""));
trustForm.addEventListener("submit", trustCurrentSigner);
void updateSignerBadge();
void readyTrustStore();
initTrustPanel({
	openStore: readyTrustStore,
	openPanel: openTrustPanel,
	toast,
	async trustChanged() {
		await updateSignerBadge();
		await updateSignerPanel();
		const refusal = await imageTrustRefusal();
		if (refusal) toast(refusal);
	},
});

/**
 * `requireTrusted` is checked at upload, but trust can be withdrawn afterwards.
 * The loaded image must still pass before it is booted or restored again.
 */
async function imageTrustRefusal(): Promise<string | undefined> {
	const signer = imageSigner;
	if (!requireTrusted || !signer) return undefined;
	if (signer.present && (await resolveTrust(signer))?.status === "trusted") return undefined;
	return `${imageName ?? "the loaded image"} is no longer signed by a trusted key; it will not be booted again while trusted signers are required`;
}

/** The origin of whatever a boot would use right now. */
function loadedOrigin(): MachineOrigin {
	if (!imageDisk) return { kind: "builtin" };
	const fingerprint = imageSigner?.present ? imageSigner.fingerprint : undefined;
	return { kind: "image", name: imageName ?? "the loaded image", ...(fingerprint ? { fingerprint } : {}) };
}

/**
 * The same policy for a suspended or saved session, judged by what it recorded
 * at boot and the live store, because its image need not be loaded any more.
 */
async function savedTrustRefusal(origin: MachineOrigin | undefined): Promise<string | undefined> {
	if (!requireTrusted) return undefined;
	return resumeRefusal(origin, async (fingerprint) => {
		const store = await readyTrustStore();
		const record = await store?.find(fingerprint);
		return record ? evaluateTrustedKey(record).status : undefined;
	});
}

function showError(error: unknown): void {
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	errorMessage.textContent = message;
	errorEl.hidden = false;
	hideBootProgress();
	console.error("[webmachine]", error);
}

function recordFailure(error: unknown, where: string): void {
	lastFailure = classifyError(error, where);
}

/** Count exec calls made through this machine without changing their result. */
function instrumentExecCounter(created: WebMachine): void {
	const original = created.exec.bind(created);
	Object.defineProperty(created, "exec", {
		configurable: true,
		writable: true,
		value: (...args: Parameters<WebMachine["exec"]>) => {
			pageCounters.execCalls++;
			return original(...args);
		},
	});
}

function countConsoleText(text: string): void {
	if (!text) return;
	pageCounters.consoleBytes += utf8Encoder.encode(text).byteLength;
	pageCounters.consoleChunks++;
}

async function imageAvailable(candidate: string): Promise<boolean> {
	try {
		const response = await fetch(candidate, { method: "HEAD" });
		if (!response.ok) return false;
		const type = response.headers.get("content-type") ?? "";
		const length = Number(response.headers.get("content-length") ?? "0");
		if (type.includes("text/html")) return false;
		if (length > 0 && length < 1_000_000) return false;
		return true;
	} catch {
		return false;
	}
}

async function resolveDistro(): Promise<string | undefined> {
	const requested = params.get("distro");
	if (requested === "none") return undefined;
	if (requested && requested !== "auto") {
		const url = requested.startsWith("/") || requested.includes("://") ? requested : `/distros/${requested}.erofs`;
		if (glRequested && !(await imageAvailable(url))) {
			toast(`guest GL needs a distro image with Mesa (${url} is missing); run \`node scripts/fetch-distro.mjs ${requested}\``);
		}
		return url;
	}

	// Guest GL needs Mesa's virpipe driver; Unkernel's Debian image has the
	// package set (`mesa-utils libegl-mesa0 libgles2`). Do not silently boot
	// Alpine and then pretend GL could work.
	if (glRequested) {
		const debian = "/distros/debian.erofs";
		if (await imageAvailable(debian)) return debian;
		toast("guest GL needs the Debian image; run `node scripts/fetch-distro.mjs debian`. Booting without it instead.");
	}

	const candidate = "/distros/alpine.erofs";
	return (await imageAvailable(candidate)) ? candidate : undefined;
}

async function resolveSmpKernel(): Promise<string | undefined> {
	const candidate = "/kernels/unkernel-smp.wasm";
	try {
		const response = await fetch(candidate, { method: "HEAD" });
		if (!response.ok) return undefined;
		const length = Number(response.headers.get("content-length") ?? "0");
		if (length > 0 && length < 1_000_000) return undefined;
		return candidate;
	} catch {
		return undefined;
	}
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** The folder API takes paths under the shared root; `/` is the root. */
function folderArgument(canonical: string): string {
	return canonical === "/" ? "/" : canonical.slice(1);
}

function folderLabel(kind: SharedFolderStatus["backend"]): string {
	if (kind === "opfs") return "opfs";
	if (kind === "indexeddb") return "indexeddb";
	return "memory (not durable)";
}

/** Concise cross-tab message for the panel/status bar, or "" when quiet. */
function folderCoordinationNotice(status: SharedFolderStatus): string {
	if (status.peerBusy) return "another tab is writing to this folder — waiting for it to finish";
	if (status.otherTabs) {
		return status.coordination === "web-locks"
			? "another tab is using this folder — writes are serialised across tabs"
			: "another tab is using this folder — this browser has no cross-tab lock";
	}
	if (status.lastRemoteWrite && Date.now() - status.lastRemoteWrite.at < 15_000) {
		return "another tab changed this folder — reloaded from storage";
	}
	return "";
}

function updateFolderBackend(): void {
	const status = sharedFolderStatus;
	filesBackend.dataset.backend = status?.backend ?? "pending";
	filesBackend.textContent = status ? folderLabel(status.backend) : "opening…";
	const durable =
		status?.notice ??
		(status?.backend === "memory"
			? "shared files are not durable: reloads lose them"
			: "shared files are durable across reloads");
	filesBackend.title =
		status && status.coordination === "none"
			? `${durable} · no Web Locks: tabs are not serialised`
			: durable;

	const coordination = status ? folderCoordinationNotice(status) : "";
	filesCoordination.hidden = coordination === "";
	filesCoordination.textContent = coordination;

	const statusFiles = $("#status-files");
	const tabs = status && status.tabs > 1 ? ` · ${status.tabs} tabs` : "";
	statusFiles.textContent = status ? `${folderLabel(status.backend)}${tabs}` : "—";
	statusFiles.title = coordination ? `${durable} · ${coordination}` : durable;
}

/** Wait for the folder to open (uploads can precede the first boot's attach). */
async function readyFolder(): Promise<SharedFolder | undefined> {
	if (!sharedFolder && sharedFolderReady) await sharedFolderReady;
	return sharedFolder;
}

function renderCrumbs(): void {
	filesCrumbs.replaceChildren();
	const root = document.createElement("button");
	root.type = "button";
	root.textContent = "work";
	root.dataset.path = "/";
	root.dataset.testid = "crumb";
	root.setAttribute("aria-current", String(currentDir === "/"));
	root.addEventListener("click", () => void openFolder("/"));
	filesCrumbs.append(root);
	if (currentDir === "/") return;
	let path = "";
	for (const segment of currentDir.slice(1).split("/")) {
		path += `/${segment}`;
		const separator = document.createElement("span");
		separator.className = "crumb-sep";
		separator.textContent = "/";
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = segment;
		button.dataset.path = path;
		button.dataset.testid = "crumb";
		button.setAttribute("aria-current", String(path === currentDir));
		const target = path;
		button.addEventListener("click", () => void openFolder(target));
		filesCrumbs.append(separator, button);
	}
}

async function openFolder(path: string): Promise<void> {
	currentDir = path;
	await refreshFiles();
}

function downloadFile(path: string, name: string): void {
	const folder = sharedFolder;
	if (!folder) {
		toast("the shared folder is still opening");
		return;
	}
	void (async () => {
		try {
			const bytes = await folder.read(folderArgument(path));
			const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = name;
			anchor.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
		} catch (error) {
			toast(`download failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	})();
}

function renderFiles(entries: Awaited<ReturnType<SharedFolder["list"]>>): void {
	filesList.replaceChildren();
	filesEmpty.hidden = entries.length > 0;
	if (entries.length === 0) filesEmpty.textContent = "this folder is empty — upload files or create a folder";
	filesStatus.textContent = `${entries.length} item${entries.length === 1 ? "" : "s"} in /mnt/work${currentDir === "/" ? "" : currentDir}`;
	for (const entry of entries) {
		const path = currentDir === "/" ? `/${entry.name}` : `${currentDir}/${entry.name}`;
		const row = document.createElement("li");
		row.dataset.testid = "file-row";
		row.dataset.name = entry.name;
		row.dataset.kind = entry.kind === "dir" ? "dir" : "file";
		const label = document.createElement("span");
		label.className = "file-name";
		label.textContent = entry.name;
		label.title = path;
		const size = document.createElement("span");
		size.className = "file-size";
		size.textContent = entry.kind === "dir" ? "folder" : entry.kind === "symlink" ? "link" : formatBytes(entry.size);
		row.append(label, size);
		if (entry.kind === "dir") {
			const open = document.createElement("button");
			open.type = "button";
			open.className = "file-open";
			open.textContent = "open";
			open.setAttribute("aria-label", `Open ${entry.name}`);
			open.addEventListener("click", () => void openFolder(path));
			row.append(open);
		} else if (entry.kind === "file") {
			const download = document.createElement("button");
			download.type = "button";
			download.className = "file-download";
			download.textContent = "download";
			download.setAttribute("aria-label", `Download ${entry.name}`);
			download.addEventListener("click", () => downloadFile(path, entry.name));
			row.append(download);
		}
		filesList.append(row);
	}
}

async function refreshFiles(): Promise<void> {
	const token = ++filesToken;
	renderCrumbs();
	const folder = sharedFolder;
	if (!folder) {
		filesList.replaceChildren();
		filesEmpty.hidden = false;
		filesEmpty.textContent = "opening the shared folder…";
		return;
	}
	try {
		const entries = await folder.list(folderArgument(currentDir));
		if (token !== filesToken) return;
		renderFiles(entries);
	} catch (error) {
		if (token !== filesToken) return;
		if (currentDir !== "/") {
			currentDir = "/";
			await refreshFiles();
			return;
		}
		filesList.replaceChildren();
		filesEmpty.hidden = false;
		filesEmpty.textContent = "could not read the shared folder";
		filesStatus.textContent = error instanceof Error ? error.message : String(error);
		toast(`shared folder: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function toggleFiles(open = filesPanel.hidden): void {
	filesPanel.hidden = !open;
	if (open) void refreshFiles();
}

interface UploadItem {
	/** Absent for a directory carried by a drag/drop operation. */
	file?: File;
	/** Path relative to the selected file or directory root. */
	relative: string;
}

async function uploadItems(items: UploadItem[]): Promise<void> {
	const folder = await readyFolder();
	if (!folder) {
		toast("the shared folder is still opening");
		return;
	}
	let uploaded = 0;
	let durable = 0;
	const failures: string[] = [];
	for (const item of items) {
		try {
			const target = joinSharedPath(currentDir, item.relative);
			if (!item.file) {
				const result = await folder.mkdir(folderArgument(target));
				uploaded++;
				if (result.persisted) durable++;
				else failures.push(`${item.relative}: ${result.error ?? "not durable"}`);
				continue;
			}
			const bytes = new Uint8Array(await item.file.arrayBuffer());
			const result = await folder.write(folderArgument(target), bytes);
			uploaded++;
			if (result.persisted) durable++;
			else failures.push(`${item.relative}: ${result.error ?? "not durable"}`);
		} catch (error) {
			failures.push(`${item.relative}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	await refreshFiles();
	const where = currentDir === "/" ? "/mnt/work" : `/mnt/work${currentDir}`;
	if (failures.length > 0) {
		toast(`uploaded ${uploaded}/${items.length} to ${where}; ${failures[0]}`);
	} else if (uploaded > 0) {
		toast(`uploaded ${uploaded} item${uploaded === 1 ? "" : "s"} to ${where}`);
	}
	if (uploaded > durable) {
		console.warn(`[webmachine] ${uploaded - durable} shared-folder writes did not persist`);
	}
}

function relativeName(file: File): string {
	return file.webkitRelativePath || file.name;
}

function readDirectoryEntries(directory: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
	return new Promise((resolve, reject) => {
		const reader = directory.createReader();
		const all: FileSystemEntry[] = [];
		const next = (): void => {
			reader.readEntries((entries) => {
				if (entries.length === 0) return resolve(all);
				all.push(...entries);
				next();
			}, reject);
		};
		next();
	});
}

function readEntryFile(entry: FileSystemFileEntry): Promise<File> {
	return new Promise((resolve, reject) => {
		entry.file(resolve, reject);
	});
}

async function collectDropEntry(entry: FileSystemEntry, prefix: string, out: UploadItem[]): Promise<void> {
	if (entry.isFile) {
		const file = await readEntryFile(entry as FileSystemFileEntry);
		out.push({ file, relative: prefix ? `${prefix}/${file.name}` : file.name });
		return;
	}
	if (!entry.isDirectory) return;
	const base = prefix ? `${prefix}/${entry.name}` : entry.name;
	// Keep empty directories that a file-only upload cannot represent.
	out.push({ relative: base });
	for (const child of await readDirectoryEntries(entry as FileSystemDirectoryEntry)) {
		await collectDropEntry(child, base, out);
	}
}

function updateGlStatus(): void {
	const el = $("#status-gl");
	const gl = machine?.gl;
	if (!glRequested) {
		el.textContent = "off";
		el.title = "guest GL is off; add ?gl=1 (Debian image recommended)";
		return;
	}
	if (!gl) {
		el.textContent = "unavailable";
		el.title = "guest GL was requested but this backend has no GL host (Node, or the kernel has no WebGL2)";
		return;
	}
	el.textContent = gl.state;
	const details = [gl.what, gl.webgl, gl.error].filter((value): value is string => Boolean(value));
	el.title = details.length ? details.join(" · ") : "the renderer loads on the guest's first GL use";
}

function updateStats(): void {
	if (!machine || machine.state !== "running") return;
	$("#status-mem").textContent = `${machine.memoryMiB} MiB`;
	$("#status-uptime").textContent = `${(machine.uptimeMs() / 1000).toFixed(1)}s`;
	const stats = machine.stats();
	if (stats) {
		const jit = stats.jit;
		$("#status-jit").textContent = jit.enabled ? `${jit.compiled} fn` : "off";
		$("#status-cpus").textContent = String(stats.cpus);
	}
	const persistence = machine.persistence;
	$("#status-disk").textContent = persistence.enabled ? "indexeddb" : "none";
	const sound = machine.sound;
	$("#status-audio").textContent = sound
		? sound.state.playing ? "playing" : sound.state.open ? "open" : "idle"
		: audio.state;
	$("#status-gpu").textContent =
		displayBackend === "scanout" ? "virgl scanout" : displayBackend === "webgpu" ? "webgpu" : presenterState === "failed" ? "2d (fallback)" : "2d";
	// navigator.gpu can appear after the first GPU-process handshake, so do not
	// decide once at boot whether the toggle is available.
	webgpuBtn.hidden = webgpuRequested || !navigator.gpu;
	$("#status-iso").textContent = WebMachine.crossOriginIsolated() ? "isolated" : "no";
	updateGlStatus();
}

window.setInterval(updateStats, 1000);

/* ---------- diagnostics drawer ---------- */

function snapshotDiagnostics(): NonNullable<DiagnosticsInput["snapshot"]> {
	const saved = savedSnapshot;
	if (saved) {
		if ("manifest" in saved) {
			return {
				state: "saved",
				format: "chunked",
				createdAt: saved.createdAt,
				memoryMiB: saved.memoryMiB,
				persistence: saved.persistence,
				chunks: saved.manifest.chunks,
				chunkBytes: saved.manifest.chunkBytes,
				containerBytes: saved.manifest.containerBytes,
				sha256: saved.manifest.sha256,
				...(saved.diskGen !== undefined ? { diskGen: saved.diskGen } : {}),
				...(saved.diskIdentity ? { diskIdentity: saved.diskIdentity } : {}),
			};
		}
		return {
			state: "saved",
			format: "legacy",
			createdAt: saved.createdAt,
			memoryMiB: saved.memoryMiB,
			persistence: saved.persistence,
			bytes: saved.bytes.byteLength,
			...(saved.diskGen !== undefined ? { diskGen: saved.diskGen } : {}),
			...(saved.diskIdentity ? { diskIdentity: saved.diskIdentity } : {}),
		};
	}
	if (suspended?.inMemory) {
		return { state: "in-memory", ...suspended.inMemory, persistence: suspended.persistent };
	}
	return { state: "none" };
}

async function trustDiagnostics(): Promise<{ available: boolean; keys: number | null }> {
	try {
		const store = await readyTrustStore();
		if (!store) return { available: false, keys: null };
		return { available: true, keys: (await store.list()).length };
	} catch {
		return { available: trustStore !== undefined, keys: null };
	}
}

/** Result of asking for persistent storage before a disk-backed boot. */
let persistentStorage: PersistentStorageState | undefined;

function environmentDiagnostics(): NonNullable<DiagnosticsInput["environment"]> {
	let opfs = false;
	try {
		opfs = typeof navigator.storage?.getDirectory === "function";
	} catch {
		// A denied storage manager means OPFS is not usable here.
	}
	const wasm = WebAssembly as unknown as { Suspending?: unknown };
	return {
		crossOriginIsolated: typeof crossOriginIsolated === "boolean" ? crossOriginIsolated : null,
		jspi: typeof wasm.Suspending === "function",
		userAgent: navigator.userAgent,
		indexedDB: typeof indexedDB !== "undefined",
		opfs,
		hardwareConcurrency: navigator.hardwareConcurrency,
		webgpu: Boolean(navigator.gpu),
		persistentStorage: persistentStorage
			? {
					supported: persistentStorage.supported,
					persisted: persistentStorage.persisted,
					quotaBytes: persistentStorage.quotaBytes,
					usageBytes: persistentStorage.usageBytes,
				}
			: null,
	};
}

/** Read the live page state into the pure assembler; never fabricate a field. */
async function collectDiagnostics(): Promise<WebMachineDiagnostics> {
	const current = machine;
	const stats = current?.stats();
	const capabilities = current?.capabilities;
	const trust = await trustDiagnostics();
	const disk = current?.dataDisk;
	const state = current?.state ?? (stateEl.dataset.state as MachineState | undefined) ?? "booting";
	return buildDiagnostics({
		app: {
			version: VERSION,
			backend: capabilities?.backend ?? "unkernel",
			guestArch: capabilities?.guestArch ?? "aarch64",
			state,
			source: sourceEl.textContent,
		},
		capabilities: {
			cpus: stats?.cpus ?? current?.spec.cpus ?? null,
			memoryMiB: current?.memoryMiB ?? null,
			smp: capabilities?.smp ?? null,
			kernelExecution: capabilities?.kernelExecution ?? null,
			userExecution: capabilities?.userExecution ?? null,
			persistence: capabilities?.persistence ?? [],
			snapshots: capabilities?.snapshots ?? null,
			snapshotCompression: capabilities?.snapshotCompression ?? null,
			integrity: imageIntegrity?.verified ?? null,
			graphics: capabilities?.graphics ?? [],
			network: capabilities?.network ?? [],
			audio: capabilities?.audio ?? null,
			exec: capabilities?.exec ?? null,
			pty: capabilities?.pty ?? null,
		},
		stats: stats ?? null,
		boot: {
			startedAt: bootStartedAt > 0 ? bootStartedAt : null,
			runningAt: bootRunningAt ?? null,
			stages: bootTrace,
		},
		counters: { ...pageCounters },
		persistence: current?.persistence ?? null,
		disk: disk ? { generation: disk.gen, identity: disk.identity } : null,
		snapshot: snapshotDiagnostics(),
		presenter: {
			requested: webgpuRequested,
			backend: displayBackend,
			state: presenterState,
			active: presenter?.active ?? false,
			reason: presenterReason ?? null,
			format: presenter?.format ?? null,
			adapter: presenter?.adapter ?? null,
			stats: presenter?.stats ?? null,
		},
		sharedFolder: sharedFolderStatus
			? { backend: sharedFolderStatus.backend, notice: sharedFolderStatus.notice }
			: null,
		trust,
		image:
			imageName || imageSigner
				? {
						name: imageName ?? null,
						signer: imageSigner
							? {
									present: imageSigner.present,
									trusted: Boolean(imageSigner.trustedName),
									name: imageSigner.trustedName ?? null,
									fingerprint: imageSigner.fingerprint ?? null,
								}
							: null,
						integrity: imageIntegrity ?? null,
					}
				: null,
		environment: environmentDiagnostics(),
		error: lastFailure ?? null,
	});
}

let currentDiagnostics: WebMachineDiagnostics | undefined;
let diagnosticsRefreshToken = 0;

function diagnosticsValue(value: unknown): string {
	if (value === null || value === undefined) return "—";
	if (typeof value === "boolean") return value ? "yes" : "no";
	if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : "—";
	return String(value);
}

interface DiagnosticsRowSpec {
	key: string;
	label: string;
	value: unknown;
}

function diagnosticsSection(section: string, title: string, rows: DiagnosticsRowSpec[]): HTMLElement {
	const element = document.createElement("section");
	element.className = "diagnostics-section";
	element.dataset.testid = "diagnostics-section";
	element.dataset.section = section;
	const heading = document.createElement("h3");
	heading.textContent = title;
	const grid = document.createElement("div");
	grid.className = "diagnostics-grid";
	for (const row of rows) {
		const line = document.createElement("div");
		line.className = "diagnostics-row";
		line.dataset.testid = "diagnostics-row";
		line.dataset.key = row.key;
		const label = document.createElement("span");
		label.className = "diagnostics-label";
		label.textContent = row.label;
		const value = document.createElement("code");
		value.className = "diagnostics-value";
		value.dataset.testid = "diagnostics-value";
		value.textContent = diagnosticsValue(row.value);
		line.append(label, value);
		grid.append(line);
	}
	element.append(heading, grid);
	return element;
}

function renderDiagnostics(report: WebMachineDiagnostics): void {
	const bootStageNames = report.boot.stages.map((stage) => stage.stage);
	const jit = report.machine.stats?.jit;
	const adapter = report.presenter.adapter;
	const adapterLabel =
		adapter.vendor || adapter.architecture
			? [adapter.vendor, adapter.architecture, adapter.device].filter(Boolean).join(" · ")
			: null;
	const signer = report.image?.signer;
	const signerLabel = !report.image
		? null
		: signer?.present
			? signer.trusted
				? `signed · trusted (${signer.name ?? "—"}) · ${signer.fingerprintPrefix ?? "—"}`
				: `signed · untrusted · ${signer.fingerprintPrefix ?? "—"}`
			: "unsigned";
	const integrity = report.image?.integrity;

	const sections: HTMLElement[] = [
		diagnosticsSection("app", "app", [
			{ key: "app.version", label: "version", value: report.app.version },
			{ key: "app.backend", label: "backend", value: report.app.backend },
			{ key: "app.guestArch", label: "guest arch", value: report.app.guestArch },
			{ key: "app.state", label: "state", value: report.app.state },
			{ key: "app.source", label: "source", value: report.app.source },
		]),
		diagnosticsSection("capabilities", "capabilities", [
			{ key: "capabilities.cpus", label: "cpus", value: report.capabilities.cpus },
			{
				key: "capabilities.memoryMiB",
				label: "memory",
				value: report.capabilities.memoryMiB === null ? null : `${report.capabilities.memoryMiB} MiB`,
			},
			{ key: "capabilities.persistence", label: "persistence", value: report.capabilities.persistence },
			{ key: "capabilities.snapshots", label: "snapshots", value: report.capabilities.snapshots },
			{ key: "capabilities.snapshotCompression", label: "snapshot gzip", value: report.capabilities.snapshotCompression },
			{ key: "capabilities.integrity", label: "image integrity", value: report.capabilities.integrity },
			{ key: "capabilities.graphics", label: "graphics", value: report.capabilities.graphics },
			{ key: "capabilities.network", label: "network", value: report.capabilities.network },
		]),
		diagnosticsSection("boot", "boot", [
			{
				key: "boot.durationMs",
				label: "boot time",
				value: report.boot.durationMs === null ? null : `${Math.round(report.boot.durationMs)} ms`,
			},
			{
				key: "boot.stages",
				label: "stages",
				value: bootStageNames.length > 0 ? bootStageNames.join(" → ") : null,
			},
		]),
		diagnosticsSection("machine", "machine", [
			{
				key: "machine.uptimeMs",
				label: "uptime",
				value: report.machine.uptimeMs === null ? null : `${Math.round(report.machine.uptimeMs)} ms`,
			},
			{ key: "machine.stats.cpus", label: "stats cpus", value: report.machine.stats?.cpus ?? null },
			{
				key: "machine.stats.compileMs",
				label: "kernel compile",
				value:
					report.machine.stats?.compileMs === null || report.machine.stats?.compileMs === undefined
						? null
						: `${report.machine.stats.compileMs.toFixed(1)} ms`,
			},
			{ key: "machine.stats.switches", label: "switches", value: report.machine.stats?.switches ?? null },
			{ key: "machine.stats.idles", label: "idles", value: report.machine.stats?.idles ?? null },
			{ key: "machine.stats.yields", label: "yields", value: report.machine.stats?.yields ?? null },
			{
				key: "machine.jit",
				label: "jit",
				value: jit ? `${jit.enabled ? "on" : "off"} · ${jit.compiled ?? 0} compiled · ${jit.failed ?? 0} failed` : null,
			},
			{
				key: "machine.console",
				label: "console",
				value:
					report.machine.console.bytes === null
						? null
						: `${report.machine.console.bytes} bytes · ${report.machine.console.chunks ?? 0} chunks`,
			},
			{ key: "machine.exec.calls", label: "exec calls", value: report.machine.exec.calls },
		]),
		diagnosticsSection("persistence", "persistence", [
			{ key: "persistence.enabled", label: "enabled", value: report.persistence.enabled },
			{ key: "persistence.kind", label: "kind", value: report.persistence.kind },
			{ key: "persistence.snapshot", label: "snapshot capable", value: report.persistence.snapshot },
			{ key: "persistence.notice", label: "notice", value: report.persistence.notice },
			{ key: "persistence.disk.generation", label: "disk generation", value: report.persistence.disk.generation },
			{ key: "persistence.disk.identity", label: "disk identity", value: report.persistence.disk.identity },
		]),
		diagnosticsSection("snapshot", "saved snapshot", [
			{ key: "snapshot.state", label: "state", value: report.snapshot.state },
			{ key: "snapshot.format", label: "format", value: report.snapshot.format },
			{ key: "snapshot.chunks", label: "chunks", value: report.snapshot.chunks },
			{
				key: "snapshot.containerBytes",
				label: "container bytes",
				value: report.snapshot.containerBytes,
			},
			{ key: "snapshot.bytes", label: "bytes", value: report.snapshot.bytes },
			{ key: "snapshot.createdAt", label: "created", value: report.snapshot.createdAt },
			{ key: "snapshot.diskGen", label: "disk gen", value: report.snapshot.diskGen },
		]),
		diagnosticsSection("presenter", "display", [
			{ key: "presenter.state", label: "presenter", value: report.presenter.state },
			{ key: "presenter.backend", label: "backend", value: report.presenter.backend },
			{ key: "presenter.active", label: "active", value: report.presenter.active },
			{ key: "presenter.format", label: "format", value: report.presenter.format },
			{ key: "presenter.adapter", label: "adapter", value: adapterLabel },
			{ key: "presenter.frames", label: "frames", value: report.presenter.stats?.frames ?? null },
			{ key: "presenter.reason", label: "reason", value: report.presenter.reason },
		]),
		diagnosticsSection("sharedFolder", "shared folder", [
			{ key: "sharedFolder.backend", label: "backend", value: report.sharedFolder.backend },
			{ key: "sharedFolder.durable", label: "durable", value: report.sharedFolder.durable },
			{ key: "sharedFolder.notice", label: "notice", value: report.sharedFolder.notice },
		]),
		diagnosticsSection("trust", "trust & image", [
			{ key: "trust.available", label: "trust store", value: report.trust.available },
			{ key: "trust.keys", label: "trusted keys", value: report.trust.keys },
			{ key: "image.name", label: "image", value: report.image?.name ?? null },
			{ key: "image.signer", label: "signer", value: signerLabel },
			{
				key: "image.integrity",
				label: "integrity",
				value: integrity
					? `${integrity.layers ?? "—"} layers · ${integrity.bytes ?? "—"} bytes · ${integrity.verified ? "verified" : "unverified"}`
					: null,
			},
		]),
		diagnosticsSection("environment", "environment", [
			{ key: "environment.crossOriginIsolated", label: "cross-origin isolated", value: report.environment.crossOriginIsolated },
			{ key: "environment.jspi", label: "jspi", value: report.environment.jspi },
			{ key: "environment.indexedDB", label: "indexeddb", value: report.environment.indexedDB },
			{ key: "environment.opfs", label: "opfs", value: report.environment.opfs },
			{ key: "environment.hardwareConcurrency", label: "hardware threads", value: report.environment.hardwareConcurrency },
			{ key: "environment.webgpu", label: "webgpu", value: report.environment.webgpu },
			{
				key: "environment.persistentStorage",
				label: "persistent storage",
				value:
					report.environment.persistentStorage.supported === null
						? null
						: report.environment.persistentStorage.persisted
							? "persistent"
							: "best-effort",
			},
			{
				key: "environment.storageQuota",
				label: "storage quota",
				value:
					report.environment.persistentStorage.quotaBytes === null
						? null
						: `${report.environment.persistentStorage.quotaBytes} bytes · ${report.environment.persistentStorage.usageBytes ?? 0} used`,
			},
			{ key: "environment.userAgent", label: "user agent", value: report.environment.userAgent },
		]),
		diagnosticsSection("error", "last failure", [
			{ key: "error.code", label: "code", value: report.error?.code ?? "none" },
			{ key: "error.where", label: "where", value: report.error?.where ?? null },
			{ key: "error.message", label: "message", value: report.error?.message ?? null },
			{ key: "error.at", label: "at", value: report.error?.at ?? null },
			...(report.error?.stage ? [{ key: "error.stage", label: "stage", value: report.error.stage }] : []),
		]),
	];
	diagnosticsBody.replaceChildren(...sections);
}

function diagnosticsJson(): string | undefined {
	return currentDiagnostics ? JSON.stringify(currentDiagnostics, null, 2) : undefined;
}

async function refreshDiagnostics(): Promise<void> {
	const token = ++diagnosticsRefreshToken;
	diagnosticsStatus.textContent = "collecting…";
	// The fallback textarea holds the previous document; renderDiagnostics
	// replaces the document below, so do not leave stale JSON selectable.
	diagnosticsCopyFallback.hidden = true;
	delete diagnosticsStatus.dataset.method;
	diagnosticsCopyText.value = "";
	try {
		const report = await collectDiagnostics();
		if (token !== diagnosticsRefreshToken) return;
		currentDiagnostics = report;
		renderDiagnostics(report);
		diagnosticsStatus.textContent = `refreshed ${new Date(report.generatedAt).toLocaleTimeString()}`;
	} catch (error) {
		if (token !== diagnosticsRefreshToken) return;
		diagnosticsStatus.textContent = `could not collect diagnostics: ${
			error instanceof Error ? error.message : String(error)
		}`;
	}
}

async function copyDiagnostics(): Promise<void> {
	const json = diagnosticsJson();
	if (!json) {
		diagnosticsStatus.textContent = "nothing to copy yet; refresh first";
		return;
	}
	diagnosticsStatus.dataset.method = "clipboard";
	try {
		// Async Clipboard is optional and needs a permission/user gesture in
		// some engines; a rejection must not leave the user without the JSON.
		await navigator.clipboard.writeText(json);
		diagnosticsCopyFallback.hidden = true;
		diagnosticsStatus.textContent = "copied diagnostics JSON";
	} catch {
		// Keep a visible, selectable copy in the drawer. execCommand("copy")
		// may still work from the click gesture, but never rely on its answer:
		// the textarea stays so the user can copy manually.
		diagnosticsStatus.dataset.method = "selection";
		diagnosticsCopyText.value = json;
		diagnosticsCopyFallback.hidden = false;
		diagnosticsCopyText.focus();
		diagnosticsCopyText.select();
		let copied = false;
		try {
			copied = document.execCommand("copy");
		} catch {
			copied = false;
		}
		diagnosticsStatus.textContent = copied
			? "copied diagnostics JSON (selection fallback)"
			: "copy not available; select the JSON or download instead";
		if (!copied) diagnosticsStatus.dataset.method = "none";
	}
}

function downloadDiagnostics(): void {
	const json = diagnosticsJson();
	if (!json) {
		diagnosticsStatus.textContent = "nothing to download yet; refresh first";
		return;
	}
	const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = "webmachine-diagnostics.json";
	anchor.click();
	window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
	diagnosticsStatus.textContent = "downloaded webmachine-diagnostics.json";
}

function openDiagnostics(): void {
	if (!diagnosticsPanel.open) diagnosticsPanel.showModal();
	void refreshDiagnostics();
}

function recordBootProgress(progress: BootProgress): void {
	showBootProgress(progress);
	const last = bootTrace[bootTrace.length - 1];
	if (last?.stage === progress.stage) return;
	bootTrace.push({
		stage: progress.stage,
		atMs: bootStartedAt > 0 ? performance.now() - bootStartedAt : 0,
		...(progress.loadedBytes !== undefined ? { loadedBytes: progress.loadedBytes } : {}),
		...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
	});
	if (bootTrace.length > 24) bootTrace.shift();
}

diagnosticsOpen.addEventListener("click", openDiagnostics);
diagnosticsClose.addEventListener("click", () => diagnosticsPanel.close());
diagnosticsRefresh.addEventListener("click", () => void refreshDiagnostics());
diagnosticsCopy.addEventListener("click", () => void copyDiagnostics());
diagnosticsDownload.addEventListener("click", downloadDiagnostics);
diagnosticsPanel.addEventListener("close", () => {
	diagnosticsOpen.focus();
});

function attachMachine(created: WebMachine): void {
	machine = created;
	pageCounters.consoleBytes = 0;
	pageCounters.consoleChunks = 0;
	pageCounters.execCalls = 0;
	const history = created.consoleText();
	countConsoleText(history);
	terminal.write(history);
	created.onOutput((text) => {
		countConsoleText(text);
		terminal.write(text);
	});
	instrumentExecCounter(created);
	created.on("state", (state) => {
		if (machine !== created) return;
		setState(state);
		if (state === "stopped" && suspendRequested && stateLabel) stateLabel.textContent = "suspended";
		if (state === "running") {
			hideBootProgress();
			performance.mark("wm-running");
		}
	});
	created.on("display", (mode) => {
		if (machine === created) onDisplayMode(mode);
	});
	created.on("exit", (exit) => {
		if (machine !== created || suspendRequested) return;
		terminal.write(`\r\n\x1b[38;5;245m[machine exited: ${exit.kind ?? "halt"} ${exit.code}]\x1b[0m\r\n`);
	});

	demoBtn.hidden = !created.kernel.distro;
	filesBtn.hidden = created.spec.worker;
	if (created.spec.worker) toggleFiles(false);
	if (created.displayMode) onDisplayMode(created.displayMode);

	const suspendable =
		!currentWisp && (!created.persistence.enabled || created.persistence.snapshot === true);
	suspendBtn.hidden = !suspendable;
	suspendBtn.textContent = "suspend";
	suspendBtn.disabled = false;
	resumeSavedBtn.hidden = !savedSnapshot || !savedSnapshotAvailable(savedSnapshot);
	resumeSavedBtn.disabled = false;
	webgpuBtn.hidden = !navigator.gpu || webgpuRequested;

	setState(created.state);
	hideBootProgress();
	if (activeTab === "display") activeCanvas().focus();
	else terminal.focus();
	terminal.scrollToBottom();

	const persistence = created.persistence;
	if (persistence.notice) toast(`persistence unavailable: ${persistence.notice}`);
	else if (persistence.enabled && persistence.snapshot === false) {
		toast("suspend is unavailable with this persistent disk: the SDK does not hold it to verify the snapshot");
	}
	if (glRequested) {
		if (!created.gl) {
			toast("guest GL was requested but this backend has no GL host (Node, or no WebGL2); the machine runs without it");
		} else if (created.gl.state === "failed") {
			toast(`guest GL unavailable: ${created.gl.error ?? "the renderer failed to load"}`);
		}
	}
	updateStats();

	window.__webmachine = {
		machine: created,
		WebMachine,
		version: VERSION,
		workFs,
		sharedFolder: {
			get backend() {
				return sharedFolder?.status.backend ?? "memory";
			},
			get notice() {
				return sharedFolder?.status.notice;
			},
			get coordination() {
				return sharedFolder?.status.coordination ?? "none";
			},
			get presence() {
				return sharedFolder?.status.presence ?? "none";
			},
			get tabs() {
				return sharedFolder?.status.tabs ?? 1;
			},
			get otherTabs() {
				return sharedFolder?.status.otherTabs ?? false;
			},
			get peerBusy() {
				return sharedFolder?.status.peerBusy ?? false;
			},
			get status() {
				return sharedFolder ? { ...sharedFolder.status } : undefined;
			},
			refresh: async () => {
				const folder = await readyFolder();
				return folder ? folder.refresh() : false;
			},
			list: async (path = "/") => {
				const folder = await readyFolder();
				if (!folder) throw new Error("shared folder is not open");
				return folder.list(path);
			},
			read: async (path: string) => {
				const folder = await readyFolder();
				if (!folder) throw new Error("shared folder is not open");
				return folder.read(path);
			},
			write: async (path: string, bytes: Uint8Array) => {
				const folder = await readyFolder();
				if (!folder) throw new Error("shared folder is not open");
				return folder.write(path, bytes);
			},
			mkdir: async (path: string) => {
				const folder = await readyFolder();
				if (!folder) throw new Error("shared folder is not open");
				return folder.mkdir(path);
			},
			remove: async (path: string) => {
				const folder = await readyFolder();
				if (!folder) throw new Error("shared folder is not open");
				return folder.remove(path);
			},
			flush: async () => {
				const folder = await readyFolder();
				if (folder) await folder.flush();
			},
		},
		display: {
			info: displayInfo,
			verify: verifyWebGpu,
			verify2d,
			bench: benchDisplay,
			benchDamage,
			benchSynthetic,
			damageProbe,
			presentSameFrame,
			loseDevice: loseWebGpuDevice,
		},
	};
}

function restoreSpec(persistent = false, disk?: CowDisk, origin?: MachineOrigin, runtime: MachineRuntime = {}) {
	// A session known to be image-free must not be handed a later image's disk.
	const distroDisk = origin?.kind === "builtin" ? undefined : imageDisk;
	return {
		display: displayRequested,
		sound: params.get("sound") === "0" ? false : audio,
		network: "none" as const,
		...(runtime.worker ? {} : { mounts: { "/mnt/work": workFs } }),
		...(runtime.worker ? { worker: true } : {}),
		...(runtime.cpus && runtime.cpus > 1 ? { cpus: runtime.cpus } : {}),
		...(runtime.kernelUrl ? { kernelUrl: runtime.kernelUrl } : {}),
		...(glRequested ? { gl: true } : {}),
		...(gpuRequested ? { gpu: true } : {}),
		...(distroDisk ? { distroDisk } : currentDistroUrl ? { distroUrl: currentDistroUrl } : {}),
		...(persistent ? { persistence: true } : {}),
		...(disk ? { dataDisk: disk } : {}),
	};
}

async function toggleSuspend(): Promise<void> {
	if (suspended) return resumeMachine();
	const current = machine;
	if (!current || current.state !== "running") return;
	if (current.persistence.enabled && current.persistence.snapshot !== true) {
		toast(
			`suspend is unavailable with this persistent disk: ${current.persistence.notice ?? "the SDK does not hold it to verify the snapshot"}`,
		);
		return;
	}
	if (current.gpu?.scanout || current.gpu?.scanoutLost) {
		// Its textures live in this page's WebGL2 context, which a snapshot
		// cannot hold. The backend refuses too; this says what to do about it.
		toast("suspend is unavailable while a guest GL program has the display: quit it first");
		return;
	}
	suspendBtn.disabled = true;
	// The guest is held while it is stored; restarting it now would race that.
	restartBtn.disabled = true;
	resetBtn.disabled = true;
	suspendRequested = true;
	try {
		const disk = current.dataDisk;
		const persistent = current.persistence.enabled;
		const origin = machineOrigins.get(current);
		const runtime = runtimeOf(current);
		const held = { persistent, runtime, ...(disk ? { disk } : {}), ...(origin ? { origin } : {}) };
		let info: NonNullable<Window["__wmSuspend"]>;
		let durable = true;
		try {
			const stored = await suspendToStore(current);
			info = stored.info;
			savedSnapshot = stored.saved;
			suspended = { ...held, release: stored.release, restore: () => restoreSaved(stored.saved, disk) };
		} catch (error) {
			// The guest is held until the snapshot is stored, so a full or broken
			// store leaves it running and it can still be suspended in memory.
			if (current.state !== "running") throw error;
			console.error("[webmachine] durable snapshot", error);
			durable = false;
			const memory = await suspendToMemory(current);
			info = memory.info;
			suspended = {
				...held,
				inMemory: { bytes: info.bytes, compressed: info.compressed },
				restore: memory.restore,
			};
			// The persistent disk moved past any older stored snapshot of it.
			if (persistent && savedSnapshot) await deleteSavedSnapshot();
		}
		window.__wmSuspend = info;
		if (machine === current) machine = undefined;
		setState("stopped");
		if (stateLabel) stateLabel.textContent = "suspended";
		stopDisplayLoop();
		setTab("tty");
		suspendBtn.hidden = false;
		suspendBtn.textContent = "resume";
		suspendBtn.disabled = false;
		resumeSavedBtn.hidden = !savedSnapshot;
		toast(durable ? "machine suspended; it can be resumed after a reload" : "machine suspended in memory only");
	} catch (error) {
		recordFailure(error, "suspend");
		toast(`suspend failed: ${error instanceof Error ? error.message : String(error)}`);
		suspendBtn.disabled = false;
		setState(current.state);
	} finally {
		hideBootProgress();
		suspendRequested = false;
	}
}

async function resumeMachine(): Promise<void> {
	const held = suspended;
	if (!held) return;
	suspendBtn.disabled = true;
	resumeSavedBtn.disabled = true;
	try {
		const refusal = await savedTrustRefusal(held.origin);
		if (refusal) throw new Error(refusal);
		const created = await held.restore(restoreSpec(held.persistent, held.disk, held.origin, held.runtime));
		if (held.origin) machineOrigins.set(created, held.origin);
		suspended = undefined;
		held.release?.();
		// The guest writes to its persistent disk from here on, so the stored
		// snapshot can no longer match it. One without a disk stays valid.
		if (held.persistent && savedSnapshot) await deleteSavedSnapshot();
		attachMachine(created);
		terminal.write("\r\n\x1b[38;5;150m[resumed]\x1b[0m\r\n");
		toast("machine resumed");
	} catch (error) {
		recordFailure(error, "resume");
		toast(`resume failed: ${error instanceof Error ? error.message : String(error)}`);
		suspendBtn.disabled = false;
		suspendBtn.textContent = "resume";
		console.error("[webmachine] resume", error);
	} finally {
		hideBootProgress();
		resumeSavedBtn.disabled = false;
	}
}

/** Forget the in-session suspend and close the disk it kept open. */
async function dropSuspended(): Promise<void> {
	const disk = suspended?.disk;
	suspended?.release?.();
	suspended = undefined;
	await Promise.resolve(disk?.store?.close?.()).catch(() => undefined);
}

async function resumeSaved(): Promise<void> {
	const saved = savedSnapshot;
	if (!saved) return;
	if (!savedSnapshotAvailable(saved)) {
		toast(
			saved.persistence
				? "this saved session needs its persistent disk; open with ?persist=1"
				: "this saved session was taken with an in-memory disk; open with ?persist=0",
		);
		return;
	}
	resumeSavedBtn.disabled = true;
	try {
		// Refuse before anything is stopped or dropped; the snapshot stays.
		const refusal = (await savedTrustRefusal(saved.origin)) ?? missingImage(saved.origin, loadedOrigin());
		if (refusal) throw new Error(refusal);
		if (machine) {
			await machine.stop().catch(() => undefined);
			await machine.closeDataDisk().catch(() => undefined);
			machine = undefined;
		}
		await dropSuspended();
		const created = await restoreSaved(saved);
		if (saved.origin) machineOrigins.set(created, saved.origin);
		await deleteSavedSnapshot();
		attachMachine(created);
		resumeSavedBtn.hidden = true;
		terminal.write("\r\n\x1b[38;5;150m[resumed saved session]\x1b[0m\r\n");
		toast("saved session resumed");
	} catch (error) {
		recordFailure(error, "resume-saved");
		toast(`resume saved failed: ${error instanceof Error ? error.message : String(error)}`);
		console.error("[webmachine] resume saved", error);
	} finally {
		hideBootProgress();
		resumeSavedBtn.disabled = false;
	}
}

/**
 * A saved session whose snapshot includes the persistent disk must be
 * resumed before anything boots with that disk: a boot writes to it and
 * advances its generation, after which Unkernel rightly refuses the
 * snapshot. Offer the resume instead of auto-booting over it.
 */
async function showSavedSession(): Promise<void> {
	const saved = savedSnapshot;
	if (!saved) {
		await start();
		return;
	}
	currentDistroUrl = await resolveDistro();
	if (!savedSnapshotAvailable(saved)) {
		toast("the saved session cannot be resumed with this page's options; starting a fresh machine");
		await deleteSavedSnapshot();
		await start();
		return;
	}
	hideBootProgress();
	setState("stopped");
	if (stateLabel) stateLabel.textContent = "suspended";
	sourceEl.textContent = currentDistroUrl ? `${currentDistroUrl.split("/").pop() ?? "distro"} · saved session` : "saved session";
	resumeSavedBtn.hidden = false;
	resumeSavedBtn.disabled = false;
	toast("a saved session with its persistent disk is ready to resume");
}

async function start(): Promise<void> {
	if (booting) return;
	booting = true;
	const refusal = await imageTrustRefusal();
	if (refusal) {
		booting = false;
		toast(refusal);
		return;
	}
	// A file opened while this boot is in progress must not change what it boots.
	const bootDisk = imageDisk;
	const origin = loadedOrigin();
	const gen = ++generation;
	bootStartedAt = performance.now();
	bootRunningAt = undefined;
	bootTrace = [];
	pageCounters.consoleBytes = 0;
	pageCounters.consoleChunks = 0;
	pageCounters.execCalls = 0;

	errorEl.hidden = true;
	showBootProgress({ stage: "boot" });
	setState("booting");
	resetDisplay();
	await dropSuspended();
	// Booting the persistent disk writes to it, so a snapshot of the same
	// store can no longer match. Do not leave a button that must fail.
	if (savedSnapshot?.persistence && params.get("persist") !== "0") {
		await deleteSavedSnapshot();
	}
	suspendBtn.hidden = true;
	suspendBtn.textContent = "suspend";
	resumeSavedBtn.hidden = true;
	terminal.reset();
	terminal.write(`\x1b[38;5;150mwebmachine\x1b[0m \x1b[38;5;245mv${VERSION} · unkernel backend · aarch64\x1b[0m\r\n\r\n`);

	try {
		if (machine) {
			await machine.shutdown().catch(() => machine?.stop().catch(() => undefined));
			await machine.closeDataDisk().catch(() => undefined);
			machine = undefined;
		}
		if (gen !== generation) return;

		const distroUrl = bootDisk ? undefined : await resolveDistro();
		currentDistroUrl = distroUrl;
		const memoryMiB = Number(params.get("mem") ?? imageMemoryMiB ?? 256);
		const wispUrl = params.get("wisp") ?? undefined;
		currentWisp = Boolean(wispUrl);
		const requestedCpus = Number(params.get("cpus") ?? 1);
		let cpus = Number.isInteger(requestedCpus) && requestedCpus > 1 ? Math.min(requestedCpus, 8) : 1;
		let kernelUrl: string | undefined;
		if (cpus > 1) {
			kernelUrl = await resolveSmpKernel();
			if (!kernelUrl) {
				cpus = 1;
				toast("SMP kernel missing; run `pnpm setup:smp`. Booting with one CPU.");
			}
		}
		const source = imageName
			? `image: ${imageName}`
			: distroUrl
				? distroUrl.split("/").pop() ?? "distro"
				: "base shell (busybox)";
		sourceEl.textContent = cpus > 1 ? `${source} · ${cpus} cpu` : source;
		const workerMode = params.get("worker") === "1" || cpus > 1;
		if (params.get("persist") !== "0" && !workerMode) {
			// IndexedDB is evictable without this request; record the answer in
			// diagnostics rather than promising durability we do not have.
			persistentStorage = await requestPersistentStorage();
			if (!persistentStorage.persisted) {
				console.warn("[webmachine] persistent storage was not granted; the disk may be evicted", persistentStorage);
			}
		}
		const created = await bootMachine(
			{
				memoryMiB: Number.isFinite(memoryMiB) ? memoryMiB : 256,
				network: wispUrl ? "wisp" : "none",
				...(wispUrl ? { wispUrl } : {}),
				jit: params.get("jit") !== "0",
				worker: workerMode,
				cpus,
				// Worker-mode machines have no 9p mount: the Fs handlers and the
				// MemoryFs live on this thread, and the SDK does not transfer an
				// Fs into a worker. The shared-files button is hidden there; see
				// STATUS.md and ADR-0010.
				...(workerMode ? {} : { mounts: { "/mnt/work": workFs } }),
				...(kernelUrl ? { kernelUrl } : {}),
				...(bootDisk ? { distroDisk: bootDisk } : { distroUrl }),
				persistence: params.get("persist") !== "0",
				...(Number(params.get("disk")) > 0 ? { persistenceSizeMiB: Number(params.get("disk")) * 1024 } : {}),
				display: displayRequested,
				sound: params.get("sound") === "0" ? false : audio,
				...(glRequested ? { gl: true } : {}),
				...(gpuRequested ? { gpu: true } : {}),
			},
			{ onProgress: recordBootProgress },
		);

		if (gen !== generation) {
			await created.stop().catch(() => undefined);
			return;
		}

		machineOrigins.set(created, origin);
		attachMachine(created);
		bootRunningAt = performance.now();
		window.__wmTimings = {
			bootStart: bootStartedAt,
			running: bootRunningAt,
		};
	} catch (error) {
		if (gen !== generation) return;
		machine = undefined;
		recordFailure(error, "boot");
		setState("failed");
		sourceEl.textContent = "failed";
		showError(error);
	} finally {
		booting = false;
	}
}

terminal.onData((data) => {
	machine?.write(data);
});

terminal.onResize(({ cols, rows }) => {
	machine?.resize(cols, rows);
});

// Fit on the next frame, not inside the observer callback: fit.fit() changes
// the terminal element's size, and resizing an observed element synchronously
// makes WebKit report "ResizeObserver loop completed with undelivered
// notifications" as a page error.
let resizeFrame = 0;
const resizeObserver = new ResizeObserver(() => {
	if (resizeFrame) return;
	resizeFrame = requestAnimationFrame(() => {
		resizeFrame = 0;
		try {
			fit.fit();
			if (machine) machine.resize(terminal.cols, terminal.rows);
		} catch {
			// The terminal can be mid-teardown during a resize; ignore.
		}
	});
});
resizeObserver.observe(terminalEl);

restartBtn.addEventListener("click", () => void start());
retryBtn.addEventListener("click", () => void start());
suspendBtn.addEventListener("click", () => void toggleSuspend());
resumeSavedBtn.addEventListener("click", () => void resumeSaved());
webgpuBtn.addEventListener("click", () => enableWebGpu());
filesBtn.addEventListener("click", () => toggleFiles());
imageBtn.addEventListener("click", () => imageInput.click());
imageInput.addEventListener("change", async () => {
	const file = imageInput.files?.[0];
	imageInput.value = "";
	if (!file) return;
	try {
		toast(`reading ${file.name}…`);
		let trustedKeys: TrustedKey[] = [];
		const store = await readyTrustStore();
		if (store) {
			try {
				trustedKeys = await store.list();
			} catch (error) {
				toast(`trust store unavailable: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const image = await openWmiContainer(new Uint8Array(await file.arrayBuffer()), {
			trustedKeys,
			requireTrusted,
		});
		imageDisk = image.distro.disk;
		imageName = image.manifest.name;
		imageMemoryMiB = image.manifest.machine.memoryMiB;
		imageSigner = image.signer;
		imageIntegrity = {
			layers: image.manifest.layers.length,
			bytes: image.manifest.layers.reduce((total, layer) => total + layer.size, 0),
			verified: true,
			roles: [...new Set(image.manifest.layers.map((layer) => layer.role))],
		};
		await updateSignerBadge();
		await updateSignerPanel();
		toast(`loaded ${imageName} (${image.manifest.machine.arch}); booting`);
		await start();
	} catch (error) {
		recordFailure(error, "image-upload");
		toast(`image rejected: ${error instanceof Error ? error.message : String(error)}`);
		console.error("[webmachine] image", error);
	}
});
filesClose.addEventListener("click", () => toggleFiles(false));
filesUpload.addEventListener("click", () => fileInput.click());
filesUploadFolder.addEventListener("click", () => folderInput.click());
fileInput.addEventListener("change", () => {
	const items = [...(fileInput.files ?? [])].map((file) => ({ file, relative: file.name }));
	fileInput.value = "";
	void uploadItems(items);
});
folderInput.addEventListener("change", () => {
	const items = [...(folderInput.files ?? [])].map((file) => ({ file, relative: relativeName(file) }));
	folderInput.value = "";
	void uploadItems(items);
});
filesMkdir.addEventListener("submit", (event) => {
	event.preventDefault();
	const name = filesMkdirName.value;
	if (!name) return;
	void (async () => {
		const folder = await readyFolder();
		if (!folder) {
			toast("the shared folder is still opening");
			return;
		}
		try {
			const target = joinSharedPath(currentDir, name);
			const result = await folder.mkdir(folderArgument(target));
			filesMkdirName.value = "";
			await refreshFiles();
			if (result.persisted) toast(`created /mnt/work${target}`);
			else toast(`created /mnt/work${target} but it is not durable: ${result.error ?? "write failed"}`);
		} catch (error) {
			toast(`could not create folder: ${error instanceof Error ? error.message : String(error)}`);
		}
	})();
});
filesPanel.addEventListener("dragover", (event) => {
	event.preventDefault();
	if (!filesDropActive) {
		filesDropActive = true;
		filesPanel.dataset.drop = "true";
	}
});
filesPanel.addEventListener("dragleave", (event) => {
	if (event.relatedTarget && filesPanel.contains(event.relatedTarget as Node)) return;
	filesDropActive = false;
	filesPanel.dataset.drop = "false";
});
filesPanel.addEventListener("drop", (event) => {
	event.preventDefault();
	filesDropActive = false;
	filesPanel.dataset.drop = "false";
	const transfer = event.dataTransfer;
	if (!transfer) return;
	const entries = [...transfer.items]
		.map((item) => item.webkitGetAsEntry())
		.filter((entry): entry is FileSystemEntry => entry !== null);
	void (async () => {
		if (entries.length > 0) {
			const items: UploadItem[] = [];
			for (const entry of entries) await collectDropEntry(entry, "", items);
			await uploadItems(items);
		} else if (transfer.files.length > 0) {
			await uploadItems([...transfer.files].map((file) => ({ file, relative: file.name })));
		}
	})();
});
demoBtn.addEventListener("click", () => {
	if (!machine) return;
	audio.resume();
	machine.write("glimmer\n");
});
window.addEventListener("pointerdown", () => audio.resume(), { passive: true });
window.addEventListener("keydown", () => audio.resume(), { passive: true });
ttyTab.addEventListener("click", () => setTab("tty"));
displayTab.addEventListener("click", () => setTab("display"));

function forwardKey(event: KeyboardEvent, down: boolean): void {
	if (activeTab !== "display" || !machine?.input) return;
	const code = domCodeToLinux(event.code);
	if (!code) return;
	event.preventDefault();
	machine.input.key(code, down);
}

window.addEventListener("keydown", (event) => forwardKey(event, true));
window.addEventListener("keyup", (event) => forwardKey(event, false));
window.addEventListener("blur", () => machine?.input?.releaseAll());

function bindCanvasInput(element: HTMLCanvasElement): void {
	element.addEventListener("pointermove", (event) => {
		const input = machine?.input;
		if (!input || activeTab !== "display" || element.hidden) return;
		if (input.tabletOpen) {
			const rect = element.getBoundingClientRect();
			input.moveTo((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
		} else {
			input.move(event.movementX, event.movementY);
		}
	});

	element.addEventListener("pointerdown", (event) => {
		const input = machine?.input;
		if (!input || element.hidden) return;
		element.focus();
		element.setPointerCapture(event.pointerId);
		const button = event.button === 2 ? BTN_RIGHT : event.button === 1 ? BTN_MIDDLE : BTN_LEFT;
		if (input.tabletOpen) input.tabletButton(button, true);
		else input.button(button, true);
		event.preventDefault();
	});

	element.addEventListener("pointerup", (event) => {
		const input = machine?.input;
		if (!input || element.hidden) return;
		const button = event.button === 2 ? BTN_RIGHT : event.button === 1 ? BTN_MIDDLE : BTN_LEFT;
		if (input.tabletOpen) input.tabletButton(button, false);
		else input.button(button, false);
	});

	element.addEventListener(
		"wheel",
		(event) => {
			const input = machine?.input;
			if (!input || element.hidden) return;
			event.preventDefault();
			const clicks = Math.sign(-event.deltaY);
			if (input.tabletOpen) input.tabletWheel(clicks);
			else input.wheel(clicks);
		},
		{ passive: false },
	);

	element.addEventListener("contextmenu", (event) => event.preventDefault());
}

bindCanvasInput(canvas);
bindCanvasInput(webgpuCanvas);
resetBtn.addEventListener("click", async () => {
	resetBtn.disabled = true;
	try {
		// Do not clear the disk under a machine that will not be rebooted.
		const refusal = await imageTrustRefusal();
		if (refusal) {
			toast(refusal);
			return;
		}
		const { resetDataDisk } = await import("unkernel/web");
		await resetDataDisk();
		toast("persistent disk cleared; rebooting");
		await start();
	} catch (error) {
		toast(error instanceof Error ? error.message : String(error));
	} finally {
		resetBtn.disabled = false;
	}
});

window.addEventListener("pagehide", () => {
	void machine?.stop().catch(() => undefined);
	void audio.close().catch(() => undefined);
});

setState("booting");
sharedFolderReady = initSharedFolder();
void Promise.all([sharedFolderReady, loadSavedSnapshot()]).finally(() => {
	if (savedSnapshot?.persistence && params.get("persist") !== "0") void showSavedSession();
	else void start();
});
