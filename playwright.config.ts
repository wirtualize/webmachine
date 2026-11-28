import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
	testDir: "./tests/browser",
	timeout: 180_000,
	expect: { timeout: 30_000 },
	fullyParallel: false,
	workers: 1,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
	use: {
		baseURL: "http://127.0.0.1:4173",
		trace: "retain-on-failure",
	},
	webServer: [
		{
			command:
				"pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port 4173 --strictPort",
			url: "http://127.0.0.1:4173",
			reuseExistingServer: !process.env.CI,
			timeout: 180_000,
		},
		{
			// Test-only Wisp relay. The browser cannot open raw TCP sockets;
			// this local server carries the guest's connections in tests.
			command: "pnpm exec wisp-js-server -P 6001 -L NONE",
			url: "http://127.0.0.1:6001/",
			reuseExistingServer: !process.env.CI,
			timeout: 30_000,
		},
	],
	projects: [
		{
			name: "chromium",
			use: { ...devices["Desktop Chrome"] },
		},
	],
});
