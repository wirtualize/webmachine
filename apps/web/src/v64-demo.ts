import { V64Machine, type V64BootProgress, type V64State, type V64Stats } from "@wirtualize/webmachine-v64";
import { attachPs2Keyboard, Ps2Keyboard } from "./ps2-keyboard.js";
import { loadV64DemoManifest, type V64DemoManifest } from "./v64-manifest.js";
import { persistentStorageLabel, requestPersistentStorage } from "./storage.js";
import "./v64-demo.css";

const SCREEN_WIDTH = 1024;
const SCREEN_HEIGHT = 768;
const MAX_SERIAL_CHARS = 256 * 1024;

const $ = <T extends HTMLElement>(selector: string): T => {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
};

const statePill = $<HTMLDivElement>("#v64-state");
const stateLabel = $<HTMLSpanElement>("#v64-state-label");
const stageLabel = $<HTMLSpanElement>("#v64-stage");
const clockEl = $<HTMLSpanElement>("#v64-clock");
const bootStrip = $<HTMLDivElement>("#v64-boot");
const bootMessage = $<HTMLSpanElement>("#v64-boot-message");
const bootBar = $<HTMLElement>("#v64-boot-bar");
const screenShell = $<HTMLDivElement>("#v64-screen-shell");
const screenContainer = $<HTMLDivElement>("#v64-screen");
const serialEl = $<HTMLPreElement>("#v64-serial");
const serialCount = $<HTMLSpanElement>("#v64-serial-count");
const commandForm = $<HTMLFormElement>("#v64-command-form");
const commandInput = $<HTMLInputElement>("#v64-command");
const sendButton = $<HTMLButtonElement>("#v64-send");
const restartButton = $<HTMLButtonElement>("#v64-restart");
const retryButton = $<HTMLButtonElement>("#v64-retry");
const errorEl = $<HTMLDivElement>("#v64-error");
const errorMessage = $<HTMLPreElement>("#v64-error-message");
const commitEl = $<HTMLElement>("#v64-commit");
const isoHashEl = $<HTMLElement>("#v64-iso-hash");
const isoStatusEl = $<HTMLElement>("#v64-iso-status");
const integrityEl = $<HTMLElement>("#v64-integrity");
const uptimeEl = $<HTMLSpanElement>("#v64-status-uptime");
const statusMemEl = $<HTMLSpanElement>("#v64-status-mem");
const statusDisplayEl = $<HTMLSpanElement>("#v64-status-display");
const statusCpusEl = $<HTMLSpanElement>("#v64-status-cpus");
const statusDiskEl = $<HTMLSpanElement>("#v64-status-disk");
const statusStorageEl = $<HTMLSpanElement>("#v64-status-storage");
const statusFirmwareEl = $<HTMLSpanElement>("#v64-status-firmware");
const statusNetEl = $<HTMLSpanElement>("#v64-status-net");
const firmwareSelect = $<HTMLSelectElement>("#v64-opt-firmware");
const machineSelect = $<HTMLSelectElement>("#v64-opt-machine");
const cpuFeaturesSelect = $<HTMLSelectElement>("#v64-opt-cpu");
const isoIntegritySelect = $<HTMLSelectElement>("#v64-opt-iso");
const diskInput = $<HTMLInputElement>("#v64-opt-disk");
const diskBackendSelect = $<HTMLSelectElement>("#v64-opt-backend");
const networkSelect = $<HTMLSelectElement>("#v64-opt-network");
const wispInput = $<HTMLInputElement>("#v64-opt-wisp");
const applyOptionsButton = $<HTMLButtonElement>("#v64-opt-apply");

const STAGE_LABELS: Record<string, string> = {
	validate: "checking browser support",
	"resolve-iso": "resolving the Alpine ISO",
	verify: "verifying the firmware, wasm and media",
	load: "loading v64 and compiling wasm",
	start: "starting the firmware and the Alpine kernel",
	login: "waiting for the serial login",
	shell: "logging in on the serial console",
	running: "serial shell ready",
	stopping: "stopping",
	stopped: "stopped",
	failed: "failed",
};

