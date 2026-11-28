import { createHash } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

/**
 * D3D9 over the browser page's virgl/WebGL2 renderer.
 *
 * Boots Debian with `?gl=1&persist=1` (8 GiB persistent data disk), installs
 * native ARM64 Wine 10.0 + Xvfb + Mesa over the Wisp relay, starts Xvfb, and
 * checks that `glxinfo -B` under Xvfb uses virgl (not llvmpipe). It then runs
 * the byte-checked ARM64 Windows D3D9 sample through wined3d and parses the
 * Present result, inside/outside pixels and FNV hash itself.
 *
 * This is deliberately separate from `pnpm test:browser`: it needs network and
 * takes ~10 minutes. `pnpm test:d3d9-virgl`.
 *
 * The gate only passes when the renderer string proves virgl. A working
 * llvmpipe control is recorded and labelled, never counted as a virgl pass.
 */

const root = process.cwd();
const distroImage = join(root, "apps/web/public/distros/debian.erofs");
const armFixture = join(root, "experiments/d3d9-virgl/assets/d3d9-arm64.exe");
const x64Fixture = join(root, "experiments/d3d9/assets/d3d9-64.exe");
const resultsDir = join(root, "experiments/d3d9-virgl/results");
const WISP_URL = `ws://127.0.0.1:${process.env.WM_WISP_PORT ?? 6001}`;
const DISPLAY = ":99";
const PREFIX = "/home/user/.wine-d3d9-arm64";
const SAMPLE = "d3d9-arm64.exe";
const CLEAR_RGB = [0, 0, 64];

interface ExecRecord {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal?: number | null;
	error?: string;
	ms?: number;
	label: string;
}

interface SampleParse {
	exitCode: number | null;
	present?: string;
	device?: string;
	window?: string;
	adapter?: string;
	inside?: number[];
	outside?: number[];
	frame?: { lit: number; total: number; pitch: number; hash: string };
	okToken: boolean;
	outsideIsClear: boolean;
	insideDiffers: boolean;
	nonblank: boolean;
	presentSucceeded: boolean;
	ok: boolean;
}

function peMachine(bytes: Buffer): number | undefined {
	if (bytes.length < 0x40 || bytes.toString("latin1", 0, 2) !== "MZ") return undefined;
	const lfanew = bytes.readUInt32LE(0x3c);
	if (lfanew + 6 > bytes.length || bytes.toString("latin1", lfanew, lfanew + 4) !== "PE\0\0") return undefined;
	return bytes.readUInt16LE(lfanew + 4);
}

function truncate(text: string, limit = 12_000): string {
	if (!text) return "";
	return text.length > limit ? `...[${text.length - limit} chars omitted]\n${text.slice(-limit)}` : text;
}

function parseSample(record: ExecRecord): SampleParse {
	const text = `${record.stdout}\n${record.stderr}`;
	const pixel = /inside=(\d+),(\d+),(\d+) outside=(\d+),(\d+),(\d+)/.exec(text);
	const frame = /nonzero=(\d+)\/(\d+) pitch=(-?\d+) fnv1a32=([0-9a-f]+)/.exec(text);
	const present = /present hr=0x([0-9a-f]+)/i.exec(text);
	const device = /device=(\w+) swvp window=(hidden|shown)/.exec(text);
	const adapter = /adapter=(.+)/.exec(text);
	const inside = pixel ? [Number(pixel[1]), Number(pixel[2]), Number(pixel[3])] : undefined;
	const outside = pixel ? [Number(pixel[4]), Number(pixel[5]), Number(pixel[6])] : undefined;
	const same = Boolean(
		inside && outside && inside[0] === outside[0] && inside[1] === outside[1] && inside[2] === outside[2],
	);
	const parsed: SampleParse = {
		exitCode: record.exitCode,
		present: present?.[1],
		device: device?.[1],
		window: device?.[2],
		adapter: adapter?.[1]?.trim(),
		inside,
		outside,
		frame: frame
			? { lit: Number(frame[1]), total: Number(frame[2]), pitch: Number(frame[3]), hash: frame[4] }
			: undefined,
		okToken: /D3D9-OK/.test(text),
		outsideIsClear: Boolean(
			outside &&
				outside[0] === CLEAR_RGB[0] &&
				outside[1] === CLEAR_RGB[1] &&
				outside[2] === CLEAR_RGB[2],
		),
		insideDiffers: Boolean(inside && !same),
		nonblank: Boolean(frame && Number(frame[1]) > 0),
		presentSucceeded: present?.[1]?.toLowerCase() === "00000000",
		ok: false,
	};
	parsed.ok =
		record.exitCode === 0 &&
		parsed.okToken &&
		parsed.device === "HAL" &&
		parsed.outsideIsClear &&
		parsed.insideDiffers &&
		parsed.nonblank &&
		parsed.presentSucceeded;
	return parsed;
}

