#!/usr/bin/env node
/**
 * wm — the WebMachine CLI.
 *
 *   wm info
 *   wm boot [--mem 256] [--jit 0] [--distro ./alpine.erofs] [-- command args...]
 *   wm boot --image machine.wmi [-- command args...]
 *   wm image create --name NAME --distro ./alpine.erofs --out machine.wmi
 *   wm image inspect machine.wmi
 *
 * Without a command `wm boot` gives an interactive console on stdin/stdout.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import {
	WebMachine,
	VERSION,
	createWmiManifest,
	parseWmiManifest,
	serializeWmiManifest,
	type WmiLayer,
	type WmiManifest,
} from "@wirtualize/webmachine";
import { checkSupport } from "unkernel";

const require = createRequire(import.meta.url);
const unkernelVersion = (require("unkernel/package.json") as { version: string }).version;

const HELP = `wm ${VERSION} — Wirtualize WebMachine

Usage:
  wm info                       Show backend support and capabilities
  wm boot [options] [-- cmd]    Boot Linux; run a command or open a console
  wm image create [options]     Write a portable .wmi machine definition
  wm image inspect <file.wmi>   Validate an image and its layer hashes
  wm --version                  Print the version

Boot options:
  --mem <MiB>                   Guest RAM (default 256; image value if --image)
  --jit <0|1>                   aarch64 JIT tier (default 1)
  --distro <path>               Alpine/Debian erofs image (default base shell)
  --image <file.wmi>            Boot from a machine definition
  --quiet                       Do not echo the guest console

Image create options:
  --name <name>                 Machine name (default: output basename)
  --distro <path>               Distro layer to hash and reference
  --out <file.wmi>              Output manifest (required)
  --mem <MiB>                   Guest RAM recorded in the manifest
  --cpus <n>                    CPUs recorded in the manifest

Examples:
  wm boot -- uname -a
  wm boot --mem 512 -- sh -c 'cat /etc/os-release'
  wm image create --name alpine-dev --distro ./alpine.erofs --out alpine.wmi
  wm boot --image alpine.wmi -- uname -m
`;

interface Parsed {
	flags: Map<string, string>;
	command: string[];
}

function parse(args: string[]): Parsed {
	const flags = new Map<string, string>();
	const command: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--") {
			command.push(...args.slice(index + 1));
			break;
		}
		if (!arg.startsWith("--")) {
			command.push(arg);
			continue;
		}
		const [key, inline] = arg.slice(2).split("=", 2);
		if (inline !== undefined) {
			flags.set(key!, inline);
		} else {
			const next = args[index + 1];
			if (next !== undefined && !next.startsWith("--")) {
				flags.set(key!, next);
				index++;
			} else {
				flags.set(key!, "true");
			}
		}
	}
	return { flags, command };
}

async function sha256File(path: string): Promise<string> {
	return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function info(): Promise<void> {
	const support = await checkSupport();
	console.log(
		JSON.stringify(
			{
				name: "Wirtualize WebMachine",
				version: VERSION,
				node: process.version,
				backend: "unkernel",
				guestArch: "aarch64",
				kernelExecution: "compiled-wasm",
				userExecution: "emulated-jit",
				support,
			},
			null,
			2,
		),
	);
}

interface BootRequest {
	memoryMiB: number;
	jit: boolean;
	distro?: string;
	cpus?: number;
	kernelUrl?: string;
	quiet: boolean;
}

async function runMachine(request: BootRequest, command: string[]): Promise<number> {
	const machine = await WebMachine.boot({
		memoryMiB: request.memoryMiB,
		jit: request.jit,
		...(request.distro ? { distroUrl: request.distro } : {}),
		...(request.cpus && request.cpus > 1 ? { cpus: request.cpus } : {}),
		...(request.kernelUrl ? { kernelUrl: request.kernelUrl } : {}),
	});
	if (!request.quiet) machine.onOutput((text) => process.stdout.write(text));

	if (command.length > 0) {
		const [file, ...args] = command;
		const result = await machine.exec(file!, args);
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		await machine.stop().catch(() => undefined);
		return result.exitCode ?? 1;
	}

	const onData = (chunk: Buffer) => machine.write(chunk);
	process.stdin.on("data", onData);
	process.stdin.resume();
	const onSignal = () => void machine.shutdown().catch(() => machine.stop().catch(() => undefined));
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const exit = await machine.exited;
		return exit.code;
	} finally {
		process.stdin.off("data", onData);
		process.stdin.pause();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

async function boot(parsed: Parsed): Promise<number> {
	const image = parsed.flags.get("image");
	if (image) return bootImage(image, parsed);

	const memoryMiB = Number(parsed.flags.get("mem") ?? 256);
	const distro = parsed.flags.get("distro");
	if (distro) {
		const exists = await stat(distro).catch(() => undefined);
		if (!exists?.isFile()) {
			console.error(`wm: distro image not found: ${distro}`);
			return 2;
		}
	}
	return runMachine(
		{ memoryMiB, jit: parsed.flags.get("jit") !== "0", ...(distro ? { distro } : {}), quiet: parsed.flags.get("quiet") === "true" },
		parsed.command,
	);
}

interface LayerCheck {
	layer: WmiLayer;
	path?: string;
	ok: boolean;
	problem?: string;
}

async function verifyLayers(manifest: WmiManifest, manifestPath: string): Promise<LayerCheck[]> {
	const base = dirname(resolve(manifestPath));
	const checks: LayerCheck[] = [];
	for (const layer of manifest.layers) {
		if (layer.path.startsWith("http://") || layer.path.startsWith("https://")) {
			checks.push({ layer, path: layer.path, ok: true });
			continue;
		}
		const path = resolve(base, layer.path);
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile()) {
			checks.push({ layer, path, ok: false, problem: "missing" });
			continue;
		}
		if (layer.size !== undefined && info.size !== layer.size) {
			checks.push({ layer, path, ok: false, problem: `size ${info.size}, expected ${layer.size}` });
			continue;
		}
		if (layer.sha256) {
			const digest = await sha256File(path);
			if (digest !== layer.sha256) {
				checks.push({ layer, path, ok: false, problem: `sha256 ${digest}, expected ${layer.sha256}` });
				continue;
			}
		}
		checks.push({ layer, path, ok: true });
	}
	return checks;
}

async function bootImage(imagePath: string, parsed: Parsed): Promise<number> {
	const file = resolve(imagePath);
	const manifest = parseWmiManifest(await readFile(file, "utf8"));
	const checks = await verifyLayers(manifest, file);
	const failed = checks.filter((check) => !check.ok);
	if (failed.length > 0) {
		for (const check of failed) console.error(`wm: layer ${check.layer.role} ${check.layer.path}: ${check.problem}`);
		return 2;
	}
	const distro = checks.find((check) => check.layer.role === "distro" && check.path)?.path;
	const kernel = checks.find((check) => check.layer.role === "kernel" && check.path)?.path;
	const memory = Number(parsed.flags.get("mem") ?? manifest.machine.memoryMiB);
	const cpus = manifest.machine.cpus ?? 1;
	if (manifest.machine.network && manifest.machine.network !== "none") {
		console.error("wm: this image requests networking; wm boot cannot supply a relay yet");
		return 2;
	}
	return runMachine(
		{
			memoryMiB: memory,
			jit: parsed.flags.get("jit") !== "0",
			...(distro ? { distro } : {}),
			...(cpus > 1 ? { cpus } : {}),
			...(kernel ? { kernelUrl: kernel } : {}),
			quiet: parsed.flags.get("quiet") === "true",
		},
		parsed.command,
	);
}

async function imageCreate(parsed: Parsed): Promise<number> {
	const out = parsed.flags.get("out");
	if (!out) {
		console.error("wm: image create needs --out <file.wmi>");
		return 2;
	}
	const output = out.endsWith(".wmi") ? out : `${out}.wmi`;
	const name = parsed.flags.get("name") ?? basename(output).replace(/\.wmi$/, "");
	const distro = parsed.flags.get("distro");
	const memoryMiB = Number(parsed.flags.get("mem") ?? 256);
	const cpus = Number(parsed.flags.get("cpus") ?? 1);

	const layers: WmiLayer[] = [];
	if (distro) {
		const info = await stat(distro).catch(() => undefined);
		if (!info?.isFile()) {
			console.error(`wm: distro image not found: ${distro}`);
			return 2;
		}
		const outputDir = dirname(resolve(output));
		const source = resolve(distro);
		const sourceHash = await sha256File(source);
		// A .wmi references its layers by relative path. If the source is not
		// already beside the manifest, copy it into a sidecar layer, but never
		// overwrite different bytes in an existing image directory.
		const layerPath = join(outputDir, basename(distro));
		if (source !== layerPath) {
			await mkdir(outputDir, { recursive: true });
			const existing = await stat(layerPath).catch(() => undefined);
			if (existing?.isFile()) {
				const existingHash = await sha256File(layerPath);
				if (existingHash !== sourceHash) {
					console.error(`wm: refusing to overwrite ${layerPath} with different contents`);
					return 2;
				}
			} else {
				await copyFile(source, layerPath);
			}
		}
		layers.push({
			role: "distro",
			path: relative(outputDir, layerPath),
			size: info.size,
			sha256: sourceHash,
			description: basename(distro),
		});
	}

	const manifest = createWmiManifest({
		name,
		machine: {
			backend: "unkernel",
			arch: "aarch64",
			memoryMiB,
			cpus,
			display: { width: 640, height: 480 },
			network: "none",
			persistence: false,
		},
		layers,
		kernel: { package: "unkernel", version: unkernelVersion, ...(cpus > 1 ? { smp: true } : {}) },
		provenance: {
			generator: `wm ${VERSION}`,
			license: "MIT (WebMachine); see THIRD_PARTY_NOTICES.md",
		},
	});

	await mkdir(dirname(resolve(output)), { recursive: true });
	await writeFile(output, serializeWmiManifest(manifest));
	console.log(
		JSON.stringify(
			{
				written: output,
				name: manifest.name,
				layers: manifest.layers.map((layer) => ({ role: layer.role, path: layer.path, size: layer.size, sha256: layer.sha256 })),
			},
			null,
			2,
		),
	);
	return 0;
}

async function imageInspect(parsed: Parsed): Promise<number> {
	const file = parsed.command[0];
	if (!file) {
		console.error("wm: image inspect needs a .wmi file");
		return 2;
	}
	const manifest = parseWmiManifest(await readFile(file, "utf8"));
	const checks = parsed.flags.get("no-verify") === "true" ? [] : await verifyLayers(manifest, file);
	const ok = checks.every((check) => check.ok);
	console.log(JSON.stringify({ file, manifest, verification: checks, ok }, null, 2));
	if (!ok) {
		for (const check of checks.filter((entry) => !entry.ok)) {
			console.error(`wm: layer ${check.layer.role} ${check.layer.path}: ${check.problem}`);
		}
	}
	return ok ? 0 : 1;
}

async function image(args: string[]): Promise<number> {
	const [subcommand, ...rest] = args;
	switch (subcommand) {
		case "create":
			return imageCreate(parse(rest));
		case "inspect":
			return imageInspect(parse(rest));
		case undefined:
		case "help":
			console.log(HELP);
			return subcommand === undefined ? 1 : 0;
		default:
			console.error(`wm: unknown image command: ${subcommand}`);
			return 2;
	}
}

async function main(): Promise<number> {
	const [command, ...rest] = process.argv.slice(2);
	switch (command) {
		case "info":
			await info();
			return 0;
		case "boot":
			return boot(parse(rest));
		case "image":
			return image(rest);
		case "--version":
		case "-v":
		case "version":
			console.log(VERSION);
			return 0;
		case "--help":
		case "-h":
		case "help":
		case undefined:
			console.log(HELP);
			return command === undefined ? 1 : 0;
		default:
			console.error(`wm: unknown command: ${command}\n`);
			console.log(HELP);
			return 2;
	}
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
