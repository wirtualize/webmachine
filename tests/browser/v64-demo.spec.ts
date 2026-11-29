import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

interface DemoExecResult {
	stdout: string;
	exitCode: number;
	durationMs: number;
}

interface DemoMachine {
	state: string;
	capabilities: {
		backend: string;
		guestArch: string;
		cpus: number;
		acpi: boolean;
		firmware: string;
		display: readonly string[];
		network: readonly string[];
		persistence: readonly string[];
	};
	exec(file: string, args?: string[]): Promise<DemoExecResult>;
	stats(): {
		state: string;
		uptimeMs: number | null;
		boot: { loadMs: number | null; startToLoginMs: number | null; loginToShellMs: number | null; bootMs: number | null };
		serial: { bytes: number };
		exec: { calls: number; failures: number; lastDurationMs: number | null };
		iso: { name: string; size: number; sha256: string | null; sha256Verified: boolean } | null;
		integrity: {
			verified: string[];
			recordedOnly: string[];
			unrecorded: string[];
			verificationMs: number | null;
			assets: Array<{
				name: string;
				label: string;
				sha256: string;
				recordedSha256: string | null;
				verified: boolean;
				bytes: number;
				delivery: "buffer" | "blob-url";
			}>;
			iso: {
				name: string | null;
				size: number;
				recordedSha256: string | null;
				sha256: string | null;
				verified: boolean;
				delivery: "streamed" | "buffer";
				verificationMs: number | null;
			} | null;
		};
	};
	canvasStats(): { width: number; height: number; lit: number; colours: number };
	screenshot(): string;
	getSerial(): string;
}

declare global {
	interface Window {
		machine?: DemoMachine;
		v64Demo?: {
			machine: DemoMachine;
			manifest: { v64: { commit: string }; iso: { name: string; size: number; sha256: string } };
			sendScancodes(codes: number[]): void;
		};
		__kbdProbe?: Promise<DemoExecResult>;
	}
}

const ROOT = process.cwd();
const MANIFEST = path.join(ROOT, "apps/web/public/v64/manifest.json");
const RESULT_DIR = path.join(ROOT, "apps/web/v64-results");
const RESULT_JSON = path.join(RESULT_DIR, "demo.json");
const RESULT_CANVAS = path.join(RESULT_DIR, "demo-canvas.png");
const RESULT_PAGE = path.join(RESULT_DIR, "demo-page.png");
const RESULT_UEFI = path.join(RESULT_DIR, "uefi.json");

const WISP_URL = `wisp://127.0.0.1:${process.env.WM_WISP_PORT ?? 6001}/`;

test.use({ viewport: { width: 1440, height: 900 } });

async function waitForRunning(page: import("@playwright/test").Page, timeout = 300_000): Promise<void> {
	await page.waitForFunction(() => window.machine?.state === "running", undefined, {
		timeout,
		polling: 250,
	});
}

test("reports a clear setup error when the v64 manifest is missing", async ({ page }) => {
	await page.route("**/v64/manifest.json", (route) =>
		route.fulfill({ status: 404, contentType: "text/plain", body: "missing\n" }),
	);
	await page.goto("/v64.html", { waitUntil: "domcontentloaded" });
	await expect(page.locator("#v64-error")).toBeVisible();
	await expect(page.locator("#v64-error-message")).toContainText("pnpm setup:v64");
	await expect(page.locator("#v64-error-message")).toContainText("pnpm setup:v64-demo");
	expect(await page.evaluate(() => window.machine)).toBeUndefined();
});