test("runs the byte-checked D3D9 frame over virgl in the browser guest", async ({ page }, testInfo) => {
	test.skip(!existsSync(distroImage), "Debian image absent; run `node scripts/fetch-distro.mjs debian`");
	test.skip(!existsSync(armFixture), "ARM64 D3D9 fixture absent; run experiments/d3d9-virgl/assets/build.sh");
	test.setTimeout(60 * 60_000);

	const armBytes = readFileSync(armFixture);
	const armMachine = peMachine(armBytes);
	expect(armMachine, `${armFixture} is not a PE`).toBeDefined();
	expect(armMachine, "fixture must be ARM64 (PE machine 0xaa64)").toBe(0xaa64);
	const x64Bytes = existsSync(x64Fixture) ? readFileSync(x64Fixture) : undefined;
	const x64Machine = x64Bytes ? peMachine(x64Bytes) : undefined;

	const startedAt = new Date();
	const report: Record<string, any> = {
		schema: 1,
		gate: "failed",
		kind: "d3d9-virgl-browser",
		timestamp: startedAt.toISOString(),
		config: {
			url: "/?distro=debian&gl=1&persist=1&disk=8&mem=2048&display=0",
			display: DISPLAY,
			prefix: PREFIX,
			sample: SAMPLE,
			loader: "native arm64 wine (d3d9-arm64.exe)",
			rendererEnv: "GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1",
			whyNative: "the 4 GiB browser data disk remounted read-only during the x86-64 Wine+Box64 unpack; the smaller native arm64 Wine install fits (but its wineboot prefix is incomplete without arm64 wine32)",
		},
		fixture: {
			arm64: {
				name: SAMPLE,
				machine: armMachine !== undefined ? `0x${armMachine.toString(16)}` : undefined,
				bytes: armBytes.byteLength,
				sha256: createHash("sha256").update(armBytes).digest("hex"),
			},
			x86_64Reference: x64Bytes
				? {
						name: "d3d9-64.exe",
						machine: x64Machine !== undefined ? `0x${x64Machine.toString(16)}` : undefined,
						bytes: x64Bytes.byteLength,
						sha256: createHash("sha256").update(x64Bytes).digest("hex"),
					}
				: undefined,
		},
		timings: {},
		host: {},
		guest: {},
		packages: {},
		display: {},
		gl: {},
		sample: {},
		commands: [] as ExecRecord[],
	};
	mkdirSync(resultsDir, { recursive: true });

	const commands: ExecRecord[] = report.commands;
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	async function guest(
		label: string,
		file: string,
		args: string[],
		options: { env?: Record<string, string>; user?: string; timeoutMs?: number } = {},
	): Promise<ExecRecord> {
		const started = Date.now();
		const result = await page.evaluate(
			async ({ file, args, env, user, timeoutMs }) => {
				const machine = (window as any).__webmachine?.machine;
				if (!machine) return { error: "window.__webmachine.machine is absent", stdout: "", stderr: "", exitCode: null };
				const execOptions: any = {};
				if (env) execOptions.env = env;
				if (user) execOptions.user = user;
				if (timeoutMs) execOptions.signal = AbortSignal.timeout(timeoutMs);
				try {
					const value = await machine.exec(file, args, execOptions);
					return { stdout: value.stdout, stderr: value.stderr, exitCode: value.exitCode, signal: value.signal };
				} catch (error) {
					return {
						error: String((error as any)?.message ?? error),
						stdout: "",
						stderr: "",
						exitCode: null,
					};
				}
			},
			{ file, args, env: options.env, user: options.user, timeoutMs: options.timeoutMs },
		);
		const record: ExecRecord = {
			label,
			ms: Date.now() - started,
			stdout: truncate(result.stdout ?? ""),
			stderr: truncate(result.stderr ?? ""),
			exitCode: result.exitCode ?? null,
			...(result.signal !== undefined ? { signal: result.signal } : {}),
			...(result.error ? { error: result.error } : {}),
		};
		commands.push(record);
		console.log(
			`  ${label}: exit=${record.exitCode} ${record.ms} ms${record.error ? ` error=${record.error}` : ""}`,
		);
		if (record.exitCode !== 0 || record.error) {
			if (record.stdout) console.log(`    stdout: ${truncate(record.stdout, 1500)}`);
			if (record.stderr) console.log(`    stderr: ${truncate(record.stderr, 2500)}`);
		}
		return record;
	}

	const wineEnv = (extra: Record<string, string> = {}) => ({
		WINEPREFIX: PREFIX,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		DISPLAY,
		GALLIUM_DRIVER: "virpipe",
		LIBGL_ALWAYS_SOFTWARE: "1",
		...extra,
	});

	async function finish(): Promise<void> {
		report.pageErrors = pageErrors;
		report.timings.totalMs = Date.now() - startedAt.getTime();
		const file = join(
			resultsDir,
			`${startedAt.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-d3d9-virgl.json`,
		);
		writeFileSync(file, JSON.stringify(report, null, "\t") + "\n");
		report.evidence = file;
		testInfo.annotations.push({
			type: "renderer",
			description: `glxinfo=${report.gl.renderer ?? "none"}; guest=${report.gl.guestRenderer ?? "none"}; gate=${report.gate}`,
		});
		testInfo.annotations.push({ type: "evidence", description: file });
		console.log(`\nreport: ${file}`);
	}

	try {
		// ---- boot -------------------------------------------------------
		const bootStart = Date.now();
		await page.goto(`/?distro=debian&gl=1&persist=1&disk=8&mem=2048&display=0&wisp=${encodeURIComponent(WISP_URL)}`);
		await page.waitForFunction(() => (window as any).__webmachine?.machine?.state === "running", undefined, {
			timeout: 180_000,
		});
		report.timings.bootMs = Date.now() - bootStart;
		const booted = await page.evaluate(() => {
			const w = window as any;
			const machine = w.__webmachine.machine;
			return {
				crossOriginIsolated: window.crossOriginIsolated,
				spec: { ...machine.spec, gl: machine.spec.gl, gpu: machine.spec.gpu },
				graphics: machine.capabilities?.graphics,
				gl: machine.gl,
				persistence: machine.persistence,
				agent: navigator.userAgent,
				webgl: (() => {
					const canvas = document.createElement("canvas");
					const gl = canvas.getContext("webgl2");
					return gl ? { version: gl.getParameter(gl.VERSION), renderer: gl.getParameter(gl.RENDERER) } : null;
				})(),
			};
		});
		report.host = {
			userAgent: booted.agent,
			crossOriginIsolated: booted.crossOriginIsolated,
			webgl2: booted.webgl,
		};
		report.guest.spec = booted.spec;
		report.guest.graphics = booted.graphics;
		report.guest.persistence = booted.persistence;
		console.log(`boot ${report.timings.bootMs} ms; crossOriginIsolated=${booted.crossOriginIsolated}`);
		console.log(`page WebGL2: ${booted.webgl?.renderer ?? "none"}`);
		expect(booted.crossOriginIsolated, "SharedArrayBuffer/virgl needs a cross-origin isolated page").toBe(true);
		expect(booted.graphics).toContain("virgl");

		const identity = await guest("guest identity", "sh", [
			"-c",
			"uname -m; cat /etc/debian_version; nproc; free -m | head -2; df -h / /data",
		]);
		report.guest.identity = identity.stdout.trim();

		// ---- packages: native arm64 Wine + Xvfb + Mesa -----------------
		const update = await guest("apt-get update", "sudo", [
			"env",
			"DEBIAN_FRONTEND=noninteractive",
			"apt-get",
			"update",
			"-qq",
		], { timeoutMs: 600_000 });
		if (update.exitCode !== 0) throw new Error(`apt-get update failed: ${truncate(update.stderr, 3000)}`);

		// The image's /var/cache/apt/archives may be a read-only EROFS with a
		// pre-seeded package cache; apt's post-install cleanup can then abort.
		// Give apt a writable cache seeded from it.
		const seedCache = await guest("prepare writable apt cache", "sh", [
			"-c",
			"sudo mkdir -p /tmp/apt-archives && sudo cp -a /var/cache/apt/archives/. /tmp/apt-archives/ 2>/dev/null || true; ls /tmp/apt-archives | wc -l; df -h /tmp",
		]);
		report.packages.aptCache = seedCache.stdout.trim();

		const installStart = Date.now();
		const install = await guest(
			"apt-get install wine xvfb mesa",
			"sudo",
			[
				"env",
				"DEBIAN_FRONTEND=noninteractive",
				"apt-get",
				"-o",
				"Dir::Cache::archives=/tmp/apt-archives",
				"-o",
				"APT::Keep-Downloaded-Packages=true",
				"install",
				"-y",
				"--no-install-recommends",
				"wine",
				"wine64",
				"xvfb",
				"xauth",
				"mesa-utils",
				"libgl1-mesa-dri",
				"libglx-mesa0",
				"libgl1",
			],
			{ timeoutMs: 900_000 },
		);
		report.timings.installMs = Date.now() - installStart;
		report.packages.install = { exitCode: install.exitCode, ms: report.timings.installMs, stderr: install.stderr };
		if (install.exitCode !== 0) console.log(`  warning: apt exit ${install.exitCode}; verifying packages with dpkg`);

		const versions = await guest("package versions", "sh", [
			"-c",
			"dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\t${Installed-Size}\n' wine wine64 libwine xvfb xauth mesa-utils libgl1-mesa-dri libglx-mesa0 libgl1 2>&1; echo ---; file /usr/lib/wine/wine64 /usr/lib/aarch64-linux-gnu/wine/wine64 2>/dev/null || true; ls -l /usr/lib/aarch64-linux-gnu/wine/aarch64-windows/d3d9.dll /usr/lib/aarch64-linux-gnu/wine/aarch64-windows/wined3d.dll /usr/lib/aarch64-linux-gnu/wine/aarch64-windows/winex11.drv 2>&1; echo ---; df -h / /data",
		]);
		report.packages.versions = versions.stdout.trim();
		console.log(report.packages.versions);
		if (!/^wine\t\S/m.test(versions.stdout)) {
			throw new Error(`wine is not installed (exit ${install.exitCode}): ${truncate(install.stderr, 4000)}`);
		}

		const wineVersion = await guest("wine --version", "wine", ["--version"], { env: { WINEDEBUG: "-all" } });
		report.guest.wineVersion = (wineVersion.stdout || wineVersion.stderr).trim();
		if (wineVersion.exitCode !== 0) throw new Error(`wine --version failed: ${wineVersion.stderr}`);

		// ---- fixture ---------------------------------------------------
		const b64 = armBytes.toString("base64");
		await page.evaluate((data) => {
			const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			(window as any).__webmachine.workFs.writeFile("/d3d9-arm64.exe", bytes);
		}, b64);
		const copy = await guest("install fixture", "sh", [
			"-c",
			`cp /mnt/work/${SAMPLE} /home/user/${SAMPLE} && chmod 0755 /home/user/${SAMPLE} && sha256sum /home/user/${SAMPLE}`,
		]);
		report.fixture.installed = copy.stdout.trim();
		if (copy.exitCode !== 0) throw new Error(`fixture copy failed: ${copy.stderr}`);

		// ---- Wine prefix ----------------------------------------------
		const prefixStart = Date.now();
		const wineboot = await guest("wineboot -u", "wineboot", ["-u"], {
			user: "user",
			env: wineEnv(),
			timeoutMs: 600_000,
		});
		report.timings.prefixMs = Date.now() - prefixStart;
		report.guest.prefix = { exitCode: wineboot.exitCode, ms: report.timings.prefixMs, stderr: wineboot.stderr };
		// The x86-64 prefix may report missing 32-bit pieces (there is no
		// i386 Wine here); judge by the prefix and by the x86-64 PE below.
		const prefixExists = await guest("prefix probe", "sh", [
			"-c",
			`test -d ${PREFIX} && echo prefix-dir-ok; du -sh ${PREFIX}; df -h /data`,
		]);
		report.guest.prefixProbe = prefixExists.stdout.trim();
		if (!/prefix-dir-ok/.test(prefixExists.stdout)) {
			throw new Error(`wine prefix missing after wineboot (exit ${wineboot.exitCode}): ${truncate(wineboot.stderr, 3000)}`);
		}


		// ---- Xvfb + renderer ------------------------------------------
		const displayStart = Date.now();
		const startDisplay = await guest("start Xvfb", "sh", [
			"-c",
			`pkill -x Xvfb >/dev/null 2>&1 || true; nohup Xvfb ${DISPLAY} -screen 0 320x240x24 -nolisten tcp -ac -noreset >/tmp/xvfb.log 2>&1 & echo $!`,
		]);
		report.display.start = startDisplay.stdout.trim();

		let glx: ExecRecord | undefined;
		for (let attempt = 0; attempt < 30; attempt++) {
			glx = await guest(`glxinfo virpipe (${attempt + 1})`, "sh", [
				"-c",
				`DISPLAY=${DISPLAY} GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 LIBGL_DEBUG=verbose glxinfo -B`,
			]);
			if (glx.exitCode === 0 && /OpenGL renderer string/.test(glx.stdout)) break;
			await page.waitForTimeout(500);
		}
		report.timings.displayMs = Date.now() - displayStart;
		report.gl.glxinfo = glx?.stdout.trim();
		report.gl.glxinfoStderr = truncate(glx?.stderr ?? "", 6000);
		report.gl.renderer = /OpenGL renderer string:\s*(.+)/.exec(glx?.stdout ?? "")?.[1]?.trim();
		report.gl.version = /OpenGL version string:\s*(.+)/.exec(glx?.stdout ?? "")?.[1]?.trim();
		report.gl.accelerated = /Accelerated:\s*(.+)/.exec(glx?.stdout ?? "")?.[1]?.trim();
		console.log(`  glxinfo renderer: ${report.gl.renderer ?? "(none)"}`);
		console.log(`  glxinfo version:  ${report.gl.version ?? "(none)"}`);

		// The renderer must prove virgl. The llvmpipe control is recorded but
		// never used for the pass verdict.
		const llvmpipe = await guest("glxinfo llvmpipe control", "sh", [
			"-c",
			`DISPLAY=${DISPLAY} GALLIUM_DRIVER=llvmpipe LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B`,
		]);
		report.gl.llvmpipeControl = {
			exitCode: llvmpipe.exitCode,
			renderer: /OpenGL renderer string:\s*(.+)/.exec(llvmpipe.stdout)?.[1]?.trim(),
			accelerated: /Accelerated:\s*(.+)/.exec(llvmpipe.stdout)?.[1]?.trim(),
		};

		if (glx?.exitCode !== 0 || !report.gl.renderer) {
			const log = await guest("xvfb log", "sh", ["-c", "tail -40 /tmp/xvfb.log 2>&1 || true"]);
			report.display.log = log.stdout.trim();
			report.gate = "blocked";
			report.blocker = "Xvfb/GLX did not produce a GL renderer with GALLIUM_DRIVER=virpipe";
			throw new Error(`${report.blocker}: ${truncate(glx?.stderr ?? "", 2000)}`);
		}
		if (!/virgl/i.test(report.gl.renderer)) {
			report.gate = "blocked";
			report.blocker = `glxinfo under Xvfb reported "${report.gl.renderer}", not virgl`;
			throw new Error(report.blocker);
		}

		// The renderer is lazy; the glxinfo call above is the guest's first GL use.
		report.gl.hostStatus = await page.evaluate(() => (window as any).__webmachine.machine.gl);
		console.log(`  host gl: ${JSON.stringify(report.gl.hostStatus)}`);

		// ---- sample ---------------------------------------------------
		const diagnostic = await guest(`wine ${SAMPLE} +d3d9,+d3d`, "wine", [`/home/user/${SAMPLE}`], {
			user: "user",
			env: wineEnv({ WINEDEBUG: "+d3d9,+d3d" }),
			timeoutMs: 900_000,
		});
		const diagnosticText = `${diagnostic.stdout}\n${diagnostic.stderr}`;
		report.sample.diagnostic = {
			exitCode: diagnostic.exitCode,
			ms: diagnostic.ms,
			parsed: parseSample(diagnostic),
			glRendererLines: diagnosticText
				.split("\n")
				.filter((line) => /GL_RENDERER|OpenGL renderer|virgl/i.test(line))
				.slice(-20)
				.join("\n"),
			wined3dLines: diagnosticText
				.split("\n")
				.filter((line) => /wined3d|d3d9|GL_/i.test(line))
				.slice(-40)
				.join("\n"),
		};

		const run = await guest(`wine ${SAMPLE}`, "wine", [`/home/user/${SAMPLE}`], {
			user: "user",
			env: wineEnv(),
			timeoutMs: 900_000,
		});
		const parsed = parseSample(run);
		report.sample.run = { ms: run.ms, ...parsed, stdout: run.stdout, stderr: run.stderr };
		console.log(
			`  D3D9 ${parsed.ok ? "OK" : "FAIL"}: present=0x${parsed.present} inside=${parsed.inside?.join(",")} outside=${parsed.outside?.join(",")} fnv=${parsed.frame?.hash} ${run.ms} ms`,
		);

		if (!parsed.ok) {
			report.gate = "blocked";
			report.blocker = `D3D9 sample did not pass over virgl (exit ${run.exitCode}, present 0x${parsed.present}, outside ${parsed.outside?.join(",")})`;
			throw new Error(report.blocker);
		}

		report.gate = "passed";
		await finish();
		expect(pageErrors, "page errors").toEqual([]);
	} catch (error) {
		if (report.gate !== "blocked") report.gate = "failed";
		report.error = String((error as any)?.message ?? error);
		console.error(`\n${report.gate.toUpperCase()}: ${report.error}`);
		await finish();
		throw error;
	}
});