let machine: V64Machine | undefined;
let manifest: V64DemoManifest | undefined;
let generation = 0;
let booting = false;
let bootStartedAt = 0;
let serialBuffer = "";
let serialPending = "";
let serialFrame = 0;
let lastScale = -1;

const keyboard = new Ps2Keyboard({
	send: (codes) => machine?.sendScancodes(codes),
	isActive: () => machine?.booted ?? false,
});

function setState(state: V64State): void {
	statePill.dataset.state = state;
	stateLabel.textContent = state;
	restartButton.disabled = state === "booting" || state === "stopping";
	commandInput.disabled = state !== "running";
	sendButton.disabled = state !== "running";
}

function setProgress(progress: V64BootProgress): void {
	stageLabel.textContent = STAGE_LABELS[progress.stage] ?? progress.stage.replaceAll("-", " ");
	if (progress.message) bootMessage.textContent = progress.message;
	bootStrip.dataset.indeterminate = "true";
	bootStrip.hidden = false;
	bootBar.style.width = "0%";
	if (progress.stage === "running") {
		bootStrip.dataset.indeterminate = "false";
		bootBar.style.width = "100%";
		bootMessage.textContent = "serial shell ready";
	}
}

function bootCompleted(): void {
	bootStrip.dataset.indeterminate = "false";
	bootBar.style.width = "100%";
	bootMessage.textContent = "serial shell ready";
	stageLabel.textContent = STAGE_LABELS.running ?? "running";
	const bootMs = machine?.stats().boot.bootMs;
	if (bootMs !== null && bootMs !== undefined) {
		clockEl.textContent = `ready in ${(bootMs / 1000).toFixed(1)} s`;
	}
}

function showError(error: unknown): void {
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	errorMessage.textContent = message;
	errorEl.hidden = false;
	console.error("[v64-demo]", error);
}

function hideError(): void {
	errorEl.hidden = true;
	errorMessage.textContent = "";
}

function resetSerial(): void {
	serialBuffer = "";
	serialPending = "";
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
		serialBuffer += serialPending;
		serialPending = "";
	}
	if (serialBuffer.length > MAX_SERIAL_CHARS) {
		serialBuffer = serialBuffer.slice(-MAX_SERIAL_CHARS);
	}
	const stickToBottom = serialEl.scrollHeight - serialEl.scrollTop - serialEl.clientHeight < 48;
	serialEl.textContent = serialBuffer;
	if (stickToBottom) serialEl.scrollTop = serialEl.scrollHeight;
	serialCount.textContent = formatBytes(new TextEncoder().encode(serialBuffer).length);
}

function appendSerial(chunk: string): void {
	serialPending += chunk;
	if (!serialFrame) serialFrame = requestAnimationFrame(flushSerial);
}

function updateProvenance(current: V64DemoManifest): void {
	commitEl.textContent = current.v64.commit.slice(0, 12);
	commitEl.title = current.v64.commit;
	isoHashEl.textContent = current.iso.sha256.slice(0, 16) + "…";
	isoHashEl.title = current.iso.sha256;
	// The manifest digest is provenance until the SDK has hashed the bytes.
	// Do not present it as a check that ran.
	isoHashEl.dataset.verified = "false";
	isoStatusEl.textContent = "(recorded, not verified)";
	integrityEl.textContent = "artifacts: waiting for the boot";
	integrityEl.title = "";
	statusMemEl.textContent = "512 MiB";
	statusDisplayEl.textContent = "1024×768 text";
}

