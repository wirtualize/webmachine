import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

/**
 * Guest GL gate: virglrenderer (wasm) on the page's WebGL2, driven by a real
 * Debian guest GL program.
 *
 * Slow (an apt-get update + install, ~1-2 minutes) and it needs the Debian
 * image plus network through the test Wisp relay, so `pnpm test:browser`
 * ignores it. Run it with `pnpm test:gl` (fetch the image first with
 * `node scripts/fetch-distro.mjs debian`).
 *
 * The eglinfo renderer assertion is mandatory. The frame readback runs when
 * `scripts/build-glframe.mjs` produced the aarch64 probe; that is recorded in
 * the test annotations, never reported as a pass for an unrun frame.
 */

const debianImage = "apps/web/public/distros/debian.erofs";
const glframeBinary = "tests/guest-gl/glframe";
const WISP_URL = `ws://127.0.0.1:${process.env.WM_WISP_PORT ?? 6001}`;

interface GlStatus {
	state: "idle" | "loading" | "ready" | "lost" | "failed";
	loadMs: number | null;
	error: string | null;
	what: string | null;
	webgl: string | null;
}

interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
}

interface GlMachine {
	state: string;
	spec: { gl?: boolean; gpu?: boolean };
	capabilities: { graphics: string[] };
	gl?: GlStatus;
	consoleText(): string;
	exec(file: string, args?: string[], options?: { timeout?: number }): Promise<ExecResult>;
}

