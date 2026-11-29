#!/usr/bin/env node
/**
 * Keep the lab origin's persistent-storage grant alive for a whole run.
 *
 * Measured on this host (Chromium 159 headless): the page's own
 * `navigator.storage.persist()` is denied for a plain `http://127.0.0.1:PORT`
 * origin, and the CDP grant
 *   Browser.grantPermissions { origin, permissions: ["durableStorage"] }
 * makes `navigator.storage.persisted()` return true — but only while the CDP
 * connection that granted it is alive. Closing the connection drops it again,
 * and a `profile.content_settings.exceptions.durable_storage` entry written
 * into the profile's Preferences file before launch was ignored.
 *
 * So a multi-hour install needs a holder process: this script grants the
 * permission, re-grants it on a timer (idempotent) and periodically verifies
 * `persisted()` from a real page. It reconnects if the browser restarts.
 *
 *   WM_CDP_PORT=9334 WM_ORIGIN=http://127.0.0.1:4190 \
 *     node experiments/windows/unattended/storage-keeper.mjs
 *
 * Prints one JSON line per event on stdout; kill it to drop the grant.
 */
import { chromium } from "@playwright/test";

const port = Number(process.env.WM_CDP_PORT ?? 9333);
const origin = process.env.WM_ORIGIN ?? `http://127.0.0.1:${process.env.WM_PORT ?? 4173}`;
const grantEveryMs = Number(process.env.WM_GRANT_EVERY_MS ?? 30_000);
const verifyEveryMs = Number(process.env.WM_VERIFY_EVERY_MS ?? 5 * 60_000);

const log = (event, extra = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...extra }));

let browser = null;
let session = null;
let page = null;
let grants = 0;

async function ensure() {
	if (!browser || !browser.isConnected()) {
		browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
		session = null;
		page = null;
		log("connected", { port });
	}
	if (!session) session = await browser.newBrowserCDPSession();
	await session.send("Browser.grantPermissions", { origin, permissions: ["durableStorage"] });
	grants++;
}

async function verify() {
	const context = browser.contexts()[0];
	if (!context) throw new Error("no browser context");
	if (!page || page.isClosed()) {
		page = await context.newPage();
		await page.goto(`${origin}/icon.svg`, { waitUntil: "domcontentloaded" });
	} else {
		await page.reload({ waitUntil: "domcontentloaded" });
	}
	const state = await page.evaluate(async () => ({
		persisted: await navigator.storage.persisted(),
		quota: (await navigator.storage.estimate()).quota ?? null,
	}));
	log("verify", { origin, ...state, grants });
	return state.persisted === true;
}

let lastVerify = 0;
async function tick() {
	try {
		await ensure();
		if (Date.now() - lastVerify >= verifyEveryMs) {
			lastVerify = Date.now();
			await verify();
		}
	} catch (error) {
		log("error", { message: String(error) });
		browser = null;
		session = null;
		page = null;
	}
}

await tick();
setInterval(() => void tick(), grantEveryMs);
