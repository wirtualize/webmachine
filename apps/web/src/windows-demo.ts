import { deleteIdbDisk, V64Machine, type V64BootProgress, type V64State } from "@wirtualize/webmachine-v64";
import { attachPs2Keyboard, type Ps2ForwardedKey, Ps2Keyboard } from "./ps2-keyboard.js";
import { attachPs2Mouse, Ps2Mouse } from "./ps2-mouse.js";
import {
	persistentStorageLabel,
	requestPersistentStorage,
	type PersistentStorageState,
} from "./storage.js";
import "./windows-demo.css";

/**
 * Windows ISO lab.
 *
 * This page does not ship, download or install Windows. It boots installer
 * media staged by the user through the pinned v64 emulator, exposes the SDK's
 * firmware/CPU/RAM/disk knobs, and reports what is actually running. A missing
 * ISO is a setup state, not a black "running" canvas.
 */

const SCREEN_WIDTH = 1024;
const SCREEN_HEIGHT = 768;
const MAX_SERIAL_CHARS = 256 * 1024;
const DEFAULT_ISO = "/win10.iso";
const DEFAULT_MEMORY_MIB = 2048;
const DEFAULT_DISK_MIB = 24576;
const DEFAULT_DISK_NAME = "win10-hda";
const MAX_MEMORY_MIB = 4096;
const MAX_MEMORY_DISK_MIB = 4096;
const MAX_IDB_DISK_MIB = 65536;

type PageState = V64State | "checking" | "no-media";
type Firmware = "bios" | "uefi";
type MachineType = "i440fx" | "q35";
type DiskBackend = "memory" | "idb" | "opfs";
type NetworkMode = "none" | "wisp";
type BootOrder = "cd" | "hd";

export interface WindowsLabOptions {
	iso: string;
	firmware: Firmware;
	cpus: number;
	/** Opt into v64's multicore JIT (`?smpjit=1`); requires 2 CPUs. */
	smpJit: boolean;
	memMiB: number;
	diskMiB: number;
	backend: DiskBackend;
	diskName: string;
	machine: MachineType;
	/** Pin v64's CPU feature preset (`?cpufeatures=x86-64-v2`). */
	cpuFeatures?: "x86-64-v1" | "x86-64-v2" | "x86-64-v3";
	/** Interpret instead of JIT-compile (`?jit=0`); diagnostics only. */
	jit: boolean;
	network: NetworkMode;
	wispUrl: string;
	/** Firmware boot order; "hd" boots the installed disk with the ISO attached. */
	bootOrder: BootOrder;
	/** Read-only media disk images (URLs) attached as hda/hdb before the target disk. */
	media: string[];
}

export interface WindowsLabDiagnostics {
	machine: V64Machine | null;
	/** Number of start attempts, including checks that stopped at missing media. */
	boots: number;
	options: WindowsLabOptions;
	lastForward: Ps2ForwardedKey | null;
	error: string | null;
	/** Result of asking the browser to keep the IndexedDB disk. */
	storage?: PersistentStorageState;
}

interface IsoProbe {
	ok: boolean;
	url: string;
	size?: number;
	status?: number;
	reason?: string;
}

const $ = <T extends HTMLElement>(selector: string): T => {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
};

