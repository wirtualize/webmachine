import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { VERSION, WebMachine, boot as bootMachine, type BootProgress, type MachineDisplayMode, type MachineState } from "@wirtualize/webmachine";
import { BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, MemoryFs, createAudioOut, domCodeToLinux } from "unkernel";
import "./style.css";

const params = new URLSearchParams(location.search);

const $ = <T extends HTMLElement>(selector: string): T => {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
};

const terminalEl = $<HTMLDivElement>("#terminal");
const stateEl = $<HTMLDivElement>('[data-testid="machine-state"]');
const stateLabel = stateEl.querySelector<HTMLSpanElement>(".state-label");
const sourceEl = $<HTMLSpanElement>("#machine-source");
const bootStrip = $<HTMLDivElement>("#boot-strip");
const bootStage = $<HTMLSpanElement>("#boot-stage");
const bootBar = $<HTMLElement>("#boot-bar");
const bootPct = $<HTMLSpanElement>("#boot-pct");
const errorEl = $<HTMLDivElement>("#boot-error");
const errorMessage = $<HTMLPreElement>("#boot-error-message");
const toastEl = $<HTMLDivElement>("#toast");
const restartBtn = $<HTMLButtonElement>("#btn-restart");
const resetBtn = $<HTMLButtonElement>("#btn-reset");
const retryBtn = $<HTMLButtonElement>("#btn-retry");
const demoBtn = $<HTMLButtonElement>("#btn-demo");
const suspendBtn = $<HTMLButtonElement>("#btn-suspend");
const resumeSavedBtn = $<HTMLButtonElement>("#btn-resume-saved");
const filesBtn = $<HTMLButtonElement>("#btn-files");
const filesPanel = $<HTMLElement>("#files-panel");
const filesList = $<HTMLUListElement>("#files-list");
const filesEmpty = $<HTMLSpanElement>("#files-empty");
const filesUpload = $<HTMLButtonElement>("#files-upload");
const filesClose = $<HTMLButtonElement>("#files-close");
const fileInput = $<HTMLInputElement>("#file-input");
const ttyTab = $<HTMLButtonElement>("#tab-tty");
const displayTab = $<HTMLButtonElement>("#tab-display");
const displayModeEl = $<HTMLSpanElement>("#display-mode");
const ttyView = $<HTMLDivElement>("#view-tty");
const displayView = $<HTMLDivElement>("#view-display");
const canvas = $<HTMLCanvasElement>("#display-canvas");
const fpsEl = $<HTMLSpanElement>("#display-fps");
const canvasContext = canvas.getContext("2d", { alpha: false });
const audio = createAudioOut({ holdSeconds: 10 });
/** Host-side folder mounted at /mnt/work in the guest over 9p. */
const workFs = new MemoryFs();

const WORKSPACE_DB = "webmachine-workspace";
const WORKSPACE_STORE = "files";
const SNAPSHOT_DB = "webmachine-snapshots";
const SNAPSHOT_STORE = "snapshots";

interface SavedSnapshot {
	bytes: Uint8Array;
	createdAt: string;
	memoryMiB: number;
	distroUrl?: string;
	persistence: boolean;
}
let workspaceDb: Promise<IDBDatabase | undefined> | undefined;
let workspaceLoading = true;

function openWorkspaceDb(): Promise<IDBDatabase | undefined> {
	if (workspaceDb) return workspaceDb;
	workspaceDb = new Promise((resolve) => {
		if (typeof indexedDB === "undefined") return resolve(undefined);
		const request = indexedDB.open(WORKSPACE_DB, 1);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(WORKSPACE_STORE)) {
				request.result.createObjectStore(WORKSPACE_STORE);
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(undefined);
	});
	return workspaceDb;
}

function workspaceKey(path: string): string {
	return path.replace(/^\/+/, "");
}

async function saveWorkspaceFile(path: string): Promise<void> {
	if (workspaceLoading) return;
	const name = workspaceKey(path);
	if (!name || name.includes("/")) return;
	const database = await openWorkspaceDb();
	if (!database) return;
	try {
		const bytes = workFs.readFile(`/${name}`);
		const tx = database.transaction(WORKSPACE_STORE, "readwrite");
		tx.objectStore(WORKSPACE_STORE).put(bytes, name);
	} catch {
		// A file removed between the event and the read is already handled by remove.
	}
}

