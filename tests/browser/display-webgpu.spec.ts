import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";

/**
 * WebGPU presentation gate.
 *
 * Runs with the SwiftShader flag set from `webgpu-flags.ts` (see the
 * `chromium-webgpu` project). Pixels are verified by rendering into an
 * offscreen `rgba8unorm` texture and copying it back to CPU memory. A
 * headless page screenshot of a WebGPU canvas is not evidence: this host
 * composites it blank even when the device and readback work.
 */

const alpineImage = "apps/web/public/distros/alpine.erofs";

type DisplayHooks = {	info(): {
		requested: boolean;
		backend: string;
		state: string;
		reason?: string;
		lastPresentError?: string;
		active: boolean;
		adapter?: { vendor?: string; device?: string; architecture?: string; fallback: boolean };
		format?: string;
		stats?: {
			frames: number;
			uploads: number;
			partialUploads: number;
			skippedUploads: number;
			uploadedPixels: number;
			presentedPixels: number;
			lastUploadPixels: number;
			lastUploadRect?: { x: number; y: number; width: number; height: number };
			lastUploadMs: number;
			lastDamageMs: number;
			lastDrawMs: number;
			dropped: number;
		};
		canvas: {
			"2d": { width: number; height: number; hidden: boolean };
			webgpu: { width: number; height: number; hidden: boolean };
		};
	};
	verify(): Promise<{
		ok: boolean;
		reason?: string;
		width?: number;
		height?: number;
		stride?: number;
		maxChannelDiff?: number;
		channelsDifferent?: number;
		pixelsDifferent?: number;
		sampledColors?: number;
		transparentPixels?: number;
		backend?: string;
		adapter?: { vendor?: string; device?: string; architecture?: string; fallback: boolean };
	}>;
	bench(frames: number): Promise<unknown>;
	benchDamage(
		frames: number,
		variant?: "partial" | "full",
	): Promise<{
		frames: number;
		variant: string;
		distinctHashes: number;
		stats: {
			uploads: number;
			partialUploads: number;
			skippedUploads: number;
			uploadedPixels: number;
			presentedPixels: number;
			medianUploadPixels: number;
			medianUploadMs: number;
			medianDamageMs: number;
		};
		verification: {
			ok: boolean;
			reason?: string;
			maxChannelDiff?: number;
			channelsDifferent?: number;
			transparentPixels?: number;
			sourceMaxByteDiff?: number;
			sourcePixelsDifferent?: number;
		};
	}>;
	damageProbe(): Promise<{
		ok: boolean;
		reason?: string;
		width: number;
		height: number;
		patch: { x: number; y: number; width: number; height: number };
		first: {
			uploads: number;
			partialUploads: number;
			skippedUploads: number;
			uploadedPixels: number;
			rect?: { x: number; y: number; width: number; height: number };
		};
		smallChange: {
			uploads: number;
			partialUploads: number;
			skippedUploads: number;
			uploadedPixels: number;
			rect?: { x: number; y: number; width: number; height: number };
		};
		identical: { uploads: number; partialUploads: number; skippedUploads: number; uploadedPixels: number };
		/** Bytes of the accumulated source texture that differ from the last frame. */
		sourceMaxByteDiff?: number;
		sourcePixelsDifferent?: number;
		maxChannelDiff?: number;
		channelsDifferent?: number;
		transparentPixels?: number;
	}>;
	benchSynthetic(
		frames: number,
		options: { path: "2d" | "webgpu"; width: number; height: number; variant?: "partial" | "full" },
	): Promise<{
		path: string;
		width: number;
		height: number;
		variant: string;
		frames: number;
		medianMs: number;
		p95Ms: number;
		fps: number;
		distinctHashes: number;
		stats: {
			uploads: number;
			partialUploads: number;
			skippedUploads: number;
			uploadedPixels: number;
			presentedPixels: number;
			medianUploadPixels: number;
			medianUploadMs: number;
			medianDamageMs: number;
		};
		verification: {
			ok: boolean;
			reason?: string;
			maxChannelDiff?: number;
			channelsDifferent?: number;
			transparentPixels?: number;
			sourceMaxByteDiff?: number;
			sourcePixelsDifferent?: number;
		};
	}>;
	presentSameFrame():
		| {
				before: { frames: number; uploads: number; skippedUploads: number };
				after: { frames: number; uploads: number; skippedUploads: number };
		  }
		| undefined;
	loseDevice(): boolean;
};

