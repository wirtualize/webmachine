import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

interface TestMachine {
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
	persistence: { enabled: boolean; snapshot?: boolean; notice?: string };
	dataDisk?: { gen: number; identity?: string };
	snapshotBytes(options?: { stop?: boolean }): Promise<Uint8Array>;
	snapshotCompressedBytes(options?: { stop?: boolean }): Promise<Uint8Array>;
	exited: Promise<{ code: number }>;
	stop(): Promise<{ code: number }>;
	closeDataDisk(): Promise<void>;
	workFs?: { list(path?: string): string[]; readText(path: string): string; readFile(path: string): Uint8Array };
	sharedFolder?: {
		backend: "opfs" | "indexeddb" | "memory";
		notice?: string;
		coordination?: "web-locks" | "none";
		presence?: "broadcast" | "none";
		tabs?: number;
		otherTabs?: boolean;
		peerBusy?: boolean;
		status?: Record<string, unknown>;
		list(path?: string): Promise<Array<{ name: string; kind: string; size: number }>>;
		read(path: string): Promise<Uint8Array>;
		write(path: string, bytes: Uint8Array): Promise<{ path: string; persisted: boolean; error?: string }>;
		mkdir(path: string): Promise<{ path: string; persisted: boolean; error?: string }>;
		remove(path: string): Promise<{ path: string; persisted: boolean; error?: string }>;
		refresh(): Promise<boolean>;
		flush(): Promise<void>;
	};
}

declare global {
	interface Window {
		__webmachine?: {
			machine: TestMachine;
			WebMachine: {
				boot(spec?: Record<string, unknown>): Promise<TestMachine>;
				restoreBytes(bytes: Uint8Array, spec?: Record<string, unknown>): Promise<TestMachine>;
			};
			sharedFolder?: TestMachine["sharedFolder"];
		};
		__wmSuspend?: {
			bytes: number;
			/** Raw snapshot size before gzip, when the suspend encoded both. */
			rawBytes?: number;
			compressed?: boolean;
			ms: number;
			persistence: boolean;
			chunked?: boolean;
			chunks?: number;
			chunkBytes?: number;
			sha256?: string;
			splitMs?: number;
			writeMs?: number;
			transactions?: number;
			diskGen?: number;
			diskIdentity?: string;
		};
		__wmSnapshotLoad?: {
			chunks: number;
			containerBytes: number;
			readMs: number;
			joinMs: number;
			totalMs: number;
			transactions: number;
		};
	}
}

const alpineImage = "apps/web/public/distros/alpine.erofs";
const smpKernel = "apps/web/public/kernels/unkernel-smp.wasm";
const WISP_URL = `ws://127.0.0.1:${process.env.WM_WISP_PORT ?? 6001}`;

async function waitForRunning(page: import("@playwright/test").Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
}

