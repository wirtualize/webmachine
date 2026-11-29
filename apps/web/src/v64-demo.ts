import { V64Machine, type V64BootProgress, type V64State } from "@wirtualize/webmachine-v64";
import { loadV64DemoManifest, type V64DemoManifest } from "./v64-manifest.js";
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
const uptimeEl = $<HTMLSpanElement>("#v64-status-uptime");
const statusMemEl = $<HTMLSpanElement>("#v64-status-mem");
const statusDisplayEl = $<HTMLSpanElement>("#v64-status-display");
const statusCpusEl = $<HTMLSpanElement>("#v64-status-cpus");
const statusDiskEl = $<HTMLSpanElement>("#v64-status-disk");
const statusFirmwareEl = $<HTMLSpanElement>("#v64-status-firmware");
const firmwareSelect = $<HTMLSelectElement>("#v64-opt-firmware");
const machineSelect = $<HTMLSelectElement>("#v64-opt-machine");
const diskInput = $<HTMLInputElement>("#v64-opt-disk");
const diskBackendSelect = $<HTMLSelectElement>("#v64-opt-backend");
const applyOptionsButton = $<HTMLButtonElement>("#v64-opt-apply");

const STAGE_LABELS: Record<string, string> = {
	validate: "checking browser support",
	"resolve-iso": "resolving the Alpine ISO",
	load: "loading v64 and compiling wasm",
	start: "starting the firmware and the Alpine kernel",
	login: "waiting for the serial login",
	shell: "logging in on the serial console",
	running: "serial shell ready",
	stopping: "stopping",
	stopped: "stopped",
	failed: "failed",
};

/**
 * PS/2 set-1 make codes for physical keys. Extended keys carry their 0xE0
 * prefix, matching what v64's keyboard_send_scancodes() expects (see its
 * src/app/keys.js). Release codes are derived by setting 0x80 on the final
 * byte, e.g. ArrowUp [0xE0, 0x48] -> [0xE0, 0xC8].
 *
 * This is a physical-key map for the emulated US layout: Shift is sent as its
 * own key, so the guest decides that Shift+a is "A". It is deliberately not a
 * character-level translation table.
 */
const KEYMAP: Readonly<Record<string, readonly number[]>> = Object.freeze({
	Escape: [0x01],
	Digit1: [0x02],
	Digit2: [0x03],
	Digit3: [0x04],
	Digit4: [0x05],
	Digit5: [0x06],
	Digit6: [0x07],
	Digit7: [0x08],
	Digit8: [0x09],
	Digit9: [0x0a],
	Digit0: [0x0b],
	Minus: [0x0c],
	Equal: [0x0d],
	Backspace: [0x0e],
	Tab: [0x0f],
	KeyQ: [0x10],
	KeyW: [0x11],
	KeyE: [0x12],
	KeyR: [0x13],
	KeyT: [0x14],
	KeyY: [0x15],
	KeyU: [0x16],
	KeyI: [0x17],
	KeyO: [0x18],
	KeyP: [0x19],
	BracketLeft: [0x1a],
	BracketRight: [0x1b],
	Enter: [0x1c],
	ControlLeft: [0x1d],
	KeyA: [0x1e],
	KeyS: [0x1f],
	KeyD: [0x20],
	KeyF: [0x21],
	KeyG: [0x22],
	KeyH: [0x23],
	KeyJ: [0x24],
	KeyK: [0x25],
	KeyL: [0x26],
	Semicolon: [0x27],
	Quote: [0x28],
	Backquote: [0x29],
	ShiftLeft: [0x2a],
	Backslash: [0x2b],
	KeyZ: [0x2c],
	KeyX: [0x2d],
	KeyC: [0x2e],
	KeyV: [0x2f],
	KeyB: [0x30],
	KeyN: [0x31],
	KeyM: [0x32],
	Comma: [0x33],
	Period: [0x34],
	Slash: [0x35],
	ShiftRight: [0x36],
	NumpadMultiply: [0x37],
	AltLeft: [0x38],
	Space: [0x39],
	CapsLock: [0x3a],
	F1: [0x3b],
	F2: [0x3c],
	F3: [0x3d],
	F4: [0x3e],
	F5: [0x3f],
	F6: [0x40],
	F7: [0x41],
	F8: [0x42],
	F9: [0x43],
	F10: [0x44],
	NumLock: [0x45],
	ScrollLock: [0x46],
	Numpad7: [0x47],
	Numpad8: [0x48],
	Numpad9: [0x49],
	NumpadSubtract: [0x4a],
	Numpad4: [0x4b],
	Numpad5: [0x4c],
	Numpad6: [0x4d],
	NumpadAdd: [0x4e],
	Numpad1: [0x4f],
	Numpad2: [0x50],
	Numpad3: [0x51],
	Numpad0: [0x52],
	NumpadDecimal: [0x53],
	IntlBackslash: [0x56],
	F11: [0x57],
	F12: [0x58],
	NumpadEnter: [0xe0, 0x1c],
	ControlRight: [0xe0, 0x1d],
	NumpadDivide: [0xe0, 0x35],
	PrintScreen: [0xe0, 0x37],
	AltRight: [0xe0, 0x38],
	Home: [0xe0, 0x47],
	ArrowUp: [0xe0, 0x48],
	PageUp: [0xe0, 0x49],
	ArrowLeft: [0xe0, 0x4b],
	ArrowRight: [0xe0, 0x4d],
	End: [0xe0, 0x4f],
	ArrowDown: [0xe0, 0x50],
	PageDown: [0xe0, 0x51],
	Insert: [0xe0, 0x52],
	Delete: [0xe0, 0x53],
	MetaLeft: [0xe0, 0x5b],
	MetaRight: [0xe0, 0x5c],
	ContextMenu: [0xe0, 0x5d],
});