const statePill = $<HTMLDivElement>("#win-state");
const stateLabel = $<HTMLSpanElement>("#win-state-label");
const stageLabel = $<HTMLSpanElement>("#win-stage");
const clockEl = $<HTMLSpanElement>("#win-clock");
const bootStrip = $<HTMLDivElement>("#win-boot");
const bootMessage = $<HTMLSpanElement>("#win-boot-message");
const bootBar = $<HTMLElement>("#win-boot-bar");
const screenShell = $<HTMLDivElement>("#win-screen-shell");
const screenContainer = $<HTMLDivElement>("#screen_container");
const noticeEl = $<HTMLDivElement>("#win-notice");
const noticeIso = $<HTMLElement>("#win-notice-iso");
const noticeReason = $<HTMLParagraphElement>("#win-notice-reason");
const noticeTarget = $<HTMLElement>("#win-notice-target");
const retryButton = $<HTMLButtonElement>("#win-retry");
const serialEl = $<HTMLPreElement>("#win-serial");
const serialCount = $<HTMLSpanElement>("#win-serial-count");
const serialClear = $<HTMLButtonElement>("#win-serial-clear");
const restartButton = $<HTMLButtonElement>("#win-restart");
const errorEl = $<HTMLDivElement>("#win-error");
const errorMessage = $<HTMLPreElement>("#win-error-message");
const errorRetry = $<HTMLButtonElement>("#win-error-retry");
const keyboardState = $<HTMLSpanElement>("#win-keyboard-state");
const keyboardLabel = $<HTMLSpanElement>("#win-keyboard-label");
const isoInput = $<HTMLInputElement>("#win-opt-iso");
const firmwareSelect = $<HTMLSelectElement>("#win-opt-firmware");
const cpusSelect = $<HTMLSelectElement>("#win-opt-cpus");
const smpJitInput = $<HTMLInputElement>("#win-opt-smpjit");
const memInput = $<HTMLInputElement>("#win-opt-mem");
const diskInput = $<HTMLInputElement>("#win-opt-disk");
const backendSelect = $<HTMLSelectElement>("#win-opt-backend");
const diskNameInput = $<HTMLInputElement>("#win-opt-diskname");
const machineSelect = $<HTMLSelectElement>("#win-opt-machine");
const networkSelect = $<HTMLSelectElement>("#win-opt-network");
const wispInput = $<HTMLInputElement>("#win-opt-wisp");
const bootSelect = $<HTMLSelectElement>("#win-opt-boot");
const applyButton = $<HTMLButtonElement>("#win-opt-apply");
const statusCpus = $<HTMLSpanElement>("#win-status-cpus");
const statusMem = $<HTMLSpanElement>("#win-status-mem");
const statusFirmware = $<HTMLSpanElement>("#win-status-firmware");
const statusMachine = $<HTMLSpanElement>("#win-status-machine");
const statusDisk = $<HTMLSpanElement>("#win-status-disk");
const statusStorage = $<HTMLSpanElement>("#win-status-storage");
const statusIso = $<HTMLSpanElement>("#win-status-iso");
const statusNet = $<HTMLSpanElement>("#win-status-net");
const statusBoot = $<HTMLSpanElement>("#win-status-boot");
const uptimeEl = $<HTMLSpanElement>("#win-status-uptime");

const STATE_LABELS: Record<PageState, string> = {
	created: "created",
	booting: "booting",
	running: "running",
	stopping: "stopping",
	stopped: "stopped",
	failed: "failed",
	checking: "checking media",
	"no-media": "no media",
};

const STAGE_LABELS: Record<string, string> = {
	validate: "checking browser support",
	"resolve-iso": "resolving the ISO",
	load: "loading v64 and compiling wasm",
	start: "starting firmware and installer media",
	login: "waiting for a login",
	shell: "waiting for a shell",
	running: "guest is running",
	stopping: "stopping",
	stopped: "stopped",
	failed: "failed",
};

let machine: V64Machine | undefined;
let pageState: PageState = "checking";
let generation = 0;
let booting = false;
let bootStartedAt = 0;
let serialBuffer = "";
let serialPending = "";
let serialBytes = 0;
let serialFrame = 0;
let lastScale = -1;
let lastCanvasWidth = 0;
let lastCanvasHeight = 0;

const diagnostics: WindowsLabDiagnostics = {
	machine: null,
	boots: 0,
	options: {
		iso: DEFAULT_ISO,
		firmware: "bios",
		cpus: 1,
		smpJit: false,
		jit: true,
		memMiB: DEFAULT_MEMORY_MIB,
		diskMiB: DEFAULT_DISK_MIB,
		backend: "idb",
		diskName: DEFAULT_DISK_NAME,
		machine: "i440fx",
		network: "none",
		wispUrl: "",
		bootOrder: "cd",
		media: [],
	},
	lastForward: null,
	error: null,
};

const keyboard = new Ps2Keyboard({
	send: (codes) => machine?.sendScancodes(codes),
	isActive: () => machine?.booted ?? false,
	onForward: (key) => {
		diagnostics.lastForward = key;
	},
});

attachPs2Keyboard(screenContainer, keyboard);

/** Relative PS/2 mouse; the guest driver enables it once Windows is up. */
const mouse = new Ps2Mouse(
	(dx, dy) => {
		try {
			machine?.sendMouseDelta(dx, dy);
		} catch {
			// No machine (or no mouse device): pointer movement is a no-op.
		}
	},
	(right, middle, left) => {
		try {
			machine?.sendMouseClick(left, middle, right);
		} catch {
			// No machine (or no mouse device): button changes are a no-op.
		}
	},
	SCREEN_WIDTH,
	SCREEN_HEIGHT,
);

attachPs2Mouse(screenContainer, mouse, SCREEN_WIDTH, SCREEN_HEIGHT);

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
	if (value === null || value === undefined) return fallback;
	if (typeof value === "string" && value.trim() === "") return fallback;
	const number = Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.round(number)));
}

function isoFileName(url: string): string {
	try {
		const path = new URL(url, location.href).pathname;
		const name = path.split("/").filter(Boolean).pop();
		return name || "windows.iso";
	} catch {
		return "windows.iso";
	}
}

