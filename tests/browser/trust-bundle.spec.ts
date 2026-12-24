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
	name: string;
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
	return { name, packed, publicKey, fingerprint };
}

async function waitForRunning(page: Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
}

interface StoredSession {
	origin?: { kind: string; name?: string; fingerprint?: string };
	distroUrl?: string;
}

/** The published snapshot record, as the next page load will read it. */
async function storedSession(page: Page): Promise<StoredSession | undefined> {
	return page.evaluate(
		() =>
			new Promise<StoredSession | undefined>((resolve, reject) => {
				const open = indexedDB.open("webmachine-snapshots", 1);
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const get = open.result.transaction("snapshots").objectStore("snapshots").get("latest");
					get.onerror = () => reject(get.error);
					get.onsuccess = () => {
						const value = get.result as StoredSession | undefined;
						open.result.close();
						resolve(value && { origin: value.origin, distroUrl: value.distroUrl });
					};
				};
			}),
	);
}

/** Turn the stored record into one a build from before `origin` wrote. */
async function forgetOrigin(page: Page): Promise<void> {
	await page.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const open = indexedDB.open("webmachine-snapshots", 1);
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const tx = open.result.transaction("snapshots", "readwrite");
					const store = tx.objectStore("snapshots");
					const get = store.get("latest");
					get.onsuccess = () => {
						const value = get.result as StoredSession;
						delete value.origin;
						store.put(value, "latest");
					};
					tx.oncomplete = () => {
						open.result.close();
						resolve();
					};
					tx.onerror = () => reject(tx.error);
				};
			}),
	);
}

async function suspend(page: Page): Promise<void> {
	await page.locator("#btn-suspend").click();
	await expect(page.locator("#btn-suspend")).toHaveText("resume", { timeout: 60_000 });
}

async function run(page: Page, command: string): Promise<number | null> {
	return (await page.evaluate((line) => window.__webmachine!.machine.exec("sh", ["-c", line]), command)).exitCode;
}

/** Open an image and wait for its own machine, not the one it replaces. */
async function openImage(page: Page, image: Signed): Promise<void> {
	await page.setInputFiles('[data-testid="image-input"]', image.packed);
	await expect(page.locator("#machine-source")).toContainText(image.name, { timeout: 60_000 });
	await expect(page.getByTestId("machine-state")).toHaveAttribute("data-state", "running", { timeout: 60_000 });
}

/** Load a signed image, pin its signer and leave a file only that guest has. */
async function bootTrustedImage(page: Page, image: Signed): Promise<void> {
	const badge = page.getByTestId("signer-badge");
	await openImage(page, image);
	await expect(badge).toContainText("signed · untrusted");
	await badge.click();
	await page.getByTestId("trust-name").fill("author");
	await page.getByTestId("trust-signer").click();
	await expect(badge).toHaveAttribute("data-trust", "trusted");
	await closePanel(page);
	expect(await run(page, "touch /tmp/from-the-image")).toBe(0);
}

/** A bundle that revokes the key `image` is signed with. */
function revocation(dir: string, image: Signed): string {
	const keyring = join(dir, "cli-trust");
	const bundle = join(dir, "revocation.json");
	wm("key", "trust", "author", image.publicKey, "--keyring", keyring);
	wm("key", "revoke", "author", "--keyring", keyring);
	wm("key", "export", "--out", bundle, "--keyring", keyring);
	return bundle;
}