async function removeWorkspaceFile(path: string): Promise<void> {
	if (workspaceLoading) return;
	const name = workspaceKey(path);
	const database = await openWorkspaceDb();
	if (!database) return;
	database.transaction(WORKSPACE_STORE, "readwrite").objectStore(WORKSPACE_STORE).delete(name);
}

function openSnapshotDb(): Promise<IDBDatabase | undefined> {
	return new Promise((resolve) => {
		if (typeof indexedDB === "undefined") return resolve(undefined);
		const request = indexedDB.open(SNAPSHOT_DB, 1);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(SNAPSHOT_STORE)) {
				request.result.createObjectStore(SNAPSHOT_STORE);
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(undefined);
	});
}

function snapshotBytesOf(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

async function loadSavedSnapshot(): Promise<void> {
	const database = await openSnapshotDb();
	if (!database) return;
	await new Promise<void>((resolve) => {
		const request = database.transaction(SNAPSHOT_STORE, "readonly").objectStore(SNAPSHOT_STORE).get("latest");
		request.onsuccess = () => {
			const value = request.result as SavedSnapshot | undefined;
			const bytes = snapshotBytesOf(value?.bytes);
			if (value && bytes?.byteLength) savedSnapshot = { ...value, bytes };
			resolve();
		};
		request.onerror = () => resolve();
	});
}

async function saveSavedSnapshot(bytes: Uint8Array): Promise<boolean> {
	const value: SavedSnapshot = {
		bytes,
		createdAt: new Date().toISOString(),
		memoryMiB: machine?.memoryMiB ?? Number(params.get("mem") ?? 256),
		persistence: false,
		...(currentDistroUrl ? { distroUrl: currentDistroUrl } : {}),
	};
	const database = await openSnapshotDb();
	if (!database) return false;
	const stored = await new Promise<boolean>((resolve) => {
		const tx = database.transaction(SNAPSHOT_STORE, "readwrite");
		tx.objectStore(SNAPSHOT_STORE).put(value, "latest");
		tx.oncomplete = () => resolve(true);
		tx.onerror = () => resolve(false);
	});
	if (!stored) return false;
	// Verify the write before promising a reload-safe snapshot. A quota or
	// eviction failure must not become a button that only works in memory.
	const verified = await new Promise<SavedSnapshot | undefined>((resolve) => {
		const request = database.transaction(SNAPSHOT_STORE, "readonly").objectStore(SNAPSHOT_STORE).get("latest");
		request.onsuccess = () => resolve(request.result as SavedSnapshot | undefined);
		request.onerror = () => resolve(undefined);
	});
	if (snapshotBytesOf(verified?.bytes)?.byteLength !== bytes.byteLength) return false;
	savedSnapshot = value;
	return true;
}

async function deleteSavedSnapshot(): Promise<void> {
	const database = await openSnapshotDb();
	if (!database) return;
	database.transaction(SNAPSHOT_STORE, "readwrite").objectStore(SNAPSHOT_STORE).delete("latest");
}

async function loadWorkspace(): Promise<void> {
	const database = await openWorkspaceDb();
	if (!database) {
		workspaceLoading = false;
		return;
	}
	await new Promise<void>((resolve) => {
		const request = database.transaction(WORKSPACE_STORE, "readonly").objectStore(WORKSPACE_STORE).openCursor();
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) return resolve();
			if (typeof cursor.key === "string" && cursor.value instanceof Uint8Array) {
				workFs.writeFile(`/${cursor.key}`, cursor.value);
			}
			cursor.continue();
		};
		request.onerror = () => resolve();
	});
	workspaceLoading = false;
	workFs.onChange((change) => {
		if (change.type === "remove") void removeWorkspaceFile(change.path);
		else if (change.type === "rename") {
			void removeWorkspaceFile(change.path);
			if (change.to) void saveWorkspaceFile(change.to);
		} else if (change.type !== "mkdir" && change.type !== "symlink") {
			void saveWorkspaceFile(change.path);
		}
	});
	refreshFiles();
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
let suspendedSnapshot: Uint8Array | undefined;
let savedSnapshot: SavedSnapshot | undefined;
let currentDistroUrl: string | undefined;
let currentWisp = false;
let suspendRequested = false;
let displayRaf: number | undefined;
let displayFrames = 0;
let fpsWindowStart = 0;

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
		canvas.focus();
	} else {
		stopDisplayLoop();
		machine?.input?.releaseAll();
		terminal.focus();
	}
}