declare global {
	interface Window {
		__wmDisplay?: DisplayHooks;
	}
}

async function waitForRunning(page: import("@playwright/test").Page): Promise<void> {
	await page.waitForFunction(() => (window as any).__webmachine?.machine?.state === "running", undefined, {
		timeout: 120_000,
	});
}

async function runGlimmer(page: import("@playwright/test").Page): Promise<void> {
	await page.getByRole("button", { name: "run glimmer" }).click();
	await expect(page.getByTestId("display-tab")).toBeVisible();
	await expect
		.poll(() => page.evaluate(() => (window as any).__webmachine!.machine.displayMode ?? null), { timeout: 30_000 })
		.toMatchObject({ width: 640, height: 480 });
}

function canvasColors(page: import("@playwright/test").Page, selector: string): Promise<number> {
	return page.evaluate((query) => {
		const element = document.querySelector<HTMLCanvasElement>(query);
		if (!element || element.width < 2 || element.height < 2) return 0;
		const context = element.getContext("2d");
		if (!context) return 0;
		const data = context.getImageData(0, 0, element.width, element.height).data;
		const colors = new Set<number>();
		for (let index = 0; index < data.length; index += 4 * 1021) {
			colors.add((data[index]! << 16) | (data[index + 1]! << 8) | data[index + 2]!);
		}
		return colors.size;
	}, selector);
}

