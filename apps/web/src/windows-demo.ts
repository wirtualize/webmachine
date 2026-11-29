import { V64Machine } from "@wirtualize/webmachine-v64";

const params = new URLSearchParams(location.search);
const state = document.getElementById("win-state")!;
const stage = document.getElementById("win-stage")!;
const serialEl = document.getElementById("win-serial")!;
const container = document.getElementById("screen_container")!;

const machine = new V64Machine({
	iso: { url: params.get("iso") ?? "/win10.iso" },
	memoryMiB: Number(params.get("mem") ?? 2048),
	disk: {
		sizeMiB: Number(params.get("disk") ?? 24576),
		backend: params.get("backend") === "memory" ? "memory" : "idb",
		name: params.get("diskname") ?? "win10-hda",
	},
	acpi: true,
	machineType: params.get("machine") === "q35" || params.get("uefi") === "1" ? "q35" : "i440fx",
	firmware: params.get("uefi") === "1" ? "uefi" : "bios",
	cpus: Number(params.get("cpus") ?? 1),
	waitForLogin: false,
	autoLogin: false,
	cmdline: "",
	display: { width: 1024, height: 768 },
	screenContainer: container,
	artifacts: {
		wasmUrl: "/v64/build/v86.wasm",
		graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
		biosUrl: "/v64/bios/seabios.bin",
		vgaBiosUrl: "/v64/bios/vgabios.bin",
	},
	bootTimeoutMs: 15 * 60_000,
	onProgress: (progress) => {
		stage.textContent = `${progress.stage}${progress.message ? ` — ${progress.message}` : ""}`;
	},
});

machine.onOutput((chunk) => {
	serialEl.textContent = (serialEl.textContent ?? "") + chunk;
	if ((serialEl.textContent?.length ?? 0) > 512 * 1024) serialEl.textContent = serialEl.textContent!.slice(-256 * 1024);
	serialEl.scrollTop = serialEl.scrollHeight;
});

state.textContent = "starting";
try {
	await machine.start();
	(window as any).machine = machine;
	(window as any).sendKeys = (codes: number[]) => machine.sendScancodes(codes);
	(window as any).typeText = (text: string) => machine.typeText(text);
	state.textContent = machine.state;
	stage.textContent = `${machine.capabilities.cpus} CPU · ACPI · ${machine.capabilities.persistence.join(",")}`;
} catch (error) {
	state.textContent = `failed: ${String((error as Error)?.message ?? error)}`;
	throw error;
}
