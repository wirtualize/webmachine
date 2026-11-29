import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

declare global {
	interface Window {
		__webmachine?: {
			version: string;
			machine: {
				state: string;
				exec(file: string, args?: string[]): Promise<{ stdout: string; exitCode: number | null }>;
			};
		};
	}
}

async function waitForRunning(page: Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, {
		timeout: 120_000,
	});
}

function valueOf(page: Page, key: string) {
	return page.getByTestId("diagnostics-panel").locator(`[data-key="${key}"] .diagnostics-value`);
}

async function openDrawer(page: Page): Promise<void> {
	await page.getByTestId("diagnostics-open").click();
	await expect(page.getByTestId("diagnostics-panel")).toBeVisible();
	await expect(valueOf(page, "app.state")).toHaveText("running");
}

test("reports, refreshes and exports the real running-page state", async ({ page, context, browserName }, testInfo) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	// Playwright only knows the Clipboard permission names in Chromium.
	// Firefox and WebKit grant clipboard writes from the click gesture and
	// may deny read-back; the test verifies read-back where it exists.
	if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);

	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await page.evaluate(() => window.__webmachine!.machine.exec("uname", ["-a"]));
	const version = await page.evaluate(() => window.__webmachine!.version);
	await page.waitForTimeout(250);

	await openDrawer(page);
	const panel = page.getByTestId("diagnostics-panel");
	await expect(valueOf(page, "app.version")).toHaveText(version);
	await expect(valueOf(page, "app.backend")).toHaveText("unkernel");
	await expect(valueOf(page, "app.guestArch")).toHaveText("aarch64");
	await expect(valueOf(page, "app.state")).toHaveText("running");

	const uptimeText = (await valueOf(page, "machine.uptimeMs").textContent()) ?? "";
	expect(uptimeText).toMatch(/^\d+ ms$/);
	expect(Number.parseInt(uptimeText, 10)).toBeGreaterThan(0);
	await expect(valueOf(page, "machine.console")).toContainText(/bytes/);
	await expect(valueOf(page, "machine.exec.calls")).not.toHaveText("0");
	await expect(valueOf(page, "boot.stages")).not.toHaveText("—");

	await expect(valueOf(page, "environment.crossOriginIsolated")).toHaveText("yes");
	await expect(valueOf(page, "environment.jspi")).toHaveText("yes");
	await expect(valueOf(page, "environment.indexedDB")).toHaveText("yes");
	await expect(valueOf(page, "environment.userAgent")).toContainText("Mozilla");
	await expect(valueOf(page, "environment.hardwareConcurrency")).toHaveText(/^\d+$/);
	await expect(valueOf(page, "snapshot.state")).toHaveText("none");
	await expect(valueOf(page, "error.code")).toHaveText("none");

	// Copy and download must be the same JSON document, parsed and round-tripped.
	await page.getByTestId("diagnostics-copy").click();
	const copyStatus = page.getByTestId("diagnostics-status");
	await expect(copyStatus).toContainText(/copied|copy not available/i);
	const copyMethod = await copyStatus.getAttribute("data-method");
	expect(["clipboard", "selection", "none"]).toContain(copyMethod);

	const downloadPromise = page.waitForEvent("download");
	await page.getByTestId("diagnostics-download").click();
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toBe("webmachine-diagnostics.json");
	const path = await download.path();
	expect(path).not.toBeNull();
	const downloadedText = readFileSync(path!, "utf8");
	const downloaded = JSON.parse(downloadedText) as Record<string, unknown>;
	expect(downloaded.schema).toBe("webmachine-diagnostics/1");
	expect((downloaded.app as { state?: string }).state).toBe("running");
	expect((downloaded.environment as { jspi?: boolean }).jspi).toBe(true);
	expect(JSON.parse(JSON.stringify(downloaded))).toEqual(downloaded);
	expect(downloadedText).not.toContain("consoleText");

	// Read-back is the strongest proof that "copy" copied this document.
	// Chromium and Firefox allow it in this harness; WebKit (WPE) resolves
	// writeText but denies readText without a platform paste grant, so there
	// the test checks that a copy method ran and relies on the download for
	// byte equality. Never pretend a denied read-back passed.
	const clipboard = await page.evaluate(async () => {
		try {
			return { ok: true as const, text: await navigator.clipboard.readText() };
		} catch (error) {
			return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
		}
	});
	if (clipboard.ok) {
		const copied = JSON.parse(clipboard.text) as Record<string, unknown>;
		expect(copied).toEqual(downloaded);
		expect(clipboard.text).not.toContain("consoleText");
	} else {
		testInfo.annotations.push({ type: "clipboard-read", description: `unavailable: ${clipboard.error}` });
		expect(copyMethod === "clipboard" || copyMethod === "selection").toBe(true);
	}

	// Refresh re-reads the live machine counters.
	const before = Number.parseInt(uptimeText, 10);
	await page.waitForTimeout(1100);
	await page.getByTestId("diagnostics-refresh").click();
	await expect(page.getByTestId("diagnostics-status")).toContainText(/refreshed/i);
	const afterText = (await valueOf(page, "machine.uptimeMs").textContent()) ?? "";
	const after = Number.parseInt(afterText, 10);
	expect(after).toBeGreaterThan(before);

	// Escape closes the native modal dialog and returns focus to the button.
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await expect(page.getByTestId("diagnostics-open")).toBeFocused();

	// The layout stays readable at 390 px.
	await page.setViewportSize({ width: 390, height: 844 });
	await openDrawer(page);
	const box = await panel.boundingBox();
	expect(box).not.toBeNull();
	expect(box!.width).toBeLessThanOrEqual(390);
	expect(box!.height).toBeLessThanOrEqual(844);
	await expect(valueOf(page, "environment.userAgent")).toBeVisible();
	await page.getByRole("button", { name: "Close diagnostics" }).click();
	await expect(panel).toBeHidden();

	expect(pageErrors).toEqual([]);
});