function wmCli(...args: string[]): void {
	execFileSync(process.execPath, ["packages/cli/dist/cli.js", ...args], { cwd: process.cwd(), stdio: "pipe" });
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

test("boots a single-file .wmi container loaded in the browser", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-wmi-"));
	const manifest = join(dir, "browser.wmi");
	const packed = join(dir, "browser-packed.wmi");
	try {
		execFileSync(
			process.execPath,
			["packages/cli/dist/cli.js", "image", "create", "--name", "browser-image", "--distro", alpineImage, "--out", manifest],
			{ cwd: process.cwd(), stdio: "pipe" },
		);
		execFileSync(
			process.execPath,
			["packages/cli/dist/cli.js", "image", "pack", manifest, "--out", packed],
			{ cwd: process.cwd(), stdio: "pipe" },
		);

		await page.goto("/?persist=0");
		await waitForRunning(page);
		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect.poll(() => page.locator("#machine-source").textContent(), { timeout: 60_000 }).toContain("browser-image");
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running", { timeout: 60_000 });

		const release = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/etc/alpine-release"]));
		expect(release.stdout.trim()).toMatch(/^3\.\d+/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("verifies a signed .wmi upload in the browser and rejects a changed manifest", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-signed-"));
	const manifest = join(dir, "signed.wmi");
	const packed = join(dir, "signed.wmi.gz");
	const tampered = join(dir, "tampered.wmi");
	const tamperedPacked = join(dir, "tampered.wmi.gz");
	const keys = join(dir, "keys");
	const wm = (...args: string[]): void => {
		execFileSync(process.execPath, ["packages/cli/dist/cli.js", ...args], { cwd: process.cwd(), stdio: "pipe" });
	};
	try {
		wm("image", "create", "--name", "signed-image", "--distro", alpineImage, "--out", manifest);
		wm("image", "sign", manifest, "--key", "generate", "--key-out", keys);
		wm("image", "pack", manifest, "--out", packed);

		// Change one covered byte after signing. The layer hashes still match,
		// so only the signature check can reject this image.
		const copy = JSON.parse(readFileSync(manifest, "utf8")) as { name: string };
		copy.name = "signed-image-changed";
		writeFileSync(tampered, JSON.stringify(copy));
		wm("image", "pack", tampered, "--out", tamperedPacked);

		await page.goto("/?persist=0");
		await waitForRunning(page);
		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect.poll(() => page.locator("#machine-source").textContent(), { timeout: 60_000 }).toContain("signed-image");
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running", { timeout: 60_000 });
		const release = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/etc/alpine-release"]));
		expect(release.stdout.trim()).toMatch(/^3\.\d+/);

		// The tampered upload must be refused by the loader's signature check
		// and must leave the running machine untouched.
		await page.setInputFiles('[data-testid="image-input"]', tamperedPacked);
		await expect(page.locator("#toast")).toContainText("signature", { timeout: 60_000 });
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");
		const pwd = await page.evaluate(() => window.__webmachine!.machine.exec("pwd"));
		expect(pwd.exitCode).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("trusts, labels and untrusts a signed .wmi signer in the browser", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(240_000);
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-trust-"));
	const manifest = join(dir, "trusted.wmi");
	const packed = join(dir, "trusted.wmi.gz");
	const tampered = join(dir, "tampered.wmi");
	const tamperedPacked = join(dir, "tampered.wmi.gz");
	const keys = join(dir, "keys");
	try {
		wmCli("image", "create", "--name", "trusted-image", "--distro", alpineImage, "--out", manifest);
		wmCli("image", "sign", manifest, "--key", "generate", "--key-out", keys);
		wmCli("image", "pack", manifest, "--out", packed);

		// Change one covered byte after signing. Layer hashes still match, so only
		// the signature check can reject this image.
		const copy = JSON.parse(readFileSync(manifest, "utf8")) as { name: string };
		copy.name = "trusted-image-changed";
		writeFileSync(tampered, JSON.stringify(copy));
		wmCli("image", "pack", tampered, "--out", tamperedPacked);

		const badge = page.getByTestId("signer-badge");
		await page.goto("/?distro=none&persist=0&requireTrusted=1");
		await waitForRunning(page);
		await expect(page.getByTestId("require-trusted")).toBeChecked();
		await expect(badge).toBeHidden();

		// A valid signature from an unknown key is rejected when the page
		// requires trust, and the running base shell is untouched.
		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect(page.locator("#toast")).toContainText(/not trusted|requires a trusted signer/i, {
			timeout: 60_000,
		});
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");
		await expect(badge).toBeHidden();
		expect((await page.evaluate(() => window.__webmachine!.machine.exec("pwd"))).exitCode).toBe(0);

		// The default stays permissive: the same image loads and is visibly
		// labelled as signed by an untrusted key.
		await page.getByTestId("require-trusted").uncheck();
		await expect(page.getByTestId("require-trusted")).not.toBeChecked();
		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect(badge).toBeVisible({ timeout: 60_000 });
		await expect(badge).toContainText("signed · untrusted");
		await expect(badge).toHaveAttribute("data-trust", "untrusted");
		await expect(page.locator("#machine-source")).toContainText("trusted-image");
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running", { timeout: 60_000 });

		// Pin the signer through the UI and watch the badge change in place.
		await badge.click();
		await expect(page.getByTestId("trust-panel")).toBeVisible();
		await expect(page.getByTestId("signer-fingerprint")).toHaveText(/^[0-9a-f]{64}$/);
		await page.getByTestId("trust-name").fill("test-author");
		await page.getByTestId("trust-signer").click();
		await expect(badge).toContainText("signed · trusted (test-author)");
		await expect(badge).toHaveAttribute("data-trust", "trusted");
		await expect(page.getByTestId("trust-list")).toContainText("test-author");
		await page.getByRole("button", { name: "Close signer panel" }).click();

		// A tampered container is still refused, and the trusted signer of the
		// loaded image is unchanged.
		await page.setInputFiles('[data-testid="image-input"]', tamperedPacked);
		await expect(page.locator("#toast")).toContainText("signature", { timeout: 60_000 });
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");
		await expect(badge).toContainText("signed · trusted (test-author)");
		expect((await page.evaluate(() => window.__webmachine!.machine.exec("pwd"))).exitCode).toBe(0);

		// Revoking the pinned key keeps the record but stops satisfying trust.
		await badge.click();
		await page.getByRole("button", { name: "Revoke test-author" }).click();
		await expect(badge).toContainText("signed · revoked key (test-author)");
		await expect(badge).toHaveAttribute("data-trust", "revoked");
		await expect(page.getByTestId("trust-list")).toContainText("revoked");
		await page.getByRole("button", { name: "Close signer panel" }).click();

		// requireTrusted refuses a revoked signer without touching the machine.
		await page.getByTestId("require-trusted").check();
		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect(page.locator("#toast")).toContainText(/revoked|requires a trusted signer/i, { timeout: 60_000 });
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");
		await page.getByTestId("require-trusted").uncheck();

		// Re-pinning with an expiry in the past produces the expired state.
		await badge.click();
		await page.getByTestId("trust-name").fill("test-author");
		await page.getByTestId("trust-expires").fill("2020-01-01T00:00");
		await page.getByTestId("trust-signer").click();
		await expect(badge).toContainText("signed · expired key (test-author)");
		await expect(badge).toHaveAttribute("data-trust", "expired");
		await expect(page.getByTestId("trust-list")).toContainText("expired");
		await page.getByRole("button", { name: "Close signer panel" }).click();

		// Removing the key returns the loaded image to untrusted.
		await badge.click();
		await page.getByRole("button", { name: "Remove test-author" }).click();
		await expect(badge).toContainText("signed · untrusted");
		await expect(badge).toHaveAttribute("data-trust", "untrusted");
		await expect(page.getByTestId("trust-list")).not.toContainText("test-author");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("requireTrusted rejects an unsigned .wmi upload without disturbing the machine", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-unsigned-"));
	const manifest = join(dir, "unsigned.wmi");
	const packed = join(dir, "unsigned.wmi.gz");
	try {
		wmCli("image", "create", "--name", "unsigned-image", "--distro", alpineImage, "--out", manifest);
		wmCli("image", "pack", manifest, "--out", packed);

		const badge = page.getByTestId("signer-badge");
		await page.goto("/?distro=none&persist=0&requireTrusted=1");
		await waitForRunning(page);
		await expect(page.getByTestId("require-trusted")).toBeChecked();

		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect(page.locator("#toast")).toContainText(/not signed|requires a trusted signer/i, {
			timeout: 60_000,
		});
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");
		await expect(badge).toBeHidden();
		expect((await page.evaluate(() => window.__webmachine!.machine.exec("pwd"))).exitCode).toBe(0);

		// With the policy off, the same unsigned image is accepted and labelled.
		await page.getByTestId("require-trusted").uncheck();
		await page.setInputFiles('[data-testid="image-input"]', packed);
		await expect(badge).toBeVisible({ timeout: 60_000 });
		await expect(badge).toHaveText("unsigned");
		await expect(badge).toHaveAttribute("data-trust", "unsigned");
		await expect(page.locator("#machine-source")).toContainText("unsigned-image");
		await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running", { timeout: 60_000 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects an invalid .wmi upload without disturbing the running machine", async ({ page }) => {
	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await page.setInputFiles('[data-testid="image-input"]', {
		name: "broken.wmi",
		mimeType: "application/gzip",
		buffer: Buffer.from("this is not a gzip container"),
	});
	await expect(page.locator("#toast")).toContainText("image rejected");
	await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");
	const pwd = await page.evaluate(() => window.__webmachine!.machine.exec("pwd"));
	expect(pwd.exitCode).toBe(0);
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

test("uploads a directory tree over 9p, downloads it, and persists it across a reload", async ({ page }) => {
	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await page.getByRole("button", { name: "shared files" }).click();
	await expect(page.getByTestId("files-backend")).not.toHaveAttribute("data-backend", "pending");
	const backend = await page.getByTestId("files-backend").getAttribute("data-backend");
	expect(["opfs", "indexeddb"]).toContain(backend);

	const directory = mkdtempSync(join(tmpdir(), "wm-shared-tree-"));
	try {
		mkdirSync(join(directory, "upload-dir", "nested"), { recursive: true });
		writeFileSync(join(directory, "upload-dir", "nested", "note.txt"), "nested-bytes\n");
		writeFileSync(join(directory, "upload-dir", "top.txt"), "top-bytes\n");
		await page.setInputFiles("#folder-input", join(directory, "upload-dir"));

		const rootRow = page.locator('[data-testid="file-row"][data-name="upload-dir"]');
		await expect(rootRow).toHaveAttribute("data-kind", "dir");
		await rootRow.getByRole("button", { name: "Open upload-dir" }).click();
		const nestedRow = page.locator('[data-testid="file-row"][data-name="nested"]');
		await expect(nestedRow).toHaveAttribute("data-kind", "dir");
		await nestedRow.getByRole("button", { name: "Open nested" }).click();
		await expect(page.locator('[data-testid="file-row"][data-name="note.txt"]')).toHaveAttribute("data-kind", "file");

		// The guest must see the nested tree over 9p, not just the host UI.
		const listing = await page.evaluate(() =>
			window.__webmachine!.machine.exec("sh", ["-c", "find /mnt/work -type f | sort"]),
		);
		expect(listing.exitCode).toBe(0);
		expect(listing.stdout).toContain("/mnt/work/upload-dir/nested/note.txt");
		expect(listing.stdout).toContain("/mnt/work/upload-dir/top.txt");

		const [download] = await Promise.all([
			page.waitForEvent("download"),
			page
				.locator('[data-testid="file-row"][data-name="note.txt"]')
				.getByRole("button", { name: "Download note.txt" })
				.click(),
		]);
		expect(download.suggestedFilename()).toBe("note.txt");
		const saved = await download.path();
		expect(saved).toBeTruthy();
		expect(readFileSync(saved!, "utf8")).toBe("nested-bytes\n");

		await page.reload();
		await waitForRunning(page);
		const content = await page.evaluate(() =>
			window.__webmachine!.machine.exec("cat", ["/mnt/work/upload-dir/nested/note.txt"]),
		);
		expect(content.stdout).toBe("nested-bytes\n");
		await page.getByRole("button", { name: "shared files" }).click();
		await page
			.locator('[data-testid="file-row"][data-name="upload-dir"]')
			.getByRole("button", { name: "Open upload-dir" })
			.click();
		await page
			.locator('[data-testid="file-row"][data-name="nested"]')
			.getByRole("button", { name: "Open nested" })
			.click();
		await expect(page.locator('[data-testid="file-row"][data-name="note.txt"]')).toBeVisible();

		// Create a directory from the panel, then go up via the breadcrumb.
		await page.getByLabel("New folder name").fill("made");
		await page.getByRole("button", { name: "create folder" }).click();
		await expect(page.locator('[data-testid="file-row"][data-name="made"]')).toBeVisible();
		const made = await page.evaluate(() =>
			window.__webmachine!.machine.exec("sh", ["-c", "test -d /mnt/work/upload-dir/nested/made && echo yes"]),
		);
		expect(made.stdout.trim()).toBe("yes");
		await page.getByTestId("crumb").filter({ hasText: /^work$/ }).click();
		await expect(page.locator('[data-testid="file-row"][data-name="upload-dir"]')).toBeVisible();

		// Traversal, absolute paths, backslashes and empty segments are rejected
		// by the folder API itself, not only by the panel.
		const rejection = await page.evaluate(async () => {
			const folder = window.__webmachine!.sharedFolder!;
			const attempts: Array<[string, () => Promise<unknown>]> = [
				["traversal", () => folder.write("../escape.txt", new Uint8Array([1]))],
				["absolute", () => folder.write("/absolute.txt", new Uint8Array([1]))],
				["backslash", () => folder.write("dir\\file.txt", new Uint8Array([1]))],
				["empty segment", () => folder.mkdir("a//b")],
			];
			const results: string[] = [];
			for (const [name, run] of attempts) {
				try {
					await run();
					results.push(`${name}: accepted`);
				} catch (error) {
					results.push(`${name}: ${(error as Error).message}`);
				}
			}
			return { results, root: (await folder.list("/")).map((entry) => entry.name) };
		});
		for (const result of rejection.results) expect(result).toMatch(/: shared folder: /);
		expect(rejection.root).not.toContain("escape.txt");
		expect(rejection.root).not.toContain("absolute.txt");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("uses IndexedDB for the shared folder when OPFS is not chosen", async ({ page }) => {
	await page.goto("/?distro=none&persist=0&shared=indexeddb");
	await waitForRunning(page);
	await page.getByRole("button", { name: "shared files" }).click();
	await expect.poll(() => page.evaluate(() => Boolean(window.__webmachine!.sharedFolder))).toBe(true);
	await expect(page.getByTestId("files-backend")).toHaveAttribute("data-backend", "indexeddb");

	const written = await page.evaluate(async () => {
		const folder = window.__webmachine!.sharedFolder!;
		const result = await folder.write("idb-dir/file.txt", new TextEncoder().encode("idb-bytes\n"));
		await folder.flush();
		return { backend: folder.backend, result, list: await folder.list("idb-dir") };
	});
	expect(written.backend).toBe("indexeddb");
	expect(written.result.persisted).toBe(true);
	expect(written.list.map((entry) => entry.name)).toEqual(["file.txt"]);

	await page.reload();
	await waitForRunning(page);
	const content = await page.evaluate(() =>
		window.__webmachine!.machine.exec("cat", ["/mnt/work/idb-dir/file.txt"]),
	);
	expect(content.stdout).toBe("idb-bytes\n");
});

test("migrates root-only IndexedDB shared files without losing them", async ({ page }) => {
	// Start on the IndexedDB backend, seed a record in the old root-only format,
	// then reload on the automatic backend (OPFS here) so the migration runs.
	await page.goto("/?distro=none&persist=0&shared=indexeddb");
	await waitForRunning(page);
	await page.evaluate(async () => {
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.open("webmachine-workspace", 1);
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains("files")) request.result.createObjectStore("files");
			};
			request.onsuccess = () => {
				const database = request.result;
				const transaction = database.transaction("files", "readwrite");
				transaction.objectStore("files").put(new TextEncoder().encode("legacy-bytes\n"), "legacy-root.txt");
				transaction.oncomplete = () => {
					database.close();
					resolve();
				};
				transaction.onerror = () => reject(transaction.error);
			};
			request.onerror = () => reject(request.error);
		});
	});

	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await expect.poll(() => page.evaluate(() => window.__webmachine!.workFs!.list("/"))).toContain("legacy-root.txt");
	const content = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/mnt/work/legacy-root.txt"]));
	expect(content.stdout).toBe("legacy-bytes\n");

	const keys = await page.evaluate(async () => {
		const database = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open("webmachine-workspace", 1);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const result = await new Promise<IDBValidKey[]>((resolve, reject) => {
			const request = database.transaction("files", "readonly").objectStore("files").getAllKeys();
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		database.close();
		return result;
	});
	expect(keys).not.toContain("legacy-root.txt");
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

test("snapshots and restores the persistent data disk with a matching identity", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	await page.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(page);

	const result = await page.evaluate(async () => {
		const { WebMachine } = window.__webmachine!;
		const close = async (machine: TestMachine): Promise<void> => {
			if (machine.state === "running") await machine.stop().catch(() => undefined);
			await machine.closeDataDisk().catch(() => undefined);
		};
		const machine = await WebMachine.boot({
			memoryMiB: 128,
			display: false,
			persistence: true,
			distroUrl: "/distros/alpine.erofs",
		});
		let restored: TestMachine | undefined;
		try {
			const write = await machine.exec("sh", ["-c", "echo sdk-persist-$((40+2)) > sdk-snapshot; sync"]);
			const persistence = { ...machine.persistence };
			const disk = machine.dataDisk;
			if (!disk) throw new Error("the SDK did not retain the persistent data disk");
			const started = performance.now();
			const bytes = await machine.snapshotBytes({ stop: true });
			const ms = performance.now() - started;
			const snapshotGen = disk.gen;
			await machine.exited;

			restored = await WebMachine.restoreBytes(bytes, {
				display: false,
				persistence: true,
				distroUrl: "/distros/alpine.erofs",
				dataDisk: disk,
			});
			const file = (await restored.exec("cat", ["sdk-snapshot"])).stdout.trim();

			// Advance the store after the snapshot: Unkernel must refuse the old
			// bytes instead of resuming a kernel whose caches predate the disk.
			const advance = await restored.exec("sh", ["-c", "echo newer > sdk-newer; sync"]);
			await restored.stop();
			await restored.closeDataDisk();
			restored = undefined;

			let mismatch: string | undefined;
			try {
				const stale = await WebMachine.restoreBytes(bytes, {
					display: false,
					persistence: true,
					distroUrl: "/distros/alpine.erofs",
				});
				await close(stale);
			} catch (error) {
				mismatch = error instanceof Error ? error.message : String(error);
			}
			return {
				writeExit: write.exitCode,
				advanceExit: advance.exitCode,
				persistence,
				snapshotGen,
				file,
				bytes: bytes.byteLength,
				ms,
				mismatch,
			};
		} finally {
			if (restored) await close(restored);
			await close(machine);
		}
	});

	expect(result.writeExit).toBe(0);
	expect(result.advanceExit).toBe(0);
	expect(result.persistence).toMatchObject({ enabled: true, snapshot: true });
	expect(result.file).toBe("sdk-persist-42");
	expect(result.bytes).toBeGreaterThan(0);
	expect(result.bytes).toBeLessThan(128 * 1024 * 1024);
	expect(result.mismatch).toMatch(/written after the snapshot|generation/i);
	console.log(
		`persistent snapshot: ${result.bytes} bytes in ${result.ms.toFixed(1)} ms; sealed disk generation ${result.snapshotGen}; stale restore rejected: ${result.mismatch}`,
	);
});

test("resumes a saved snapshot after a page reload", async ({ page }) => {
	// A small chunk size keeps the base-shell snapshot multi-record without
	// changing the default 4 MiB used by the page.
	await page.goto("/?distro=none&persist=0&mem=64&chunkKiB=256");
	await waitForRunning(page);
	await page.evaluate(() => window.__webmachine!.machine.exec("sh", ["-c", "echo durable-snapshot > /tmp/wm-durable"]));

	await page.getByRole("button", { name: "suspend" }).click();
	// The state label flips when the guest stops, before compression and the
	// IndexedDB commit finish; the hook is written once the save is verified.
	await page.waitForFunction(() => window.__wmSuspend !== undefined, undefined, { timeout: 60_000 });
	await expect(page.getByTestId("machine-state")).toContainText("suspended", { timeout: 30_000 });
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible({ timeout: 60_000 });

	const measured = await page.evaluate(() => window.__wmSuspend);
	// Durable snapshots use the gzip container; raw snapshots from older
	// builds stay readable through the same restore path (tested in Node).
	expect(measured?.compressed).toBe(true);
	expect(measured?.chunked).toBe(true);
	expect(measured?.chunks ?? 0).toBeGreaterThan(1);
	expect(measured?.chunkBytes).toBe(256 * 1024);
	expect(measured?.sha256).toMatch(/^[0-9a-f]{64}$/);
	expect(measured?.bytes ?? 0).toBeLessThan(measured?.rawBytes ?? 0);
	const stored = await page.evaluate(
		() =>
			new Promise<
				| {
						legacyBytes?: number;
						manifest?: {
							format?: string;
							containerBytes?: number;
							chunkBytes?: number;
							chunks?: number;
							sha256?: string;
							chunkSha256?: string[];
						};
						chunkCount?: number;
						storedChunkBytes?: number;
						firstMagic?: string;
				  }
				| undefined
			>((resolve) => {
				const request = indexedDB.open("webmachine-snapshots", 1);
				request.onsuccess = () => {
					const store = request.result.transaction("snapshots", "readonly").objectStore("snapshots");
					const latest = store.get("latest");
					latest.onsuccess = () => {
						const value = latest.result as
							| {
									bytes?: Uint8Array;
									format?: string;
									containerBytes?: number;
									chunkBytes?: number;
									chunks?: number;
									sha256?: string;
									chunkSha256?: string[];
							  }
							| undefined;
						const chunksRequest = store.getAll(
							IDBKeyRange.bound("latest:chunk:", "latest:chunk:\uffff"),
						);
						chunksRequest.onsuccess = () => {
							const chunks = chunksRequest.result as Uint8Array[];
							resolve({
								legacyBytes: value?.bytes?.byteLength,
								manifest:
									value?.format === "wmsnap-chunks/1"
										? {
												format: value.format,
												containerBytes: value.containerBytes,
												chunkBytes: value.chunkBytes,
												chunks: value.chunks,
												sha256: value.sha256,
												chunkSha256: value.chunkSha256,
											}
										: undefined,
								chunkCount: chunks.length,
								storedChunkBytes: chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
								firstMagic: chunks[0] ? new TextDecoder().decode(chunks[0].subarray(0, 8)) : undefined,
							});
						};
						chunksRequest.onerror = () => resolve(undefined);
					};
					latest.onerror = () => resolve(undefined);
				};
				request.onerror = () => resolve(undefined);
			}),
	);
	// The manifest replaces the single `bytes` record and the chunks carry
	// exactly the container bytes; the legacy field is gone.
	expect(stored?.legacyBytes).toBeUndefined();
	expect(stored?.manifest?.format).toBe("wmsnap-chunks/1");
	expect(stored?.manifest?.containerBytes).toBe(measured?.bytes);
	expect(stored?.manifest?.chunkBytes).toBe(256 * 1024);
	expect(stored?.manifest?.chunks).toBe(measured?.chunks);
	expect(stored?.manifest?.sha256).toBe(measured?.sha256);
	expect(stored?.manifest?.chunkSha256).toHaveLength(measured?.chunks ?? 0);
	expect(stored?.chunkCount).toBe(measured?.chunks);
	expect(stored?.storedChunkBytes).toBe(measured?.bytes);
	expect(stored?.firstMagic).toBe("KWZIP01\n");
	console.log(
		`durable snapshot: ${measured?.rawBytes} raw bytes -> ${measured?.bytes} stored bytes in ${measured?.ms.toFixed(1)} ms; ${measured?.chunks} chunks of ${measured?.chunkBytes} bytes; split ${measured?.splitMs?.toFixed(1)} ms, write ${measured?.writeMs?.toFixed(1)} ms, ${measured?.transactions} IndexedDB transactions`,
	);

	await page.reload();
	await waitForRunning(page);
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible();
	await page.getByRole("button", { name: "resume saved" }).click();
	await expect(page.getByRole("button", { name: "resume saved" })).toBeHidden({ timeout: 60_000 });
	await waitForRunning(page);

	const load = await page.evaluate(() => window.__wmSnapshotLoad);
	expect(load?.chunks).toBe(measured?.chunks);
	expect(load?.containerBytes).toBe(measured?.bytes);
	expect(load?.transactions).toBe(1);
	expect(load?.readMs ?? -1).toBeGreaterThanOrEqual(0);
	expect(load?.joinMs ?? -1).toBeGreaterThanOrEqual(0);
	console.log(
		`chunked read: ${load?.chunks} chunks, ${load?.containerBytes} bytes; read ${load?.readMs.toFixed(1)} ms, join ${load?.joinMs.toFixed(1)} ms, ${load?.transactions} IndexedDB transaction`,
	);

	const restored = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/tmp/wm-durable"]));
	expect(restored.stdout.trim()).toBe("durable-snapshot");

	// A stale key from a larger/older snapshot is removed by the next save.
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				const request = indexedDB.open("webmachine-snapshots", 1);
				request.onsuccess = () => {
					const tx = request.result.transaction("snapshots", "readwrite");
					tx.objectStore("snapshots").put(new Uint8Array([1, 2, 3]), "latest:chunk:99");
					tx.oncomplete = () => resolve();
					tx.onerror = () => resolve();
				};
				request.onerror = () => resolve();
			}),
	);

	// A missing chunk is a refusal with its index, not a partial resume.
	await page.getByRole("button", { name: "suspend" }).click();
	await page.waitForFunction(
		(sha) => {
			const current = window.__wmSuspend;
			return current?.sha256 !== undefined && current.sha256 !== sha;
		},
		measured?.sha256,
		{ timeout: 60_000 },
	);
	await expect(page.getByTestId("machine-state")).toContainText("suspended", { timeout: 30_000 });
	const second = await page.evaluate(() => window.__wmSuspend);
	expect(second?.chunks ?? 0).toBeGreaterThan(2);
	const keysAfterOverwrite = await page.evaluate(
		() =>
			new Promise<string[]>((resolve) => {
				const request = indexedDB.open("webmachine-snapshots", 1);
				request.onsuccess = () => {
					const get = request.result.transaction("snapshots", "readonly").objectStore("snapshots").getAllKeys();
					get.onsuccess = () => resolve(get.result as string[]);
					get.onerror = () => resolve([]);
				};
				request.onerror = () => resolve([]);
			}),
	);
	expect(keysAfterOverwrite).not.toContain("latest:chunk:99");
	expect(keysAfterOverwrite.filter((key) => key.startsWith("latest:chunk:"))).toHaveLength(
		second?.chunks ?? 0,
	);
	await page.evaluate(
		(index) =>
			new Promise<void>((resolve) => {
				const request = indexedDB.open("webmachine-snapshots", 1);
				request.onsuccess = () => {
					const tx = request.result.transaction("snapshots", "readwrite");
					tx.objectStore("snapshots").delete(`latest:chunk:${index}`);
					tx.oncomplete = () => resolve();
					tx.onerror = () => resolve();
				};
				request.onerror = () => resolve();
			}),
		2,
	);
	await page.reload();
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible({ timeout: 60_000 });
	await page.getByRole("button", { name: "resume saved" }).click();
	await expect(page.locator("#toast")).toContainText(/chunk 2 is missing/i, { timeout: 30_000 });
});

test("resumes a legacy single-record snapshot after a page reload", async ({ page }) => {
	await page.goto("/?distro=none&persist=0&mem=64");
	await waitForRunning(page);
	const seeded = await page.evaluate(async () => {
		const machine = window.__webmachine!.machine;
		await machine.exec("sh", ["-c", "echo legacy-snapshot > /tmp/wm-legacy"]);
		const bytes = await machine.snapshotCompressedBytes({ stop: true });
		const magic = new TextDecoder().decode(bytes.subarray(0, 8));
		// The exact record the pre-chunking demo wrote: one whole container
		// under `latest`, with no `latest:chunk:*` keys.
		const stored = await new Promise<boolean>((resolve) => {
			const request = indexedDB.open("webmachine-snapshots", 1);
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains("snapshots")) {
					request.result.createObjectStore("snapshots");
				}
			};
			request.onsuccess = () => {
				const tx = request.result.transaction("snapshots", "readwrite");
				tx.objectStore("snapshots").clear();
				tx.objectStore("snapshots").put(
					{
						bytes,
						createdAt: new Date().toISOString(),
						memoryMiB: 64,
						persistence: false,
					},
					"latest",
				);
				tx.oncomplete = () => resolve(true);
				tx.onerror = () => resolve(false);
			};
			request.onerror = () => resolve(false);
		});
		return { bytes: bytes.byteLength, magic, stored };
	});
	expect(seeded.stored).toBe(true);
	expect(seeded.magic).toBe("KWZIP01\n");
	expect(seeded.bytes).toBeGreaterThan(0);

	await page.reload();
	await waitForRunning(page);
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible({ timeout: 60_000 });
	await page.getByRole("button", { name: "resume saved" }).click();
	await expect(page.getByRole("button", { name: "resume saved" })).toBeHidden({ timeout: 60_000 });
	await waitForRunning(page);
	const restored = await page.evaluate(() => window.__webmachine!.machine.exec("cat", ["/tmp/wm-legacy"]));
	expect(restored.stdout.trim()).toBe("legacy-snapshot");
});

test("suspends and resumes a persistent-disk machine, in session and after reload", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(300_000);

	const name = `wm-snapshot-${Date.now()}.txt`;
	const tmp = "/tmp/wm-snapshot-tmp";
	await page.goto("/?persist=1&mem=128");
	await waitForRunning(page);

	expect(await page.evaluate(() => window.__webmachine!.machine.persistence)).toMatchObject({
		enabled: true,
		snapshot: true,
	});
	const written = await page.evaluate(
		(file) => window.__webmachine!.machine.exec("sh", ["-c", `echo wm-snapshot-$((40+2)) > ${file}; echo tmp-$((40+2)) > /tmp/wm-snapshot-tmp; sync`]),
		name,
	);
	expect(written.exitCode).toBe(0);
	// Incompressible guest pages make this 128 MiB Alpine container larger than
	// the 4 MiB default chunk, so the durable write really is split.
	const filled = await page.evaluate(() =>
		window.__webmachine!.machine.exec("dd", [
			"if=/dev/urandom",
			"of=/tmp/wm-snapshot-fill",
			"bs=1M",
			"count=6",
		]),
	);
	expect(filled.exitCode).toBe(0);

	await page.getByRole("button", { name: "suspend" }).click();
	await page.waitForFunction(() => window.__wmSuspend !== undefined, undefined, { timeout: 120_000 });
	await expect(page.getByTestId("machine-state")).toContainText("suspended", { timeout: 60_000 });
	const measured = await page.evaluate(() => window.__wmSuspend);
	expect(measured?.persistence).toBe(true);
	expect(measured?.bytes ?? 0).toBeGreaterThan(0);
	expect(measured?.bytes ?? 0).toBeLessThan(128 * 1024 * 1024);
	expect(measured?.ms ?? 0).toBeGreaterThan(0);
	// The default 4 MiB chunk size is kept; the 6 MiB fill pushes this 128 MiB
	// Alpine guest past one chunk without a test-only chunk size.
	expect(measured?.chunked).toBe(true);
	expect(measured?.chunkBytes).toBe(4 * 1024 * 1024);
	expect(measured?.chunks ?? 0).toBeGreaterThan(1);
	console.log(
		`persistent UI snapshot: ${measured?.bytes} bytes in ${measured?.ms.toFixed(1)} ms; ${measured?.chunks} chunks of ${measured?.chunkBytes} bytes; split ${measured?.splitMs?.toFixed(1)} ms, write ${measured?.writeMs?.toFixed(1)} ms, ${measured?.transactions} IndexedDB transactions; disk generation ${measured?.diskGen}`,
	);

	await page.getByRole("button", { name: "resume", exact: true }).click();
	await waitForRunning(page);
	const inSession = await page.evaluate((file) => window.__webmachine!.machine.exec("cat", [file]), name);
	expect(inSession.stdout.trim()).toBe("wm-snapshot-42");
	const inSessionTmp = await page.evaluate((file) => window.__webmachine!.machine.exec("cat", [file]), tmp);
	expect(inSessionTmp.stdout.trim()).toBe("tmp-42");
	const inSessionFill = await page.evaluate(() =>
		window.__webmachine!.machine.exec("sh", ["-c", "wc -c < /tmp/wm-snapshot-fill"]),
	);
	expect(inSessionFill.stdout.trim()).toBe(String(6 * 1024 * 1024));

	// Suspend again so the stored snapshot is the one a reload resumes.
	await page.getByRole("button", { name: "suspend" }).click();
	await page.waitForFunction(
		(sha) => {
			const current = window.__wmSuspend;
			return current?.sha256 !== undefined && current.sha256 !== sha;
		},
		measured?.sha256,
		{ timeout: 120_000 },
	);
	await expect(page.getByTestId("machine-state")).toContainText("suspended", { timeout: 60_000 });
	const second = await page.evaluate(() => window.__wmSuspend);
	const stored = await page.evaluate(
		() =>
			new Promise<{ diskGen?: number; bytes?: number; chunks?: number } | undefined>((resolve) => {
				const request = indexedDB.open("webmachine-snapshots", 1);
				request.onsuccess = () => {
					const get = request.result
						.transaction("snapshots", "readonly")
						.objectStore("snapshots")
						.get("latest");
					get.onsuccess = () => {
						const value = get.result as
							| { diskGen?: number; containerBytes?: number; chunks?: number }
							| undefined;
						resolve({
							diskGen: value?.diskGen,
							bytes: value?.containerBytes,
							chunks: value?.chunks,
						});
					};
					get.onerror = () => resolve(undefined);
				};
				request.onerror = () => resolve(undefined);
			}),
	);
	// The reload must resume the snapshot just taken, not an older one: the
	// disk's new generation is what makes the difference.
	expect(stored).toMatchObject({
		diskGen: second?.diskGen,
		bytes: second?.bytes,
		chunks: second?.chunks,
	});

	await page.reload();
	// A persistent snapshot must be resumed before anything boots: booting
	// writes to the disk and advances its generation, so the snapshot would
	// no longer match.
	await expect(page.getByRole("button", { name: "resume saved" })).toBeVisible({ timeout: 60_000 });
	expect(await page.evaluate(() => window.__webmachine)).toBeUndefined();

	await page.getByRole("button", { name: "resume saved" }).click();
	await expect(page.getByRole("button", { name: "resume saved" })).toBeHidden({ timeout: 120_000 });
	await waitForRunning(page);
	const load = await page.evaluate(() => window.__wmSnapshotLoad);
	expect(load?.chunks).toBe(second?.chunks);
	expect(load?.containerBytes).toBe(second?.bytes);
	expect(load?.transactions).toBe(1);
	console.log(
		`persistent chunked read: ${load?.chunks} chunks, ${load?.containerBytes} bytes; read ${load?.readMs.toFixed(1)} ms, join ${load?.joinMs.toFixed(1)} ms`,
	);

	const afterReload = await page.evaluate((file) => window.__webmachine!.machine.exec("cat", [file]), name);
	expect(afterReload.stdout.trim()).toBe("wm-snapshot-42");
	const afterReloadTmp = await page.evaluate((file) => window.__webmachine!.machine.exec("cat", [file]), tmp);
	expect(afterReloadTmp.stdout.trim()).toBe("tmp-42");
	const afterReloadFill = await page.evaluate(() =>
		window.__webmachine!.machine.exec("sh", ["-c", "wc -c < /tmp/wm-snapshot-fill"]),
	);
	expect(afterReloadFill.stdout.trim()).toBe(String(6 * 1024 * 1024));
	expect(await page.evaluate(() => window.__webmachine!.machine.persistence)).toMatchObject({
		enabled: true,
		snapshot: true,
	});

	await page.evaluate((file) => window.__webmachine!.machine.exec("rm", ["-f", file]), name);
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
