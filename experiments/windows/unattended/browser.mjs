#!/usr/bin/env node
/**
 * Long-lived headless Chromium with a CDP endpoint, so several short
 * `ctl.mjs` calls can drive one emulated machine over hours.
 *
 * Playwright owns the browser (sandbox flags, /dev/shm handling) and the
 * remote-debugging port is exposed for connectOverCDP. The profile is
 * persistent and lives on the host disk: the lab's 40 GiB IndexedDB disk is
 * therefore a real, crash-surviving artefact rather than a /tmp tmpfs one.
 *
 *   node experiments/windows/unattended/browser.mjs
 *   WM_CDP_PORT=9333 WM_PROFILE=/home/agent/wm-profiles/win-ua
 */
import { chromium } from "@playwright/test";

const port = Number(process.env.WM_CDP_PORT ?? 9333);
const profile = process.env.WM_PROFILE ?? "/home/agent/wm-profiles/win-ua";

const context = await chromium.launchPersistentContext(profile, {
	headless: true,
	// `--unlimited-storage` disables the browser's per-origin quota/eviction
	// logic. A 40 GiB IdbDisk needs it: the measured LTSC install lost its
	// 4.2 GB origin store at 97% under the default quota policy.
	args: [`--remote-debugging-port=${port}`, "--no-sandbox", "--unlimited-storage"],
	// Keep Chromium in this session's own cgroup instead of letting it move
	// itself into a desktop app-org.chromium.* scope, which is what the host's
	// GUI/browser previews use. The emulated machine then lives and dies with
	// this driver only.
	env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "DBUS_SESSION_BUS_ADDRESS")),
});
const browser = context.browser();
if (!browser) throw new Error("persistent context has no browser");

console.log(JSON.stringify({ ready: true, version: browser.version(), cdpPort: port, profile }));

let closing = false;
const shutdown = async (signal) => {
	if (closing) return;
	closing = true;
	console.log(JSON.stringify({ closing: signal }));
	await context.close().catch(() => undefined);
	process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
// Keep the process (and therefore the browser) alive.
setInterval(() => undefined, 60_000);
