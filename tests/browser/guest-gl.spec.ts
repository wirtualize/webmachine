import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, expect, test, type Page } from "@playwright/test";
import { WEBGPU_ARGS } from "./webgpu-flags";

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
 *
 * The second test is the presentation gate (ADR-0016): an unmodified KMS
 * client's frames in the page's own display canvas. It reads that canvas and
 * the composited page, never a readback the SDK made, so it fails when the
 * presentation is disconnected. Set `WM_GL_PROFILE` to a directory to keep the
 * installed packages between runs.
 */

const debianImage = "apps/web/public/distros/debian.erofs";
const glframeBinary = "tests/guest-gl/glframe";
const glscanoutBinary = "tests/guest-gl/glscanout";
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

interface ScanoutInfo {
	backend: string;
	scanout?: {
		scanout: { width: number; height: number; seq: number } | null;
		lost: boolean;
		renderer: { presents: number; losses: number; renewals: number };
		presenter?: { frames: number };
	};
}

/** Everything the presentation gate asks the page, by way of the public demo handle. */
class Lab {
	constructor(readonly page: Page) {}

	async boot(query: string): Promise<void> {
		await this.page.goto(`/?distro=debian&gl=1&gpu=1&persist=1&mem=768&${query}`);
		await this.running();
	}

	async running(): Promise<void> {
		await this.page.waitForFunction(() => (window as any).__webmachine?.machine?.state === "running", undefined, {
			timeout: 180_000,
		});
	}

	exec(command: string, timeout = 60_000): Promise<ExecResult> {
		return this.page.evaluate(
			async ([line, ms]) => {
				const result = await (window as any).__webmachine.machine.exec("sh", ["-c", line], { timeout: ms });
				return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
			},
			[command, timeout] as const,
		);
	}

	async sudo(command: string, timeout: number): Promise<void> {
		const result = await this.exec(`sudo env DEBIAN_FRONTEND=noninteractive ${command}`, timeout);
		expect(result.exitCode, result.stderr).toBe(0);
	}

	info(): Promise<ScanoutInfo> {
		return this.page.evaluate(() => (window as any).__webmachine.display.info());
	}

	/** Run a program that keeps the display. kmscube quits when its stdin becomes readable, so it gets a silent pipe. */
	async start(command: string): Promise<void> {
		await this.exec(`setsid nohup sh -c 'sleep 100000 | exec ${command}' > /tmp/client.log 2>&1 < /dev/null &`);
	}

	async quit(name: string): Promise<void> {
		await this.exec(`pkill ${name}; while pgrep -x ${name} > /dev/null; do sleep 0.1; done; pkill -x sleep; true`);
	}

	/** Wait until the page's own loop has drawn frames of the GL client. */
	async presenting(atLeast = 1): Promise<void> {
		const before = (await this.info()).scanout?.presenter?.frames ?? 0;
		await expect
			.poll(
				async () => {
					const info = await this.info();
					return info.backend === "scanout" && info.scanout?.scanout
						? (info.scanout.presenter?.frames ?? 0) - before
						: -1;
				},
				{ timeout: 60_000 },
			)
			.toBeGreaterThanOrEqual(atLeast);
	}

	/** Hash and colour count of what the visible 2D canvas holds. */
	canvas(): Promise<{ width: number; height: number; hash: number; colors: number }> {
		return this.page.evaluate(() => {
			const canvas = document.querySelector<HTMLCanvasElement>("#display-canvas")!;
			const { width, height } = canvas;
			const pixels = new Uint32Array(canvas.getContext("2d")!.getImageData(0, 0, width, height).data.buffer);
			const colors = new Set<number>();
			let hash = 2166136261;
			for (const pixel of pixels) {
				hash = Math.imul(hash ^ pixel, 16777619) >>> 0;
				if (colors.size < 4096) colors.add(pixel);
			}
			return { width, height, hash, colors: colors.size };
		});
	}

	/** The canvas must show a lit, moving cube: many colours, and several different frames. */
	async expectAnimated(width: number, height: number): Promise<void> {
		const hashes = new Set<number>();
		for (let sample = 0; sample < 6; sample++) {
			const seen = await this.canvas();
			expect(seen).toMatchObject({ width, height });
			expect(seen.colors).toBeGreaterThan(200);
			hashes.add(seen.hash);
			await this.page.waitForTimeout(250);
		}
		expect(hashes.size).toBeGreaterThanOrEqual(4);
	}

