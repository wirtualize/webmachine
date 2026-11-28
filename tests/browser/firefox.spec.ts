import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";

/**
 * Firefox compatibility gate (`pnpm test:firefox`).
 *
 * Firefox 159 (Playwright's build) supports the three features Unkernel needs:
 * cross-origin isolation, SharedArrayBuffer and JSPI (`WebAssembly.Suspending`).
 * These tests boot a real guest and check that the app does not overclaim
 * graphics: headless Firefox has no WebGL2/WebGPU here, so the machine must
 * report the framebuffer only.
 *
 * On Linux, Playwright's Firefox needs GTK 3 and its dependencies. Where they
 * are not installed system-wide, stage them and launch with
 * `LD_LIBRARY_PATH=<prefix>/usr/lib/x86_64-linux-gnu`; that is a host setup
 * detail, not a WebMachine requirement. The gate is excluded from
 * `pnpm test:browser` and from push CI.
 */

const alpineImage = "apps/web/public/distros/alpine.erofs";

async function waitForRunning(page: import("@playwright/test").Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
}

test("boots a real Linux machine and accepts terminal input", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/?distro=none&persist=0&mem=256");
	await waitForRunning(page);
	await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");

	const uname = await page.evaluate(() => window.__webmachine!.machine.exec("uname", ["-a"]));
	expect(uname.exitCode).toBe(0);
	expect(uname.stdout).toContain("aarch64 Linux");

	await page.getByTestId("terminal").click();
	await page.keyboard.type("echo FF-$((6*7))");
	await page.keyboard.press("Enter");

	await expect
		.poll(() => page.evaluate(() => window.__webmachine!.machine.consoleText()), { timeout: 20_000 })
		.toContain("FF-42");

	expect(pageErrors).toEqual([]);
});

test("has cross-origin isolation, SAB and JSPI, and reports graphics honestly", async ({ page }) => {
	await page.goto("/?distro=none&persist=1&disk=1&mem=256");
	await waitForRunning(page);

	const support = await page.evaluate(() => ({
		crossOriginIsolated: self.crossOriginIsolated,
		sharedArrayBuffer: typeof SharedArrayBuffer,
		jspi: typeof WebAssembly.Suspending,
		webgl2: (() => {
			const gl = document.createElement("canvas").getContext("webgl2");
			return gl ? gl.getParameter(gl.RENDERER) : null;
		})(),
		webgpu: typeof navigator.gpu,
	}));
	expect(support.crossOriginIsolated, "COOP/COEP must isolate the page").toBe(true);
	expect(support.sharedArrayBuffer).toBe("function");
	expect(support.jspi).toBe("function");

	const machine = await page.evaluate(() => ({
		capabilities: window.__webmachine!.machine.capabilities as {
			graphics: string[];
			snapshots: boolean;
			smp: boolean;
		},
		persistence: window.__webmachine!.machine.persistence,
	}));
	// Headless Firefox has no WebGL2/WebGPU here; the SDK must not claim virgl
	// or WebGPU presentation it cannot deliver.
	expect(machine.capabilities.graphics).toEqual(["framebuffer"]);
	expect(machine.capabilities.snapshots).toBe(true);
	expect(machine.persistence.snapshot).toBe(true);
	if (support.webgl2) {
		expect(support.webgl2.toLowerCase()).toMatch(/llvmpipe|software|swiftshader/);
	}
});

test("persists and snapshots the data disk through IndexedDB", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	await page.goto("/?distro=alpine&persist=1&disk=1&mem=512");
	await waitForRunning(page);
	expect(await page.evaluate(() => window.__webmachine!.machine.persistence.enabled)).toBe(true);

	const write = await page.evaluate(() => window.__webmachine!.machine.exec("sh", ["-c", "echo ff-$((40+2)) > ff-marker; sync"]));
	expect(write.exitCode).toBe(0);

	const snapshot = await page.evaluate(async () => {
		const machine = window.__webmachine!.machine;
		const started = performance.now();
		const bytes = await machine.snapshotBytes({ stop: true });
		return { ms: performance.now() - started, bytes: bytes.byteLength };
	});
	expect(snapshot.bytes).toBeGreaterThan(1_000_000);
	await page.evaluate(() => window.__webmachine!.machine.exited.catch(() => undefined));

	await page.reload();
	await waitForRunning(page);
	const restored = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["ff-marker"]));
	expect(restored.stdout.trim()).toBe("ff-42");
});