function updateIntegrity(stats: V64Stats): void {
	const integrity = stats.integrity;
	const iso = integrity.iso;
	if (iso?.verified) {
		isoHashEl.dataset.verified = "true";
		isoStatusEl.textContent =
			iso.verificationMs === null ? "(verified)" : `(verified in ${(iso.verificationMs / 1000).toFixed(2)} s)`;
	} else {
		isoHashEl.dataset.verified = "false";
		isoStatusEl.textContent = iso?.recordedSha256 ? "(recorded, not verified)" : "(no digest recorded)";
	}

	const verified = integrity.verified.filter((name) => name !== "iso");
	const unrecorded = integrity.unrecorded.filter((name) => name !== "iso");
	const elapsed = integrity.verificationMs === null ? "" : ` in ${(integrity.verificationMs / 1000).toFixed(2)} s`;
	const unrecordedText = unrecorded.length ? `, ${unrecorded.length} unrecorded` : "";
	integrityEl.textContent = `artifacts: ${verified.length} verified${unrecordedText}${elapsed}`;
	integrityEl.title = integrity.assets
		.map(
			(asset) =>
				`${asset.label}: ${asset.verified ? "verified" : asset.recordedSha256 ? "recorded only" : "unrecorded"} ` +
				`(${asset.sha256.slice(0, 16)}…)`,
		)
		.join("\n");
}

function fitScreen(): void {
	const available = screenShell.clientWidth;
	if (!available) return;
	const scale = Math.min(1, available / SCREEN_WIDTH);
	if (Math.abs(scale - lastScale) < 0.001) return;
	lastScale = scale;
	screenContainer.style.transform = `scale(${scale})`;
	screenShell.style.height = `${Math.ceil(SCREEN_HEIGHT * scale)}px`;
}

