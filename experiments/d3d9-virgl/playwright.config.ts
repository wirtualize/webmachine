import { defineConfig, devices } from "@playwright/test";
import { WEBGPU_ARGS } from "../../tests/browser/webgpu-flags";

/**
 * Config for the optional D3D9-over-virgl gate (`pnpm test:d3d9-virgl`).
 *
 * Kept separate from the root config so `pnpm test:browser` never picks this
 * up: the gate installs Wine + Xvfb + Mesa inside a browser guest and needs
 * network plus the Debian image, so it is a manual/scheduled run.
 */
const port = Number(process.env.WM_TEST_PORT ?? 4173);
const wispPort = Number(process.env.WM_WISP_PORT ?? 6001);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
	testDir: ".",
	testMatch: /d3d9-virgl\.spec\.ts/,
	timeout: 60 * 60_000,
	expect: { timeout: 30_000 },
	fullyParallel: false,
	workers: 1,
	reporter: [["list"]],
	use: { baseURL, trace: "retain-on-failure" },
	webServer: [
		{
			command:
				`pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port ${port} --strictPort`,
			url: baseURL,
			reuseExistingServer: !process.env.CI,
			timeout: 180_000,
		},
		{
			command: `pnpm exec wisp-js-server -P ${wispPort} -L NONE`,
			url: `http://127.0.0.1:${wispPort}/`,
			reuseExistingServer: !process.env.CI,
			timeout: 30_000,
		},
	],
	projects: [
		{
			// Set WM_WEBGPU_ARGS to run the guest on hardware WebGL2; without it
			// Chromium keeps its deterministic software WebGL2 default.
			name: "chromium-d3d9-virgl",
			use: {
				...devices["Desktop Chrome"],
				...(process.env.WM_WEBGPU_ARGS ? { launchOptions: { args: WEBGPU_ARGS } } : {}),
			},
		},
	],
});
