import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, expect, test } from "@playwright/test";

/**
 * 32-bit D3D9 over the browser page's virgl/WebGL2 renderer.
 *
 * Boots Debian with `?gl=1&persist=1&disk=8`, installs Hangover 11.16 + Xvfb +
 * Mesa over the Wisp relay, and runs the committed i386 D3D9 probe through
 * Hangover WoW64 (`HODLL=wowbox64.dll`) with guest Mesa `virpipe`. It requires
 * Wine's own `GL_RENDERER` line to name virgl and the probe to print the exact
 * pixels and hash; `D3D9-OK` alone is never accepted.
 *
 * This is the 32-bit counterpart of `experiments/d3d9-virgl/` (native arm64
 * Wine) and `experiments/wine32-d3d9/` (32-bit on llvmpipe). It is slow and
 * needs network; `pnpm test:wine32-virgl`.
 */

const root = process.cwd();
const distroImage = join(root, "apps/web/public/distros/debian.erofs");
const fixture = join(root, "experiments/wine32-d3d9/assets/d3d9-32.exe");
const resultsDir = join(root, "experiments/wine32-virgl/results");
const WISP_URL = `ws://127.0.0.1:${process.env.WM_WISP_PORT ?? 6001}`;
const DISPLAY = ":99";
const PREFIX = "/home/user/.wine-hangover";
const SAMPLE = "d3d9-32.exe";
const HANGOVER = {
	url: "https://github.com/AndreRH/hangover/releases/download/hangover-11.16/hangover_11.16_debian13_trixie_arm64.tar",
	bytes: 293_099_520,
	sha256: "b5493f5903ab3c05f78bf4c03b06ac0005eb26f732437748c1592fefa45e861a",
};
const CLEAR = [0, 0, 64];
const INSIDE = [191, 32, 32];
const HASH = "7a1f26c5";

interface ExecRecord {
	label: string;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	ms: number;
	error?: string;
	extract?: string;
}

function truncate(text: string, limit = 12_000): string {
	if (!text) return "";
	return text.length > limit ? `...[${text.length - limit} chars omitted]\n${text.slice(-limit)}` : text;
}

function parseSample(record: ExecRecord) {
	const text = `${record.stdout}\n${record.stderr}`;
	const num = (pattern: RegExp) => pattern.exec(text)?.[1];
	const pixels = (pattern: RegExp) => pattern.exec(text)?.[1]?.split(",").map(Number);
	const frame = /nonzero=(\d+)\/(\d+) pitch=(-?\d+) fnv1a32=([0-9a-f]+)/.exec(text);
	const parsed = {
		exitCode: record.exitCode,
		device: num(/device=(\w+)/),
		adapter: num(/adapter=(.+)/),
		present: num(/present hr=0x([0-9a-f]+)/),
		inside: pixels(/inside=([\d,]+)/),
		outside: pixels(/outside=([\d,]+)/),
		nonzero: frame ? { lit: Number(frame[1]), total: Number(frame[2]), pitch: Number(frame[3]), hash: frame[4] } : undefined,
		okToken: /D3D9-OK/.test(text),
		box64: /WowBox64[^\n]*/.exec(text)?.[0],
	};
	const ok =
		parsed.exitCode === 0 &&
		parsed.okToken &&
		parsed.device === "HAL" &&
		parsed.present === "00000000" &&
		parsed.outside?.length === 3 &&
		parsed.outside.every((v, i) => v === CLEAR[i]) &&
		parsed.inside?.length === 3 &&
		parsed.inside.some((v, i) => v !== CLEAR[i]) &&
		parsed.nonzero?.lit === parsed.nonzero?.total &&
		parsed.nonzero?.hash === HASH;
	return { ...parsed, ok };
}