function readOptions(): WindowsLabOptions {
	const params = new URLSearchParams(location.search);
	const firmware: Firmware =
		params.get("uefi") === "1" || params.get("firmware") === "uefi" ? "uefi" : "bios";
	// UEFI defaults to q35; an explicit i440fx is supported because the SDK
	// enables v64's required qemu_compatible layout for that combination.
	const requested = params.get("machine");
	const machine: MachineType =
		requested === "q35" || requested === "i440fx" ? requested : firmware === "uefi" ? "q35" : "i440fx";
	const backendParam = params.get("backend");
	const backend: DiskBackend = backendParam === "memory" ? "memory" : backendParam === "opfs" ? "opfs" : "idb";
	const diskLimit = backend === "memory" ? MAX_MEMORY_DISK_MIB : MAX_IDB_DISK_MIB;
	return {
		iso: (params.get("iso") ?? DEFAULT_ISO).trim() || DEFAULT_ISO,
		firmware,
		cpus: Math.min(8, Math.max(1, Math.trunc(Number(params.get("cpus") ?? 1)) || 1)),
		smpJit: params.get("smpjit") === "1",
		jit: params.get("jit") !== "0",
		memMiB: clampInteger(params.get("mem"), 512, MAX_MEMORY_MIB, DEFAULT_MEMORY_MIB),
		diskMiB: clampInteger(params.get("disk"), 0, diskLimit, DEFAULT_DISK_MIB),
		backend,
		diskName: (params.get("diskname") ?? DEFAULT_DISK_NAME).trim() || DEFAULT_DISK_NAME,
		machine,
		cpuFeatures: (() => {
			const value = params.get("cpufeatures");
			return value === "x86-64-v1" || value === "x86-64-v2" || value === "x86-64-v3" ? value : undefined;
		})(),
		network: params.get("net") === "wisp" ? "wisp" : "none",
		wispUrl: (params.get("wisp") ?? "").trim(),
		bootOrder: params.get("boot") === "hd" ? "hd" : "cd",
		media: parseMedia(params.get("media")),
	};
}

/** `?media=/a.img,/b.img` — at most the SDK's two fixed media disks. */
function parseMedia(value: string | null): string[] {
	if (!value) return [];
	const urls = value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (urls.length > 2) {
		throw new Error("media= accepts at most 2 images (hda and hdb)");
	}
	return urls;
}

function readForm(): WindowsLabOptions {
	const firmware: Firmware = firmwareSelect.value === "uefi" ? "uefi" : "bios";
	const backend: DiskBackend =
		backendSelect.value === "memory" ? "memory" : backendSelect.value === "opfs" ? "opfs" : "idb";
	const diskLimit = backend === "memory" ? MAX_MEMORY_DISK_MIB : MAX_IDB_DISK_MIB;
	const diskMiB = clampInteger(diskInput.value, 0, diskLimit, DEFAULT_DISK_MIB);
	const memMiB = clampInteger(memInput.value, 512, MAX_MEMORY_MIB, DEFAULT_MEMORY_MIB);
	// Normalise the form to the values the machine will actually receive.
	diskInput.value = String(diskMiB);
	memInput.value = String(memMiB);
	memInput.max = String(MAX_MEMORY_MIB);
	diskInput.max = String(diskLimit);
	machineSelect.value = machineSelect.value === "q35" ? "q35" : "i440fx";
	return {
		iso: isoInput.value.trim() || DEFAULT_ISO,
		firmware,
		cpus: Math.min(8, Math.max(1, Math.trunc(Number(cpusSelect.value)) || 1)),
		smpJit: smpJitInput.checked,
		// The form has no JIT control; only `?jit=0` (diagnostics) turns it off.
		jit: true,
		memMiB,
		diskMiB,
		backend,
		diskName: diskNameInput.value.trim() || DEFAULT_DISK_NAME,
		machine: machineSelect.value === "q35" ? "q35" : "i440fx",
		network: networkSelect.value === "wisp" ? "wisp" : "none",
		wispUrl: wispInput.value.trim(),
		bootOrder: bootSelect.value === "hd" ? "hd" : "cd",
		media: parseMedia(new URLSearchParams(location.search).get("media")),
	};
}

function syncFormFromOptions(options: WindowsLabOptions): void {
	isoInput.value = options.iso;
	firmwareSelect.value = options.firmware;
	cpusSelect.value = String(options.cpus);
	smpJitInput.checked = options.smpJit;
	memInput.value = String(options.memMiB);
	memInput.max = String(MAX_MEMORY_MIB);
	diskInput.value = String(options.diskMiB);
	diskInput.max = String(options.backend === "memory" ? MAX_MEMORY_DISK_MIB : MAX_IDB_DISK_MIB);
	backendSelect.value = options.backend;
	diskNameInput.value = options.diskName;
	machineSelect.value = options.machine;
	networkSelect.value = options.network;
	wispInput.value = options.wispUrl;
	bootSelect.value = options.bootOrder;
	machineSelect.disabled = false;
}