	/** Compare the canvas with the frame the guest read back itself before presenting it. */
	compareWithGuest(path: string): Promise<{ width: number; height: number; bytes: number; different: number; max: number }> {
		return this.page.evaluate(async (file) => {
			const canvas = document.querySelector<HTMLCanvasElement>("#display-canvas")!;
			const { width, height } = canvas;
			const shown = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
			const reference: Uint8Array = await (window as any).__webmachine.workFs.readFile(file);
			let different = 0;
			let max = 0;
			for (let pixel = 0; pixel < width * height; pixel++) {
				for (let channel = 0; channel < 3; channel++) {
					const delta = Math.abs(shown[pixel * 4 + channel]! - (reference[pixel * 3 + channel] ?? -1));
					if (delta) different++;
					if (delta > max) max = delta;
				}
			}
			return { width, height, bytes: reference.length, different, max };
		}, path);
	}

	/**
	 * The composited page, not the canvas's backing store: blue in the middle of
	 * each quadrant of glscanout's picture, in reading order.
	 */
	async screenshotQuadrants(): Promise<number[]> {
		const box = (await this.page.locator("#display-canvas").boundingBox())!;
		const png = (await this.page.screenshot({ clip: box })).toString("base64");
		return this.page.evaluate(async (data) => {
			const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: "image/png" });
			const image = await createImageBitmap(blob);
			const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
			context.drawImage(image, 0, 0);
			return [
				[0.25, 0.25],
				[0.75, 0.25],
				[0.25, 0.75],
				[0.75, 0.75],
			].map(([x, y]) => context.getImageData(Math.floor(image.width * x!), Math.floor(image.height * y!), 1, 1).data[2]!);
		}, png);
	}
}

