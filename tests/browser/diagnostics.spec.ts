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

test("reports, refreshes and exports the real running-page state", async ({ page, context }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);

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
	await expect(page.getByTestId("diagnostics-status")).toContainText(/copied/i);
	const copiedText = await page.evaluate(() => navigator.clipboard.readText());
	const copied = JSON.parse(copiedText) as Record<string, unknown>;
	expect(copied.schema).toBe("webmachine-diagnostics/1");
	expect((copied.app as { state?: string }).state).toBe("running");
	expect((copied.environment as { jspi?: boolean }).jspi).toBe(true);
	expect(JSON.parse(JSON.stringify(copied))).toEqual(copied);
	expect(copiedText).not.toContain("consoleText");

	const downloadPromise = page.waitForEvent("download");
	await page.getByTestId("diagnostics-download").click();
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toBe("webmachine-diagnostics.json");
	const path = await download.path();
	expect(path).not.toBeNull();
	const downloaded = JSON.parse(readFileSync(path!, "utf8")) as Record<string, unknown>;
	expect(downloaded).toEqual(copied);
	expect(JSON.parse(JSON.stringify(downloaded))).toEqual(downloaded);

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