function writeOptionsToUrl(options: WindowsLabOptions): void {
	const params = new URLSearchParams(location.search);
	params.set("iso", options.iso);
	params.set("cpus", String(options.cpus));
	if (options.smpJit) params.set("smpjit", "1");
	else params.delete("smpjit");
	if (options.jit) params.delete("jit");
	else params.set("jit", "0");
	params.set("mem", String(options.memMiB));
	params.set("disk", String(options.diskMiB));
	params.set("backend", options.backend);
	params.set("diskname", options.diskName);
	params.set("machine", options.machine);
	if (options.bootOrder === "hd") params.set("boot", "hd");
	else params.delete("boot");
	if (options.media.length) params.set("media", options.media.join(","));
	else params.delete("media");
	if (options.network === "wisp" && options.wispUrl) {
		params.set("net", "wisp");
		params.set("wisp", options.wispUrl);
	} else {
		params.delete("net");
		params.delete("wisp");
	}
	if (options.firmware === "uefi") {
		params.set("uefi", "1");
		params.delete("firmware");
	} else {
		params.delete("uefi");
		params.delete("firmware");
	}
	// ACPI is derived (q35 and UEFI need it); never keep a stale value.
	params.delete("acpi");
	history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
}

function setState(state: PageState): void {
	pageState = state;
	statePill.dataset.state = state;
	stateLabel.textContent = STATE_LABELS[state];
	restartButton.disabled = state === "booting" || state === "checking" || state === "stopping";
	updateKeyboardState();
}

function updateKeyboardState(): void {
	const captured = document.activeElement === screenContainer && (machine?.booted ?? false);
	screenShell.dataset.captured = String(captured);
	keyboardState.dataset.captured = String(captured);
	keyboardLabel.textContent = captured
		? "keyboard: captured — click away to release"
		: machine?.booted
			? "keyboard: click the screen to capture"
			: "keyboard: no guest running";
}

function setBusy(busy: boolean): void {
	applyButton.disabled = busy;
	applyButton.title = busy ? "wait for the current check or boot" : "rewrite the URL and restart";
	restartButton.disabled = busy;
}

function setProgress(progress: V64BootProgress): void {
	stageLabel.textContent = STAGE_LABELS[progress.stage] ?? progress.stage.replaceAll("-", " ");
	if (progress.message) bootMessage.textContent = progress.message;
	bootStrip.dataset.indeterminate = "true";
	bootStrip.dataset.tone = "boot";
	bootStrip.hidden = false;
	bootBar.style.width = "0%";
	if (progress.stage === "running") {
		bootStrip.dataset.indeterminate = "false";
		bootStrip.dataset.tone = "ready";
		bootBar.style.width = "100%";
		bootMessage.textContent = "installer media is running";
	}
}

function bootCompleted(): void {
	bootStrip.dataset.indeterminate = "false";
	bootStrip.dataset.tone = "ready";
	bootBar.style.width = "100%";
	bootMessage.textContent = "installer media is running";
	stageLabel.textContent = STAGE_LABELS.running ?? "running";
}

function showError(error: unknown): void {
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	diagnostics.error = message;
	errorMessage.textContent = message;
	errorEl.hidden = false;
	console.error("[windows-demo]", error);
}

function hideError(): void {
	diagnostics.error = null;
	errorEl.hidden = true;
	errorMessage.textContent = "";
}

function showNotice(options: WindowsLabOptions, probe: IsoProbe): void {
	const reason = (probe.reason ?? "no readable ISO").replace(/\.$/, "");
	const statusSuffix =
		probe.status !== undefined && !reason.includes(`HTTP ${probe.status}`)
			? ` (HTTP ${probe.status})`
			: "";
	noticeIso.textContent = options.iso;
	noticeTarget.textContent = `apps/web/public/${isoFileName(options.iso)}`;
	noticeReason.textContent = `${options.iso}: ${reason}${statusSuffix}. Nothing was started.`;
	noticeEl.hidden = false;
	screenShell.dataset.media = "missing";
	keyboard.releaseAll();
	diagnostics.machine = null;
	window.machine = undefined;
	window.sendKeys = undefined;
	window.typeText = undefined;
	window.sendMouse = undefined;
	statusIso.textContent = `${isoFileName(options.iso)} · missing`;
	clockEl.textContent = "not started";
	stageLabel.textContent = `no ISO at ${isoFileName(options.iso)}`;
	bootStrip.hidden = false;
	bootStrip.dataset.indeterminate = "false";
	bootStrip.dataset.tone = "warn";
	bootBar.style.width = "0%";
	bootMessage.textContent = `no readable ISO at ${options.iso}`;
	updateKeyboardState();
	console.info("[windows-demo] media missing", { iso: options.iso, status: probe.status, reason });
}

