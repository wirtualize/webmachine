import { expect, test, type Page } from "@playwright/test";

/**
 * Windows lab page gates. These deliberately never boot Windows: the lab is
 * useful only if its missing-media path and option rewriting are honest, and
 * a Windows PE boot takes minutes. The guest keyboard path itself is covered
 * by the v64 gate (`pnpm test:v64-demo`) and the shared PS/2 unit test.
 */

test.use({ viewport: { width: 1440, height: 900 } });

/** A 404 for an explicitly named ISO, independent of host staging. */
async function routeMissing(page: Page, path: string): Promise<void> {
	await page.route(`**${path}`, (route) =>
		route.fulfill({ status: 404, contentType: "text/plain", body: `${path} not staged\n` }),
	);
}

test("a missing ISO shows the staging notice and never claims running", async ({ page }, testInfo) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	await routeMissing(page, "/missing-win10.iso");

	await page.goto("/windows.html?iso=/missing-win10.iso&disk=0", {
		waitUntil: "domcontentloaded",
	});

	const state = page.getByTestId("win-state");
	await expect(state).toHaveAttribute("data-state", "no-media");
	await expect(page.locator("#win-state-label")).toHaveText("no media");
	await expect(page.locator("#win-notice")).toBeVisible();
	await expect(page.locator("#win-notice")).toContainText("No ISO at");
	await expect(page.locator("#win-notice-iso")).toHaveText("/missing-win10.iso");
	await expect(page.locator("#win-notice-reason")).toContainText("HTTP 404");
	await expect(page.locator("#win-notice-reason")).toContainText("Nothing was started");
	await expect(page.locator("#win-notice-target")).toContainText("apps/web/public/missing-win10.iso");

	// The setup path still offers the controls and a way to retry.
	await expect(page.locator("#win-retry")).toBeVisible();
	await expect(page.locator("#win-restart")).toBeEnabled();
	await expect(page.locator("#win-opt-iso")).toHaveValue("/missing-win10.iso");
	await expect(page.locator("#win-opt-apply")).toBeVisible();
	await expect(page.locator("#win-opt-apply")).toBeEnabled();
	await expect(page.locator("#win-error")).toBeHidden();

	// No guest object exists, and the state is not "running" in any surface.
	interface LabWindow {
		machine?: { state: string };
		windowsLab?: { boots: number; options: { iso: string } };
	}
	expect(
		await page.evaluate(() => Boolean((window as unknown as LabWindow).machine)),
	).toBe(false);
	expect(
		await page.evaluate(() => (window as unknown as LabWindow).windowsLab?.options.iso),
	).toBe("/missing-win10.iso");
	expect(await page.evaluate(() => (window as unknown as LabWindow).windowsLab?.boots)).toBe(1);
	await expect(page.locator("#win-status-iso")).toContainText("missing");
	// Defaults from the query-string reader: 2048 MiB when ?mem is absent.
	await expect(page.locator("#win-status-mem")).toHaveText("2048 MiB");

	// Retry re-checks the same URL and remains a no-media state, not an error.
	await page.locator("#win-retry").click();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					(window as unknown as { windowsLab?: { boots?: number } }).windowsLab?.boots ?? 0,
			),
		)
		.toBeGreaterThan(1);
	await expect(state).toHaveAttribute("data-state", "no-media");
	await expect(page.locator("#win-notice")).toBeVisible();
	await expect(page.locator("#win-error")).toBeHidden();

	expect(pageErrors).toEqual([]);
	await page.screenshot({ path: testInfo.outputPath("windows-lab-no-media.png") });
});

test("boot=hd&iso=none boots the disk without probing an ISO", async ({ page }) => {
	const pageErrors: string[] = [];
	const isoRequests: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	page.on("request", (request) => {
		if (/\.iso(?:$|\?)/.test(request.url())) isoRequests.push(request.url());
	});

	// A tiny memory disk: the point is the no-CD boot path, not Windows. The
	// pinned v64 bundle may or may not be staged, so accept any state except
	// the media-missing one; the page must never claim "no media" when the
	// user asked for no CD.
	await page.goto("/windows.html?boot=hd&iso=none&disk=64&backend=memory&diskname=nic-test&mem=512", {
		waitUntil: "domcontentloaded",
	});

	const state = page.getByTestId("win-state");
	await expect.poll(() => page.evaluate(
		() => (window as unknown as { windowsLab?: { boots?: number } }).windowsLab?.boots ?? 0,
	)).toBe(1);
	const options = await page.evaluate(
		() => (window as unknown as {
			windowsLab?: { options?: { iso: string; bootOrder: string; diskName: string } };
		}).windowsLab?.options,
	);
	expect(options).toMatchObject({ iso: "none", bootOrder: "hd", diskName: "nic-test" });
	await expect(state).not.toHaveAttribute("data-state", "no-media");
	await expect(page.locator("#win-notice")).toBeHidden();
	await expect(page.locator("#win-status-iso")).toContainText("disk-only");
	await expect(page.locator("#win-status-boot")).toHaveText("disk first");
	await expect(page.locator("#win-opt-iso")).toHaveValue("none");
	await expect(page.locator("#win-opt-boot")).toHaveValue("hd");
	expect(isoRequests).toEqual([]);
	expect(pageErrors).toEqual([]);
});