test("refuses a corrupted SeaBIOS before the guest starts", async ({ page }) => {
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.setTimeout(60_000);

	// The manifest pins seabios.bin. Serve different bytes of the same-ish
	// shape: verification must fail before v64 is constructed, naming the file.
	await page.route("**/v64/bios/seabios.bin", (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/octet-stream",
			body: Buffer.alloc(131_072, 0xaa),
		}),
	);
	await page.goto("/v64.html", { waitUntil: "domcontentloaded" });
	await expect(page.locator("#v64-error")).toBeVisible({ timeout: 30_000 });
	const message = await page.locator("#v64-error-message").textContent();
	expect(message).toContain("SeaBIOS");
	expect(message).toMatch(/SHA-256 mismatch/);
	expect(await page.evaluate(() => window.machine)).toBeUndefined();
	await expect(page.getByTestId("v64-state")).toHaveAttribute("data-state", "failed");
});

test("boots x86-64, execs and accepts UI input", async ({ page }) => {
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.setTimeout(420_000);

	const result: Record<string, unknown> = {
		schema: 1,
		gate: "failed",
		failure: null,
		started_at: new Date().toISOString(),
		finished_at: null,
		page: "/v64.html",
		viewport: "1440x900",
		browser: null,
		measurements: {},
		proof: {},
		capabilities: null,
		range: {
			iso_requests: 0,
			status_206: 0,
			status_200: 0,
			bytes_206: 0,
			content_ranges: [] as string[],
		},
		keyboard: { attempted: false, verified: false, reason: null as string | null },
		page_errors: [] as string[],
	};

	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	page.on("response", (response) => {
		const url = new URL(response.url());
		if (url.pathname !== "/v64/alpine.iso") return;
		if (response.request().method() !== "GET") return;
		const range = (result.range as { iso_requests: number; status_206: number; status_200: number; bytes_206: number; content_ranges: string[] });
		range.iso_requests++;
		if (response.status() === 206) {
			range.status_206++;
			const contentRange = response.headers()["content-range"];
			if (contentRange && range.content_ranges.length < 20) {
				range.content_ranges.push(contentRange);
			}
			const length = Number(response.headers()["content-length"]);
			if (Number.isFinite(length) && length > 0) range.bytes_206 += length;
		} else if (response.status() === 200) {
			range.status_200++;
		}
	});

	let machineState: string | null = null;
	const startedAt = Date.now();
	try {
		await page.goto("/v64.html", { waitUntil: "domcontentloaded" });
		result.browser = await page.evaluate(() => navigator.userAgent);
		await waitForRunning(page);
		const pageToRunningMs = Date.now() - startedAt;

		machineState = await page.evaluate(() => window.machine?.state ?? null);
		expect(machineState).toBe("running");
		expect(await page.evaluate(() => Boolean(window.machine))).toBe(true);
		await expect(page.getByTestId("v64-state")).toHaveAttribute("data-state", "running");

		const stats = await page.evaluate(() => window.machine!.stats());
		result.capabilities = await page.evaluate(() => window.machine!.capabilities);
		expect(result.capabilities).toMatchObject({
			backend: "v64",
			guestArch: "x86_64",
			cpus: 1,
			acpi: false,
			firmware: "bios",
			display: ["text-vga"],
			network: [],
			persistence: [],
		});

		// The manifest hashes are pins, not decoration: the happy path must
		// report the small artifacts as verified and the streamed ISO as only
		// recorded. The page must show that distinction.
		expect(stats.integrity.verified).toEqual(
			expect.arrayContaining(["wasm", "graphicsAdapter", "bios", "vgaBios"]),
		);
		expect(stats.integrity.unrecorded).not.toContain("bios");
		expect(stats.integrity.unrecorded).not.toContain("vgaBios");
		expect(stats.integrity.verificationMs).toBeGreaterThan(0);
		expect(stats.integrity.iso?.verified).toBe(false);
		expect(stats.integrity.iso?.recordedSha256).toBe(stats.iso?.sha256);
		expect(stats.iso?.sha256Verified).toBe(false);
		expect(stats.integrity.recordedOnly).toContain("iso");
		await expect(page.locator("#v64-iso-hash")).toHaveAttribute("data-verified", "false");
		await expect(page.locator("#v64-iso-status")).toContainText("recorded, not verified");
		await expect(page.locator("#v64-integrity")).toContainText("verified");

		const unameStarted = Date.now();
		const uname = await page.evaluate(() => window.machine!.exec("uname", ["-m"]));
		const unameWallMs = Date.now() - unameStarted;
		expect(uname.exitCode).toBe(0);
		expect(uname.stdout.trim()).toBe("x86_64");

		const arithmeticStarted = Date.now();
		const arithmetic = await page.evaluate(() => window.machine!.exec("sh", ["-c", "echo X86-$((6*7))"]));
		const arithmeticWallMs = Date.now() - arithmeticStarted;
		expect(arithmetic.exitCode).toBe(0);
		expect(arithmetic.stdout.trim()).toBe("X86-42");

		// UI path: the serial command form must reach the guest shell.
		await expect(page.locator("#v64-command")).toBeEnabled();
		await page.locator("#v64-command").fill("echo UI-$((6*7))");
		const uiStarted = Date.now();
		await page.locator("#v64-command").press("Enter");
		await expect
			.poll(() => page.evaluate(() => window.machine!.getSerial()), { timeout: 30_000 })
			.toContain("UI-42");
		const uiWallMs = Date.now() - uiStarted;

		// The VGA canvas is the guest's text console, not a desktop. It must
		// be a real 1024x768 rendering with lit pixels.
		const canvas = await page.evaluate(() => window.machine!.canvasStats());
		expect(canvas.width).toBe(1024);
		expect(canvas.height).toBe(768);
		expect(canvas.lit).toBeGreaterThan(1_000);
		expect(canvas.colours).toBeGreaterThanOrEqual(2);

		const screenshot = await page.evaluate(() => window.machine!.screenshot());
		expect(screenshot.startsWith("data:image/png;base64,")).toBe(true);

		// Keyboard proof at the guest kernel: read raw /dev/input/event0
		// while typing through the focused VGA canvas. This checks the PS/2
		// set-1 mapping against Linux keycodes, not just that a handler fired.
		// Device nodes appear after mdev's coldplug pass, which can finish a
		// little after the serial shell is ready. Poll from Node instead of
		// relying on a nested shell wait that is easy to quote wrong.
		let eventDevice: string | null = null;
		let inputListing = "";
		const inputWaitStarted = Date.now();
		for (let attempt = 0; attempt < 45; attempt++) {
			const listing = await page.evaluate(() =>
				window.machine!.exec("sh", ["-c", "ls /dev/input 2>/dev/null || true"]),
			);
			inputListing = listing.stdout;
			if (listing.stdout.includes("event0")) {
				eventDevice = "/dev/input/event0";
				break;
			}
			await page.waitForTimeout(1000);
		}
		const inputWaitMs = Date.now() - inputWaitStarted;
		if (eventDevice) {
			const keys = [
				{ name: "a", code: 30 },
				{ name: "1", code: 2 },
				{ name: "Enter", code: 28 },
				{ name: "Backspace", code: 14 },
				{ name: "ArrowLeft", code: 105 },
				{ name: "Escape", code: 1 },
			];
			await page.evaluate((device) => {
				window.__kbdProbe = window.machine!.exec("sh", [
					"-c",
					`timeout 8 dd if=${device} bs=24 count=200 2>/dev/null | od -An -v -tx1`,
				]);
			}, eventDevice);
			// The serial echo wraps at 80 columns, so matching the long
			// command in the replay buffer is unreliable. The exec writes the
			// line synchronously; give dd a moment to open the device, then
			// type while it is blocked reading.
			await page.waitForTimeout(1500);
			await page.getByTestId("v64-screen").click({ position: { x: 24, y: 24 } });
			expect(await page.evaluate(() => document.activeElement?.id)).toBe("v64-screen");
			for (const key of keys) await page.keyboard.press(key.name);
			const probe = await page.evaluate(() => window.__kbdProbe!);
			const bytes: number[] = [];
			for (const line of probe.stdout.split(/\r?\n/)) {
				const trimmed = line.trim();
				// `od` emits rows of hex bytes; ignore shell noise such as
				// `Terminated` from timeout killing the blocked dd.
				if (!/^[0-9a-f]{2}(\s+[0-9a-f]{2})*$/i.test(trimmed)) continue;
				for (const token of trimmed.split(/\s+/)) bytes.push(Number.parseInt(token, 16));
			}
			const events: Array<{ code: number; value: number }> = [];
			for (let index = 0; index + 24 <= bytes.length; index += 24) {
				const type = (bytes[index + 16] ?? 0) | ((bytes[index + 17] ?? 0) << 8);
				const code = (bytes[index + 18] ?? 0) | ((bytes[index + 19] ?? 0) << 8);
				const value =
					(bytes[index + 20] ?? 0) |
					((bytes[index + 21] ?? 0) << 8) |
					((bytes[index + 22] ?? 0) << 16) |
					((bytes[index + 23] ?? 0) << 24);
				if (type === 1) events.push({ code, value });
			}
			expect(events.length).toBeGreaterThanOrEqual(keys.length * 2);
			for (const key of keys) {
				expect(events).toContainEqual({ code: key.code, value: 1 });
				expect(events).toContainEqual({ code: key.code, value: 0 });
			}
			result.keyboard = {
				attempted: true,
				verified: true,
				method: "guest /dev/input/event0",
				device: eventDevice,
				expected: keys,
				observed_pressed_codes: events.filter((event) => event.value === 1).map((event) => event.code),
				event_count: events.length,
				exit_code: probe.exitCode,
				input_wait_ms: inputWaitMs,
				input_listing: inputListing.replace(/\u001b\[[0-9;]*m/g, "").trim(),
			};
		} else {
			result.keyboard = {
				attempted: false,
				verified: false,
				method: "guest /dev/input/event0",
				reason: "the guest has no /dev/input/event0; VGA keyboard delivery was not proven",
				input_wait_ms: inputWaitMs,
				input_listing: inputListing.replace(/\u001b\[[0-9;]*m/g, "").trim(),
			};
		}

		// The ISO must be streamed with Range requests, not downloaded whole.
		expect((result.range as { status_206: number }).status_206).toBeGreaterThan(0);
		expect((result.range as { status_200: number }).status_200).toBe(0);

		expect(pageErrors).toEqual([]);
		result.page_errors = pageErrors;
		const finalStats = await page.evaluate(() => window.machine!.stats());
		result.measurements = {
			page_start_to_running_ms: pageToRunningMs,
			sdk_boot_ms: stats.boot.bootMs,
			emulator_load_ms: stats.boot.loadMs,
			start_to_login_ms: stats.boot.startToLoginMs,
			login_to_shell_ms: stats.boot.loginToShellMs,
			uname_duration_ms: uname.durationMs,
			uname_wall_ms: unameWallMs,
			arithmetic_duration_ms: arithmetic.durationMs,
			arithmetic_wall_ms: arithmeticWallMs,
			ui_command_wall_ms: uiWallMs,
			serial_bytes: finalStats.serial.bytes,
			exec_calls: finalStats.exec.calls,
			integrity_verification_ms: finalStats.integrity.verificationMs,
		};
		result.proof = {
			uname_m: uname.stdout.trim(),
			arithmetic: arithmetic.stdout.trim(),
			ui_serial: "UI-42",
			canvas,
			iso: stats.iso,
			integrity: finalStats.integrity,
		};
		result.gate = "passed";

		// Evidence: the raw VGA canvas and one full-page view. Both are small
		// PNGs; the 66 MiB ISO and v64 build are never committed.
		mkdirSync(RESULT_DIR, { recursive: true });
		writeFileSync(RESULT_CANVAS, Buffer.from(screenshot.replace(/^data:image\/png;base64,/, ""), "base64"));
		await page.screenshot({ path: RESULT_PAGE, fullPage: false });
	} catch (error) {
		result.gate = "failed";
		result.failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		result.page_errors = pageErrors;
		throw error;
	} finally {
		result.finished_at = new Date().toISOString();
		mkdirSync(RESULT_DIR, { recursive: true });
		writeFileSync(RESULT_JSON, JSON.stringify(result, null, 2) + "\n");
	}
});

test("reaches the network with an e1000 NIC through a Wisp relay", async ({ page }) => {
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.skip(!existsSync("apps/web/public/v64/build/v86-e1000.js"), "the e1000 plugin is absent; rerun `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.setTimeout(420_000);

	const evidence: Record<string, unknown> = {
		schema: 1,
		gate: "failed",
		ran_at: new Date().toISOString(),
		page: `/v64.html?net=wisp&wisp=${WISP_URL}`,
		relay: WISP_URL,
		browser: null,
		capabilities: null,
		nic: null,
		dhcp: null,
		address: null,
		route: null,
		dns: null,
		http: null,
		boot: {},
		page_errors: [] as string[],
	};

	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	try {
		await page.goto(`/v64.html?net=wisp&wisp=${encodeURIComponent(WISP_URL)}`, {
			waitUntil: "domcontentloaded",
		});
		evidence.browser = await page.evaluate(() => navigator.userAgent);
		await waitForRunning(page);
		await expect(page.getByTestId("v64-state")).toHaveAttribute("data-state", "running");
		await expect(page.locator("#v64-status-net")).toContainText("e1000");

		const capabilities = await page.evaluate(() => window.machine!.capabilities);
		expect(capabilities.network).toEqual(["wisp"]);
		evidence.capabilities = capabilities;
		const stats = await page.evaluate(() => window.machine!.stats());
		expect((stats as unknown as { network?: { nic?: string; guestAddress?: string } }).network).toMatchObject({
			mode: "wisp",
			nic: "e1000",
			guestAddress: "192.168.86.100",
			router: "192.168.86.1",
			dns: "192.168.86.1",
		});
		evidence.boot = {
			sdk_boot_ms: stats.boot.bootMs,
			emulator_load_ms: stats.boot.loadMs,
			start_to_login_ms: stats.boot.startToLoginMs,
		};

		// Alpine's live ISO has an e1000 driver but no DHCP client running on
		// eth0 by default; the NIC itself is the proof of attachment.
		const driver = await page.evaluate(() =>
			window.machine!.exec("sh", ["-c", "readlink -f /sys/class/net/eth0/device/driver 2>&1 || true"]),
		);
		expect(driver.stdout).toMatch(/e1000/);
		const pci = await page.evaluate(() =>
			window.machine!.exec("sh", [
				"-c",
				"cat /sys/class/net/eth0/device/vendor /sys/class/net/eth0/device/device 2>&1 || true",
			]),
		);
		expect(pci.stdout).toMatch(/0x8086/i);
		expect(pci.stdout).toMatch(/0x100e/i);
		evidence.nic = { driver: driver.stdout.trim(), pci: pci.stdout.trim().replace(/\s+/g, " ") };

		const dhcp = await page.evaluate(() =>
			window.machine!.exec("sh", [
				"-c",
				"ip link set eth0 up; sleep 1; udhcpc -i eth0 -q -n -t 5 -T 2 2>&1; echo DHCP_EXIT=$?",
			]),
		);
		expect(dhcp.stdout).toMatch(/lease of 192\.168\.86\.100 obtained/);
		expect(dhcp.stdout).toContain("DHCP_EXIT=0");
		evidence.dhcp = { stdout: dhcp.stdout.trim(), exitCode: dhcp.exitCode, durationMs: dhcp.durationMs };

		const address = await page.evaluate(() => window.machine!.exec("sh", ["-c", "ip -4 -o addr show eth0"]));
		expect(address.stdout).toContain("192.168.86.100/24");
		const route = await page.evaluate(() => window.machine!.exec("cat", ["/proc/net/route"]));
		expect(route.stdout).toMatch(/eth0\s+00000000\s+0156A8C0/);
		const ipRoute = await page.evaluate(() => window.machine!.exec("ip", ["route"]));
		expect(ipRoute.stdout).toMatch(/default via 192\.168\.86\.1/);
		evidence.address = address.stdout.trim();
		evidence.route = { proc_net_route: route.stdout.trim(), ip_route: ipRoute.stdout.trim() };

		const resolv = await page.evaluate(() => window.machine!.exec("cat", ["/etc/resolv.conf"]));
		expect(resolv.stdout).toMatch(/nameserver 192\.168\.86\.1/);
		evidence.dns = resolv.stdout.trim();

		const http = await page.evaluate(() =>
			window.machine!.exec("sh", ["-c", "wget -T 30 -O - http://example.com 2>&1"]),
		);
		expect(http.exitCode).toBe(0);
		expect(http.stdout).toContain("Example Domain");
		evidence.http = {
			exitCode: http.exitCode,
			durationMs: http.durationMs,
			bytes: http.stdout.length,
			probe: http.stdout.split(/\r?\n/).filter((line) => line.includes("Example Domain")).slice(0, 2),
		};

		expect(pageErrors).toEqual([]);
		evidence.page_errors = pageErrors;
		evidence.gate = "passed";
		mkdirSync(RESULT_DIR, { recursive: true });
		writeFileSync(path.join(RESULT_DIR, "network.json"), JSON.stringify(evidence, null, 2) + "\n");
	} catch (error) {
		evidence.page_errors = pageErrors;
		mkdirSync(RESULT_DIR, { recursive: true });
		writeFileSync(path.join(RESULT_DIR, "network.json"), JSON.stringify(evidence, null, 2) + "\n");
		throw error;
	}
});

test("attaches an in-memory IDE disk and boots ACPI", async ({ page }) => {
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.setTimeout(420_000);
	await page.goto("/v64.html?disk=64&acpi=1", { waitUntil: "domcontentloaded" });
	await waitForRunning(page);

	const capabilities = await page.evaluate(() => window.machine!.capabilities);
	expect(capabilities.persistence).toEqual(["memory-disk"]);
	expect(capabilities.cpus).toBe(1);
	expect(capabilities.firmware).toBe("bios");

	// Negative control for the OVMF test below: SeaBIOS does not expose an
	// EFI runtime, so this Alpine guest must not report /sys/firmware/efi.
	const efi = await page.evaluate(() =>
		window.machine!.exec("sh", ["-c", "test -d /sys/firmware/efi && echo EFI_OK"]),
	);
	expect(efi.stdout).not.toContain("EFI_OK");

	const partitions = await page.evaluate(() => window.machine!.exec("sh", ["-c", "cat /proc/partitions"]));
	expect(partitions.exitCode).toBe(0);
	expect(partitions.stdout).toMatch(/\bsda\b/);
	expect(partitions.stdout).toMatch(/65536\s+sda/);

	// Write a random sector through the ATA disk, then read it twice. Equal
	// hashes prove the write reached the in-memory SyncBuffer and stayed there.
	const io = await page.evaluate(() =>
		window.machine!.exec("sh", [
			"-c",
			"dd if=/dev/urandom of=/dev/sda bs=512 count=1 2>/dev/null; " +
				"a=$(dd if=/dev/sda bs=512 count=1 2>/dev/null | md5sum); " +
				"b=$(dd if=/dev/sda bs=512 count=1 2>/dev/null | md5sum); echo \"$a\"; echo \"$b\"",
		]),
	);
	expect(io.exitCode).toBe(0);
	const hashes = io.stdout
		.trim()
		.split("\n")
		.map((line) => line.split(/\s+/)[0])
		.filter(Boolean);
	expect(hashes).toHaveLength(2);
	expect(hashes[0]).toBe(hashes[1]);
});

test("boots Alpine through OVMF UEFI with an IDE disk", async ({ page }) => {
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.skip(
		!existsSync("apps/web/public/v64/bios/ovmf-code.fd"),
		"OVMF firmware absent; rerun `pnpm setup:v64` then `pnpm setup:v64-demo`",
	);
	test.setTimeout(720_000);

	const startedAt = Date.now();
	await page.goto("/v64.html?uefi=1&disk=64&acpi=1", { waitUntil: "domcontentloaded" });
	// OVMF's Bds + the ISO's GRUB loader are far slower than SeaBIOS, and the
	// UEFI path loads the ISO before boot (see V64Machine's cdrom comment).
	await waitForRunning(page, 600_000);
	const pageToRunningMs = Date.now() - startedAt;

	const capabilities = await page.evaluate(() => window.machine!.capabilities);
	// The URL must actually select OVMF; a SeaBIOS boot with the same knobs
	// would pass every other assertion here.
	expect(capabilities.firmware).toBe("uefi");
	expect(capabilities.acpi).toBe(true);
	expect(capabilities.persistence).toEqual(["memory-disk"]);

	// EFI runtime evidence from inside the guest. Alpine creates
	// /sys/firmware/efi only when it was booted through UEFI; OVMF sets it,
	// SeaBIOS cannot. An empty result fails the test.
	const efi = await page.evaluate(() =>
		window.machine!.exec("sh", ["-c", "test -d /sys/firmware/efi && echo EFI_OK"]),
	);
	expect(efi.exitCode).toBe(0);
	expect(efi.stdout).toContain("EFI_OK");

	const partitions = await page.evaluate(() => window.machine!.exec("sh", ["-c", "cat /proc/partitions"]));
	expect(partitions.exitCode).toBe(0);
	expect(partitions.stdout).toMatch(/\bsda\b/);
	expect(partitions.stdout).toMatch(/65536\s+sda/);

	const stats = await page.evaluate(() => window.machine!.stats());
	// The OVMF files are pinned by setup:v64 and listed in the manifest; when
	// that manifest carries their digests, this boot must report them verified.
	const stagedManifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as {
		files?: Record<string, { sha256?: string }>;
	};
	if (stagedManifest.files?.["bios/ovmf-code.fd"]?.sha256) {
		expect(stats.integrity.verified).toEqual(expect.arrayContaining(["uefiCode", "uefiVars"]));
	}
	mkdirSync(RESULT_DIR, { recursive: true });
	writeFileSync(
		RESULT_UEFI,
		JSON.stringify(
			{
				schema: 1,
				gate: "passed",
				ran_at: new Date().toISOString(),
				page: "/v64.html?uefi=1&disk=64&acpi=1",
				browser: await page.evaluate(() => navigator.userAgent),
				capabilities,
				efi_probe: {
					command: "test -d /sys/firmware/efi && echo EFI_OK",
					stdout: efi.stdout.trim(),
					exitCode: efi.exitCode,
					durationMs: efi.durationMs,
				},
				partitions: partitions.stdout.replace(/\u001b\[[0-9;]*m/g, "").trim(),
				boot: {
					page_start_to_running_ms: pageToRunningMs,
					sdk_boot_ms: stats.boot.bootMs,
					emulator_load_ms: stats.boot.loadMs,
					start_to_login_ms: stats.boot.startToLoginMs,
					login_to_shell_ms: stats.boot.loginToShellMs,
				},
				serial_bytes: stats.serial.bytes,
				integrity: stats.integrity,
			},
			null,
			2,
		) + "\n",
	);
});

// Opt-in: the research path that gets past the q35/OVMF BDS stall. It adds
// another ~2 min OVMF boot to the suite, so it is not in the default run.
test("boots Alpine through OVMF on i440fx with qemu_compatible", async ({ page }) => {
	test.skip(process.env.WM_V64_I440FX !== "1", "set WM_V64_I440FX=1 to run the i440fx UEFI gate");
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.skip(
		!existsSync("apps/web/public/v64/bios/ovmf-code.fd"),
		"OVMF firmware absent; rerun `pnpm setup:v64` then `pnpm setup:v64-demo`",
	);
	test.setTimeout(720_000);

	const startedAt = Date.now();
	await page.goto("/v64.html?uefi=1&machine=i440fx&disk=64&acpi=1", { waitUntil: "domcontentloaded" });
	await waitForRunning(page, 600_000);
	const pageToRunningMs = Date.now() - startedAt;

	const capabilities = await page.evaluate(() => window.machine!.capabilities);
	expect(capabilities.firmware).toBe("uefi");
	expect(capabilities.acpi).toBe(true);

	// OVMF only proceeds here because V64Machine sets qemu_compatible; v64
	// rejects UEFI on i440fx without it.
	const efi = await page.evaluate(() =>
		window.machine!.exec("sh", ["-c", "test -d /sys/firmware/efi && echo EFI_OK"]),
	);
	expect(efi.stdout).toContain("EFI_OK");

	const partitions = await page.evaluate(() => window.machine!.exec("sh", ["-c", "cat /proc/partitions"]));
	expect(partitions.stdout).toMatch(/\bsda\b/);
	console.info("[v64-demo] i440fx UEFI page_to_running_ms", pageToRunningMs);
});

// Opt-in: downloads the whole 66 MiB ISO before boot, so it is not in the
// default suite (the default path must keep exercising Range streaming).
test("verifies the ISO when ?verifyiso=1 is requested", async ({ page }) => {
	test.skip(process.env.WM_V64_VERIFY_ISO !== "1", "set WM_V64_VERIFY_ISO=1 to run the ISO verification gate");
	test.skip(!existsSync(MANIFEST), "v64 demo assets absent; run `pnpm setup:v64` then `pnpm setup:v64-demo`");
	test.setTimeout(420_000);

	const startedAt = Date.now();
	await page.goto("/v64.html?verifyiso=1", { waitUntil: "domcontentloaded" });
	await waitForRunning(page);
	const pageToRunningMs = Date.now() - startedAt;
	const stats = await page.evaluate(() => window.machine!.stats());
	expect(stats.iso?.sha256Verified).toBe(true);
	expect(stats.integrity.iso?.verified).toBe(true);
	expect(stats.integrity.iso?.delivery).toBe("buffer");
	expect(stats.integrity.iso?.sha256).toBe(stats.iso?.sha256);
	expect(stats.integrity.iso?.verificationMs).toBeGreaterThan(0);
	await expect(page.locator("#v64-iso-hash")).toHaveAttribute("data-verified", "true");
	await expect(page.locator("#v64-iso-status")).toContainText("verified");

	mkdirSync(RESULT_DIR, { recursive: true });
	writeFileSync(
		path.join(RESULT_DIR, "iso-verify.json"),
		JSON.stringify(
			{
				schema: 1,
				gate: "passed",
				ran_at: new Date().toISOString(),
				page: "/v64.html?verifyiso=1",
				browser: await page.evaluate(() => navigator.userAgent),
				boot: {
					page_start_to_running_ms: pageToRunningMs,
					sdk_boot_ms: stats.boot.bootMs,
					iso_verification_ms: stats.integrity.iso?.verificationMs ?? null,
					small_artifacts_verification_ms: stats.integrity.verificationMs,
				},
				iso: stats.integrity.iso,
				integrity: stats.integrity,
			},
			null,
			2,
		) + "\n",
	);
});