test.describe("WebGPU display", () => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	test("presents the guest framebuffer and matches the 2D reference byte for byte", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (error) => pageErrors.push(error.message));

		await page.goto("/?persist=0&webgpu=1");
		await waitForRunning(page);

		const adapterAvailable = await page.evaluate(async () => {
			const gpu = (navigator as any).gpu;
			if (!gpu) return false;
			return Boolean(await gpu.requestAdapter());
		});
		test.skip(!adapterAvailable, "browser has no WebGPU adapter even with the SwiftShader flags");

		await runGlimmer(page);
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("webgpu");
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().active), { timeout: 30_000 })
			.toBe(true);

		const info = await page.evaluate(() => (window as any).__webmachine!.display.info());
		expect(info.format === "bgra8unorm" || info.format === "rgba8unorm").toBe(true);
		expect(info.canvas.webgpu.hidden).toBe(false);
		expect(info.canvas["2d"].hidden).toBe(true);
		expect(info.adapter).toBeTruthy();
		expect(info.stats?.frames ?? 0).toBeGreaterThan(0);

		const result = await page.evaluate(() => (window as any).__webmachine!.display.verify());
		expect(result.ok, result.reason).toBe(true);
		expect(result.width).toBe(640);
		expect(result.height).toBe(480);
		expect(result.stride).toBe(640 * 4);
		// The shader forces alpha to 1 and the upload is a straight bgra8unorm
		// copy of the guest's XRGB8888 bytes: no channel may differ.
		expect(result.maxChannelDiff).toBe(0);
		expect(result.channelsDifferent).toBe(0);
		expect(result.pixelsDifferent).toBe(0);
		expect(result.transparentPixels).toBe(0);
		// Non-blank, non-uniform: real guest output, not a cleared target.
		expect(result.sampledColors ?? 0).toBeGreaterThan(20);

		// Two presents of the exact same guest bytes: the second must draw
		// from the existing texture without another writeTexture.
		const repeat = await page.evaluate(() => window.__webmachine!.display.presentSameFrame());
		expect(repeat, "presentSameFrame needs a live WebGPU presenter").toBeTruthy();
		expect(repeat!.after.frames - repeat!.before.frames).toBe(1);
		expect(repeat!.after.uploads - repeat!.before.uploads).toBe(0);
		expect(repeat!.after.skippedUploads - repeat!.before.skippedUploads).toBe(1);
		expect(pageErrors).toEqual([]);

		console.log(
			`[webgpu] adapter=${info.adapter?.vendor ?? "?"}/${info.adapter?.device ?? info.adapter?.architecture ?? "?"}` +
				` fallback=${info.adapter?.fallback} format=${info.format}` +
				` frames=${info.stats?.frames} upload=${info.stats?.lastUploadMs.toFixed(3)}ms draw=${info.stats?.lastDrawMs.toFixed(3)}ms`,
		);
	});

	test("uploads only the damage rectangle for a small change, byte-exact", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (error) => pageErrors.push(error.message));

		await page.goto("/?persist=0&webgpu=1");
		await waitForRunning(page);
		const adapterAvailable = await page.evaluate(async () => {
			const gpu = (navigator as any).gpu;
			if (!gpu) return false;
			return Boolean(await gpu.requestAdapter());
		});
		test.skip(!adapterAvailable, "browser has no WebGPU adapter even with the SwiftShader flags");

		await runGlimmer(page);
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("webgpu");

		const probe = await page.evaluate(() => window.__webmachine!.display.damageProbe());
		// A first frame has no baseline and must be a whole-frame upload.
		expect(probe.first.uploads).toBe(1);
		expect(probe.first.partialUploads).toBe(0);
		expect(probe.first.uploadedPixels).toBe(probe.width * probe.height);
		expect(probe.first.rect).toEqual({ x: 0, y: 0, width: probe.width, height: probe.height });

		// A 2x2 change is exactly one 2x2 sub-rectangle at the patched pixel.
		expect(probe.smallChange.uploads).toBe(1);
		expect(probe.smallChange.partialUploads).toBe(1);
		expect(probe.smallChange.uploadedPixels).toBe(4);
		expect(probe.smallChange.rect).toEqual(probe.patch);

		// The same bytes again: no writeTexture at all.
		expect(probe.identical.uploads).toBe(0);
		expect(probe.identical.skippedUploads).toBe(1);
		expect(probe.identical.uploadedPixels).toBe(0);

		// The texture itself (not a re-upload) must equal the frame after the
		// partial 2x2 write, byte for byte: this is what proves origin, stride
		// and size are right.
		expect(probe.sourceMaxByteDiff).toBe(0);
		expect(probe.sourcePixelsDifferent).toBe(0);
		// The offscreen readback of the same synthetic frame is byte-exact.
		expect(probe.ok, probe.reason).toBe(true);
		expect(probe.maxChannelDiff).toBe(0);
		expect(probe.channelsDifferent).toBe(0);
		// The guest's X byte is forced to opaque alpha, so no pixel is transparent.
		expect(probe.transparentPixels).toBe(0);
		expect(pageErrors).toEqual([]);

		console.log(
			`[webgpu damage] ${probe.width}x${probe.height} first=${probe.first.uploadedPixels}px` +
				` small=${probe.smallChange.uploadedPixels}px at ${probe.smallChange.rect?.x},${probe.smallChange.rect?.y}` +
				` identical=skipped sourceByteDiff=${probe.sourceMaxByteDiff} maxChannelDiff=${probe.maxChannelDiff}`,
		);
	});

	test("enables WebGPU from the demo UI", async ({ page }) => {
		await page.goto("/?persist=0");
		await waitForRunning(page);
		const adapterAvailable = await page.evaluate(async () => Boolean(await (navigator as any).gpu?.requestAdapter()));
		test.skip(!adapterAvailable, "browser has no WebGPU adapter even with the SwiftShader flags");
		await expect(page.getByRole("button", { name: "webgpu" })).toBeVisible({ timeout: 30_000 });
		await page.getByRole("button", { name: "webgpu" }).click();
		await runGlimmer(page);
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("webgpu");
	});

	test("falls back to the 2D canvas in worker mode (no in-thread frame view)", async ({ page }) => {
		await page.goto("/?persist=0&webgpu=1&worker=1");
		await waitForRunning(page);
		await runGlimmer(page);

		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("2d");
		const info = await page.evaluate(() => (window as any).__webmachine!.display.info());
		expect(info.reason).toMatch(/worker mode/i);
		expect(info.canvas["2d"].hidden).toBe(false);
		await expect.poll(() => canvasColors(page, "#display-canvas"), { timeout: 30_000 }).toBeGreaterThan(20);
	});

	test("falls back to the 2D canvas when navigator.gpu is unavailable", async ({ page }) => {
		await page.addInitScript(() => {
			Object.defineProperty(navigator, "gpu", { value: undefined, configurable: true });
		});

		await page.goto("/?persist=0&webgpu=1");
		await waitForRunning(page);
		await runGlimmer(page);

		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("2d");
		const info = await page.evaluate(() => (window as any).__webmachine!.display.info());
		expect(info.reason).toMatch(/navigator\.gpu/i);
		expect(info.canvas["2d"].hidden).toBe(false);
		expect(info.canvas.webgpu.hidden).toBe(true);
		await expect.poll(() => canvasColors(page, "#display-canvas"), { timeout: 30_000 }).toBeGreaterThan(20);
	});

	test("falls back to the 2D canvas when requestAdapter returns null", async ({ page }) => {
		await page.addInitScript(() => {
			Object.defineProperty(navigator, "gpu", {
				value: { requestAdapter: async () => null, getPreferredCanvasFormat: () => "rgba8unorm" },
				configurable: true,
			});
		});

		await page.goto("/?persist=0&webgpu=1");
		await waitForRunning(page);
		await runGlimmer(page);

		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("2d");
		const info = await page.evaluate(() => (window as any).__webmachine!.display.info());
		expect(info.reason).toMatch(/no WebGPU adapter/i);
		expect(info.canvas["2d"].hidden).toBe(false);
		await expect.poll(() => canvasColors(page, "#display-canvas"), { timeout: 30_000 }).toBeGreaterThan(20);
	});

	test("switches to the 2D canvas when the device is lost at runtime", async ({ page }) => {
		await page.goto("/?persist=0&webgpu=1");
		await waitForRunning(page);
		await runGlimmer(page);
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("webgpu");

		expect(await page.evaluate(() => (window as any).__webmachine!.display.loseDevice())).toBe(true);

		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 15_000 })
			.toBe("2d");
		const info = await page.evaluate(() => (window as any).__webmachine!.display.info());
		expect(`${info.reason ?? ""} ${info.lastPresentError ?? ""}`).toMatch(/device lost|destroyed/i);
		expect(info.canvas["2d"].hidden).toBe(false);
		expect(info.canvas.webgpu.hidden).toBe(true);
		await expect.poll(() => canvasColors(page, "#display-canvas"), { timeout: 30_000 }).toBeGreaterThan(20);
	});

	test("2D damage writes only the changed rectangle and matches the guest frame", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (error) => pageErrors.push(error.message));

		await page.goto("/?persist=0");
		await waitForRunning(page);
		await runGlimmer(page);
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend))
			.toBe("2d");

		const result = (await page.evaluate(() => (window as any).__webmachine!.display.bench(60, "damage"))) as {
			frames: number;
			partialUploads?: number;
			skippedUploads?: number;
			uploadedPixels?: number;
			presentedPixels?: number;
		};
		expect(result.frames).toBe(60);
		// glimmer repaints a small region on most frames; the damage path must
		// report sub-rectangle writes and far fewer written pixels than the
		// 60 full frames it presented.
		expect(result.partialUploads ?? 0).toBeGreaterThan(0);
		expect(result.uploadedPixels ?? Number.POSITIVE_INFINITY).toBeLessThan((result.presentedPixels ?? 0) * 0.5);

		// The canvas must equal the SDK's RGBA reference for the guest frame,
		// including after the accumulated partial writes.
		const verify = (await page.evaluate(() => (window as any).__webmachine!.display.verify2d())) as {
			maxChannelDiff?: number;
			channelsDifferent?: number;
			sampledColors?: number;
			frameView?: boolean;
			damage?: { uploads: number; partialUploads: number; skippedUploads: number; uploadedPixels: number };
		};
		expect(verify.maxChannelDiff).toBe(0);
		expect(verify.channelsDifferent).toBe(0);
		expect(verify.sampledColors ?? 0).toBeGreaterThan(20);
		expect(verify.frameView).toBe(true);
		expect(verify.damage).toBeTruthy();
		expect(pageErrors).toEqual([]);

		console.log(
			`[2d damage] frames=${result.frames} partial=${result.partialUploads}` +
				` uploaded=${result.uploadedPixels}/${result.presentedPixels}px maxChannelDiff=${verify.maxChannelDiff}`,
		);
	});

	test("presents 1280x720 and 1920x1080 byte-exactly on the 2D and WebGPU paths", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (error) => pageErrors.push(error.message));

		await page.goto("/?persist=0&webgpu=1");
		await waitForRunning(page);
		const adapterAvailable = await page.evaluate(async () => Boolean(await (navigator as any).gpu?.requestAdapter()));
		test.skip(!adapterAvailable, "browser has no WebGPU adapter even with the SwiftShader flags");
		await runGlimmer(page);
		await expect
			.poll(() => page.evaluate(() => (window as any).__webmachine!.display.info().backend), { timeout: 30_000 })
			.toBe("webgpu");

		const sizes = [
			{ width: 1280, height: 720 },
			{ width: 1920, height: 1080 },
		];
		const frames = 40;
		for (const { width, height } of sizes) {
			for (const path of ["2d", "webgpu"] as const) {
				const result = await page.evaluate(
					([count, kind, w, h]) =>
						(window as any).__webmachine.display.benchSynthetic(count, {
							path: kind,
							width: w,
							height: h,
							variant: "partial",
						}),
					[frames, path, width, height],
				);
				// The first frame has no baseline; every later frame is a small
				// moving block, so all of them must be sub-rectangles.
				expect(result.frames, `${path} ${width}x${height}`).toBe(frames);
				expect(result.width).toBe(width);
				expect(result.height).toBe(height);
				expect(result.distinctHashes).toBeGreaterThan(1);
				expect(result.stats.partialUploads).toBe(frames - 1);
				expect(result.stats.uploadedPixels).toBeLessThan(result.stats.presentedPixels * 0.1);
				expect(result.verification.ok, result.verification.reason).toBe(true);
				expect(result.verification.maxChannelDiff).toBe(0);
				expect(result.verification.channelsDifferent).toBe(0);
				// The accumulated target must equal the last frame: the WebGPU
				// source texture after partial writeTexture calls, or the 2D
				// canvas readback (checked by maxChannelDiff above).
				if (path === "webgpu") expect(result.verification.sourceMaxByteDiff).toBe(0);
				console.log(
					`[${path} ${width}x${height}] median=${result.medianMs.toFixed(3)}ms` +
						` uploaded=${result.stats.uploadedPixels}/${result.stats.presentedPixels}px` +
						` partial=${result.stats.partialUploads}/${frames}` +
						` maxChannelDiff=${result.verification.maxChannelDiff}`,
				);
			}
		}
		expect(pageErrors).toEqual([]);
	});
});