test("offers a selectable JSON fallback when the clipboard is unavailable", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	// A restricted context (no Clipboard API permission, no execCommand):
	// deterministic on every engine instead of relying on host permissions.
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: () => Promise.reject(new Error("clipboard denied for test")) },
		});
		document.execCommand = () => false;
	});

	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await openDrawer(page);

	await page.getByTestId("diagnostics-copy").click();
	const status = page.getByTestId("diagnostics-status");
	await expect(status).toHaveText("copy not available; select the JSON or download instead");
	await expect(status).toHaveAttribute("data-method", "none");

	const fallback = page.getByTestId("diagnostics-copy-fallback");
	await expect(fallback).toBeVisible();
	await expect(fallback).toHaveAttribute("readonly", "");
	const text = await fallback.inputValue();
	const parsed = JSON.parse(text) as { schema?: string; app?: { state?: string } };
	expect(parsed.schema).toBe("webmachine-diagnostics/1");
	expect(parsed.app?.state).toBe("running");

	// The selectable copy is the same document as the download.
	const downloadPromise = page.waitForEvent("download");
	await page.getByTestId("diagnostics-download").click();
	const path = await (await downloadPromise).path();
	expect(JSON.parse(readFileSync(path!, "utf8"))).toEqual(parsed);

	expect(pageErrors).toEqual([]);
});

test("records a failed .wmi upload as image-invalid without disturbing the machine", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/?distro=none&persist=0");
	await waitForRunning(page);
	await page.setInputFiles('[data-testid="image-input"]', {
		name: "broken.wmi",
		mimeType: "application/gzip",
		buffer: Buffer.from("this is not a gzip container"),
	});
	await expect(page.locator("#toast")).toContainText("image rejected");
	await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running");

	await openDrawer(page);
	await expect(valueOf(page, "error.code")).toHaveText("image-invalid");
	await expect(valueOf(page, "error.where")).toHaveText("image-upload");
	await expect(valueOf(page, "error.message")).toContainText("invalid .wmi");
	await expect(valueOf(page, "error.at")).toHaveText(/^\d{4}-\d{2}-\d{2}T/);

	// The failed upload must not have changed the running image or the machine.
	await expect(valueOf(page, "image.name")).toHaveText("—");
	await expect(valueOf(page, "app.state")).toHaveText("running");
	const pwd = await page.evaluate(() => window.__webmachine!.machine.exec("pwd"));
	expect(pwd.exitCode).toBe(0);

	expect(pageErrors).toEqual([]);
});
