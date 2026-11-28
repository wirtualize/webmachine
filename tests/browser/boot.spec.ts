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
				persistence: { enabled: boolean; notice?: string };
				workFs?: { list(path?: string): string[]; readText(path: string): string; readFile(path: string): Uint8Array };
			};
		};
	}
}

const alpineImage = "apps/web/public/distros/alpine.erofs";
const smpKernel = "apps/web/public/kernels/unkernel-smp.wasm";
const WISP_URL = `ws://127.0.0.1:${process.env.WM_WISP_PORT ?? 6001}`;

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

test("reaches the network through an opt-in Wisp proxy", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	// Without a network option the guest must have no eth0.
	await page.goto("/?persist=0");
	await waitForRunning(page);
	const offline = await page.evaluate(() => window.__webmachine!.machine.exec("sh", ["-c", "ip link show eth0"]));
	expect(offline.exitCode).not.toBe(0);

	await page.goto(`/?persist=0&wisp=${encodeURIComponent(WISP_URL)}`);
	await waitForRunning(page);
	const online = await page.evaluate(() =>
		window.__webmachine!.machine.exec("sh", [
			"-c",
			"ip -4 addr show eth0 | grep inet; wget -qO- -T 20 http://example.com | head -3",
		]),
	);
	expect(online.exitCode).toBe(0);
	expect(online.stdout).toContain("10.0.2.15");
	expect(online.stdout).toContain("Example Domain");
});

test("keeps the persistent disk to one tab", async ({ page }) => {
	await page.goto("/?distro=none&persist=1");
	await waitForRunning(page);
	expect(await page.evaluate(() => window.__webmachine!.machine.persistence.enabled)).toBe(true);

	const second = await page.context().newPage();
	try {
		await second.goto("/?distro=none&persist=1");
		await second.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 90_000 });
		const persistence = await second.evaluate(() => window.__webmachine!.machine.persistence);
		expect(persistence.enabled).toBe(false);
		expect(persistence.notice).toMatch(/another tab/i);
	} finally {
		await second.close();
	}
});

test("boots a symmetric multiprocessing machine", async ({ page }) => {
	test.skip(!existsSync(smpKernel), "SMP kernel absent; run `pnpm setup:smp`");
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	await page.goto("/?persist=0&cpus=2");
	await waitForRunning(page);

	const result = await page.evaluate(async () => ({
		nproc: (await window.__webmachine!.machine.exec("nproc")).stdout.trim(),
		cpus: window.__webmachine!.machine.stats()?.cpus,
	}));
	expect(result.nproc).toBe("2");
	expect(result.cpus).toBe(2);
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

test("runs two independent worker machines at the same time", async ({ page }) => {
	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	const result = await page.evaluate(async () => {
		const { WebMachine } = window.__webmachine!;
		const [a, b] = await Promise.all([
			WebMachine.boot({ worker: true, memoryMiB: 64, persistence: false }),
			WebMachine.boot({ worker: true, memoryMiB: 64, persistence: false }),
		]);
		const [ra, rb] = await Promise.all([
			a.exec("sh", ["-c", "echo A-$((6*7))"]),
			b.exec("sh", ["-c", "echo B-$((6*7))"]),
		]);
		await Promise.all([a.stop(), b.stop()]);
		return { a: ra.stdout.trim(), b: rb.stdout.trim(), states: [a.state, b.state] };
	});
	expect(result.a).toBe("A-42");
	expect(result.b).toBe("B-42");
	expect(result.states).toEqual(["stopped", "stopped"]);
});

test("shares files between host and guest over 9p", async ({ page }) => {
	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);

	await page.getByRole("button", { name: "shared files" }).click();
	await page.setInputFiles("#file-input", {
		name: "upload.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("from-host\n"),
	});

	await expect.poll(() => page.evaluate(() => window.__webmachine!.workFs!.list("/"))).toContain("upload.txt");
	const uploaded = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/mnt/work/upload.txt"]));
	expect(uploaded.stdout).toBe("from-host\n");

	const guestWrite = await page.evaluate(() =>
		window.__webmachine!.machine.exec("sh", ["-c", "echo from-guest > /mnt/work/out.txt"]),
	);
	expect(guestWrite.exitCode).toBe(0);
	const downloaded = await page.evaluate(() => window.__webmachine!.workFs!.readText("/out.txt"));
	expect(downloaded.trim()).toBe("from-guest");
});

test("persists the shared folder across a reload", async ({ page }) => {
	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await page.getByRole("button", { name: "shared files" }).click();
	await page.setInputFiles("#file-input", {
		name: "workspace.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("workspace-persisted\n"),
	});
	await expect.poll(() => page.evaluate(() => window.__webmachine!.workFs!.list("/"))).toContain("workspace.txt");

	await page.reload();
	await waitForRunning(page);
	const content = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/mnt/work/workspace.txt"]));
	expect(content.stdout).toBe("workspace-persisted\n");
});

test("suspends and resumes a machine in memory", async ({ page }) => {
	await page.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(page);
	await page.evaluate(() => window.__webmachine!.machine.exec("sh", ["-c", "echo suspend-mark > /tmp/wm-suspend"]));

	await page.getByRole("button", { name: "suspend" }).click();
	await expect(page.getByTestId("machine-state")).toContainText("suspended", { timeout: 30_000 });
	await expect(page.getByRole("button", { name: "resume", exact: true })).toBeVisible();

	await page.getByRole("button", { name: "resume", exact: true }).click();
	await waitForRunning(page);
	const restored = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/tmp/wm-suspend"]));
	expect(restored.stdout.trim()).toBe("suspend-mark");
});

test("resumes a saved snapshot after a page reload", async ({ page }) => {
	await page.goto("/?distro=none&persist=0&mem=64");
	await waitForRunning(page);
	await page.evaluate(() => window.__webmachine!.machine.exec("sh", ["-c", "echo durable-snapshot > /tmp/wm-durable"]));

	await page.getByRole("button", { name: "suspend" }).click();
	await expect(page.getByTestId("machine-state")).toContainText("suspended", { timeout: 30_000 });
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible({ timeout: 60_000 });

	await page.reload();
	await waitForRunning(page);
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible();
	await page.getByRole("button", { name: "resume saved" }).click();
	await expect(page.getByRole("button", { name: "resume saved" })).toBeHidden({ timeout: 60_000 });
	await waitForRunning(page);

	const restored = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/tmp/wm-durable"]));
	expect(restored.stdout.trim()).toBe("durable-snapshot");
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