function hideNotice(): void {
	noticeEl.hidden = true;
	screenShell.dataset.media = "ready";
}

function resetSerial(): void {
	serialBuffer = "";
	serialPending = "";
	serialBytes = 0;
	if (serialFrame) {
		cancelAnimationFrame(serialFrame);
		serialFrame = 0;
	}
	serialEl.textContent = "";
	serialEl.scrollTop = 0;
	serialCount.textContent = "0 B";
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function flushSerial(): void {
	serialFrame = 0;
	if (serialPending) {
		serialBytes += new TextEncoder().encode(serialPending).length;
		serialBuffer += serialPending;
		serialPending = "";
	}
	if (serialBuffer.length > MAX_SERIAL_CHARS) {
		serialBuffer = serialBuffer.slice(-MAX_SERIAL_CHARS);
		serialBytes = new TextEncoder().encode(serialBuffer).length;
	}
	const stickToBottom = serialEl.scrollHeight - serialEl.scrollTop - serialEl.clientHeight < 48;
	serialEl.textContent = serialBuffer;
	if (stickToBottom) serialEl.scrollTop = serialEl.scrollHeight;
	serialCount.textContent = formatBytes(serialBytes);
}

function appendSerial(chunk: string): void {
	serialPending += chunk;
	if (!serialFrame) serialFrame = requestAnimationFrame(flushSerial);
}

/**
 * Fit the guest canvas inside the flex-sized shell without distorting it. VGA
 * text mode is 720x400, Windows Setup's GOP mode is 1280x800, and the mode
 * changes at runtime, so the canvas's intrinsic size (not a fixed 1024x768
 * box) drives the scale. The polling clock calls this again after a change.
 */
function fitScreen(): void {
	const canvas = screenContainer.querySelector("canvas");
	const width = canvas?.width || SCREEN_WIDTH;
	const height = canvas?.height || SCREEN_HEIGHT;
	const availableWidth = screenShell.clientWidth;
	const availableHeight = screenShell.clientHeight;
	if (!availableWidth || !availableHeight) return;
	const scale = Math.min(1, availableWidth / width, availableHeight / height);
	if (
		Math.abs(scale - lastScale) < 0.001 &&
		width === lastCanvasWidth &&
		height === lastCanvasHeight
	) {
		return;
	}
	lastScale = scale;
	lastCanvasWidth = width;
	lastCanvasHeight = height;
	screenContainer.style.transform = `scale(${scale})`;
}

function updateStatus(options: WindowsLabOptions, probe?: IsoProbe): void {
	const effectiveMachine = options.machine;
	statusCpus.textContent = String(options.cpus);
	statusMem.textContent = `${options.memMiB} MiB`;
	statusFirmware.textContent = options.firmware === "uefi" ? "OVMF (UEFI)" : "SeaBIOS";
	statusMachine.textContent = effectiveMachine;
	statusDisk.textContent =
		options.diskMiB > 0 ? `${options.diskMiB} MiB · ${options.backend}` : "none";
	statusIso.textContent =
		options.iso === "none"
			? "none · disk-only boot"
			: probe?.ok
				? `${isoFileName(options.iso)} · ${formatBytes(probe.size ?? 0)}`
				: isoFileName(options.iso);
	statusBoot.textContent = options.bootOrder === "hd" ? "disk first" : "CD first";
	statusNet.textContent =
		options.network === "wisp"
			? `e1000 · wisp${options.wispUrl ? ` · ${options.wispUrl}` : " · no relay"}`
			: "none";
}

/**
 * Probe the ISO without downloading it. A missing file must be a setup state,
 * not an exception: HEAD is preferred, a one-byte Range request is the
 * fallback for servers that reject HEAD, and an HTML response is rejected
 * (a dev server's SPA fallback is not an ISO).
 */
async function probeIso(url: string): Promise<IsoProbe> {
	const absolute = new URL(url, location.href).href;
	let headError: string | null = null;
	try {
		const head = await fetch(absolute, { method: "HEAD", cache: "no-store" });
		const type = (head.headers.get("content-type") ?? "").toLowerCase();
		if (head.ok) {
			if (type.includes("text/html")) {
				return {
					ok: false,
					url: absolute,
					status: head.status,
					reason: "the server returned an HTML page, not an ISO image",
				};
			}
			const length = Number(head.headers.get("content-length") ?? "");
			if (Number.isSafeInteger(length) && length > 0) {
				return { ok: true, url: absolute, size: length, status: head.status };
			}
		} else if (head.status >= 400) {
			return {
				ok: false,
				url: absolute,
				status: head.status,
				reason: `the server answered HTTP ${head.status}`,
			};
		}
	} catch (error) {
		headError = error instanceof Error ? error.message : String(error);
	}

	try {
		const response = await fetch(absolute, {
			headers: { Range: "bytes=0-0" },
			cache: "no-store",
		});
		const type = (response.headers.get("content-type") ?? "").toLowerCase();
		if (type.includes("text/html")) {
			return {
				ok: false,
				url: absolute,
				status: response.status,
				reason: "the server returned an HTML page, not an ISO image",
			};
		}
		if (response.status === 206) {
			const match = /^bytes 0-0\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
			const size = Number(match?.[1] ?? "");
			await response.body?.cancel().catch(() => undefined);
			if (Number.isSafeInteger(size) && size > 0) {
				return { ok: true, url: absolute, size, status: response.status };
			}
			return {
				ok: false,
				url: absolute,
				status: response.status,
				reason: "the range response did not include the ISO size",
			};
		}
		const length = Number(response.headers.get("content-length") ?? "");
		await response.body?.cancel().catch(() => undefined);
		if (response.ok && Number.isSafeInteger(length) && length > 0) {
			return { ok: true, url: absolute, size: length, status: response.status };
		}
		return {
			ok: false,
			url: absolute,
			status: response.status,
			reason: response.ok
				? "the response had no usable Content-Length"
				: `the server answered HTTP ${response.status}`,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			url: absolute,
			reason: `the request failed (${headError ? `${headError}; ` : ""}${message})`,
		};
	}
}

/**
 * Read a whole media image into one ArrayBuffer using ranged requests.
 *
 * Chromium refuses a single fetch whose response body is larger than 2 GiB
 * (measured: 1.8 GB succeeds, 2.48 GB throws "Failed to fetch"), while an
 * ArrayBuffer of that size is fine. The dev server supports Range, so fetch
 * <1 GiB windows and stream each into the final buffer: peak memory stays one
 * image, not two.
 */
async function loadMediaDisks(
	urls: string[],
	onProgress: (message: string) => void,
): Promise<Array<{ image: ArrayBuffer; name: string }>> {
	const disks: Array<{ image: ArrayBuffer; name: string }> = [];
	const CHUNK = 1024 * 1024 * 1024;
	for (const [index, url] of urls.entries()) {
		const absolute = new URL(url, location.href).href;
		onProgress(`probing media ${index + 1}/${urls.length}: ${isoFileName(url)}`);
		const head = await fetch(absolute, { method: "HEAD", cache: "no-store" });
		if (!head.ok) throw new Error(`media image ${url}: the server answered HTTP ${head.status}`);
		const size = Number(head.headers.get("content-length") ?? "");
		if (!Number.isSafeInteger(size) || size <= 0) {
			throw new Error(`media image ${url}: no usable Content-Length`);
		}
		const bytes = new Uint8Array(size);
		for (let offset = 0; offset < size; offset += CHUNK) {
			const end = Math.min(size, offset + CHUNK) - 1;
			onProgress(
				`loading ${isoFileName(url)}: ${formatBytes(offset)} / ${formatBytes(size)}`,
			);
			const response = await fetch(absolute, {
				headers: { Range: `bytes=${offset}-${end}` },
				cache: "no-store",
			});
			if (response.status !== 206 || !response.body) {
				throw new Error(
					`media image ${url}: range ${offset}-${end} answered HTTP ${response.status} (206 with a body is required)`,
				);
			}
			const reader = response.body.getReader();
			let written = offset;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (written + value.byteLength > end + 1) {
					await reader.cancel();
					throw new Error(`media image ${url}: range ${offset}-${end} returned too many bytes`);
				}
				bytes.set(value, written);
				written += value.byteLength;
			}
			if (written !== end + 1) {
				throw new Error(`media image ${url}: range ${offset}-${end} ended at ${written}`);
			}
		}
		if (bytes.byteLength === 0) throw new Error(`media image ${url} is empty`);
		onProgress(`${isoFileName(url)}: ${formatBytes(bytes.byteLength)} in guest memory`);
		disks.push({ image: bytes.buffer, name: isoFileName(url) });
	}
	return disks;
}

