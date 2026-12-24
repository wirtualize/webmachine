/**
 * Trust bundles end to end (ADR-0017): the built `wm` CLI on one side, the
 * page's IndexedDB trust store on the other, a bundle file in between.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const alpineImage = "apps/web/public/distros/alpine.erofs";

function wm(...args: string[]): string {
	return execFileSync(process.execPath, ["packages/cli/dist/cli.js", ...args], {
		cwd: process.cwd(),
		stdio: "pipe",
	}).toString("utf8");
}

interface Signed {
	packed: string;
	publicKey: string;
	fingerprint: string;
}

/** A packed image signed by a fresh key. */
function signedImage(dir: string, name: string): Signed {
	const manifest = join(dir, `${name}.wmi`);
	const packed = join(dir, `${name}.wmi.gz`);
	const keys = join(dir, `${name}-keys`);
	wm("image", "create", "--name", name, "--distro", alpineImage, "--out", manifest);
	wm("image", "sign", manifest, "--key", "generate", "--key-out", keys);
	wm("image", "pack", manifest, "--out", packed);
	const publicKey = join(keys, "public.spki");
	const probe = join(dir, `${name}-probe`);
	const fingerprint = JSON.parse(wm("key", "trust", "probe", publicKey, "--keyring", probe)).trusted.fingerprint;
	return { packed, publicKey, fingerprint };
}

async function waitForRunning(page: Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
}

async function openPanel(page: Page): Promise<void> {
	await page.locator("#btn-trust").click();
	await expect(page.getByTestId("trust-panel")).toBeVisible();
}

async function closePanel(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Close signer panel" }).click();
}

async function review(page: Page, bundle: string): Promise<void> {
	await page.getByTestId("trust-import-input").setInputFiles(bundle);
	await expect(page.getByTestId("trust-review")).toBeVisible();
}