test("boot options rewrite the query string and restart the media check", async ({ page }, testInfo) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	await routeMissing(page, "/missing-one.iso");
	await routeMissing(page, "/missing-two.iso");

	await page.goto("/windows.html?iso=/missing-one.iso&disk=0", {
		waitUntil: "domcontentloaded",
	});
	const state = page.getByTestId("win-state");
	await expect(state).toHaveAttribute("data-state", "no-media");
	await expect(page.locator("#win-notice-iso")).toHaveText("/missing-one.iso");
	const bootsBefore = await page.evaluate(
		() => (window as unknown as { windowsLab?: { boots?: number } }).windowsLab?.boots ?? 0,
	);

	await page.locator("#win-opt-iso").fill("/missing-two.iso");
	await page.locator("#win-opt-firmware").selectOption("uefi");
	// UEFI keeps the machine picker enabled: q35 is the default, and i440fx is
	// a real path because the SDK enables v64's required qemu_compatible.
	await expect(page.locator("#win-opt-machine")).toBeEnabled();
	await page.locator("#win-opt-machine").selectOption("i440fx");
	await page.locator("#win-opt-boot").selectOption("hd");
	await page.locator("#win-opt-cpus").selectOption("2");
	await page.locator("#win-opt-smpjit").check();
	await page.locator("#win-opt-mem").fill("1024");
	await page.locator("#win-opt-disk").fill("4096");
	await page.locator("#win-opt-backend").selectOption("memory");
	await page.locator("#win-opt-diskname").fill("win-lab-test");
	await page.locator("#win-opt-apply").click();
	await expect.poll(() => new URL(page.url()).searchParams.get("uefi")).toBe("1");

	const url = new URL(page.url());
	expect(url.pathname).toBe("/windows.html");
	expect(url.searchParams.get("iso")).toBe("/missing-two.iso");
	expect(url.searchParams.get("uefi")).toBe("1");
	expect(url.searchParams.get("cpus")).toBe("2");
	expect(url.searchParams.get("smpjit")).toBe("1");
	expect(url.searchParams.get("mem")).toBe("1024");
	expect(url.searchParams.get("disk")).toBe("4096");
	expect(url.searchParams.get("backend")).toBe("memory");
	expect(url.searchParams.get("diskname")).toBe("win-lab-test");
	expect(url.searchParams.get("machine")).toBe("i440fx");
	expect(url.searchParams.get("boot")).toBe("hd");

	// The restart really re-ran the check: boot count grew, the notice names
	// the new ISO, and the machine description followed the form.
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					(window as unknown as { windowsLab?: { boots?: number } }).windowsLab?.boots ?? 0,
			),
		)
		.toBeGreaterThan(bootsBefore);
	await expect(state).toHaveAttribute("data-state", "no-media");
	await expect(page.locator("#win-notice-iso")).toHaveText("/missing-two.iso");
	await expect(page.locator("#win-notice-reason")).toContainText("missing-two.iso");
	await expect(page.locator("#win-notice-target")).toContainText("apps/web/public/missing-two.iso");

	interface LabOptions {
		iso: string;
		firmware: string;
		cpus: number;
		memMiB: number;
		diskMiB: number;
		backend: string;
		diskName: string;
		machine: string;
		bootOrder: string;
	}
	const options = await page.evaluate(
		() =>
			(window as unknown as { windowsLab?: { options?: LabOptions } }).windowsLab?.options,
	);
	expect(options).toMatchObject({
		iso: "/missing-two.iso",
		firmware: "uefi",
		cpus: 2,
		memMiB: 1024,
		diskMiB: 4096,
		backend: "memory",
		diskName: "win-lab-test",
		machine: "i440fx",
		bootOrder: "hd",
	});
	await expect(page.locator("#win-status-cpus")).toHaveText("2");
	await expect(page.locator("#win-status-mem")).toHaveText("1024 MiB");
	await expect(page.locator("#win-status-firmware")).toHaveText("OVMF (UEFI)");
	await expect(page.locator("#win-status-machine")).toHaveText("i440fx");
	await expect(page.locator("#win-status-disk")).toContainText("4096 MiB");
	await expect(page.locator("#win-status-disk")).toContainText("memory");

	// Back to SeaBIOS keeps the same layout and clears ?uefi.
	await page.locator("#win-opt-firmware").selectOption("bios");
	await expect(page.locator("#win-opt-machine")).toBeEnabled();
	await page.locator("#win-opt-machine").selectOption("i440fx");
	await page.locator("#win-opt-boot").selectOption("cd");
	await page.locator("#win-opt-apply").click();
	await expect.poll(() => new URL(page.url()).searchParams.get("uefi")).toBeNull();
	expect(new URL(page.url()).searchParams.get("machine")).toBe("i440fx");
	expect(new URL(page.url()).searchParams.get("boot")).toBeNull();
	await expect(state).toHaveAttribute("data-state", "no-media");
	await expect(page.locator("#win-status-firmware")).toHaveText("SeaBIOS");
	await expect(page.locator("#win-status-machine")).toHaveText("i440fx");

	expect(pageErrors).toEqual([]);
	await page.screenshot({ path: testInfo.outputPath("windows-lab-options.png") });
});
