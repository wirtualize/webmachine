/**
 * Multi-machine lab: several independent Unkernel machines in one page.
 *
 * Every card owns one `bootMachine()` handle from the unified runtime, one
 * xterm, one lifecycle and one guest-memory reservation. The page never
 * shares a handle between cards, so stopping, restarting or executing on one
 * card cannot reach another machine.
 *
 * Guest memory is reserved *before* a boot starts and checked against a page
 * budget: a card that would exceed it is refused with an explicit message
 * instead of booting and failing later. That is the resource limit this lab
 * proves; it is not a scheduler, and it does not migrate anything.
 */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
	bootMachine,
	type UnifiedExecResult,
	type UnifiedMachine,
} from "@wirtualize/webmachine-runtime";
import { loadV64DemoManifest, type V64DemoManifest } from "./v64-manifest.js";
import "./multi-demo.css";

const $ = <T extends HTMLElement>(selector: string): T => {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
};

const params = new URLSearchParams(location.search);

function clampInteger(raw: string | null, min: number, max: number, fallback: number): number {
	if (raw === null || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

/** Cards are labelled A..D; the marker is the card's identity in the check. */
const CARD_IDS = ["A", "B", "C", "D"] as const;
const MACHINE_COUNT = clampInteger(params.get("machines"), 2, CARD_IDS.length, 2);
const REQUESTED_MEMORY_MIB = clampInteger(params.get("mem"), 64, 1024, 128);
const MEMORY_BUDGET_MIB = clampInteger(params.get("budget"), 64, 4096, 512);
const REQUESTED_BACKEND = params.get("backend") === "v64" ? "v64" : "unkernel";
const REQUESTED_DISTRO = params.get("distro") === "alpine" ? "alpine" : "base";
const AUTOSTART = params.get("autostart") !== "0";
const ALPINE_URL = "/distros/alpine.erofs";

type CardState = "idle" | "booting" | "running" | "stopping" | "stopped" | "failed" | "refused";
type BackendId = "unkernel" | "v64";

interface IsolationEntry {
	id: string;
	marker: string;
	stdout: string;
	exitCode: number | null;
	/** Other cards' markers that appeared in this card's output. */
	foreign: string[];
	pass: boolean;
}

export interface IsolationReport {
	ok: boolean;
	passed: number;
	total: number;
	ms: number;
	results: IsolationEntry[];
	/** Cards that were not running and were therefore not checked. */
	skipped: string[];
}

export interface MultiMachineView {
	readonly id: string;
	readonly state: CardState;
	readonly memoryMiB: number;
	readonly backend: BackendId | null;
	readonly arch: string | undefined;
	readonly marker: string;
	readonly consoleText: string;
	readonly refused: string | undefined;
	exec(file: string, args?: string[]): Promise<UnifiedExecResult>;
	write(data: string): void;
	start(): Promise<boolean>;
	stop(): Promise<boolean>;
	restart(): Promise<boolean>;
}

export interface MultiLabApi {
	readonly version: 1;
	machine(id: string): MultiMachineView | undefined;
	machines(): MultiMachineView[];
	runInAll(): Promise<IsolationReport>;
	budget(): {
		totalMiB: number;
		usedMiB: number;
		perMachineMiB: number;
		machineCount: number;
		backend: BackendId;
		distro: "base" | "alpine";
	};
	lastIsolation(): IsolationReport | null;
	errors(): string[];
}

interface Card {
	readonly id: string;
	readonly marker: string;
	readonly memoryMiB: number;
	readonly element: HTMLElement;
	readonly terminalHost: HTMLDivElement;
	readonly terminal: Terminal;
	readonly fit: FitAddon;
	readonly stateEl: HTMLDivElement;
	readonly stateLabel: HTMLSpanElement;
	readonly memoryEl: HTMLSpanElement;
	readonly cpuEl: HTMLSpanElement;
	readonly backendEl: HTMLSpanElement;
	readonly archEl: HTMLSpanElement;
	readonly isolationEl: HTMLSpanElement;
	readonly noticeEl: HTMLParagraphElement;
	readonly startBtn: HTMLButtonElement;
	readonly stopBtn: HTMLButtonElement;
	readonly restartBtn: HTMLButtonElement;
	state: CardState;
	backend: BackendId | null;
	machine?: UnifiedMachine;
	reserved: boolean;
	busy: boolean;
	/** A new start/stop supersedes an older one that is still awaiting. */
	generation: number;
	consoleText: string;
	arch?: string;
	refused?: string;
	unsubscribe?: () => void;
}

const machineGrid = $<HTMLDivElement>("#machine-grid");
const budgetEl = $<HTMLSpanElement>("#multi-budget");
const isolationEl = $<HTMLParagraphElement>("#isolation-result");
const labNote = $<HTMLParagraphElement>("#lab-note");
const provenanceEl = $<HTMLSpanElement>("#multi-provenance");
const runAllBtn = $<HTMLButtonElement>("#btn-run-all");
const machinesSelect = $<HTMLSelectElement>("#opt-machines");
const memorySelect = $<HTMLSelectElement>("#opt-mem");
const distroSelect = $<HTMLSelectElement>("#opt-distro");
const backendControl = $<HTMLElement>("#backend-control");
const backendSelect = $<HTMLSelectElement>("#opt-backend");
const statusBackend = $<HTMLSpanElement>("#status-backend");
const statusMachines = $<HTMLSpanElement>("#status-machines");
const statusMem = $<HTMLSpanElement>("#status-mem");
const statusIsolation = $<HTMLSpanElement>("#status-isolation");
const statusFocus = $<HTMLSpanElement>("#status-focus");

const cards: Card[] = [];
const errors: string[] = [];
let lastIsolation: IsolationReport | null = null;
let focusedId: string | undefined;
let backend: BackendId = "unkernel";
let v64Manifest: V64DemoManifest | undefined;
let distro: "base" | "alpine" = "base";
let distroUrl: string | undefined;
/** v64 needs a full 512 MiB guest; the budget still applies afterwards. */
let perMachineMemoryMiB = REQUESTED_MEMORY_MIB;

function themedTerminal(): Terminal {
	return new Terminal({
		cursorBlink: true,
		cursorStyle: "bar",
		fontFamily: '"SFMono-Regular", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace',
		fontSize: 12,
		lineHeight: 1.25,
		letterSpacing: 0.2,
		scrollback: 5000,
		convertEol: false,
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
}

function cardMarkup(id: string): string {
	return `
		<article class="machine-card" data-machine="${id}" data-testid="card-${id}" aria-label="Machine ${id}">
			<header class="card-head">
				<span class="card-id" aria-hidden="true">${id}</span>
				<div class="state-pill card-state" data-testid="state-${id}" data-state="idle">
					<span class="state-dot"></span>
					<span class="state-label">idle</span>
				</div>
				<span class="card-meta" data-testid="memory-${id}" title="guest RAM reserved against the page budget">—</span>
				<span class="card-meta" data-testid="cpu-${id}" title="guest CPUs">1 cpu</span>
				<span class="card-meta card-backend" data-testid="backend-${id}" title="execution backend">unkernel</span>
			</header>
			<div class="card-sub">
				<span class="card-arch" data-testid="arch-${id}">uname -m: not run</span>
				<span class="card-isolation" data-testid="isolation-${id}" data-result="pending">marker ${id}-42: not checked</span>
			</div>
			<div
				class="card-terminal"
				data-testid="terminal-${id}"
				role="group"
				aria-label="Machine ${id} terminal. Click here and type; keystrokes go only to machine ${id}."
			></div>
			<p class="card-notice" data-testid="notice-${id}" role="status" hidden></p>
			<footer class="card-actions">
				<button type="button" class="button" data-testid="start-${id}" aria-label="Start machine ${id}">start</button>
				<button type="button" class="button" data-testid="stop-${id}" aria-label="Stop machine ${id}">stop</button>
				<button type="button" class="button" data-testid="restart-${id}" aria-label="Restart machine ${id}">restart</button>
				<span class="card-marker" title="isolation marker for this machine">${id}-42</span>
			</footer>
		</article>`;
}

function buildCard(id: string, memoryMiB: number): Card {
	const holder = document.createElement("div");
	holder.innerHTML = cardMarkup(id);
	const element = holder.firstElementChild as HTMLElement;
	machineGrid.append(element);

	const terminalHost = element.querySelector<HTMLDivElement>(`[data-testid="terminal-${id}"]`);
	const stateEl = element.querySelector<HTMLDivElement>(`[data-testid="state-${id}"]`);
	const stateLabel = stateEl?.querySelector<HTMLSpanElement>(".state-label");
	const memoryEl = element.querySelector<HTMLSpanElement>(`[data-testid="memory-${id}"]`);
	const cpuEl = element.querySelector<HTMLSpanElement>(`[data-testid="cpu-${id}"]`);
	const backendEl = element.querySelector<HTMLSpanElement>(`[data-testid="backend-${id}"]`);
	const archEl = element.querySelector<HTMLSpanElement>(`[data-testid="arch-${id}"]`);
	const isolationBadge = element.querySelector<HTMLSpanElement>(`[data-testid="isolation-${id}"]`);
	const noticeEl = element.querySelector<HTMLParagraphElement>(`[data-testid="notice-${id}"]`);
	const startBtn = element.querySelector<HTMLButtonElement>(`[data-testid="start-${id}"]`);
	const stopBtn = element.querySelector<HTMLButtonElement>(`[data-testid="stop-${id}"]`);
	const restartBtn = element.querySelector<HTMLButtonElement>(`[data-testid="restart-${id}"]`);
	if (
		!terminalHost ||
		!stateEl ||
		!stateLabel ||
		!memoryEl ||
		!cpuEl ||
		!backendEl ||
		!archEl ||
		!isolationBadge ||
		!noticeEl ||
		!startBtn ||
		!stopBtn ||
		!restartBtn
	) {
		throw new Error(`machine ${id}: card markup is incomplete`);
	}

	const terminal = themedTerminal();
	const fit = new FitAddon();
	terminal.loadAddon(fit);
	terminal.open(terminalHost);
	terminal.textarea?.setAttribute("aria-label", `Machine ${id} terminal input`);

	const card: Card = {
		id,
		marker: `${id}-42`,
		memoryMiB,
		element,
		terminalHost,
		terminal,
		fit,
		stateEl,
		stateLabel,
		memoryEl,
		cpuEl,
		backendEl,
		archEl,
		isolationEl: isolationBadge,
		noticeEl,
		startBtn,
		stopBtn,
		restartBtn,
		state: "idle",
		backend: null,
		reserved: false,
		busy: false,
		generation: 0,
		consoleText: "",
	};
	memoryEl.textContent = `${memoryMiB} MiB`;
	memoryEl.dataset.memory = String(memoryMiB);

	// Terminal input is bound to this card's handle only. There is no page-wide
	// keyboard listener, so a keystroke cannot be broadcast.
	terminal.onData((data) => {
		const machine = card.machine;
		if (!machine || card.state !== "running") return;
		machine.write(data);
	});

	terminalHost.addEventListener("focusin", () => {
		focusedId = id;
		element.dataset.focused = "true";
		statusFocus.textContent = id;
	});
	terminalHost.addEventListener("focusout", () => {
		if (focusedId === id) focusedId = undefined;
		element.dataset.focused = "false";
		if (!focusedId) statusFocus.textContent = "—";
	});

	// Clicking anywhere on the card (except its controls) focuses this
	// terminal, so the next keystrokes land here and nowhere else.
	element.addEventListener("pointerdown", (event) => {
		const target = event.target as HTMLElement | null;
		if (target?.closest("button, select, input, textarea, a")) return;
		terminal.focus();
	});

	const observer = new ResizeObserver(() => {
		try {
			fit.fit();
		} catch {
			// The card can be mid-layout during a reload.
		}
	});
	observer.observe(terminalHost);
	requestAnimationFrame(() => {
		try {
			fit.fit();
		} catch {
			// Ignore the first layout before fonts settle.
		}
	});

	startBtn.addEventListener("click", () => void startCard(card));
	stopBtn.addEventListener("click", () => void stopCard(card));
	restartBtn.addEventListener("click", () => void restartCard(card));

	syncButtons(card);
	memorySelect.value = String(memoryMiB);
	return card;
}

function reservedMemory(): number {
	return cards.reduce((total, card) => total + (card.reserved ? card.memoryMiB : 0), 0);
}

function syncButtons(card: Card): void {
	const bootingOrStopping = card.state === "booting" || card.state === "stopping";
	card.startBtn.disabled = card.busy || bootingOrStopping || card.state === "running";
	card.stopBtn.disabled = card.busy || card.state !== "running";
	card.restartBtn.disabled = card.busy || bootingOrStopping;
}

function setCardState(card: Card, state: CardState): void {
	card.state = state;
	card.stateEl.dataset.state = state;
	card.stateLabel.textContent = state;
	syncButtons(card);
	updateBudget();
}

function setNotice(card: Card, kind: "error" | "refused" | "info", text: string): void {
	card.noticeEl.hidden = false;
	card.noticeEl.dataset.kind = kind;
	card.noticeEl.textContent = text;
}

function clearNotice(card: Card): void {
	card.noticeEl.hidden = true;
	card.noticeEl.dataset.kind = "";
	card.noticeEl.textContent = "";
}

function updateBudget(): void {
	const used = reservedMemory();
	const reservedCount = cards.filter((card) => card.reserved).length;
	budgetEl.textContent = `${used} / ${MEMORY_BUDGET_MIB} MiB · ${reservedCount} of ${cards.length} reserved · ${backend}`;
	budgetEl.dataset.used = String(used);
	budgetEl.dataset.budget = String(MEMORY_BUDGET_MIB);
	budgetEl.dataset.perMachine = String(perMachineMemoryMiB);
	statusBackend.textContent = backend;
	statusMachines.textContent = `${cards.filter((card) => card.state === "running").length} / ${cards.length} running`;
	statusMem.textContent = `${used} / ${MEMORY_BUDGET_MIB} MiB`;
	runAllBtn.disabled = !cards.some((card) => card.state === "running");
}

function writeHostLine(card: Card, text: string): void {
	card.terminal.write(`\r\n\x1b[38;5;245m${text}\x1b[0m\r\n`);
}

function banner(card: Card): void {
	const guest = distro === "alpine" ? "alpine 3.24" : "base shell";
	card.terminal.write(
		`\x1b[38;5;150mwebmachine\x1b[0m \x1b[38;5;245m· machine ${card.id} · ${backend} · ${guest} · ${card.memoryMiB} MiB\x1b[0m\r\n\r\n`,
	);
}

async function ensureV64Runtime(): Promise<void> {
	if ((globalThis as { V86?: unknown }).V86) return;
	await new Promise<void>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = "/v64/build/libv86.js";
		script.onload = () => resolve();
		script.onerror = () => reject(new Error("could not load /v64/build/libv86.js"));
		document.head.append(script);
	});
}

/** Boot one machine for a card through the unified runtime contract. */
async function createMachine(card: Card): Promise<UnifiedMachine> {
	if (backend === "v64") {
		const manifest = v64Manifest;
		if (!manifest) throw new Error("the v64 assets are not staged; run `pnpm setup:v64-demo`");
		await ensureV64Runtime();
		const sha = (file: string): string | undefined => manifest.files[file]?.sha256;
		return bootMachine({
			backend: "v64",
			spec: {
				iso: {
					url: manifest.iso.url,
					size: manifest.iso.size,
					sha256: manifest.iso.sha256,
					name: manifest.iso.name,
				},
				memoryMiB: card.memoryMiB,
				artifacts: {
					wasmUrl: "/v64/build/v86.wasm",
					wasmSha256: sha("build/v86.wasm"),
					graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
					graphicsAdapterSha256: sha("build/v86-bochs-vga.js"),
					biosUrl: "/v64/bios/seabios.bin",
					biosSha256: sha("bios/seabios.bin"),
					vgaBiosUrl: "/v64/bios/vgabios.bin",
					vgaBiosSha256: sha("bios/vgabios.bin"),
				},
			},
		});
	}
	return bootMachine({
		backend: "unkernel",
		spec: {
			memoryMiB: card.memoryMiB,
			// Separate, non-durable machines: no shared IndexedDB data disk and
			// no network, so isolation is not an accident of storage.
			persistence: false,
			network: "none",
			display: false,
			sound: false,
			...(distroUrl ? { distroUrl } : {}),
		},
	});
}

async function startCard(card: Card): Promise<boolean> {
	if (card.busy) return false;
	if (card.state === "running" && card.machine) return true;
	if (card.reserved) return false;
	const used = reservedMemory();
	const total = used + card.memoryMiB;
	if (total > MEMORY_BUDGET_MIB) {
		const message =
			`refused before boot: ${used} MiB reserved by other machines + ${card.memoryMiB} MiB for ${card.id} ` +
			`= ${total} MiB exceeds the ${MEMORY_BUDGET_MIB} MiB guest-memory budget. ` +
			`Stop another machine or open the page with a larger \`?budget=\`.`;
		card.refused = message;
		setNotice(card, "refused", message);
		setCardState(card, "refused");
		return false;
	}

	card.reserved = true;
	card.busy = true;
	card.refused = undefined;
	card.arch = undefined;
	card.consoleText = "";
	clearNotice(card);
	card.isolationEl.dataset.result = "pending";
	card.isolationEl.textContent = `marker ${card.marker}: not checked`;
	card.terminal.reset();
	banner(card);
	setCardState(card, "booting");
	const generation = ++card.generation;

	try {
		const machine = await createMachine(card);
		if (generation !== card.generation) {
			await machine.stop().catch(() => undefined);
			return false;
		}
		card.machine = machine;
		card.backend = machine.backend;
		card.backendEl.textContent = machine.backend;
		card.backendEl.dataset.backend = machine.backend;
		const stats = machine.stats() as { cpus?: number } | undefined;
		if (typeof stats?.cpus === "number") {
			card.cpuEl.textContent = `${stats.cpus} cpu`;
			card.cpuEl.dataset.cpus = String(stats.cpus);
		}
		card.unsubscribe = machine.onOutput((text) => {
			card.consoleText += text;
			card.terminal.write(text);
		});
		setCardState(card, "running");

		// Prove the guest userspace really ran, on this machine only.
		const uname = await machine.exec("uname", ["-m"]);
		if (generation !== card.generation) return false;
		const arch = uname.stdout.trim();
		card.arch = arch || "unknown";
		card.archEl.textContent = `uname -m: ${card.arch}`;
		card.archEl.dataset.arch = card.arch;
		card.archEl.title = `exit ${uname.exitCode ?? "null"}${uname.stderr ? ` · stderr: ${uname.stderr.trim()}` : ""}`;
		if (uname.exitCode !== 0) {
			setNotice(card, "error", `uname -m exited ${uname.exitCode ?? "null"}${uname.stderr ? `: ${uname.stderr.trim()}` : ""}`);
		}
		return true;
	} catch (error) {
		const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		errors.push(`${card.id}: ${message}`);
		const failedMachine = card.machine;
		if (generation === card.generation) {
			card.unsubscribe?.();
			card.unsubscribe = undefined;
			card.machine = undefined;
			card.reserved = false;
			card.backend = null;
			card.terminal.write(`\r\n\x1b[38;5;203m[machine ${card.id} failed: ${message}]\x1b[0m\r\n`);
			setNotice(card, "error", `boot failed: ${message}`);
			setCardState(card, "failed");
		}
		// A probe failure after a successful boot must not leave a running
		// machine with no card pointing at it.
		if (failedMachine) await failedMachine.stop().catch(() => undefined);
		console.error(`[multi-demo] machine ${card.id}`, error);
		return false;
	} finally {
		if (generation === card.generation) {
			card.busy = false;
			syncButtons(card);
			updateBudget();
		}
	}
}

async function stopCard(card: Card): Promise<boolean> {
	if (card.busy) return false;
	const machine = card.machine;
	++card.generation;
	if (!machine) {
		card.reserved = false;
		card.backend = null;
		card.busy = false;
		setCardState(card, "idle");
		return true;
	}
	card.busy = true;
	setCardState(card, "stopping");
	try {
		await machine.stop();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		errors.push(`${card.id}: stop failed: ${message}`);
		setNotice(card, "error", `stop failed: ${message}`);
	} finally {
		card.unsubscribe?.();
		card.unsubscribe = undefined;
		card.machine = undefined;
		card.reserved = false;
		card.backend = null;
		card.busy = false;
		if (card.noticeEl.dataset.kind !== "error") {
			card.noticeEl.hidden = true;
			card.noticeEl.dataset.kind = "";
		}
		card.arch = undefined;
		card.archEl.textContent = "uname -m: not run";
		card.archEl.removeAttribute("data-arch");
		card.cpuEl.textContent = "1 cpu";
		card.cpuEl.removeAttribute("data-cpus");
		card.isolationEl.dataset.result = "pending";
		card.isolationEl.textContent = `marker ${card.marker}: not checked`;
		writeHostLine(card, `[machine ${card.id} stopped by the host; other machines are unaffected]`);
		setCardState(card, "stopped");
	}
	return true;
}

async function restartCard(card: Card): Promise<boolean> {
	if (card.busy) return false;
	await stopCard(card);
	if (card.state === "stopping" || card.busy) return false;
	return startCard(card);
}

/** Wait until cards that just reached `running` finish their startup probe. */
async function settleRunningCards(timeoutMs = 15_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (
		cards.some((card) => card.state === "running" && card.busy) &&
		performance.now() < deadline
	) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** Send a distinct marker command to every running card and check the output. */
async function runInAll(): Promise<IsolationReport> {
	// A card becomes `running` just before its `uname -m` probe finishes; the
	// marker command must not share that machine's console with it.
	await settleRunningCards();
	const running = cards.filter((card) => card.state === "running" && card.machine && !card.busy);
	const skipped = cards.filter((card) => !running.includes(card)).map((card) => card.id);
	if (running.length === 0) {
		const report: IsolationReport = {
			ok: false,
			passed: 0,
			total: 0,
			ms: 0,
			results: [],
			skipped: cards.map((card) => card.id),
		};
		lastIsolation = report;
		isolationEl.dataset.result = "fail";
		isolationEl.textContent = "isolation: no running machines — start at least one";
		statusIsolation.textContent = "0/0";
		return report;
	}

	const started = performance.now();
	const results = await Promise.all(
		running.map(async (card): Promise<IsolationEntry> => {
			const marker = card.marker;
			let stdout = "";
			let exitCode: number | null = null;
			try {
				const result = await card.machine!.exec("sh", ["-c", `echo ${marker}`]);
				stdout = result.stdout;
				exitCode = result.exitCode;
			} catch (error) {
				stdout = `error: ${error instanceof Error ? error.message : String(error)}`;
			}
			const foreign = running
				.filter((other) => other !== card)
				.map((other) => other.marker)
				.filter((otherMarker) => stdout.includes(otherMarker));
			const own = stdout.includes(marker);
			const pass = own && foreign.length === 0 && exitCode === 0;
			card.isolationEl.dataset.result = pass ? "pass" : "fail";
			card.isolationEl.textContent = pass ? `pass · ${marker}` : `fail · ${marker}`;
			writeHostLine(
				card,
				`[isolation] echo ${marker} → ${stdout.trim() || "(no output)"} (exit ${exitCode ?? "null"})`,
			);
			return { id: card.id, marker, stdout: stdout.trim(), exitCode, foreign, pass };
		}),
	);

	const passed = results.filter((entry) => entry.pass).length;
	const ok = passed === results.length && results.length > 0;
	const ms = Math.round(performance.now() - started);
	const report: IsolationReport = { ok, passed, total: results.length, ms, results, skipped };
	lastIsolation = report;
	isolationEl.dataset.result = ok ? "pass" : "fail";
	if (ok) {
		isolationEl.textContent =
			`isolation: pass ${passed}/${results.length} · own markers only ` +
			`(${results.map((entry) => entry.marker).join(" ")}) · ${ms} ms` +
			(skipped.length ? ` · skipped ${skipped.join(" ")}` : "");
	} else {
		isolationEl.textContent =
			`isolation: ${passed}/${results.length} passed — ` +
			results
				.filter((entry) => !entry.pass)
				.map((entry) =>
					entry.foreign.length
						? `${entry.id} saw ${entry.foreign.join("+")}`
						: entry.exitCode !== 0
							? `${entry.id} exited ${entry.exitCode ?? "null"}`
							: `${entry.id} is missing ${entry.marker}`,
				)
				.join("; ");
	}
	statusIsolation.textContent = `${passed}/${results.length}`;
	return report;
}

function machineView(card: Card): MultiMachineView {
	return {
		id: card.id,
		get state() {
			return card.state;
		},
		memoryMiB: card.memoryMiB,
		get backend() {
			return card.backend;
		},
		get arch() {
			return card.arch;
		},
		marker: card.marker,
		get consoleText() {
			return card.consoleText;
		},
		get refused() {
			return card.refused;
		},
		exec(file: string, args: string[] = []): Promise<UnifiedExecResult> {
			const machine = card.machine;
			if (!machine) return Promise.reject(new Error(`machine ${card.id} is ${card.state}`));
			return machine.exec(file, args);
		},
		write(data: string): void {
			card.machine?.write(data);
		},
		start: () => startCard(card),
		stop: () => stopCard(card),
		restart: () => restartCard(card),
	};
}

/** Change one URL parameter and reload; the lab has no hidden in-page state. */
function reloadWith(key: string, value: string): void {
	const next = new URLSearchParams(location.search);
	next.set(key, value);
	location.search = next.toString();
}

function fillMemoryOptions(): void {
	if ([...memorySelect.options].some((option) => option.value === String(perMachineMemoryMiB))) return;
	const option = document.createElement("option");
	option.value = String(perMachineMemoryMiB);
	option.textContent = `${perMachineMemoryMiB} MiB`;
	memorySelect.append(option);
}

async function headAvailable(url: string, minBytes = 1_000_000): Promise<boolean> {
	try {
		const response = await fetch(url, { method: "HEAD" });
		if (!response.ok) return false;
		const type = response.headers.get("content-type") ?? "";
		const length = Number(response.headers.get("content-length") ?? "0");
		if (type.includes("text/html")) return false;
		if (length > 0 && length < minBytes) return false;
		return true;
	} catch {
		return false;
	}
}

async function init(): Promise<void> {
	const notes: string[] = [];

	// v64 is a different, full-system backend with a 512 MiB floor and a
	// separate ~1 minute boot. Offer it only when its staged assets exist;
	// otherwise hide the control and say why.
	try {
		v64Manifest = await loadV64DemoManifest();
	} catch (error) {
		v64Manifest = undefined;
		if (REQUESTED_BACKEND === "v64") {
			notes.push(
				`v64 backend unavailable, so this lab uses unkernel: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
	if (v64Manifest && REQUESTED_BACKEND === "v64") {
		backend = "v64";
	} else if (v64Manifest) {
		backendControl.hidden = false;
	} else {
		notes.push(
			"v64 backend hidden: /v64 assets are not staged (`pnpm setup:v64 && pnpm setup:v64-demo`). " +
				"This lab runs the Unkernel backend; the separate x86-64 lab is /v64.html.",
		);
	}
	perMachineMemoryMiB = backend === "v64" ? Math.max(REQUESTED_MEMORY_MIB, 512) : REQUESTED_MEMORY_MIB;

	const alpineAvailable = await headAvailable(ALPINE_URL);
	if (REQUESTED_DISTRO === "alpine" && alpineAvailable) {
		distro = "alpine";
		distroUrl = ALPINE_URL;
	} else if (REQUESTED_DISTRO === "alpine") {
		notes.push("Alpine image absent (`pnpm setup`), so every machine boots the bundled base shell.");
	}
	const alpineOption = distroSelect.querySelector<HTMLOptionElement>('option[value="alpine"]');
	if (alpineOption) {
		alpineOption.disabled = !alpineAvailable;
		alpineOption.title = alpineAvailable ? "boot the staged Alpine 3.24 image" : "run `pnpm setup` to stage alpine.erofs";
	}
	distroSelect.value = distro;

	machinesSelect.value = String(MACHINE_COUNT);
	fillMemoryOptions();
	memorySelect.value = String(perMachineMemoryMiB);
	backendSelect.value = backend;

	machinesSelect.addEventListener("change", () => reloadWith("machines", machinesSelect.value));
	memorySelect.addEventListener("change", () => reloadWith("mem", memorySelect.value));
	distroSelect.addEventListener("change", () => reloadWith("distro", distroSelect.value));
	backendSelect.addEventListener("change", () => reloadWith("backend", backendSelect.value));
	runAllBtn.addEventListener("click", () => void runInAll());

	if (backend === "v64") {
		notes.unshift(
			`v64 backend: ${perMachineMemoryMiB} MiB per machine (full-system floor) — a default 512 MiB budget fits one. ` +
				"A v64 boot takes about a minute.",
		);
	}
	provenanceEl.textContent =
		`backend: ${backend} · worker off · persistent disk off · network off · ` +
		`${distro === "alpine" ? "alpine 3.24 (staged)" : "base shell"}`;
	labNote.textContent = notes.join(" ");
	labNote.hidden = notes.length === 0;

	for (const id of CARD_IDS.slice(0, MACHINE_COUNT)) {
		cards.push(buildCard(id, perMachineMemoryMiB));
	}
	machineGrid.dataset.count = String(cards.length);
	updateBudget();
	statusIsolation.textContent = "—";

	window.__multi = {
		version: 1,
		machine: (id: string) => {
			const card = cards.find((candidate) => candidate.id === id);
			return card ? machineView(card) : undefined;
		},
		machines: () => cards.map(machineView),
		runInAll,
		budget: () => ({
			totalMiB: MEMORY_BUDGET_MIB,
			usedMiB: reservedMemory(),
			perMachineMiB: perMachineMemoryMiB,
			machineCount: cards.length,
			backend,
			distro,
		}),
		lastIsolation: () => lastIsolation,
		errors: () => [...errors],
	};

	if (!AUTOSTART) {
		labNote.textContent = [labNote.textContent, "auto-start is off (`?autostart=0`); use each card's start button."]
			.filter(Boolean)
			.join(" ");
		labNote.hidden = false;
		return;
	}

	// Reserve in card order, boot in parallel. A card beyond the budget is
	// refused synchronously in startCard() before its boot request starts.
	for (const card of cards) void startCard(card);
}

window.addEventListener("pagehide", () => {
	for (const card of cards) void card.machine?.stop().catch(() => undefined);
});

void init();