function renderDisplay(now: number): void {
	displayRaf = undefined;
	if (activeTab !== "display" || !machine) return;
	const frame = machine.frame();
	if (frame && canvasContext && frame.width > 0 && frame.height > 0) {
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
	}
	if (now - fpsWindowStart >= 500) {
		fpsEl.textContent = `${Math.round((displayFrames * 1000) / (now - fpsWindowStart))} fps`;
		displayFrames = 0;
		fpsWindowStart = now;
	}
	displayRaf = requestAnimationFrame(renderDisplay);
}

function onDisplayMode(mode: MachineDisplayMode | null): void {
	if (!mode) {
		displayTab.hidden = true;
		if (activeTab === "display") setTab("tty");
		displayModeEl.textContent = "";
		return;
	}
	displayTab.hidden = false;
	displayModeEl.textContent = `${mode.width}×${mode.height}`;
	setTab("display");
}

function resetDisplay(): void {
	stopDisplayLoop();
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
	run: "starting linux",
	start: "starting linux",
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

function showError(error: unknown): void {
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	errorMessage.textContent = message;
	errorEl.hidden = false;
	hideBootProgress();
	console.error("[webmachine]", error);
}

async function resolveDistro(): Promise<string | undefined> {
	const requested = params.get("distro");
	if (requested === "none") return undefined;
	if (requested && requested !== "auto") {
		return requested.startsWith("/") || requested.includes("://") ? requested : `/distros/${requested}.erofs`;
	}

	const candidate = "/distros/alpine.erofs";
	try {
		const response = await fetch(candidate, { method: "HEAD" });
		if (!response.ok) return undefined;
		const type = response.headers.get("content-type") ?? "";
		const length = Number(response.headers.get("content-length") ?? "0");
		if (type.includes("text/html")) return undefined;
		if (length > 0 && length < 1_000_000) return undefined;
		return candidate;
	} catch {
		return undefined;
	}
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

function refreshFiles(): void {
	filesList.replaceChildren();
	const names = workFs.list("/").sort();
	filesEmpty.hidden = names.length > 0;
	for (const name of names) {
		const stat = workFs.stat(`/${name}`);
		if (!stat || stat.type === "dir") continue;
		const row = document.createElement("li");
		const label = document.createElement("span");
		label.className = "file-name";
		label.textContent = name;
		label.title = name;
		const size = document.createElement("span");
		size.className = "file-size";
		size.textContent = formatBytes(stat.size ?? 0);
		const download = document.createElement("button");
		download.type = "button";
		download.className = "file-download";
		download.textContent = "download";
		download.addEventListener("click", () => {
			const bytes = workFs.readFile(`/${name}`);
			const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = name;
			anchor.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
		});
		row.append(label, size, download);
		filesList.append(row);
	}
}

function toggleFiles(open = filesPanel.hidden): void {
	filesPanel.hidden = !open;
	if (open) refreshFiles();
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
	$("#status-iso").textContent = WebMachine.crossOriginIsolated() ? "isolated" : "no";
}

window.setInterval(updateStats, 1000);

function attachMachine(created: WebMachine): void {
	machine = created;
	terminal.write(created.consoleText());
	created.onOutput((text) => terminal.write(text));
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
		!created.persistence.enabled &&
		!currentWisp &&
		!created.spec.worker &&
		(created.stats()?.cpus ?? 1) === 1;
	suspendBtn.hidden = !suspendable;
	suspendBtn.textContent = "suspend";
	suspendBtn.disabled = false;
	resumeSavedBtn.hidden =
		!savedSnapshot ||
		savedSnapshot.persistence ||
		params.get("persist") !== "0" ||
		savedSnapshot.distroUrl !== currentDistroUrl;
	resumeSavedBtn.disabled = false;

	setState(created.state);
	hideBootProgress();
	if (activeTab === "display") canvas.focus();
	else terminal.focus();
	terminal.scrollToBottom();

	const persistence = created.persistence;
	if (persistence.notice) toast(`persistence unavailable: ${persistence.notice}`);
	updateStats();

	window.__webmachine = { machine: created, WebMachine, version: VERSION, workFs };
}

function restoreSpec() {
	return {
		display: params.get("display") === "0" ? false : { width: 640, height: 480 },
		sound: params.get("sound") === "0" ? false : audio,
		network: "none" as const,
		mounts: { "/mnt/work": workFs },
		...(currentDistroUrl ? { distroUrl: currentDistroUrl } : {}),
	};
}

async function toggleSuspend(): Promise<void> {
	if (suspendedSnapshot) return resumeMachine();
	const current = machine;
	if (!current || current.state !== "running") return;
	if (current.persistence.enabled) {
		toast("suspend needs an in-memory disk; boot with ?persist=0");
		return;
	}
	suspendBtn.disabled = true;
	suspendRequested = true;
	try {
		const bytes = await current.snapshotBytes({ stop: true });
		suspendedSnapshot = bytes;
		const durable = await saveSavedSnapshot(bytes);
		if (machine === current) machine = undefined;
		setState("stopped");
		if (stateLabel) stateLabel.textContent = "suspended";
		stopDisplayLoop();
		setTab("tty");
		suspendBtn.hidden = false;
		suspendBtn.textContent = "resume";
		suspendBtn.disabled = false;
		resumeSavedBtn.hidden = !durable;
		toast(durable ? "machine suspended; it can be resumed after a reload" : "machine suspended in memory only");
	} catch (error) {
		toast(`suspend failed: ${error instanceof Error ? error.message : String(error)}`);
		suspendBtn.disabled = false;
	} finally {
		suspendRequested = false;
	}
}

async function resumeMachine(): Promise<void> {
	const snapshot = suspendedSnapshot;
	if (!snapshot) return;
	suspendBtn.disabled = true;
	try {
		const created = await WebMachine.restoreBytes(snapshot, restoreSpec());
		suspendedSnapshot = undefined;
		attachMachine(created);
		terminal.write("\r\n\x1b[38;5;150m[resumed]\x1b[0m\r\n");
		toast("machine resumed");
	} catch (error) {
		toast(`resume failed: ${error instanceof Error ? error.message : String(error)}`);
		suspendBtn.disabled = false;
		suspendBtn.textContent = "resume";
		console.error("[webmachine] resume", error);
	}
}

async function resumeSaved(): Promise<void> {
	const saved = savedSnapshot;
	if (!saved) return;
	if (saved.persistence || params.get("persist") !== "0") {
		toast("saved snapshots need an in-memory disk; open with ?persist=0");
		return;
	}
	if (saved.distroUrl !== currentDistroUrl) {
		toast("saved snapshot was taken with a different distro image");
		return;
	}
	resumeSavedBtn.disabled = true;
	try {
		if (machine) {
			await machine.stop().catch(() => undefined);
			machine = undefined;
		}
		const created = await WebMachine.restoreBytes(saved.bytes, restoreSpec());
		savedSnapshot = undefined;
		await deleteSavedSnapshot();
		attachMachine(created);
		resumeSavedBtn.hidden = true;
		terminal.write("\r\n\x1b[38;5;150m[resumed saved session]\x1b[0m\r\n");
		toast("saved session resumed");
	} catch (error) {
		toast(`resume saved failed: ${error instanceof Error ? error.message : String(error)}`);
		console.error("[webmachine] resume saved", error);
	} finally {
		resumeSavedBtn.disabled = false;
	}
}

async function start(): Promise<void> {
	if (booting) return;
	booting = true;
	const gen = ++generation;
	const bootStartedAt = performance.now();

	errorEl.hidden = true;
	showBootProgress({ stage: "boot" });
	setState("booting");
	resetDisplay();
	suspendedSnapshot = undefined;
	suspendBtn.hidden = true;
	suspendBtn.textContent = "suspend";
	resumeSavedBtn.hidden = true;
	terminal.reset();
	terminal.write(`\x1b[38;5;150mwebmachine\x1b[0m \x1b[38;5;245mv${VERSION} · unkernel backend · aarch64\x1b[0m\r\n\r\n`);

	try {
		if (machine) {
			await machine.shutdown().catch(() => machine?.stop().catch(() => undefined));
			machine = undefined;
		}
		if (gen !== generation) return;

		const distroUrl = await resolveDistro();
		currentDistroUrl = distroUrl;
		const memoryMiB = Number(params.get("mem") ?? 256);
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
		const source = distroUrl ? distroUrl.split("/").pop() ?? "distro" : "base shell (busybox)";
		sourceEl.textContent = cpus > 1 ? `${source} · ${cpus} cpu` : source;
		const workerMode = params.get("worker") === "1" || cpus > 1;
		const created = await bootMachine(
			{
				memoryMiB: Number.isFinite(memoryMiB) ? memoryMiB : 256,
				network: wispUrl ? "wisp" : "none",
				...(wispUrl ? { wispUrl } : {}),
				jit: params.get("jit") !== "0",
				worker: workerMode,
				cpus,
				...(workerMode ? {} : { mounts: { "/mnt/work": workFs } }),
				...(kernelUrl ? { kernelUrl } : {}),
				distroUrl,
				persistence: params.get("persist") !== "0",
				display: params.get("display") === "0" ? false : { width: 640, height: 480 },
				sound: params.get("sound") === "0" ? false : audio,
			},
			{ onProgress: showBootProgress },
		);

		if (gen !== generation) {
			await created.stop().catch(() => undefined);
			return;
		}

		attachMachine(created);
		window.__wmTimings = {
			bootStart: bootStartedAt,
			running: performance.now(),
		};
	} catch (error) {
		if (gen !== generation) return;
		machine = undefined;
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

const resizeObserver = new ResizeObserver(() => {
	try {
		fit.fit();
		if (machine) machine.resize(terminal.cols, terminal.rows);
	} catch {
		// The terminal can be mid-teardown during a resize; ignore.
	}
});
resizeObserver.observe(terminalEl);

restartBtn.addEventListener("click", () => void start());
retryBtn.addEventListener("click", () => void start());
suspendBtn.addEventListener("click", () => void toggleSuspend());
resumeSavedBtn.addEventListener("click", () => void resumeSaved());
filesBtn.addEventListener("click", () => toggleFiles());
filesClose.addEventListener("click", () => toggleFiles(false));
filesUpload.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", async () => {
	const files = [...(fileInput.files ?? [])];
	for (const file of files) {
		const path = `/${file.name}`;
		workFs.writeFile(path, new Uint8Array(await file.arrayBuffer()));
		// MemoryFs.onChange reports guest changes, not host writes, so persist
		// an upload explicitly.
		await saveWorkspaceFile(path);
	}
	fileInput.value = "";
	refreshFiles();
	if (files.length > 0) toast(`uploaded ${files.length} file${files.length === 1 ? "" : "s"} to /mnt/work`);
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

canvas.addEventListener("pointermove", (event) => {
	const input = machine?.input;
	if (!input || activeTab !== "display") return;
	if (input.tabletOpen) {
		const rect = canvas.getBoundingClientRect();
		input.moveTo((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
	} else {
		input.move(event.movementX, event.movementY);
	}
});

canvas.addEventListener("pointerdown", (event) => {
	const input = machine?.input;
	if (!input) return;
	canvas.focus();
	canvas.setPointerCapture(event.pointerId);
	const button = event.button === 2 ? BTN_RIGHT : event.button === 1 ? BTN_MIDDLE : BTN_LEFT;
	if (input.tabletOpen) input.tabletButton(button, true);
	else input.button(button, true);
	event.preventDefault();
});

canvas.addEventListener("pointerup", (event) => {
	const input = machine?.input;
	if (!input) return;
	const button = event.button === 2 ? BTN_RIGHT : event.button === 1 ? BTN_MIDDLE : BTN_LEFT;
	if (input.tabletOpen) input.tabletButton(button, false);
	else input.button(button, false);
});

canvas.addEventListener(
	"wheel",
	(event) => {
		const input = machine?.input;
		if (!input) return;
		event.preventDefault();
		const clicks = Math.sign(-event.deltaY);
		if (input.tabletOpen) input.tabletWheel(clicks);
		else input.wheel(clicks);
	},
	{ passive: false },
);

canvas.addEventListener("contextmenu", (event) => event.preventDefault());
resetBtn.addEventListener("click", async () => {
	resetBtn.disabled = true;
	try {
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
void Promise.all([loadWorkspace(), loadSavedSnapshot()]).finally(() => void start());