function startBoot(): void {
	if (booting) return;
	booting = true;
	const run = ++generation;
	bootStartedAt = performance.now();

	window.machine = undefined;
	window.v64Demo = undefined;
	hideError();
	resetSerial();
	setState("booting");
	statusNetEl.textContent = "none";
	stageLabel.textContent = "preparing";
	bootMessage.textContent = "preparing the v64 emulator";
	bootStrip.hidden = false;
	bootStrip.dataset.indeterminate = "true";
	bootBar.style.width = "0%";
	applyOptionsButton.disabled = true;
	applyOptionsButton.title = "wait for the current boot to finish";

	const previous = machine;
	machine = undefined;
	keyboard.releaseAll();

	void (async () => {
		try {
			if (previous) await previous.stop().catch(() => undefined);
			if (run !== generation) return;
			const current = manifest ?? (await loadV64DemoManifest());
			if (run !== generation) return;
			manifest = current;
			updateProvenance(current);

			const support = V64Machine.checkSupport();
			if (!support.supported) {
				throw new Error(
					"This browser cannot run the v64 backend: " +
						support.reasons.join("; ") +
						". The pinned /v64/build/libv86.js bundle is required.",
				);
			}

			const params = new URLSearchParams(location.search);
			// Opt-in: download and hash the 66 MiB ISO before boot. The default
			// path keeps SeaBIOS streaming it with Range requests and labels the
			// recorded digest as not verified.
			const verifyIso = params.get("verifyiso") === "1";
			const cpuParam = params.get("cpu");
			const cpuFeatures =
				cpuParam === "x86-64-v1" || cpuParam === "x86-64-v2" || cpuParam === "x86-64-v3"
					? cpuParam
					: undefined;
			const fileSha256 = (file: string): string | undefined => current.files?.[file]?.sha256;
			const diskMiB = Number(params.get("disk") ?? 0);
			const diskBackend = params.get("backend") === "idb" ? "idb" : "memory";
			const diskName = params.get("diskname") ?? "v64-hda";
			const network = params.get("net") === "wisp" ? "wisp" : "none";
			const wispUrl = (params.get("wisp") ?? "").trim();
			if (network === "wisp" && !wispUrl) {
				throw new Error(
					"net=wisp needs a relay URL too, e.g. ?net=wisp&wisp=wisp://127.0.0.1:6001/ " +
						"(start one with `pnpm wisp`).",
				);
			}
			const firmware = params.get("uefi") === "1" ? "uefi" : "bios";
			// OVMF requires q35 + ACPI; SeaBIOS keeps the default i440fx box.
			const acpi = params.get("acpi") === "1" || firmware === "uefi";
			// UEFI defaults to q35; `?machine=i440fx` selects the i440fx layout,
			// where the SDK enables v64's required qemu_compatible mode.
			const requestedMachine = params.get("machine");
			const machineType =
				requestedMachine === "q35" || requestedMachine === "i440fx"
					? requestedMachine
					: firmware === "uefi"
						? "q35"
						: "i440fx";
			// Persistent disks are evictable without the browser's permission,
			// so ask before the machine creates an IndexedDB disk.
			if (Number.isFinite(diskMiB) && diskMiB > 0 && diskBackend === "idb") {
				const storage = await requestPersistentStorage();
				statusStorageEl.textContent = persistentStorageLabel(storage);
				statusStorageEl.title = storage.persisted
					? "the browser granted persistent storage for this origin"
					: `storage is best-effort${storage.error ? `: ${storage.error}` : ""}; the browser may evict the disk`;
				if (!storage.persisted) console.warn("[v64-demo] persistent storage was not granted", storage);
			} else {
				statusStorageEl.textContent = "none";
			}

			const created = new V64Machine({
				// Pinned local artifacts staged by `pnpm setup:v64-demo`.
				// `?disk=<MiB>` attaches an IDE disk (hda): `backend=idb`
				// selects the persistent IndexedDB write-back disk, otherwise
				// it is a non-persistent in-memory buffer.
				iso: {
					url: current.iso.url,
					size: current.iso.size,
					sha256: current.iso.sha256,
					name: current.iso.name,
					...(verifyIso ? { verify: true } : {}),
				},
				memoryMiB: 512,
				...(acpi || machineType === "q35" ? { acpi: true } : {}),
				...(machineType === "q35" ? { machineType } : {}),
				...(firmware === "uefi" ? { firmware } : {}),
				...(cpuFeatures ? { cpuFeatures } : {}),
				...(Number.isFinite(diskMiB) && diskMiB > 0
					? { disk: { sizeMiB: diskMiB, backend: diskBackend, name: diskName } }
					: {}),
				network,
				...(network === "wisp" ? { wispUrl } : {}),
				display: { width: SCREEN_WIDTH, height: SCREEN_HEIGHT },
				screenContainer,
				// Hashes come from the staging manifest, so the SDK verifies the
				// exact bytes the setup script pinned before v64 starts.
				artifacts: {
					wasmUrl: "/v64/build/v86.wasm",
					wasmSha256: fileSha256("build/v86.wasm"),
					graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
					graphicsAdapterSha256: fileSha256("build/v86-bochs-vga.js"),
					biosUrl: "/v64/bios/seabios.bin",
					biosSha256: fileSha256("bios/seabios.bin"),
					vgaBiosUrl: "/v64/bios/vgabios.bin",
					vgaBiosSha256: fileSha256("bios/vgabios.bin"),
					uefiCodeUrl: "/v64/bios/ovmf-code.fd",
					uefiCodeSha256: fileSha256("bios/ovmf-code.fd"),
					uefiVarsUrl: "/v64/bios/ovmf-vars.fd",
					uefiVarsSha256: fileSha256("bios/ovmf-vars.fd"),
					uefiSecureCodeUrl: "/v64/bios/ovmf-secure-code.fd",
					uefiSecureCodeSha256: fileSha256("bios/ovmf-secure-code.fd"),
					uefiSecureVarsUrl: "/v64/bios/ovmf-vars-ms.fd",
					uefiSecureVarsSha256: fileSha256("bios/ovmf-vars-ms.fd"),
					netAdapterUrl: "/v64/build/v86-e1000.js",
					netAdapterSha256: fileSha256("build/v86-e1000.js"),
				},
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
			window.v64Demo = {
				machine: created,
				manifest: current,
				sendScancodes: (codes: number[]) => created.sendScancodes(codes),
			};
			statusCpusEl.textContent = String(created.cpus);
			statusFirmwareEl.textContent = created.capabilities.firmware === "uefi" ? "OVMF" : "SeaBIOS";
			statusNetEl.textContent = created.stats().network
				? `e1000 · wisp · ${created.stats().network?.guestAddress}`
				: "none";
			statusDiskEl.textContent = created.capabilities.persistence.length
				? created.capabilities.persistence.join(", ")
				: "none";
			updateIntegrity(created.stats());
			setState("running");
			bootCompleted();
			fitScreen();
			commandInput.focus();
			console.info("[v64-demo] running", created.stats());
		} catch (error) {
			if (run !== generation) return;
			machine = undefined;
			window.machine = undefined;
			window.v64Demo = undefined;
			keyboard.releaseAll();
			setState("failed");
			stageLabel.textContent = STAGE_LABELS.failed ?? "failed";
			clockEl.textContent = "—";
			showError(error);
		} finally {
			if (run === generation) {
				booting = false;
				applyOptionsButton.disabled = false;
				applyOptionsButton.title = "restart with these options";
			}
		}
	})();
}

attachPs2Keyboard(screenContainer, keyboard);

commandForm.addEventListener("submit", (event) => {
	event.preventDefault();
	const command = commandInput.value;
	if (!command.trim() || !machine?.booted) return;
	machine.write(command + "\n");
	commandInput.value = "";
});

restartButton.addEventListener("click", () => startBoot());
retryButton.addEventListener("click", () => startBoot());

function syncOptionsFromUrl(): void {
	const params = new URLSearchParams(location.search);
	firmwareSelect.value = params.get("uefi") === "1" ? "uefi" : "bios";
	const machine = params.get("machine");
	machineSelect.value = machine === "q35" || machine === "i440fx" ? machine : "";
	const cpu = params.get("cpu");
	cpuFeaturesSelect.value =
		cpu === "x86-64-v1" || cpu === "x86-64-v2" || cpu === "x86-64-v3" ? cpu : "";
	isoIntegritySelect.value = params.get("verifyiso") === "1" ? "verify" : "stream";
	diskInput.value = params.get("disk") ?? "0";
	diskBackendSelect.value = params.get("backend") === "idb" ? "idb" : "memory";
	networkSelect.value = params.get("net") === "wisp" ? "wisp" : "none";
	wispInput.value = params.get("wisp") ?? "";
}

applyOptionsButton.addEventListener("click", () => {
	if (booting) return;
	const params = new URLSearchParams(location.search);
	if (firmwareSelect.value === "uefi") params.set("uefi", "1");
	else params.delete("uefi");
	if (machineSelect.value === "q35" || machineSelect.value === "i440fx") params.set("machine", machineSelect.value);
	else params.delete("machine");
	if (cpuFeaturesSelect.value) params.set("cpu", cpuFeaturesSelect.value);
	else params.delete("cpu");
	if (isoIntegritySelect.value === "verify") params.set("verifyiso", "1");
	else params.delete("verifyiso");
	const diskMiB = Number(diskInput.value);
	if (Number.isFinite(diskMiB) && diskMiB > 0) {
		params.set("disk", String(Math.min(4096, Math.max(1, Math.round(diskMiB)))));
		params.set("backend", diskBackendSelect.value === "idb" ? "idb" : "memory");
	} else {
		params.delete("disk");
		params.delete("backend");
	}
	if (networkSelect.value === "wisp") {
		const wisp = wispInput.value.trim();
		if (!wisp) {
			showError(new Error("a wisp relay URL is required, e.g. wisp://127.0.0.1:6001/ (`pnpm wisp`)"));
			return;
		}
		params.set("net", "wisp");
		params.set("wisp", wisp);
	} else {
		params.delete("net");
		params.delete("wisp");
	}
	history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
	startBoot();
});
syncOptionsFromUrl();

new ResizeObserver(fitScreen).observe(screenShell);
window.setInterval(() => {
	if (booting) {
		clockEl.textContent = `${((performance.now() - bootStartedAt) / 1000).toFixed(1)} s`;
	}
	if (!machine) return;
	const stats = machine.stats();
	if (stats.uptimeMs !== null) uptimeEl.textContent = `${(stats.uptimeMs / 1000).toFixed(1)} s`;
	serialCount.textContent = formatBytes(stats.serial.bytes);
	if (machine.state === "running" && stats.boot.bootMs !== null) {
		clockEl.textContent = `ready in ${(stats.boot.bootMs / 1000).toFixed(1)} s`;
	}
}, 250);

window.addEventListener("pagehide", () => {
	keyboard.releaseAll();
	void machine?.stop().catch(() => undefined);
});

setState("booting");
commandInput.disabled = true;
sendButton.disabled = true;
fitScreen();
startBoot();
