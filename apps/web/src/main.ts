import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { VERSION, WebMachine, boot as bootMachine, type BootProgress, type MachineState } from "@wirtualize/webmachine";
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
	if (requested) return requested.startsWith("/") || requested.includes("://") ? requested : `/distros/${requested}.erofs`;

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

function updateStats(): void {
	if (!machine || machine.state !== "running") return;
	$("#status-mem").textContent = `${machine.memoryMiB} MiB`;
	$("#status-uptime").textContent = `${(machine.uptimeMs() / 1000).toFixed(1)}s`;
	const stats = machine.stats();
	if (stats) {
		const jit = stats.jit;
		$("#status-jit").textContent = jit.enabled ? `${jit.compiled} fn` : "off";
	}
	const persistence = machine.persistence;
	$("#status-disk").textContent = persistence.enabled ? "indexeddb" : "none";
	$("#status-iso").textContent = WebMachine.crossOriginIsolated() ? "isolated" : "no";
}

window.setInterval(updateStats, 1000);

async function start(): Promise<void> {
	if (booting) return;
	booting = true;
	const gen = ++generation;
	const bootStartedAt = performance.now();

	errorEl.hidden = true;
	showBootProgress({ stage: "boot" });
	setState("booting");
	terminal.reset();
	terminal.write(`\x1b[38;5;150mwebmachine\x1b[0m \x1b[38;5;245mv${VERSION} · unkernel backend · aarch64\x1b[0m\r\n\r\n`);

	try {
		if (machine) {
			await machine.shutdown().catch(() => machine?.stop().catch(() => undefined));
			machine = undefined;
		}
		if (gen !== generation) return;

		const distroUrl = await resolveDistro();
		sourceEl.textContent = distroUrl ? distroUrl.split("/").pop() ?? "distro" : "base shell (busybox)";

		const memoryMiB = Number(params.get("mem") ?? 256);
		const created = await bootMachine(
			{
				memoryMiB: Number.isFinite(memoryMiB) ? memoryMiB : 256,
				jit: params.get("jit") !== "0",
				worker: params.get("worker") === "1",
				distroUrl,
				persistence: params.get("persist") !== "0",
			},
			{ onProgress: showBootProgress },
		);

		if (gen !== generation) {
			await created.stop().catch(() => undefined);
			return;
		}

		machine = created;
		terminal.write(created.consoleText());
		created.onOutput((text) => terminal.write(text));
		created.on("state", (state) => {
			if (machine !== created) return;
			setState(state);
			if (state === "running") {
				hideBootProgress();
				performance.mark("wm-running");
			}
		});
		created.on("exit", (exit) => {
			if (machine !== created) return;
			terminal.write(`\r\n\x1b[38;5;245m[machine exited: ${exit.kind ?? "halt"} ${exit.code}]\x1b[0m\r\n`);
		});

		setState(created.state);
		hideBootProgress();
		terminal.focus();
		terminal.scrollToBottom();

		const persistence = created.persistence;
		if (persistence.notice) toast(`persistence unavailable: ${persistence.notice}`);
		updateStats();

		window.__webmachine = {
			machine: created,
			WebMachine,
			version: VERSION,
		};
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
});

setState("booting");
void start();