test("presents an unmodified KMS client's GL frames in the page canvas", async ({ baseURL }, testInfo) => {
	test.skip(!existsSync(debianImage), "Debian image absent; run `node scripts/fetch-distro.mjs debian`");
	test.setTimeout(1_800_000);

	const context = await chromium.launchPersistentContext(
		process.env.WM_GL_PROFILE ? resolve(process.env.WM_GL_PROFILE) : testInfo.outputPath("profile"),
		{
			baseURL: baseURL!,
			viewport: { width: 1400, height: 950 },
			args: process.env.WM_WEBGPU_ARGS ? WEBGPU_ARGS : [],
		},
	);
	const lab = new Lab(context.pages()[0] ?? (await context.newPage()));
	const { page } = lab;
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	// Every WebGL2 context the page makes, to see that stopped machines give theirs back.
	await page.addInitScript(() => {
		const contexts: WebGL2RenderingContext[] = [];
		(window as any).__webgl = () => contexts.filter((gl) => !gl.isContextLost()).length;
		(window as any).__loseWebGl = () => {
			for (const gl of contexts) if (!gl.isContextLost()) gl.getExtension("WEBGL_lose_context")?.loseContext();
		};
		const original = OffscreenCanvas.prototype.getContext;
		OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, ...args: any[]) {
			const made = (original as any).apply(this, args);
			if (args[0] === "webgl2" && made && !contexts.includes(made)) contexts.push(made);
			return made;
		} as any;
	});

	try {
		await test.step("boot with a virtio-gpu device and install kmscube", async () => {
			await lab.boot(`wisp=${encodeURIComponent(WISP_URL)}`);
			expect((await lab.exec("test -c /dev/dri/card0 && test -c /dev/dri/renderD128")).exitCode).toBe(0);
			if ((await lab.exec("command -v kmscube")).exitCode !== 0) {
				await lab.sudo("apt-get update -qq", 300_000);
				await lab.sudo("apt-get install -y --no-install-recommends libegl-mesa0 libgles2 kmscube", 900_000);
				await lab.exec("sync");
			}
			expect((await lab.info()).backend).toBe("2d");
		});

		const haveProbe = existsSync(glscanoutBinary);
		if (haveProbe) {
			const probe = readFileSync(glscanoutBinary).toString("base64");
			await page.evaluate((data) => {
				(window as any).__webmachine.workFs.writeFile("/glscanout", Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
			}, probe);
			expect((await lab.exec("cp /mnt/work/glscanout /tmp/ && chmod +x /tmp/glscanout")).exitCode).toBe(0);
		} else {
			testInfo.annotations.push({
				type: "frame-not-run",
				description: "tests/guest-gl/glscanout absent; run `node scripts/build-glframe.mjs` for the pixel comparison",
			});
		}

		for (const [width, height] of haveProbe ? [[640, 480], [1280, 720]] as const : []) {
			await test.step(`a static ${width}x${height} frame equals the guest's own readback`, async () => {
				await page.evaluate(([w, h]) => (window as any).__webmachine.machine.setDisplaySize(w, h), [width, height] as const);
				await lab.start(`/tmp/glscanout ${width}x${height} /mnt/work/reference-${width}.rgb`);
				await lab.presenting();
				expect((await lab.exec("cat /tmp/client.log")).stdout).toMatch(/GL_RENDERER: virgl \(/);
				await expect(page.locator("#display-mode")).toHaveText(`${width}×${height}`);
				expect(await lab.compareWithGuest(`/reference-${width}.rgb`)).toEqual({
					width,
					height,
					bytes: width * height * 3,
					different: 0,
					max: 0,
				});
				expect(await lab.screenshotQuadrants()).toEqual([160, 240, 0, 80]);
				await lab.quit("glscanout");
				await expect(page.getByTestId("display-tab")).toBeHidden();
				expect((await lab.info()).backend).toBe("2d");
			});
		}

		await test.step("kmscube animates, survives a page resize and a hidden display", async () => {
			await page.evaluate(() => (window as any).__webmachine.machine.setDisplaySize(640, 480));
			await lab.start("kmscube");
			await lab.presenting(10);
			// Page flips are frames, not display changes: no event, no tab switch.
			await page.evaluate(() => {
				(window as any).__displayEvents = 0;
				(window as any).__webmachine.machine.on("display", () => (window as any).__displayEvents++);
			});
			expect((await lab.exec("cat /tmp/client.log")).stdout).toMatch(/renderer: "virgl \(/);
			await lab.expectAnimated(640, 480);
			await page.screenshot({ path: testInfo.outputPath("kmscube.png") });

			await page.setViewportSize({ width: 900, height: 600 });
			await lab.expectAnimated(640, 480);
			await page.setViewportSize({ width: 1400, height: 950 });

			await page.locator("#tab-tty").click();
			const hidden = await lab.info();
			await page.waitForTimeout(1_500);
			const later = await lab.info();
			expect(later.scanout!.presenter!.frames).toBe(hidden.scanout!.presenter!.frames);
			expect(later.scanout!.renderer.presents).toBeGreaterThan(hidden.scanout!.renderer.presents);
			await page.getByTestId("display-tab").click();
			await lab.presenting(5);
			await lab.expectAnimated(640, 480);
			expect(await page.evaluate(() => (window as any).__displayEvents)).toBe(0);
		});

		await test.step("keys and pointer on the canvas reach the guest's evdev devices", async () => {
			await lab.exec(
				"for n in 0 2; do (timeout 8 cat /dev/input/event$n > /tmp/ev$n) & done > /dev/null 2>&1",
			);
			await page.waitForFunction(() => {
				const state = (window as any).__webmachine.machine.input.state;
				return state.keyboard && state.tablet;
			});
			const box = (await page.locator("#display-canvas").boundingBox())!;
			await page.mouse.click(box.x + box.width / 4, box.y + box.height / 2);
			await page.keyboard.press("KeyA");
			await page.keyboard.press("KeyA");
			await page.waitForFunction(() => !(window as any).__webmachine.machine.input.state.keyboard);
			// struct input_event: 16 bytes of time, then type, code and value.
			const events = async (device: number): Promise<number[][]> =>
				(await lab.exec(`od -v -An -tu2 -w24 /tmp/ev${device}`)).stdout
					.trim()
					.split("\n")
					.map((line) => line.trim().split(/\s+/).slice(8, 11).map(Number));
			const keys = (await events(0)).filter(([type]) => type === 1);
			expect(keys).toEqual([[1, 30, 1], [1, 30, 0], [1, 30, 1], [1, 30, 0]]);
			const pointer = await events(2);
			expect(pointer.filter(([type]) => type === 1)).toEqual([[1, 272, 1], [1, 272, 0]]);
			// Absolute axes run from 0 to 32767 over the canvas.
			const axis = (code: number): number => pointer.findLast(([type, c]) => type === 3 && c === code)![2]! / 32768;
			expect(axis(0)).toBeCloseTo(0.25, 1);
			expect(axis(1)).toBeCloseTo(0.5, 1);
		});

		await test.step("a snapshot is refused while the client holds the GPU", async () => {
			const refusal = await page.evaluate(() =>
				(window as any).__webmachine.machine.snapshot().then(() => "taken", (error: Error) => error.message),
			);
			expect(refusal).toMatch(/virtio-gpu/);
			await lab.expectAnimated(640, 480);
		});

		await test.step("a lost WebGL context is reported, and the next client gets a new renderer", async () => {
			await page.evaluate(() => (window as any).__loseWebGl());
			await expect(page.getByTestId("display-notice")).toBeVisible();
			await expect(page.locator("#status-gl")).toHaveText("lost");
			expect((await lab.info()).scanout).toMatchObject({ scanout: null, lost: true, renderer: { losses: 1, renewals: 0 } });

			await lab.quit("kmscube");
			await expect(page.getByTestId("display-notice")).toBeHidden();
			await lab.start("kmscube");
			await lab.presenting(10);
			await lab.expectAnimated(640, 480);
			expect((await lab.info()).scanout).toMatchObject({ lost: false, renderer: { losses: 1, renewals: 1 } });
			await expect(page.getByTestId("display-notice")).toBeHidden();
		});

		await test.step("the framebuffer comes back when the client leaves", async () => {
			await lab.quit("kmscube");
			await lab.exec(
				"setsid nohup sh -c 'exec 3>/dev/fb0; head -c 1228800 /dev/zero | tr \"\\000\" \"\\125\" >&3; exec sleep 100000' > /dev/null 2>&1 < /dev/null &",
			);
			const grey = { width: 640, height: 480, colors: 1 };
			await expect.poll(() => lab.canvas(), { timeout: 30_000 }).toMatchObject(grey);
			await lab.start("kmscube");
			await lab.presenting(5);
			await lab.expectAnimated(640, 480);
			await lab.exec("pkill kmscube");
			await expect.poll(() => lab.canvas(), { timeout: 30_000 }).toMatchObject(grey);
			expect((await lab.info()).backend).toBe("2d");
			await lab.exec("pkill -x sleep");
		});

		await test.step("a restarted machine presents again and keeps no WebGL context of the old one", async () => {
			await lab.start("kmscube");
			await lab.presenting(5);
			expect(await page.evaluate(() => (window as any).__webgl())).toBe(1);
			for (let round = 0; round < 2; round++) {
				await page.locator("#btn-restart").click();
				await expect.poll(() => page.evaluate(() => (window as any).__webgl()), { timeout: 60_000 }).toBe(0);
				await lab.running();
				await lab.start("kmscube");
				await lab.presenting(10);
				await lab.expectAnimated(640, 480);
				expect(await page.evaluate(() => (window as any).__webgl())).toBe(1);
			}
		});

		await test.step("the suspend button explains the refusal; an idle GPU suspends and resumes", async () => {
			// Suspend is not offered with networking, so boot without the relay.
			await lab.boot("");
			await lab.start("kmscube");
			await lab.presenting(10);
			await page.locator("#btn-suspend").click();
			await expect(page.locator("#toast")).toContainText("quit it first");
			await lab.expectAnimated(640, 480);
			await lab.quit("kmscube");
			await page.locator("#btn-suspend").click();
			await expect(page.locator("#btn-suspend")).toHaveText("resume", { timeout: 120_000 });
			await page.locator("#btn-suspend").click();
			await expect(page.locator("#btn-suspend")).toHaveText("suspend", { timeout: 120_000 });
			await lab.start("kmscube");
			await lab.presenting(10);
			await lab.expectAnimated(640, 480);
		});

		const webgl = await page.evaluate(() => (window as any).__webmachine.machine.gl.webgl);
		testInfo.annotations.push({ type: "webgl", description: webgl });
		console.log(`[gl] presented through ${webgl}`);
		expect(pageErrors).toEqual([]);
	} finally {
		await context.close();
	}
});
