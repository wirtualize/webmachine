import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Windows 10 x64 Setup gate.
 *
 * This test is deliberately opt-in: it needs the copyrighted Windows ISO and
 * a multi-minute emulated boot, so it is skipped unless `WM_WIN10=1` and the
 * ISO exists at `WM_WIN10_ISO` (default /home/agent/assets/win10-22h2.iso;
 * the Vite dev server serves it at /win10.iso with Range). In the default suite the skip costs
 * milliseconds.
 *
 * It proves the *Setup UI renders*, not that Windows installs. The v64
 * backend has one emulated CPU and a 24 GiB sparse IndexedDB disk; a full
 * installation is far beyond this gate's budget.
 */

const ISO_FILE = process.env.WM_WIN10_ISO ?? "/home/agent/assets/win10-22h2.iso";
const PAGE_URL = "/windows.html?disk=24576&mem=2048&iso=/win10.iso&diskname=wm-win10-test";
const RUNNING_TIMEOUT_MS = 300_000;
const UI_TIMEOUT_MS = 600_000;
/** The language screen's PNG data URL is ~54 KiB; a blank canvas is tiny. */
const MIN_DATA_URL_LENGTH = 45_000;

interface Win10Machine {
	state: string;
	capabilities: {
		backend: string;
		guestArch: string;
		cpus: number;
		display: readonly string[];
		network: readonly string[];
		persistence: readonly string[];
		acpi: boolean;
	};
	canvasStats(): { width: number; height: number; lit: number; colours: number };
}

/** Read the live VGA canvas as a PNG data URL. Fails if v64 attached none. */
async function canvasDataUrl(page: Page): Promise<string> {
	const dataUrl = await page.evaluate(() => {
		const canvas = document.querySelector<HTMLCanvasElement>("#screen_container canvas");
		return canvas ? canvas.toDataURL("image/png") : null;
	});
	if (!dataUrl) throw new Error("no VGA canvas under #screen_container");
	return dataUrl;
}

/** Decode a canvas PNG and verify it is a real PNG, not a placeholder string. */
function decodePng(dataUrl: string): Buffer {
	const prefix = "data:image/png;base64,";
	if (!dataUrl.startsWith(prefix)) {
		throw new Error(`canvas did not produce a PNG data URL: ${dataUrl.slice(0, 64)}`);
	}
	const png = Buffer.from(dataUrl.slice(prefix.length), "base64");
	const signature = png.subarray(0, 8).toString("hex");
	if (signature !== "89504e470d0a1a0a") {
		throw new Error(`canvas PNG has a bad signature: ${signature}`);
	}
	return png;
}

test.use({ viewport: { width: 1440, height: 900 } });

test.skip(
	process.env.WM_WIN10 !== "1" || !existsSync(ISO_FILE),
	"Windows gate is opt-in: set WM_WIN10=1 and provide apps/web/public/win10.iso",
);

test("boots the Windows 10 x64 ISO to the Setup UI", async ({ page }, testInfo) => {
	test.setTimeout(960_000);

	await page.goto(PAGE_URL, { waitUntil: "domcontentloaded" });

	// windows-demo exposes the machine after start() resolves. Without
	// waitForLogin the state becomes "running" as soon as SeaBIOS/CSM starts
	// the DVD, long before Windows Setup draws.
	await page.waitForFunction(
		() => (window as Window & { machine?: Win10Machine }).machine?.state === "running",
		undefined,
		{ timeout: RUNNING_TIMEOUT_MS, polling: 250 },
	);

	// Windows Setup takes minutes to reach the language screen under v64.
	// Poll the canvas rather than sleeping a fixed amount, so a fast host
	// finishes early and a slow one gets the full ten minutes.
	await expect
		.poll(async () => (await canvasDataUrl(page)).length, {
			message: "Windows Setup UI did not render on the VGA canvas within 10 minutes",
			timeout: UI_TIMEOUT_MS,
			intervals: [5_000],
		})
		.toBeGreaterThan(MIN_DATA_URL_LENGTH);

	const dataUrl = await canvasDataUrl(page);
	const png = decodePng(dataUrl);
	const evidence = testInfo.outputPath("windows-setup.png");
	mkdirSync(path.dirname(evidence), { recursive: true });
	writeFileSync(evidence, png);

	const observed = await page.evaluate(() => {
		const machine = (window as Window & { machine?: Win10Machine }).machine;
		return machine
			? { state: machine.state, capabilities: machine.capabilities, canvas: machine.canvasStats() }
			: null;
	});

	expect(observed).not.toBeNull();
	expect(observed!.state).toBe("running");
	expect(observed!.capabilities.cpus).toBe(1);
	expect(observed!.capabilities.persistence).toEqual(["idb-disk"]);

	// Non-blank: the 1024x768 canvas has a real Windows Setup frame on it,
	// not just a cursor or a solid fill.
	expect(observed!.canvas.width).toBe(1024);
	expect(observed!.canvas.height).toBe(768);
	expect(observed!.canvas.lit).toBeGreaterThan(1_000);
	expect(observed!.canvas.colours).toBeGreaterThanOrEqual(2);
	expect(png.length).toBeGreaterThan(10_000);
});