async function importBundle(page: Page, bundle: string): Promise<void> {
	await openPanel(page);
	await review(page, bundle);
	await page.getByTestId("trust-review-apply").click();
	await expect(page.getByTestId("trust-list")).toContainText("revoked");
	await closePanel(page);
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

test("neither resume button revives a revoked image's machine on the same page", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-resume-"));
	try {
		const image = signedImage(dir, "suspended");
		const bundle = revocation(dir, image);
		const toast = page.locator("#toast");

		await page.goto("/?distro=none&persist=0&mem=128");
		await waitForRunning(page);
		await bootTrustedImage(page, image);
		await page.getByTestId("require-trusted").check();
		await suspend(page);
		expect.soft((await storedSession(page))?.origin).toEqual({
			kind: "image",
			name: "suspended",
			fingerprint: image.fingerprint,
		});

		await importBundle(page, bundle);
		await page.locator("#btn-suspend").click();
		await expect(toast).toContainText("resume failed");
		await expect(toast).toContainText("no longer signed by a trusted key");

		await page.locator("#btn-resume-saved").click();
		await expect(toast).toContainText("resume saved failed");
		await expect(toast).toContainText("its key is revoked");
		// Both are still there: the machine in this tab and the stored snapshot.
		await expect(page.locator("#btn-suspend")).toHaveText("resume");
		await expect(page.locator("#btn-resume-saved")).toBeVisible();
		expect.soft((await storedSession(page))?.origin?.fingerprint).toBe(image.fingerprint);

		// Only the policy stood in the way.
		await page.getByTestId("require-trusted").uncheck();
		await page.locator("#btn-resume-saved").click();
		await expect(page.locator("#btn-resume-saved")).toBeHidden({ timeout: 60_000 });
		await waitForRunning(page);
		expect(await run(page, "test -e /tmp/from-the-image")).toBe(0);

		// "reset disk" must not wipe anything for a reboot that would be refused.
		await page.getByTestId("require-trusted").check();
		await page.locator("#btn-reset").click();
		await expect(toast).toContainText("will not be booted again");
		expect(await run(page, "test -e /tmp/from-the-image")).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("after a reload, a saved image session needs its image and a currently trusted signer", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(240_000);
	const dir = mkdtempSync(join(tmpdir(), "wm-browser-reload-"));
	try {
		const image = signedImage(dir, "reloaded");
		const bundle = revocation(dir, image);
		const resumeSaved = page.locator("#btn-resume-saved");
		const toast = page.locator("#toast");
		const url = "/?distro=none&persist=0&mem=128";

		await page.goto(url);
		await waitForRunning(page);
		await bootTrustedImage(page, image);
		await suspend(page);

		// The image's disk did not survive the reload. Say so, and keep the
		// running machine rather than stopping it for a restore that must fail.
		await page.goto(`${url}&requireTrusted=1`);
		await waitForRunning(page);
		expect(await run(page, "touch /tmp/fresh-machine")).toBe(0);
		await resumeSaved.click();
		await expect(toast).toContainText("open that image again");
		expect(await run(page, "test -e /tmp/fresh-machine")).toBe(0);

		// Opened again, and its signer still trusted, it resumes.
		await openImage(page, image);
		await resumeSaved.click();
		await expect(resumeSaved).toBeHidden({ timeout: 60_000 });
		await waitForRunning(page);
		expect(await run(page, "test -e /tmp/from-the-image")).toBe(0);

		// A resumed machine keeps its origin when it is suspended again.
		await suspend(page);
		expect.soft((await storedSession(page))?.origin?.fingerprint).toBe(image.fingerprint);

		// The image is loaded while the policy is off, then its signer is revoked
		// and the policy turned on: the saved session must not come back.
		await page.goto(url);
		await waitForRunning(page);
		await openImage(page, image);
		expect(await run(page, "touch /tmp/fresh-boot")).toBe(0);
		await importBundle(page, bundle);
		await page.getByTestId("require-trusted").check();
		await resumeSaved.click();
		await expect(toast).toContainText("resume saved failed");
		await expect(toast).toContainText("its key is revoked");
		expect(await run(page, "test -e /tmp/fresh-boot")).toBe(0);
		await expect(resumeSaved).toBeVisible();

		// And after another reload with the policy on from the start.
		await page.goto(`${url}&requireTrusted=1`);
		await waitForRunning(page);
		expect(await run(page, "touch /tmp/still-fresh")).toBe(0);
		await resumeSaved.click();
		await expect(toast).toContainText("its key is revoked");
		expect(await run(page, "test -e /tmp/still-fresh")).toBe(0);
		await expect(resumeSaved).toBeVisible();
		expect.soft((await storedSession(page))?.origin?.fingerprint).toBe(image.fingerprint);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a saved session from before origins were recorded is not resumed while trust is required", async ({ page }) => {
	const resumeSaved = page.locator("#btn-resume-saved");
	const url = "/?distro=none&persist=0&mem=64";
	await page.goto(url);
	await waitForRunning(page);
	expect(await run(page, "touch /tmp/old-session")).toBe(0);
	await suspend(page);
	expect.soft((await storedSession(page))?.origin).toEqual({ kind: "builtin" });
	await forgetOrigin(page);

	await page.goto(`${url}&requireTrusted=1`);
	await waitForRunning(page);
	await resumeSaved.click();
	await expect(page.locator("#toast")).toContainText("does not record what it was booted from");
	await expect(page.locator("#toast")).toContainText('untick "require trusted"');
	await expect(resumeSaved).toBeVisible();
	expect(await storedSession(page)).toBeDefined();

	await page.getByTestId("require-trusted").uncheck();
	await resumeSaved.click();
	await expect(resumeSaved).toBeHidden({ timeout: 60_000 });
	await waitForRunning(page);
	expect(await run(page, "test -e /tmp/old-session")).toBe(0);
});

test("base-shell and distro sessions still resume while trust is required", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");
	test.setTimeout(240_000);
	const resumeSaved = page.locator("#btn-resume-saved");
	const roundTrip = async (url: string, olderRecord: boolean): Promise<StoredSession | undefined> => {
		await page.goto(url);
		await waitForRunning(page);
		expect(await run(page, "touch /tmp/kept")).toBe(0);
		await suspend(page);
		if (olderRecord) await forgetOrigin(page);
		const stored = await storedSession(page);
		await page.goto(`${url}&requireTrusted=1`);
		await waitForRunning(page);
		await resumeSaved.click();
		await expect(resumeSaved).toBeHidden({ timeout: 60_000 });
		await waitForRunning(page);
		expect(await run(page, "test -e /tmp/kept")).toBe(0);
		return stored;
	};

	expect((await roundTrip("/?distro=none&persist=0&mem=64", false))?.origin).toEqual({ kind: "builtin" });
	expect((await roundTrip("/?persist=0&mem=128", false))?.origin).toEqual({ kind: "builtin" });
	// An older record that names a distro cannot have come from an image.
	const older = await roundTrip("/?persist=0&mem=128", true);
	expect(older?.origin).toBeUndefined();
	expect(older?.distroUrl).toContain("alpine");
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