function startBoot(): void {
	if (booting) return;
	const early = readOptions();
	if (early.network === "wisp" && !early.wispUrl) {
		showError(
			new Error(
				"net=wisp needs a relay URL too, e.g. ?net=wisp&wisp=wisp://127.0.0.1:6001/ " +
					"(start one with `pnpm wisp`).",
			),
		);
		return;
	}
	if (early.bootOrder === "hd" && early.diskMiB <= 0) {
		showError(new Error("boot=hd needs an installed disk; set disk to at least 1 MiB (disk=0 attaches none)."));
		return;
	}
	booting = true;
	pageState = "checking";
	const run = ++generation;
	bootStartedAt = performance.now();
	const options = readOptions();
	diagnostics.options = options;
	syncFormFromOptions(options);
	updateStatus(options);

	diagnostics.boots += 1;
	diagnostics.machine = null;
	diagnostics.lastForward = null;
	window.machine = undefined;
	window.sendKeys = undefined;
	window.typeText = undefined;
	window.sendMouse = undefined;

	hideError();
	hideNotice();
	resetSerial();
	setState("checking");
	setBusy(true);
	stageLabel.textContent = "checking the ISO";
	clockEl.textContent = "0.0 s";
	bootStrip.hidden = false;
	bootStrip.dataset.indeterminate = "true";
	bootStrip.dataset.tone = "boot";
	bootBar.style.width = "0%";
	bootMessage.textContent =
		options.iso === "none" ? "no CD attached; checking the disk boot" : `checking ${options.iso}`;

	const previous = machine;
	machine = undefined;
	keyboard.releaseAll();

	void (async () => {
		try {
			if (previous) await previous.stop().catch(() => undefined);
			if (run !== generation) return;

			const probe = options.iso === "none" ? null : await probeIso(options.iso);
			if (run !== generation) return;
			if (probe && !probe.ok) {
				setState("no-media");
				showNotice(options, probe);
				return;
			}
			updateStatus(options, probe ?? undefined);

			let mediaDisks: Array<{ image: ArrayBuffer; name: string }> = [];
			if (options.media.length) {
				stageLabel.textContent = "loading media disks";
				mediaDisks = await loadMediaDisks(options.media, (message) => {
					if (run === generation) bootMessage.textContent = message;
				});
				if (run !== generation) return;
			}

			const support = V64Machine.checkSupport();
			if (!support.supported) {
				throw new Error(
					"This browser cannot run the v64 backend: " +
						support.reasons.join("; ") +
						". The pinned /v64/build/libv86.js bundle is required.",
				);
			}

			// A 40 GiB IdbDisk is evictable unless the browser grants persistent
			// storage; a long install can otherwise vanish near the end. Ask
			// before the machine creates the disk, and report the answer.
			if (options.diskMiB > 0 && options.backend === "idb") {
				diagnostics.storage = await requestPersistentStorage();
				statusStorage.textContent = persistentStorageLabel(diagnostics.storage);
				statusStorage.title = diagnostics.storage.persisted
					? "the browser granted persistent storage for this origin"
					: `storage is best-effort${diagnostics.storage.error ? `: ${diagnostics.storage.error}` : ""}; the browser may evict the disk under pressure`;
				if (!diagnostics.storage.persisted) {
					console.warn("[windows-demo] persistent storage was not granted; the disk may be evicted", diagnostics.storage);
				}
			} else {
				statusStorage.textContent = "memory disk";
			}

			const machineType: MachineType = options.machine;
			const acpi = options.firmware === "uefi" || machineType === "q35";
			setState("booting");
			stageLabel.textContent = "starting the emulator";
			bootMessage.textContent = options.iso === "none"
				? `starting ${options.firmware === "uefi" ? "OVMF" : "SeaBIOS"} from the installed disk`
				: `starting ${options.firmware === "uefi" ? "OVMF" : "SeaBIOS"} with ${isoFileName(options.iso)}`;

			const created = new V64Machine({
				iso: options.iso === "none"
					? "none"
					: {
							url: probe!.url,
							// The probe already resolved the size; the SDK otherwise
							// repeats the HEAD/Range request during start().
							size: probe!.size,
							name: isoFileName(options.iso),
						},
				bootOrder: options.bootOrder,
				memoryMiB: options.memMiB,
				cpus: options.cpus,
				...(options.smpJit && options.cpus > 1 ? { smpJit: true } : {}),
				...(options.jit ? {} : { disableJit: true }),
				acpi,
				machineType,
				...(options.cpuFeatures ? { cpuFeatures: options.cpuFeatures } : {}),
				...(options.firmware === "uefi" ? { firmware: "uefi" as const } : {}),
				...(options.diskMiB > 0
					? {
							disk: {
								sizeMiB: options.diskMiB,
								backend: options.backend,
								name: options.diskName,
							},
						}
					: {}),
				...(mediaDisks.length ? { mediaDisks } : {}),
				waitForLogin: false,
				autoLogin: false,
				cmdline: "",
				network: options.network,
				...(options.network === "wisp" ? { wispUrl: options.wispUrl } : {}),
				display: { width: SCREEN_WIDTH, height: SCREEN_HEIGHT },
				screenContainer,
				artifacts: {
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
				},
				bootTimeoutMs: 15 * 60_000,
				onProgress: (progress) => {
					if (run === generation) setProgress(progress);
				},
			});
			machine = created;
			created.onOutput(appendSerial);

			await created.start();
			if (run !== generation) {
				await created.stop().catch(() => undefined);
				return;
			}

			window.machine = created;
			window.sendKeys = (codes: number[]) => created.sendScancodes(codes);
			window.typeText = (text: string) => created.typeText(text);
			window.sendMouse = (x: number, y: number, button: "left" | "right" | "middle" = "left") => mouse.clickAt(x, y, button);
			diagnostics.machine = created;
			statusCpus.textContent = String(created.cpus);
			statusMem.textContent = `${created.memoryMiB} MiB`;
			statusFirmware.textContent = created.capabilities.firmware === "uefi" ? "OVMF (UEFI)" : "SeaBIOS";
			statusMachine.textContent = machineType;
			statusDisk.textContent = created.capabilities.persistence.length
				? created.capabilities.persistence.join(", ")
				: "none";
			setState("running");
			bootCompleted();
			fitScreen();
			updateKeyboardState();
			console.info("[windows-demo] running", created.stats());
		} catch (error) {
			if (run !== generation) return;
			machine = undefined;
			diagnostics.machine = null;
			window.machine = undefined;
			window.sendKeys = undefined;
			window.typeText = undefined;
			keyboard.releaseAll();
			setState("failed");
			stageLabel.textContent = STAGE_LABELS.failed ?? "failed";
			clockEl.textContent = "—";
			bootStrip.dataset.tone = "warn";
			bootStrip.dataset.indeterminate = "false";
			bootMessage.textContent = "the machine did not start — see the error panel";
			showError(error);
		} finally {
			if (run === generation) {
				booting = false;
				setBusy(false);
			}
		}
	})();
}

