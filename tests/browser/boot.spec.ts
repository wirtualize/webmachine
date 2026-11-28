import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";

declare global {
	interface Window {
		__webmachine?: {
			machine: {
				state: string;
				exec(file: string, args?: string[], opts?: Record<string, unknown>): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
				write(data: string): void;
				consoleText(): string;
				stats(): { jit: { enabled: boolean; compiled: number }; cpus: number } | undefined;
				memoryMiB: number;
				capabilities: { guestArch: string; kernelExecution: string; userExecution: string };
				input?: { keyboardOpen: boolean; mouseOpen: boolean; key(code: number, down: boolean): boolean };
				displayMode?: { width: number; height: number } | null;
				sound?: { state: { open: boolean; playing: boolean; format: { rate: number; channels: number } }; playing: boolean } | null;
			};
		};
	}
}

const alpineImage = "apps/web/public/distros/alpine.erofs";

async function waitForRunning(page: import("@playwright/test").Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
}

test("boots a real Linux machine and runs programs", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");

	const uname = await page.evaluate(() => window.__webmachine!.machine.exec("uname", ["-a"]));
	expect(uname.exitCode).toBe(0);
	expect(uname.stdout).toContain("aarch64 Linux");

	const arithmetic = await page.evaluate(() => window.__webmachine!.machine.exec("sh", ["-c", "echo WM-$((21*2))"]));
	expect(arithmetic.stdout).toContain("WM-42");

	const identity = await page.evaluate(() => ({
		capabilities: window.__webmachine!.machine.capabilities,
		memoryMiB: window.__webmachine!.machine.memoryMiB,
		stats: window.__webmachine!.machine.stats(),
	}));
	expect(identity.capabilities.guestArch).toBe("aarch64");
	expect(identity.capabilities.kernelExecution).toBe("compiled-wasm");
	expect(identity.memoryMiB).toBeGreaterThanOrEqual(128);
	expect(identity.stats?.jit.enabled).toBe(true);
	expect(pageErrors).toEqual([]);
});

test("accepts interactive terminal input", async ({ page }) => {
	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);

	await page.getByTestId("terminal").click();
	await page.keyboard.type("echo TTY-$((6*7))");
	await page.keyboard.press("Enter");

	await expect
		.poll(() => page.evaluate(() => window.__webmachine!.machine.consoleText()), { timeout: 20_000 })
		.toContain("TTY-42");

	const consoleText = await page.evaluate(() => window.__webmachine!.machine.consoleText());
	expect(consoleText).toContain("unkernel base shell");
});

test("boots a distribution and runs its userspace", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	await page.goto("/?persist=1");
	await waitForRunning(page);

	const release = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/etc/alpine-release"]));
	expect(release.exitCode).toBe(0);
	expect(release.stdout.trim()).toMatch(/^3\.\d+/);

	const uid = await page.evaluate(() => window.__webmachine!.machine.exec("id", ["-u"]));
	expect(uid.stdout.trim()).toBe("1000");

	await expect
		.poll(() => page.evaluate(() => window.__webmachine!.machine.consoleText()), { timeout: 20_000 })
		.toMatch(/alpine|localhost/i);
});

test("runs the kernel in a worker on a cross-origin isolated page", async ({ page }) => {
	await page.goto("/?distro=none&persist=0&worker=1");
	await waitForRunning(page);

	const result = await page.evaluate(async () => {
		const isolated = globalThis.crossOriginIsolated;
		const exec = await window.__webmachine!.machine.exec("sh", ["-c", "echo WORKER-$((6*7)); uname -m"]);
		return { isolated, exec };
	});
	expect(result.isolated).toBe(true);
	expect(result.exec.stdout).toContain("WORKER-42");
	expect(result.exec.stdout).toContain("aarch64");
});

test("runs a graphical guest program on the framebuffer", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/?persist=0");
	await waitForRunning(page);
	await page.getByRole("button", { name: "run glimmer" }).click();

	await expect(page.getByTestId("display-tab")).toBeVisible();
	await expect(page.getByTestId("display-view")).toBeVisible();
	await expect
		.poll(() => page.evaluate(() => window.__webmachine!.machine.displayMode ?? null), { timeout: 30_000 })
		.toMatchObject({ width: 640, height: 480 });

	// The canvas must contain an actual rendered frame, not a blank surface.
	await expect
		.poll(
			() =>
				page.evaluate(() => {
					const canvas = document.querySelector("canvas");
					if (!canvas || canvas.width < 2) return 0;
					const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
					const colors = new Set<string>();
					for (let index = 0; index < data.length; index += 4 * 1021) {
						colors.add(`${data[index]},${data[index + 1]},${data[index + 2]}`);
					}
					return colors.size;
				}),
			{ timeout: 30_000 },
		)
		.toBeGreaterThan(20);

	expect(await page.evaluate(() => window.__webmachine!.machine.input?.keyboardOpen)).toBe(true);

	await page.getByTestId("display-view").click();
	await page.keyboard.press("Enter");
	await page.waitForTimeout(1500);
	expect(pageErrors).toEqual([]);

	const sound = await page.evaluate(() => window.__webmachine!.machine.sound ?? null);
	expect(sound?.state.open).toBe(true);
	expect(sound?.state.format.rate).toBeGreaterThanOrEqual(8000);
	await expect(page.locator("#status-audio")).toHaveText(/playing|open/);
});

test("persists guest files across a page reload", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(240_000);

	const name = `wm-persist-${Date.now()}.txt`;
	await page.goto("/?persist=1");
	await waitForRunning(page);

	const written = await page.evaluate(
		(file) => window.__webmachine!.machine.exec("sh", ["-c", `echo persisted-$((40+2)) > ${file}; sync`]),
		name,
	);
	expect(written.exitCode).toBe(0);

	await page.reload();
	await waitForRunning(page);

	const read = await page.evaluate(
		(file) => window.__webmachine!.machine.exec("cat", [file]),
		name,
	);
	expect(read.exitCode).toBe(0);
	expect(read.stdout.trim()).toBe("persisted-42");

	await page.evaluate(
		(file) => window.__webmachine!.machine.exec("rm", ["-f", file]),
		name,
	);
});