function releaseSequence(sequence: readonly number[]): number[] {
	return sequence.map((code, index) => (index === sequence.length - 1 ? code | 0x80 : code));
}

let machine: V64Machine | undefined;
let manifest: V64DemoManifest | undefined;
let generation = 0;
let booting = false;
let bootStartedAt = 0;
let serialBuffer = "";
let serialPending = "";
let serialFrame = 0;
let lastScale = -1;
const pressedKeys = new Set<string>();
const syntheticShift = new Set<string>();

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
	statusMemEl.textContent = "512 MiB";
	statusDisplayEl.textContent = "1024×768 text";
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

function sendMake(sequence: readonly number[]): void {
	try {
		machine?.sendScancodes([...sequence]);
	} catch {
		// A machine that stopped between keydown and send must not break the page.
	}
}

function sendBreak(sequence: readonly number[]): void {
	try {
		machine?.sendScancodes(releaseSequence(sequence));
	} catch {
		// See sendMake.
	}
}

function releaseAllKeys(): void {
	if (!machine) {
		pressedKeys.clear();
		syntheticShift.clear();
		return;
	}
	for (const code of pressedKeys) {
		const sequence = KEYMAP[code];
		if (sequence) sendBreak(sequence);
	}
	pressedKeys.clear();
	if (syntheticShift.size > 0) {
		sendBreak([0x2a]);
		syntheticShift.clear();
	}
}

function forwardKey(event: KeyboardEvent, down: boolean): void {
	const sequence = KEYMAP[event.code];
	if (!sequence) return;
	event.preventDefault();
	event.stopPropagation();
	if (!machine?.booted) return;
	if (down) {
		if (event.repeat) return;
		// Synthetic events (and some browser automation) set shiftKey without
		// a separate Shift keydown. A real keyboard sends ShiftLeft/
		// ShiftRight first, so this only fills the gap.
		const shiftAlreadyDown = pressedKeys.has("ShiftLeft") || pressedKeys.has("ShiftRight");
		if (event.shiftKey && !shiftAlreadyDown && !syntheticShift.has(event.code)) {
			sendMake([0x2a]);
			syntheticShift.add(event.code);
		}
		pressedKeys.add(event.code);
		sendMake(sequence);
	} else {
		if (!pressedKeys.delete(event.code)) return;
		sendBreak(sequence);
		if (syntheticShift.delete(event.code)) sendBreak([0x2a]);
	}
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
	stageLabel.textContent = "preparing";
	bootMessage.textContent = "preparing the v64 emulator";
	bootStrip.hidden = false;
	bootStrip.dataset.indeterminate = "true";
	bootBar.style.width = "0%";
	applyOptionsButton.disabled = true;
	applyOptionsButton.title = "wait for the current boot to finish";

	const previous = machine;
	machine = undefined;
	releaseAllKeys();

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
			const diskMiB = Number(params.get("disk") ?? 0);
			const diskBackend = params.get("backend") === "idb" ? "idb" : "memory";
			const diskName = params.get("diskname") ?? "v64-hda";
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
				},
				memoryMiB: 512,
				...(acpi || machineType === "q35" ? { acpi: true } : {}),
				...(machineType === "q35" ? { machineType } : {}),
				...(firmware === "uefi" ? { firmware } : {}),
				...(Number.isFinite(diskMiB) && diskMiB > 0
					? { disk: { sizeMiB: diskMiB, backend: diskBackend, name: diskName } }
					: {}),
				display: { width: SCREEN_WIDTH, height: SCREEN_HEIGHT },
				screenContainer,
				artifacts: {
					wasmUrl: "/v64/build/v86.wasm",
					graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
					biosUrl: "/v64/bios/seabios.bin",
					vgaBiosUrl: "/v64/bios/vgabios.bin",
					uefiCodeUrl: "/v64/bios/ovmf-code.fd",
					uefiVarsUrl: "/v64/bios/ovmf-vars.fd",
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
			statusDiskEl.textContent = created.capabilities.persistence.length
				? created.capabilities.persistence.join(", ")
				: "none";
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
			releaseAllKeys();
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

screenContainer.addEventListener("pointerdown", () => screenContainer.focus());
screenContainer.addEventListener("keydown", (event) => forwardKey(event, true));
screenContainer.addEventListener("keyup", (event) => forwardKey(event, false));
screenContainer.addEventListener("blur", releaseAllKeys);
window.addEventListener("blur", releaseAllKeys);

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
	diskInput.value = params.get("disk") ?? "0";
	diskBackendSelect.value = params.get("backend") === "idb" ? "idb" : "memory";
}

applyOptionsButton.addEventListener("click", () => {
	if (booting) return;
	const params = new URLSearchParams(location.search);
	if (firmwareSelect.value === "uefi") params.set("uefi", "1");
	else params.delete("uefi");
	if (machineSelect.value === "q35" || machineSelect.value === "i440fx") params.set("machine", machineSelect.value);
	else params.delete("machine");
	const diskMiB = Number(diskInput.value);
	if (Number.isFinite(diskMiB) && diskMiB > 0) {
		params.set("disk", String(Math.min(4096, Math.max(1, Math.round(diskMiB)))));
		params.set("backend", diskBackendSelect.value === "idb" ? "idb" : "memory");
	} else {
		params.delete("disk");
		params.delete("backend");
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
	releaseAllKeys();
	void machine?.stop().catch(() => undefined);
});

setState("booting");
commandInput.disabled = true;
sendButton.disabled = true;
fitScreen();
startBoot();
