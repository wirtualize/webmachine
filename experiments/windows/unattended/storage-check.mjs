#!/usr/bin/env node
/**
 * Measure persistent-storage state for the lab origin before a boot.
 *
 * Reads `navigator.storage.persisted()`, calls `persist()` when it is not
 * already persistent, then reads `estimate()`. If the request is denied and a
 * CDP `durableStorage` grant is available, it grants that permission and asks
 * again, so the report distinguishes "the page's own request was denied" from
 * "the browser can be made to grant it".
 *
 *   WM_CDP_PORT=9334 node experiments/windows/unattended/storage-check.mjs \
 *     http://127.0.0.1:4190/
 *
 * Prints one JSON object. Exit code 0 even when storage is not persistent: the
 * answer is data. Callers decide whether to start an install.
 */
import { chromium } from "@playwright/test";

const port = Number(process.env.WM_CDP_PORT ?? 9333);
const probeUrl = process.argv[2] ?? `http://127.0.0.1:${port === 9334 ? 4190 : 4173}/`;

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
if (!context) throw new Error("the CDP browser has no context");

const origin = new URL(probeUrl).origin;
const page = await context.newPage();
await page.goto(probeUrl, { waitUntil: "domcontentloaded" });

const readState = () =>
	page.evaluate(async () => {
		const storage = navigator.storage;
		const supported = typeof storage?.persist === "function" && typeof storage?.persisted === "function";
		if (!supported) return { supported: false };
		const before = await storage.persisted();
		const granted = before ? null : await storage.persist().catch((error) => String(error));
		const after = await storage.persisted();
		let estimate = null;
		try {
			const value = await storage.estimate();
			estimate = { quotaBytes: value.quota ?? null, usageBytes: value.usage ?? null };
		} catch (error) {
			estimate = { error: String(error) };
		}
		return {
			supported: true,
			persistedBefore: before,
			granted,
			persistedAfter: after,
			estimate,
			secureContext: window.isSecureContext,
			userAgent: navigator.userAgent,
		};
	});

const first = await readState();
let grant = null;
if (!first.supported || first.persistedAfter !== true) {
	try {
		const session = await browser.newBrowserCDPSession();
		grant = await session.send("Browser.grantPermissions", {
			origin,
			permissions: ["durableStorage"],
		});
	} catch (error) {
		grant = { error: String(error) };
	}
}

const second = grant ? await readState() : null;
await page.close();

console.log(
	JSON.stringify(
		{
			origin,
			probeUrl,
			ccdp: `http://127.0.0.1:${port}`,
			firstRequest: first,
			durableStorageGrant: grant,
			afterGrant: second,
			persisted: second ? second.persistedAfter === true : first.persistedAfter === true,
		},
		null,
		2,
	),
);

await browser.close().catch(() => undefined); // detaches; the browser keeps running