test("runs a guest OpenGL program on virglrenderer and reads its frame back", async ({ page }, testInfo) => {
	test.skip(!existsSync(debianImage), "Debian image absent; run `node scripts/fetch-distro.mjs debian`");
	test.setTimeout(900_000);

	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	const bootStart = Date.now();
	await page.goto(`/?distro=debian&gl=1&persist=1&mem=512&wisp=${encodeURIComponent(WISP_URL)}`);
	await page.waitForFunction(
		() => (window as any).__webmachine?.machine?.state === "running",
		undefined,
		{ timeout: 180_000 },
	);
	const bootMs = Date.now() - bootStart;

	const spec = await page.evaluate(() => {
		const m = (window as any).__webmachine.machine as GlMachine;
		return { ...m.spec, graphics: m.capabilities.graphics };
	});
	expect(spec.gl).toBe(true);
	expect(spec.graphics).toContain("virgl");

	// The renderer is lazy: linked at boot, loaded by the guest's first GL use.
	const before = await page.evaluate(() => ((window as any).__webmachine.machine as GlMachine).gl?.state);
	expect(before).toBe("idle");
	await expect(page.locator("#status-gl")).toHaveText(/idle|loading|ready/);

	const versions = await page.evaluate(() => {
		const m = (window as any).__webmachine.machine as GlMachine;
		return m.exec("sh", [
			"-c",
			"cat /etc/debian_version; dpkg-query -W -f='${Package} ${Version}\\n' mesa-utils libegl-mesa0 libgles2 libgl1-mesa-dri 2>&1 || true",
		]);
	});
	expect(versions.exitCode).toBe(0);
	expect(versions.stdout).toMatch(/^13\./m);

	const installStart = Date.now();
	const update = await page.evaluate(() => {
		const m = (window as any).__webmachine.machine as GlMachine;
		return m.exec("sudo", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "update", "-qq"], {
			timeout: 300_000,
		});
	});
	expect(update.exitCode, update.stderr).toBe(0);
	const install = await page.evaluate(() => {
		const m = (window as any).__webmachine.machine as GlMachine;
		return m.exec(
			"sudo",
			[
				"env",
				"DEBIAN_FRONTEND=noninteractive",
				"apt-get",
				"install",
				"-y",
				"--no-install-recommends",
				"mesa-utils",
				"libegl-mesa0",
				"libgles2",
			],
			{ timeout: 600_000 },
		);
	});
	expect(install.exitCode, install.stderr).toBe(0);
	const installMs = Date.now() - installStart;

	const installed = await page.evaluate(() => {
		const m = (window as any).__webmachine.machine as GlMachine;
		return m.exec("sh", [
			"-c",
			"dpkg-query -W -f='${Package} ${Version}\\n' mesa-utils libegl-mesa0 libgles2 libgl1-mesa-dri",
		]);
	});
	expect(installed.exitCode).toBe(0);
	expect(installed.stdout).toMatch(/libegl-mesa0 25\./);
	expect(installed.stdout).toMatch(/mesa-utils 9\./);

	const probeStart = Date.now();
	const eglinfo = await page.evaluate(() => {
		const m = (window as any).__webmachine.machine as GlMachine;
		return m.exec("sh", [
			"-c",
			"GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 eglinfo -B -p surfaceless 2>&1",
		]);
	});
	const probeMs = Date.now() - probeStart;
	expect(eglinfo.stdout).toMatch(/OpenGL ES profile renderer: virgl \(/);
	expect(eglinfo.stdout).toMatch(/OpenGL ES profile version: OpenGL ES 3\.0 Mesa/);

	await expect
		.poll(() => page.evaluate(() => ((window as any).__webmachine.machine as GlMachine).gl?.state), {
			timeout: 30_000,
		})
		.toBe("ready");
	const status = await page.evaluate(() => ((window as any).__webmachine.machine as GlMachine).gl);
	expect(status?.what).toMatch(/^virglrenderer \(wasm\) on WebGL 2\.0/);
	expect(status?.webgl).toBeTruthy();
	expect(status?.error).toBeNull();
	await expect(page.locator("#status-gl")).toHaveText("ready");
	await expect(page.locator("#status-gl")).toHaveAttribute("title", /virglrenderer/);

	// A real draw + glReadPixels through the guest's Mesa virpipe driver.
	if (existsSync(glframeBinary)) {
		const base64 = readFileSync(glframeBinary).toString("base64");
		await page.evaluate((data) => {
			const binary = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			(window as any).__webmachine.workFs.writeFile("/glframe", binary);
		}, base64);
		const frame = await page.evaluate(() => {
			const m = (window as any).__webmachine.machine as GlMachine;
			return m.exec("sh", [
				"-c",
				"cp /mnt/work/glframe /tmp/glframe && chmod +x /tmp/glframe && GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 /tmp/glframe",
			]);
		});
		expect(frame.exitCode, frame.stderr).toBe(0);
		expect(frame.stdout).toMatch(/GL_RENDERER: virgl \(/);
		expect(frame.stdout).toMatch(/readback 64x64 nonzero=4096 colors=2/);
		const pixels = frame.stdout.match(/pixel left=(\d+),(\d+),(\d+) right=(\d+),(\d+),(\d+)/);
		expect(pixels, frame.stdout).not.toBeNull();
		expect(Number(pixels![1])).toBeGreaterThan(Number(pixels![2])); // left is red
		expect(Number(pixels![5])).toBeGreaterThan(Number(pixels![4])); // right is green
		expect(frame.stdout).toMatch(/fnv1a32=[0-9a-f]{8}/);
		console.log(
			`[gl] frame readback: nonzero=4096 left=${pixels![1]},${pixels![2]},${pixels![3]} right=${pixels![4]},${pixels![5]},${pixels![6]}`,
		);
		testInfo.annotations.push({
			type: "frame",
			description: `glReadPixels 64x64 nonzero=4096, left=${pixels![1]},${pixels![2]},${pixels![3]} right=${pixels![4]},${pixels![5]},${pixels![6]}`,
		});
	} else {
		testInfo.annotations.push({
			type: "frame-not-run",
			description:
				"tests/guest-gl/glframe absent; run `node scripts/build-glframe.mjs` for the frame readback",
		});
	}

	testInfo.annotations.push({
		type: "timings",
		description: `boot ${bootMs} ms; apt update+install ${installMs} ms; eglinfo ${probeMs} ms; renderer load ${status?.loadMs?.toFixed(0) ?? "?"} ms`,
	});
	console.log(
		`[gl] boot ${bootMs} ms; apt update+install ${installMs} ms; eglinfo ${probeMs} ms; renderer ${status?.what}; webgl ${status?.webgl}; load ${status?.loadMs?.toFixed(0)} ms`,
	);
	expect(pageErrors).toEqual([]);
});