test("runs the i386 D3D9 frame over virgl under Hangover WoW64", async ({}, testInfo) => {
	test.skip(!existsSync(distroImage), "Debian image absent; run `node scripts/fetch-distro.mjs debian`");
	test.skip(!existsSync(fixture), "i386 D3D9 fixture absent; run experiments/wine32-d3d9/assets/build.sh");
	test.setTimeout(60 * 60_000);

	const startedAt = new Date();
	const report: Record<string, any> = {
		schema: 1,
		kind: "wine32-d3d9-virgl",
		gate: "failed",
		timestamp: startedAt.toISOString(),
		config: {
			url: "/?distro=debian&gl=1&persist=1&disk=8&mem=2048&display=0",
			display: DISPLAY,
			prefix: PREFIX,
			loader: "HODLL=wowbox64.dll (i386)",
			renderer: "GALLIUM_DRIVER=virpipe + MSAA/sRGB extension hides",
		},
		fixture: {},
		hangover: {},
		guest: {},
		timings: {},
		sample: {},
		commands: [] as ExecRecord[],
	};
	mkdirSync(resultsDir, { recursive: true });

	const profileDir = process.env.WM_WINE32_VIRGL_PROFILE ?? join(root, "experiments/wine32-virgl/.profile");
	const baseURL = (testInfo.project.use.baseURL as string | undefined) ?? "http://127.0.0.1:4173";
	// Forward the project's launchOptions so WM_WEBGPU_ARGS (hardware WebGL2)
	// reaches this context; without it the gate silently keeps SwiftShader.
	const context = await chromium.launchPersistentContext(profileDir, {
		...testInfo.project.use.launchOptions,
		headless: true,
		baseURL,
	});
	const page = context.pages()[0] ?? (await context.newPage());
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	async function guest(
		label: string,
		file: string,
		args: string[],
		options: { env?: Record<string, string>; user?: string; timeoutMs?: number; extract?: string } = {},
	): Promise<ExecRecord> {
		const started = Date.now();
		const result = await page.evaluate(
			async ({ file, args, env, user, timeoutMs, extract }) => {
				const machine = (window as any).__webmachine?.machine;
				if (!machine) return { error: "no machine", stdout: "", stderr: "", exitCode: null };
				const opts: any = {};
				if (env) opts.env = env;
				if (user) opts.user = user;
				if (timeoutMs) opts.signal = AbortSignal.timeout(timeoutMs);
				try {
					const value = await machine.exec(file, args, opts);
					const found = extract ? new RegExp(extract).exec(`${value.stdout}\n${value.stderr}`)?.[1] : undefined;
					return { stdout: value.stdout, stderr: value.stderr, exitCode: value.exitCode, found };
				} catch (error) {
					return { error: String((error as any)?.message ?? error), stdout: "", stderr: "", exitCode: null };
				}
			},
			{ file, args, env: options.env, user: options.user, timeoutMs: options.timeoutMs, extract: options.extract },
		);
		const record: ExecRecord = {
			label,
			ms: Date.now() - started,
			stdout: truncate(result.stdout ?? ""),
			stderr: truncate(result.stderr ?? ""),
			exitCode: result.exitCode ?? null,
			...(result.error ? { error: result.error } : {}),
			...(result.found !== undefined ? { extract: result.found } : {}),
		};
		report.commands.push(record);
		console.log(`  ${label}: exit=${record.exitCode} ${record.ms} ms${record.error ? ` error=${record.error}` : ""}`);
		if (record.exitCode !== 0 || record.error) {
			if (record.stdout) console.log(`    stdout: ${truncate(record.stdout, 1200)}`);
			if (record.stderr) console.log(`    stderr: ${truncate(record.stderr, 1500)}`);
		}
		return record;
	}

	const wineEnv = (extra: Record<string, string> = {}) => ({
		WINEPREFIX: PREFIX,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		DISPLAY,
		HODLL: "wowbox64.dll",
		GALLIUM_DRIVER: "virpipe",
		LIBGL_ALWAYS_SOFTWARE: "1",
		MESA_EXTENSION_OVERRIDE:
			"-GL_ARB_framebuffer_srgb -GL_EXT_sRGB -GL_EXT_sRGB_write_control " +
			"-GL_EXT_texture_sRGB -GL_EXT_texture_sRGB_decode -GL_ARB_texture_multisample",
		...extra,
	});

	let contextClosed = false;
	async function finish(): Promise<void> {
		report.pageErrors = pageErrors;
		report.timings.totalMs = Date.now() - startedAt.getTime();
		const file = join(resultsDir, `${startedAt.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-wine32-virgl.json`);
		writeFileSync(file, JSON.stringify(report, null, "\t") + "\n");
		console.log(`\nreport: ${file}`);
		if (!contextClosed) {
			contextClosed = true;
			try {
				await page.evaluate(async () => {
					const machine = (window as any).__webmachine?.machine;
					if (!machine) return;
					if (machine.state === "running" || machine.state === "booting") await machine.stop().catch(() => undefined);
					await machine.closeDataDisk?.().catch(() => undefined);
				});
			} catch {}
			await context.close();
		}
	}

	try {
		const bytes = readFileSync(fixture);
		const machine = bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4);
		report.fixture = {
			name: SAMPLE,
			machine: `0x${machine.toString(16).padStart(4, "0")}`,
			bytes: bytes.byteLength,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
		expect(machine, "fixture must be i386 (PE machine 0x014c)").toBe(0x014c);

		const bootStart = Date.now();
		await page.goto(`/?distro=debian&gl=1&persist=1&disk=8&mem=2048&display=0&wisp=${encodeURIComponent(WISP_URL)}`);
		await page.waitForFunction(() => (window as any).__webmachine?.machine?.state === "running", undefined, { timeout: 240_000 });
		report.timings.bootMs = Date.now() - bootStart;
		const host = await page.evaluate(() => ({
			crossOriginIsolated: window.crossOriginIsolated,
			graphics: (window as any).__webmachine.machine.capabilities?.graphics,
			gl: (window as any).__webmachine.machine.gl,
			webgl2: (() => {
				const gl = document.createElement("canvas").getContext("webgl2");
				if (!gl) return null;
				const debug = gl.getExtension("WEBGL_debug_renderer_info");
				return {
					version: gl.getParameter(gl.VERSION),
					renderer: gl.getParameter(gl.RENDERER),
					unmaskedRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
				};
			})(),
		}));
		report.guest.host = host;
		expect(host.crossOriginIsolated).toBe(true);
		expect(host.graphics).toContain("virgl");

		const update = await guest("apt-get update", "sudo", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "update", "-qq"], { timeoutMs: 600_000 });
		if (update.exitCode !== 0) throw new Error(`apt-get update failed: ${truncate(update.stderr, 2000)}`);
		const installStart = Date.now();
		await guest(
			"apt-get install xvfb mesa",
			"sudo",
			[
				"env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends",
				"xvfb", "xauth", "mesa-utils", "libgl1-mesa-dri", "libglx-mesa0", "libgl1", "curl", "ca-certificates",
			],
			{ timeoutMs: 900_000 },
		);
		report.timings.installMs = Date.now() - installStart;

		const existing = await guest("existing Hangover", "sh", [
			"-c",
			"dpkg-query -W -f='${Package} ${Version}\\n' hangover-wine hangover-wowbox64 hangover-libwow64fex 2>/dev/null || true",
		]);
		const hangoverInstalled = /hangover-wowbox64/.test(existing.stdout);
		report.hangover.reused = hangoverInstalled;
		if (hangoverInstalled) {
			console.log("  Hangover already installed in the persistent profile; skipping download");
			report.hangover.packages = existing.stdout.trim();
		}

		if (!hangoverInstalled) {
		const tarball = await guest("download Hangover", "sh", [
			"-c",
			`cd /tmp && curl -fsSL --max-time 900 -o hangover.tar '${HANGOVER.url}' && stat -c %s hangover.tar && sha256sum hangover.tar`,
		], { timeoutMs: 1_200_000 });
		report.hangover.download = tarball.stdout.trim();
		report.hangover.sha256Ok = tarball.stdout.includes(HANGOVER.sha256);
		report.hangover.bytesOk = tarball.stdout.includes(String(HANGOVER.bytes));
		if (!report.hangover.sha256Ok) {
			report.gate = "blocked";
			report.blocker = `Hangover tarball verification failed: ${truncate(tarball.stdout + tarball.stderr, 800)}`;
			throw new Error(report.blocker);
		}

		const debs = await guest("install Hangover", "sh", [
			"-c",
			"cd /tmp && mkdir -p hangover && tar -xf hangover.tar -C hangover && cd hangover && sudo dpkg -i *.deb 2>&1 | tail -5; dpkg-query -W -f='${Package} ${Version}\\n' hangover-wine hangover-wowbox64 hangover-libwow64fex",
		], { timeoutMs: 900_000 });
		report.hangover.packages = debs.stdout.trim();
		if (!/hangover-wowbox64/.test(debs.stdout)) throw new Error(`Hangover install failed: ${truncate(debs.stderr, 1500)}`);
		}

		const wineVersion = await guest("wine --version", "wine", ["--version"], { env: wineEnv() });
		report.guest.wine = (wineVersion.stdout || wineVersion.stderr).trim();

		// A cold Box64 wineboot on slow hardware can exceed the default
		// 10 minutes; allow a longer budget for the cold-run case.
		const winebootTimeoutMs = Number(process.env.WM_WINEBOOT_TIMEOUT_MS ?? 600_000);
		const prefixState = await guest("prefix state", "sh", [
			"-c",
			`test -f ${PREFIX}/system.reg && test -f "${PREFIX}/drive_c/windows/system32/kernel32.dll" && echo PREFIX_OK || echo PREFIX_BROKEN`,
		]);
		const prefixStart = Date.now();
		if (/^PREFIX_OK$/m.test(prefixState.stdout)) {
			report.guest.prefix = { skipped: true, reason: "system.reg and kernel32.dll are present" };
			report.timings.prefixMs = 0;
			console.log("  wineboot skipped: the persistent prefix is initialized");
		} else {
			if (/^PREFIX_BROKEN$/m.test(prefixState.stdout)) {
				console.log("  persisted prefix is incomplete; removing it before wineboot");
				await guest("reset broken prefix", "sh", ["-c", `rm -rf ${PREFIX}`], { user: "user" });
			}
			const wineboot = await guest("wineboot -u", "wineboot", ["-u"], { user: "user", env: wineEnv(), timeoutMs: winebootTimeoutMs });
			report.timings.prefixMs = Date.now() - prefixStart;
			report.guest.prefix = { exitCode: wineboot.exitCode, ms: report.timings.prefixMs, stderr: wineboot.stderr };
		}
		const prefixProbe = await guest("prefix probe", "sh", ["-c", `test -d ${PREFIX} && echo prefix-dir-ok; du -sh ${PREFIX}`]);
		if (!/prefix-dir-ok/.test(prefixProbe.stdout)) throw new Error(`wine prefix missing: ${truncate(prefixProbe.stdout, 500)}`);

		const displayStart = Date.now();
		await guest("start Xvfb", "sh", [
			"-c",
			`pkill -x Xvfb >/dev/null 2>&1 || true; nohup Xvfb ${DISPLAY} -screen 0 320x240x24 -nolisten tcp -ac -noreset >/tmp/xvfb.log 2>&1 & echo $!; sleep 1`,
		]);
		report.timings.displayMs = Date.now() - displayStart;

		await page.evaluate(({ data, name }) => {
			const binary = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			(window as any).__webmachine.workFs.writeFile(`/${name}`, binary);
		}, { data: bytes.toString("base64"), name: SAMPLE });
		const copy = await guest("install fixture", "sh", [
			"-c",
			`cp /mnt/work/${SAMPLE} /home/user/${SAMPLE} && chmod 0755 /home/user/${SAMPLE} && sha256sum /home/user/${SAMPLE}`,
		]);
		report.fixture.installed = copy.stdout.trim();

		const diagnostic = await guest(`wine ${SAMPLE} +d3d`, "wine", [`/home/user/${SAMPLE}`], {
			user: "user",
			env: wineEnv({ WINEDEBUG: "+d3d" }),
			timeoutMs: 900_000,
			extract: 'wined3d_adapter_init_gl_caps GL_RENDERER: "([^"]+)"',
		});
		report.guest.wined3dRenderer = diagnostic.extract;
		console.log(`  wined3d GL renderer: ${report.guest.wined3dRenderer ?? "(none)"}`);

		report.guest.hostGl = await page.evaluate(() => (window as any).__webmachine.machine.gl);
		const run = await guest(`wine ${SAMPLE}`, "wine", [`/home/user/${SAMPLE}`], {
			user: "user",
			env: wineEnv(),
			timeoutMs: 900_000,
		});
		const parsed = parseSample(run);
		report.sample = { ...parsed, stdout: run.stdout, stderr: run.stderr };
		console.log(
			`  D3D9 ${parsed.ok ? "OK" : "FAIL"}: present=0x${parsed.present} inside=${parsed.inside?.join(",")} outside=${parsed.outside?.join(",")} fnv=${parsed.nonzero?.hash} ${run.ms} ms`,
		);

		if (!parsed.ok) {
			report.gate = "blocked";
			report.blocker = `i386 D3D9 sample did not pass over virgl (exit ${run.exitCode}, present 0x${parsed.present})`;
			throw new Error(report.blocker);
		}
		if (!/virgl/i.test(report.guest.wined3dRenderer ?? "")) {
			report.gate = "blocked";
			report.blocker = `the sample passed but wined3d reported "${report.guest.wined3dRenderer}", not virgl`;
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