test("a key revoked with wm is refused by the browser after import, and cancel applies nothing", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(240_000);
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-bundle-"));
	try {
		const image = signedImage(dir, "bundled");
		const keyring = join(dir, "cli-trust");
		const bundle = join(dir, "bundle.json");
		// Free text from the bundle must stay text in the review.
		const reason = '<img src=x onerror="document.title=1">';
		wm("key", "trust", "author", image.publicKey, "--keyring", keyring);
		wm("key", "revoke", "author", "--reason", reason, "--keyring", keyring);
		wm("key", "export", "--out", bundle, "--keyring", keyring);

		await page.goto("/?distro=none&persist=0");
		await waitForRunning(page);

		// The browser pins the key itself first: the case the CLI never reached.
		const badge = page.getByTestId("signer-badge");
		await page.setInputFiles('[data-testid="image-input"]', image.packed);
		await expect(badge).toContainText("signed · untrusted", { timeout: 60_000 });
		await badge.click();
		await page.getByTestId("trust-name").fill("my-author");
		await page.getByTestId("trust-signer").click();
		await expect(badge).toContainText("signed · trusted (my-author)");

		await review(page, bundle);
		const item = page.getByTestId("trust-review-item");
		await expect(item).toHaveCount(1);
		await expect(item).toHaveAttribute("data-action", "revoke");
		await expect(item).toContainText("revoke my-author");
		await expect(item).toContainText(image.fingerprint);
		await expect(item).toContainText(reason);
		await expect(page.getByTestId("trust-review").locator("img")).toHaveCount(0);

		await page.getByTestId("trust-review-cancel").click();
		await expect(page.getByTestId("trust-review")).toBeHidden();
		await expect(page.getByTestId("trust-list")).not.toContainText("revoked");
		await expect(badge).toHaveAttribute("data-trust", "trusted");
		await closePanel(page);
		await waitForRunning(page);

		// With trust required, importing the revocation changes the badge of the
		// loaded image and stops it from being booted again.
		await page.getByTestId("require-trusted").check();
		await openPanel(page);
		await review(page, bundle);
		await page.getByTestId("trust-review-apply").click();
		await expect(badge).toHaveAttribute("data-trust", "revoked");
		await expect(page.getByTestId("trust-list")).toContainText("revoked");
		await expect(page.locator("#toast")).toContainText("will not be booted again");
		await closePanel(page);
		await waitForRunning(page);
		await page.evaluate(() => window.__webmachine!.machine.exec("touch", ["/tmp/survivor"]));
		await page.locator("#btn-restart").click();
		await expect(page.locator("#toast")).toContainText("no longer signed by a trusted key");
		// The refused restart left the running machine alone.
		const survivor = await page.evaluate(() => window.__webmachine!.machine.exec("ls", ["/tmp/survivor"]));
		expect(survivor.exitCode).toBe(0);
		await page.setInputFiles('[data-testid="image-input"]', image.packed);
		await expect(page.locator("#toast")).toContainText("is revoked", { timeout: 60_000 });

		// Importing again changes nothing.
		await openPanel(page);
		await page.getByTestId("trust-import-input").setInputFiles(bundle);
		await expect(page.getByTestId("trust-bundle-status")).toContainText("changes nothing");
		await expect(page.getByTestId("trust-review-item")).toHaveCount(0);
		await expect(page.getByTestId("trust-review-apply")).toBeDisabled();

		// A damaged bundle is refused outright.
		const broken = join(dir, "broken.json");
		writeFileSync(broken, readFileSync(bundle, "utf8").replace('"version": 1', '"version": 9'));
		await page.getByTestId("trust-import-input").setInputFiles(broken);
		await expect(page.getByTestId("trust-bundle-status")).toContainText("unsupported version 9");
		await expect(page.getByTestId("trust-review")).toBeHidden();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a machine suspended before its signer was revoked is not resumed while trust is required", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-resume-"));
	try {
		const image = signedImage(dir, "suspended");
		const keyring = join(dir, "cli-trust");
		const bundle = join(dir, "bundle.json");
		wm("key", "trust", "author", image.publicKey, "--keyring", keyring);
		wm("key", "revoke", "author", "--keyring", keyring);
		wm("key", "export", "--out", bundle, "--keyring", keyring);

		await page.goto("/?distro=none&persist=0");
		await waitForRunning(page);
		const badge = page.getByTestId("signer-badge");
		await page.setInputFiles('[data-testid="image-input"]', image.packed);
		await expect(badge).toContainText("signed · untrusted", { timeout: 60_000 });
		await badge.click();
		await page.getByTestId("trust-name").fill("author");
		await page.getByTestId("trust-signer").click();
		await expect(badge).toHaveAttribute("data-trust", "trusted");
		await closePanel(page);
		await page.getByTestId("require-trusted").check();
		await waitForRunning(page);
		await page.locator("#btn-suspend").click();
		await expect(page.locator("#btn-suspend")).toHaveText("resume", { timeout: 60_000 });

		await openPanel(page);
		await review(page, bundle);
		await page.getByTestId("trust-review-apply").click();
		await expect(badge).toHaveAttribute("data-trust", "revoked");
		await closePanel(page);
		await page.locator("#btn-suspend").click();
		await expect(page.locator("#toast")).toContainText("resume failed");
		await expect(page.locator("#toast")).toContainText("no longer signed by a trusted key");

		// The suspended machine is kept; only the policy stood in the way.
		await page.getByTestId("require-trusted").uncheck();
		await page.locator("#btn-suspend").click();
		await waitForRunning(page);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a browser that never saw a revoked key refuses it after import", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-tombstone-"));
	try {
		const image = signedImage(dir, "tombstoned");
		const keyring = join(dir, "cli-trust");
		const bundle = join(dir, "bundle.json");
		wm("key", "trust", "author", image.publicKey, "--keyring", keyring);
		wm("key", "revoke", "author", "--keyring", keyring);
		wm("key", "export", "--out", bundle, "--keyring", keyring);

		await page.goto("/?distro=none&persist=0&requireTrusted=1");
		await waitForRunning(page);
		await openPanel(page);
		await review(page, bundle);
		await expect(page.getByTestId("trust-review-item")).toHaveAttribute("data-action", "add-revoked");
		await page.getByTestId("trust-review-apply").click();
		await expect(page.getByTestId("trust-list")).toContainText("revoked");
		await closePanel(page);

		await page.setInputFiles('[data-testid="image-input"]', image.packed);
		await expect(page.locator("#toast")).toContainText('trusted as "author" is revoked', { timeout: 60_000 });
		await expect(page.getByTestId("signer-badge")).toBeHidden();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a key pinned in the browser is accepted by wm after export and import", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(240_000);
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-export-"));
	try {
		const image = signedImage(dir, "exported");
		const keyring = join(dir, "cli-trust");

		await page.goto("/?distro=none&persist=0");
		await waitForRunning(page);
		const badge = page.getByTestId("signer-badge");
		await page.setInputFiles('[data-testid="image-input"]', image.packed);
		await expect(badge).toContainText("signed · untrusted", { timeout: 60_000 });
		await badge.click();
		await page.getByTestId("trust-name").fill("from-browser");
		await page.getByTestId("trust-expires").fill("2099-01-01T00:00");
		await page.getByTestId("trust-signer").click();
		await expect(badge).toContainText("signed · trusted (from-browser)");

		const downloading = page.waitForEvent("download");
		await page.getByTestId("trust-export").click();
		const download = await downloading;
		expect(download.suggestedFilename()).toBe("wm-trust-bundle.json");
		const bundle = join(dir, "from-browser.json");
		await download.saveAs(bundle);
		expect(readFileSync(bundle, "utf8")).not.toContain("PRIVATE");

		expect(() => wm("image", "verify", image.packed, "--trusted", "--keyring", keyring)).toThrow();
		wm("key", "import", bundle, "--keyring", keyring, "--trust", image.fingerprint);
		const verified = JSON.parse(wm("image", "verify", image.packed, "--trusted", "--keyring", keyring));
		expect(verified.trusted.name).toBe("from-browser");
		expect(verified.trusted.expiresAt).toMatch(/^20(98|99)-/);
		wm("boot", "--image", image.packed, "--require-trusted", "--keyring", keyring, "--quiet", "--", "true");

		// Approval in the browser is per key too: a bundle from the CLI adds
		// nothing until its box is ticked.
		const other = signedImage(dir, "other");
		wm("key", "trust", "from-browser", other.publicKey, "--keyring", join(dir, "other-trust"));
		const offer = join(dir, "offer.json");
		wm("key", "export", "--out", offer, "--keyring", join(dir, "other-trust"));
		await review(page, offer);
		const item = page.getByTestId("trust-review-item");
		await expect(item).toHaveAttribute("data-status", "needs-name");
		await page.getByTestId("trust-review-approve").check();
		await page.getByTestId("trust-review-apply").click();
		await expect(page.getByTestId("trust-bundle-status")).toContainText("Nothing was applied");
		await expect(page.getByTestId("trust-row")).toHaveCount(1);
		await page.getByTestId("trust-review-name").fill("second-author");
		await page.getByTestId("trust-review-apply").click();
		await expect(page.getByTestId("trust-row")).toHaveCount(2);
		await expect(page.getByTestId("trust-list")).toContainText("second-author");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