/* ---------- wiring ---------- */

screenContainer.addEventListener("focus", updateKeyboardState);
screenContainer.addEventListener("blur", updateKeyboardState);

restartButton.addEventListener("click", () => startBoot());
retryButton.addEventListener("click", () => startBoot());
errorRetry.addEventListener("click", () => startBoot());

serialClear.addEventListener("click", () => resetSerial());

firmwareSelect.addEventListener("change", () => {
	// UEFI keeps the layout choice. q35 stays the default when the page had no
	// explicit machine, but an explicit i440fx is valid (the SDK enables v64's
	// qemu_compatible for it).
	if (firmwareSelect.value === "uefi" && !machineSelect.value) machineSelect.value = "q35";
});

backendSelect.addEventListener("change", () => {
	const limit = backendSelect.value === "memory" ? MAX_MEMORY_DISK_MIB : MAX_IDB_DISK_MIB;
	diskInput.max = String(limit);
	const current = Number(diskInput.value);
	if (Number.isFinite(current) && current > limit) diskInput.value = String(limit);
});

applyButton.addEventListener("click", () => {
	if (booting) return;
	const options = readForm();
	if (options.network === "wisp" && !options.wispUrl) {
		showError(
			new Error(
				"a wisp relay URL is required for net=wisp, e.g. wisp://127.0.0.1:6001/ (`pnpm wisp`).",
			),
		);
		return;
	}
	writeOptionsToUrl(options);
	diagnostics.options = options;
	syncFormFromOptions(options);
	updateStatus(options);
	startBoot();
});

new ResizeObserver(fitScreen).observe(screenShell);
window.setInterval(() => {
	if (pageState === "checking" || pageState === "booting" || pageState === "running") {
		clockEl.textContent = `${((performance.now() - bootStartedAt) / 1000).toFixed(1)} s`;
	}
	fitScreen();
	if (!machine) return;
	const stats = machine.stats();
	if (stats.uptimeMs !== null) uptimeEl.textContent = `${(stats.uptimeMs / 1000).toFixed(1)} s`;
}, 250);

window.addEventListener("pagehide", () => {
	keyboard.releaseAll();
	void machine?.stop().catch(() => undefined);
});

window.windowsLab = diagnostics;
window.windowsLab.machine = null;
window.deleteIdbDisk = deleteIdbDisk;

const initialOptions = readOptions();
syncFormFromOptions(initialOptions);
updateStatus(initialOptions);
fitScreen();
startBoot();
