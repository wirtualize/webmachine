import { defineConfig, devices } from "@playwright/test";
import { WEBGPU_ARGS } from "./tests/browser/webgpu-flags";

/** See tests/browser/webgpu-flags.ts for what these flags do and why. */
const port = Number(process.env.WM_TEST_PORT ?? 4173);
const wispPort = Number(process.env.WM_WISP_PORT ?? 6001);
const baseURL = `http://127.0.0.1:${port}`;

/**
 * Pages whose browser-facing behaviour is checked in every engine. Firefox
 * and WebKit run the same files as Chromium; where an engine genuinely lacks
 * an API the spec states the skip reason (see STATUS.md).
 */
const crossBrowserPages = /(cross-browser|diagnostics|multi-machine|shared-folder-sync)\.spec\.ts/;

export default defineConfig({
	testDir: "./tests/browser",
	timeout: 180_000,
	expect: { timeout: 30_000 },
	fullyParallel: false,
	workers: 1,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
	use: {
		baseURL,
		trace: "retain-on-failure",
	},
	webServer: [
		{
			command:
				`pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port ${port} --strictPort`,
			url: baseURL,
			reuseExistingServer: !process.env.CI,
			timeout: 180_000,
		},
		{
			// Test-only Wisp relay. The browser cannot open raw TCP sockets;
			// this local server carries the guest's connections in tests.
			command: `pnpm exec wisp-js-server -P ${wispPort} -L NONE`,
			url: `http://127.0.0.1:${wispPort}/`,
			reuseExistingServer: !process.env.CI,
			timeout: 30_000,
		},
	],
	projects: [
		{
			name: "chromium",
			use: { ...devices["Desktop Chrome"] },
			testIgnore: /(display-webgpu|guest-gl|cross-browser)\.spec\.ts/,
		},
		{
			name: "chromium-webgpu",
			testMatch: /display-webgpu\.spec\.ts/,
			use: {
				...devices["Desktop Chrome"],
				launchOptions: { args: WEBGPU_ARGS },
			},
		},
		{
			// Optional, slow guest-GL gate: `pnpm test:gl`. Needs the Debian
			// image and network through the test Wisp relay. Set
			// `WM_WEBGPU_ARGS` to run the guest renderer on hardware WebGL2;
			// without it Chromium keeps its deterministic software default.
			name: "chromium-gl",
			testMatch: /guest-gl\.spec\.ts/,
			use: {
				...devices["Desktop Chrome"],
				...(process.env.WM_WEBGPU_ARGS ? { launchOptions: { args: WEBGPU_ARGS } } : {}),
			},
		},
		{
			// Optional cross-browser gates: `pnpm test:firefox`,
			// `pnpm test:webkit`, `pnpm test:cross-browser`. Both engines
			// support COI, SAB and JSPI; on Linux Firefox needs GTK 3 and the
			// WPE WebKit bundle needs the staged system libraries
			// (see tests/browser/cross-browser.spec.ts). They run the boot
			// gate plus the diagnostics drawer, multi-machine page and shared
			// folder so all browser-facing features are measured in both.
			name: "firefox",
			testMatch: crossBrowserPages,
			use: { ...devices["Desktop Firefox"] },
		},
		{
			name: "webkit",
			testMatch: crossBrowserPages,
			use: { ...devices["Desktop Safari"] },
		},
	],
});
