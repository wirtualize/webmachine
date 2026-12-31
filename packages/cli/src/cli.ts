#!/usr/bin/env node
/**
 * wm — the WebMachine CLI.
 *
 *   wm info
 *   wm boot [--mem 256] [--jit 0] [--distro ./alpine.erofs] [-- command args...]
 *   wm boot --image machine.wmi [-- command args...]
 *   wm image create --name NAME --distro ./alpine.erofs --out machine.wmi
 *   wm image pack machine.wmi --out machine.wmi.gz
 *   wm image inspect machine.wmi[.gz]
 *   wm image keygen --out ./keys
 *   wm image sign machine.wmi[.gz] --key ./keys/private.pkcs8 | generate
 *   wm image verify machine.wmi[.gz] --key ./keys/public.spki
 *   wm image verify machine.wmi[.gz] --trusted [--keyring ./trust]
 *   wm image unpack machine.wmi.gz --out ./dir [--force] [--require-trusted]
 *   wm key trust <name> <public.spki|public.pem> [--expires <ISO>] [--force] [--keyring ./trust]
 *   wm key revoke <name> [--reason <text>] [--keyring ./trust]
 *   wm key rotate <old> <new> <new-public-key> --old-private-key <pkcs8> [--revoke-old]
 *   wm key untrust <name>
 *   wm key list
 *   wm key export [--out <bundle.json>] [--force]
 *   wm key import <bundle.json> [--dry-run] [--trust <fp,…>] [--extend <fp,…>] [--rename <fp>=<name>,…]
 *
 * `wm image pack` writes a single-file gzip+ustar container; `inspect`,
 * `unpack` and `boot --image` accept both containers and plain JSON manifests.
 * A manifest may carry an Ed25519 signature; a present signature is verified
 * by inspect, unpack, boot and the browser loader. Unsigned images keep
 * working. A signature embedded in the manifest does not identify the author,
 * so `wm key trust` pins named public keys and `verify --trusted` (or
 * `--require-trusted` on unpack/boot) matches the signer against that keyring.
 * Trusted keys may carry an expiry, may be revoked (a durable tombstone) and
 * may be rotated to a successor the old key signed; an expired or revoked key
 * keeps its signature valid but no longer satisfies trust. `wm key export` and
 * `import` move the keyring to and from another machine or the browser as a
 * trust bundle (ADR-0017): importing can only reduce trust on its own.
 * Without a command `wm boot` gives an interactive console on stdin/stdout.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, mkdtempSync, rmSync } from "node:fs";
import {
	access,
	copyFile,
	lstat,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import {
	WebMachine,
	VERSION,
	createTrustBundle,
	createWmiManifest,
	generateEd25519KeyPair,
	importEd25519PrivateKey,
	parseTrustBundle,
	parseWmiManifest,
	planTrustImport,
	serializeWmiManifest,
	signWmiManifest,
	verifyWmiManifestSignature,
	decodeBase64,
	encodeBase64,
	TRUST_BUNDLE_MAX_BYTES,
	type TrustImportPlan,
	type TrustRecord,
	type WmiLayer,
	type WmiManifest,
} from "@wirtualize/webmachine";
import { checkSupport } from "unkernel";
import {
	isContainer,
	openContainer,
	packContainer,
	sha256Bytes,
	type OpenedContainer,
} from "./container.js";
import { loadPublicKey, loadSigningKey, writeKeyPair, type KeyFiles, type SigningKey } from "./keys.js";
import {
	applyTrustWrites,
	assertKeyringName,
	findTrustedKeyStatus,
	keyringDirectory,
	keyStatus,
	listTrustedKeys,
	nowMilliseconds,
	normalizeExpiresAt,
	publicKeyFingerprint,
	readPublicKeyArgument,
	revokeKey,
	rotateKey,
	trustKey,
	untrustKey,
	verifyRotation,
	type TrustedKey,
} from "./trust.js";

const require = createRequire(import.meta.url);
const unkernelVersion = (require("unkernel/package.json") as { version: string }).version;

const HELP = `wm ${VERSION} — Wirtualize WebMachine

Usage:
  wm info                       Show backend support and capabilities
  wm doctor                     Check runtime support and optional assets
  wm boot [options] [-- cmd]    Boot Linux; run a command or open a console
  wm image create [options]     Write a portable .wmi machine definition
  wm image pack <file> --out <file.wmi>
                                Pack a manifest and its layers into one file
  wm image inspect <file.wmi>   Validate an image and its layer hashes
  wm image keygen --out <dir>   Write an Ed25519 keypair (public.spki/private.pkcs8)
  wm image sign <file.wmi> --key <private.pkcs8|generate>
                                Sign a manifest or packed container
  wm image verify <file.wmi> --key <public.spki>
  wm image verify <file.wmi> --trusted [--keyring <dir>]
                                Check a signature against a key or the keyring
  wm image unpack <file.wmi> --out <dir> [--force] [--require-trusted]
                                Extract a packed container safely
  wm key trust <name> <key>     Trust a named Ed25519 public key (SPKI or PEM)
                                (--expires <ISO> records an expiry)
  wm key revoke <name>          Revoke a trusted key (durable tombstone)
  wm key rotate <old> <new> <key>
                                Rotate to a successor the old key signed
  wm key untrust <name>         Remove trust (exported as a revocation)
  wm key list                   List keys, fingerprints and status
  wm key export [--out <file>]  Write a trust bundle of public keys
  wm key import <file>          Merge a trust bundle (see --dry-run)
  wm --version                  Print the version

Boot options:
  --mem <MiB>                   Guest RAM (default 256; image value if --image)
  --jit <0|1>                   aarch64 JIT tier (default 1)
  --distro <path>               Alpine/Debian erofs image (default base shell)
  --image <file.wmi>            Boot from a manifest or packed container
  --require-trusted             Refuse an unsigned or untrusted image
  --keyring <dir>               Trust store used by --require-trusted
  --quiet                       Do not echo the guest console

Image create options:
  --name <name>                 Machine name (default: output basename)
  --distro <path>               Distro layer to hash and reference
  --out <file.wmi>              Output manifest (required)
  --mem <MiB>                   Guest RAM recorded in the manifest
  --cpus <n>                    CPUs recorded in the manifest

Image pack options:
  --out <file.wmi>              Output single-file container (required)

Image keygen options:
  --out <dir>                   Output directory (required)
  --force                       Overwrite existing key files

Image sign options:
  --key <path|generate>         PKCS#8 private key, or "generate" for a new pair
  --key-out <dir>               Generated key directory (default: <file>.keys)
  --force                       Overwrite existing generated key files

Image verify options:
  --key <path>                  Trusted SPKI/PEM public key to pin
  --trusted                     Require a signer in the trust store
  --keyring <dir>               Trust store directory (default: $WM_KEYRING,
                                else $XDG_CONFIG_HOME/webmachine/trust,
                                else ~/.config/webmachine/trust)

Image unpack options:
  --out <dir>                   Output directory (required)
  --force                       Overwrite existing regular files
  --require-trusted             Refuse an unsigned or untrusted image
  --keyring <dir>               Trust store directory (as above)

Key commands:
  wm key trust <name> <key>     Add an Ed25519 SPKI/PEM public key; --force
                                replaces an existing name; --expires <ISO>
                                records an expiry
  wm key revoke <name>          Mark the key revoked (durable tombstone)
  wm key rotate <old> <new> <key>
                                Trust <new> with a rotation record signed by
                                <old> (needs --old-private-key <pkcs8>);
                                --revoke-old also revokes the old key
  wm key untrust <name>         Remove trust; the removal is exported as a
                                revocation so other machines stop trusting it
  wm key list                   Print names, fingerprints, status and path
  wm key export                 Write the keyring as a trust bundle to stdout,
                                or to --out <file> (--force replaces it)
  wm key import <bundle>        Merge a bundle. Revocations and earlier
                                expiries apply; everything else must be named:
                                --trust <fingerprint,…>   trust these new keys
                                --extend <fingerprint,…>  accept later expiries
                                --rename <fp>=<name>,…    resolve name conflicts
                                --dry-run                 change nothing
                                Exit 3: applied, but some items still wait

Examples:
  wm boot -- uname -a
  wm boot --mem 512 -- sh -c 'cat /etc/os-release'
  wm image create --name alpine-dev --distro ./alpine.erofs --out alpine.wmi
  wm image pack alpine.wmi --out alpine-dev.wmi
  wm image keygen --out ./keys
  wm image sign alpine-dev.wmi --key ./keys/private.pkcs8
  wm image verify alpine-dev.wmi --key ./keys/public.spki
  wm key trust alpine-maintainers ./keys/public.spki
  wm image verify alpine-dev.wmi --trusted
  wm image inspect alpine-dev.wmi
  wm image unpack alpine-dev.wmi --out ./alpine-dev
  wm boot --image alpine-dev.wmi -- uname -m
`;

interface Parsed {
	flags: Map<string, string>;
	/** Every value of each flag, for the ones that may repeat. */
	values: Map<string, string[]>;
	command: string[];
}

function parse(args: string[]): Parsed {
	const flags = new Map<string, string>();
	const values = new Map<string, string[]>();
	const set = (key: string, value: string): void => {
		flags.set(key, value);
		values.set(key, [...(values.get(key) ?? []), value]);
	};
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
			set(key!, inline);
		} else {
			const next = args[index + 1];
			if (next !== undefined && !next.startsWith("--")) {
				set(key!, next);
				index++;
			} else {
				set(key!, "true");
			}
		}
	}
	return { flags, values, command };
}

/**
 * Make an attacker-controlled path or URL safe to print on a terminal. C0/C1
 * controls (including ESC) become visible `\xNN` text; printable characters are
 * unchanged so ordinary paths stay readable.
 */
function safeText(value: string): string {
	let out = "";
	for (const char of value) {
		const code = char.codePointAt(0)!;
		if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
			out += `\\x${code.toString(16).padStart(2, "0")}`;
		} else {
			out += char;
		}
	}
	return out;
}

/**
 * Temporary directories created by boot/remote-layer handling. Normal paths
 * remove them with `finally`; the exit hook and signal wrapper cover process
 * exits and SIGINT/SIGTERM so a private `wm-wmi-*` tree is never orphaned.
 */
const trackedTemporaryDirectories = new Set<string>();
let temporaryExitHookInstalled = false;

/**
 * Create a private temp directory that is already registered for cleanup.
 * Synchronous on purpose: with `await mkdtemp()` a SIGINT/SIGTERM handled
 * while the call was pending ran cleanup before the path was known, and left
 * the directory behind.
 */
function createTemporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "wm-wmi-"));
	trackTemporaryDirectory(directory);
	return directory;
}

function trackTemporaryDirectory(directory: string): void {
	trackedTemporaryDirectories.add(directory);
	if (temporaryExitHookInstalled) return;
	temporaryExitHookInstalled = true;
	process.once("exit", cleanupTrackedTemporaries);
}

/**
 * Remove a tracked directory. It stays registered until it is gone, so a signal
 * that arrives while the removal is pending still cleans it up.
 */
async function removeTemporaryDirectory(directory: string): Promise<void> {
	await rm(directory, { recursive: true, force: true }).catch(() => undefined);
	trackedTemporaryDirectories.delete(directory);
}

function cleanupTrackedTemporaries(): void {
	for (const directory of trackedTemporaryDirectories) {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch {
			// Best effort: a removal failure must not mask the original outcome.
		}
	}
	trackedTemporaryDirectories.clear();
}

/**
 * Run `work` with signal handlers that remove tracked temp directories before
 * re-delivering SIGINT/SIGTERM with the default action, preserving 130/143.
 * Used for non-interactive `wm boot --image ... -- cmd`, where no other
 * handler keeps the process alive.
 */
function withSignalCleanup<T>(work: () => Promise<T>): Promise<T> {
	let fired = false;
	const onSignal = (signal: NodeJS.Signals): void => {
		if (fired) return;
		fired = true;
		cleanupTrackedTemporaries();
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		process.kill(process.pid, signal);
	};
	const onSigint = (): void => onSignal("SIGINT");
	const onSigterm = (): void => onSignal("SIGTERM");
	process.once("SIGINT", onSigint);
	process.once("SIGTERM", onSigterm);
	return work().finally(() => {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
	});
}

interface FileDigest {
	size: number;
	sha256: string;
}

/**
 * Hash a file while streaming. When `maxBytes` is given (the manifest's
 * declared size), reading stops as soon as the file grows past it: the whole
 * layer is never buffered and a growing file cannot make verification race
 * ahead of the bound.
 */
async function hashFileBounded(path: string, maxBytes?: number): Promise<FileDigest> {
	const handle = await open(path, "r");
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error(`not a regular file: ${safeText(path)}`);
		if (maxBytes !== undefined && info.size > maxBytes) {
			throw new Error(`size ${info.size}, expected ${maxBytes}`);
		}
		const hash = createHash("sha256");
		let size = 0;
		for await (const chunk of handle.createReadStream({ autoClose: false })) {
			const bytes = chunk as Buffer;
			size += bytes.byteLength;
			if (maxBytes !== undefined && size > maxBytes) {
				throw new Error(`size exceeds the declared ${maxBytes} bytes`);
			}
			hash.update(bytes);
		}
		return { size, sha256: hash.digest("hex") };
	} finally {
		await handle.close();
	}
}

function isRemoteLayer(path: string): boolean {
	return path.startsWith("http://") || path.startsWith("https://");
}

/** Write a file by creating a sibling temp file and renaming it into place. */
async function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
	const directory = dirname(resolve(path));
	await mkdir(directory, { recursive: true });
	const temporary = join(directory, `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
	try {
		await writeFile(temporary, data, { flag: "wx", mode });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

function requireHttpUrl(value: string): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`remote layer is not a valid URL: ${safeText(value)}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`refusing non-http(s) remote layer: ${safeText(value)}`);
	}
	return url;
}

const MAX_REMOTE_REDIRECTS = 5;

/**
 * Download a remote layer into a private destination file, verifying the
 * declared size and SHA-256 while the bytes stream. Redirects are followed
 * manually and only to http(s); the verified file is what the caller boots, so
 * the URL is never fetched a second time.
 */
async function downloadRemoteLayer(urlText: string, expected: { size: number; sha256: string }, destination: string): Promise<void> {
	let current = requireHttpUrl(urlText);
	let response: Response | undefined;
	for (let redirects = 0; ; redirects++) {
		response = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			if (redirects >= MAX_REMOTE_REDIRECTS) {
				await response.body?.cancel();
				throw new Error(`too many redirects for ${safeText(urlText)}`);
			}
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location) throw new Error(`redirect without a Location header for ${safeText(urlText)}`);
			let next: URL;
			try {
				next = new URL(location, current);
			} catch {
				throw new Error(`invalid redirect target for ${safeText(urlText)}`);
			}
			if (next.protocol !== "http:" && next.protocol !== "https:") {
				throw new Error(`refusing redirect to ${safeText(next.protocol)}`);
			}
			current = next;
			continue;
		}
		break;
	}
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error(`GET ${safeText(current.href)} returned ${response.status}`);
	}

	const declared = response.headers.get("content-length");
	if (declared !== null) {
		const length = Number(declared);
		if (!Number.isSafeInteger(length) || length < 0) {
			await response.body.cancel();
			throw new Error(`invalid Content-Length for ${safeText(urlText)}`);
		}
		if (length > expected.size) {
			await response.body.cancel();
			throw new Error(`remote layer is ${length} bytes, expected ${expected.size}`);
		}
	}

	const handle = await open(destination, "wx", 0o600);
	const hash = createHash("sha256");
	let size = 0;
	try {
		const reader = response.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			size += value.byteLength;
			if (size > expected.size) {
				await reader.cancel();
				throw new Error(`remote layer exceeds the declared ${expected.size} bytes`);
			}
			hash.update(value);
			await handle.write(value);
		}
		await handle.sync();
	} catch (error) {
		await handle.close();
		await rm(destination, { force: true }).catch(() => undefined);
		throw error;
	}
	await handle.close();

	const digest = hash.digest("hex");
	if (size !== expected.size) {
		await rm(destination, { force: true }).catch(() => undefined);
		throw new Error(`remote layer size ${size}, expected ${expected.size}`);
	}
	if (digest !== expected.sha256) {
		await rm(destination, { force: true }).catch(() => undefined);
		throw new Error(`remote layer sha256 ${digest}, expected ${expected.sha256}`);
	}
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
				backends: [
					{ id: "unkernel", status: "default", guestArch: "aarch64", execution: "compiled-wasm + aarch64 JIT" },
					{
						id: "v64",
						status: "experimental-browser-only",
						guestArch: "x86_64",
						execution: "full-system emulation",
						package: "@wirtualize/webmachine-v64",
					},
				],
				support,
			},
			null,
			2,
		),
	);
}

interface DoctorCheck {
	name: string;
	ok: boolean;
	required: boolean;
	detail: string;
}

async function fileCheck(root: string, name: string, relative: string, required: boolean, hint: string): Promise<DoctorCheck> {
	try {
		await access(`${root}/${relative}`);
		return { name, ok: true, required, detail: relative };
	} catch {
		return { name, ok: false, required, detail: `${relative} missing; ${hint}` };
	}
}

async function doctor(parsed: Parsed): Promise<number> {
	const root = parsed.flags.get("root") ?? process.cwd();
	const support = await checkSupport();
	const checks: DoctorCheck[] = [
		{
			name: "node",
			ok: Number(process.versions.node.split(".")[0]) >= 24,
			required: true,
			detail: `Node ${process.version}`,
		},
		{
			name: "wasm-support",
			ok: support.ok,
			required: true,
			detail: support.ok ? "JSPI and required wasm features present" : support.problems.join("; "),
		},
		await fileCheck(root, "alpine-image", "apps/web/public/distros/alpine.erofs", false, "run `pnpm setup`"),
		await fileCheck(root, "smp-kernel", "apps/web/public/kernels/unkernel-smp.wasm", false, "run `pnpm setup:smp`"),
		await fileCheck(root, "v64-cache", "experiments/v64/.cache/artifacts.json", false, "run `pnpm setup:v64`"),
		await fileCheck(root, "v64-demo-assets", "apps/web/public/v64/manifest.json", false, "run `pnpm setup:v64-demo`"),
	];
	const failedRequired = checks.filter((check) => check.required && !check.ok);
	const payload = { root, ok: failedRequired.length === 0, checks };
	if (parsed.flags.get("json") === "true") {
		console.log(JSON.stringify(payload, null, 2));
	} else {
		for (const check of checks) {
			console.log(`${check.ok ? "ok  " : check.required ? "FAIL" : "warn"}  ${check.name.padEnd(18)} ${check.detail}`);
		}
		console.log(`\n${payload.ok ? "runtime ready" : "runtime not ready"}`);
	}
	return payload.ok ? 0 : 1;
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
	if (image) {
		// A command boot has no other SIGINT/SIGTERM handler; cleanup must run
		// before the signal terminates the process. Interactive boots keep
		// runMachine's graceful shutdown handler.
		return parsed.command.length > 0 ? withSignalCleanup(() => bootImage(image, parsed)) : bootImage(image, parsed);
	}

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
	/** Local absolute path, or the remote URL for a deferred layer. */
	path?: string;
	ok: boolean;
	problem?: string;
	/** Remote layers are not fetched by inspect; boot downloads them later. */
	remote?: boolean;
	/** True only when the bytes on disk were measured against size and SHA-256. */
	verified: boolean;
	/** Local file actually used for the layer (remote downloads, after boot fetch). */
	file?: string;
}

async function verifyLayers(manifest: WmiManifest, manifestPath: string): Promise<LayerCheck[]> {
	const base = dirname(resolve(manifestPath));
	const checks: LayerCheck[] = [];
	for (const layer of manifest.layers) {
		if (isRemoteLayer(layer.path)) {
			// Inspect writes nothing and performs no network I/O. The layer is
			// structurally addressed but its bytes are deferred to boot, where
			// `boot --image` downloads and verifies them before use.
			checks.push({ layer, path: layer.path, ok: true, remote: true, verified: false });
			continue;
		}
		const path = resolve(base, layer.path);
		const info = await lstat(path).catch(() => undefined);
		if (!info?.isFile()) {
			checks.push({ layer, path, ok: false, verified: false, problem: "missing" });
			continue;
		}
		if (layer.size === undefined || layer.sha256 === undefined) {
			checks.push({ layer, path, ok: false, verified: false, problem: "size and sha256 are required" });
			continue;
		}
		let digest: FileDigest;
		try {
			digest = await hashFileBounded(path, layer.size);
		} catch (error) {
			checks.push({
				layer,
				path,
				ok: false,
				verified: false,
				problem: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (digest.size !== layer.size) {
			checks.push({ layer, path, ok: false, verified: false, problem: `size ${digest.size}, expected ${layer.size}` });
			continue;
		}
		if (digest.sha256 !== layer.sha256) {
			checks.push({ layer, path, ok: false, verified: false, problem: `sha256 ${digest.sha256}, expected ${layer.sha256}` });
			continue;
		}
		checks.push({ layer, path, ok: true, verified: true, file: path });
	}
	return checks;
}

interface SignatureReport {
	present: boolean;
	ok: boolean;
	alg?: "Ed25519";
	publicKey?: string;
	error?: string;
}

/**
 * Verify a manifest's embedded signature, if present. Unsigned manifests are
 * accepted so every pre-signature image keeps working. A signature that is
 * present but does not verify is a hard failure for the caller.
 */
async function signatureReport(manifest: WmiManifest): Promise<SignatureReport> {
	const signature = manifest.provenance?.signature;
	if (!signature) return { present: false, ok: true };
	try {
		await verifyWmiManifestSignature(manifest);
		return { present: true, ok: true, alg: signature.alg, publicKey: signature.publicKey };
	} catch (error) {
		return {
			present: true,
			ok: false,
			alg: signature.alg,
			publicKey: signature.publicKey,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

type TrustKind = "unsigned" | "invalid" | "untrusted" | "expired" | "revoked" | "trusted";

interface TrustReport {
	kind: TrustKind;
	signed: boolean;
	signatureValid: boolean;
	trusted: boolean;
	alg?: "Ed25519";
	publicKey?: string;
	fingerprint?: string;
	name?: string;
	/** ISO expiry recorded for the matched trusted key. */
	expiresAt?: string;
	/** Fingerprint of the key this trusted key was rotated from. */
	rotatedFrom?: string;
	/** ISO instant the matched trusted key was revoked. */
	revokedAt?: string;
	revokedReason?: string;
	error?: string;
}

/**
 * Verify the embedded signature, then match the signing key against the
 * keyring. Unlike `signatureReport`, this distinguishes a signature that is
 * mathematically valid but from an unknown author ("untrusted") from one that
 * does not verify at all ("invalid"), and from a key that is known but no
 * longer satisfies trust ("expired"/"revoked").
 */
async function trustReport(manifest: WmiManifest, directory: string): Promise<TrustReport> {
	const signature = manifest.provenance?.signature;
	if (!signature) {
		return { kind: "unsigned", signed: false, signatureValid: false, trusted: false, error: "image is not signed" };
	}
	try {
		await verifyWmiManifestSignature(manifest);
	} catch (error) {
		return {
			kind: "invalid",
			signed: true,
			signatureValid: false,
			trusted: false,
			alg: signature.alg,
			publicKey: signature.publicKey,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	const embedded = decodeBase64(signature.publicKey, 1024);
	const fingerprint = publicKeyFingerprint(embedded);
	const found = await findTrustedKeyStatus(directory, embedded, nowMilliseconds());
	if (!found) {
		return {
			kind: "untrusted",
			signed: true,
			signatureValid: true,
			trusted: false,
			alg: signature.alg,
			publicKey: signature.publicKey,
			fingerprint,
			error: `signature is valid but the signer is not trusted (fingerprint ${fingerprint}); add it with: wm key trust <name> <public-key>`,
		};
	}
	const match = found.entry;
	// The bytes matched a trusted entry; verify against the keyring copy too so
	// the trust decision never depends on comparing attacker-controlled data.
	try {
		await verifyWmiManifestSignature(manifest, match.publicKeySpki);
	} catch (error) {
		return {
			kind: "invalid",
			signed: true,
			signatureValid: false,
			trusted: false,
			alg: signature.alg,
			publicKey: signature.publicKey,
			fingerprint,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	const status = found.status;
	if (status.state === "revoked") {
		return {
			kind: "revoked",
			signed: true,
			signatureValid: true,
			trusted: false,
			alg: signature.alg,
			publicKey: signature.publicKey,
			fingerprint,
			name: match.name,
			...(match.revokedAt ? { revokedAt: match.revokedAt } : {}),
			...(match.revokedReason ? { revokedReason: match.revokedReason } : {}),
			error: `signature is valid but the signer key "${match.name}" is ${status.reason ?? "revoked"} (fingerprint ${fingerprint})`,
		};
	}
	if (status.state === "expired") {
		return {
			kind: "expired",
			signed: true,
			signatureValid: true,
			trusted: false,
			alg: signature.alg,
			publicKey: signature.publicKey,
			fingerprint,
			name: match.name,
			...(match.expiresAt ? { expiresAt: match.expiresAt } : {}),
			error: `signature is valid but the signer key "${match.name}" ${status.reason ?? "has expired"} (fingerprint ${fingerprint})`,
		};
	}
	return {
		kind: "trusted",
		signed: true,
		signatureValid: true,
		trusted: true,
		alg: signature.alg,
		publicKey: signature.publicKey,
		fingerprint,
		name: match.name,
		...(match.expiresAt ? { expiresAt: match.expiresAt } : {}),
		...(match.rotation ? { rotatedFrom: match.rotation.fromFingerprint } : {}),
	};
}

/** A caller-facing failure line that names the kind of trust failure. */
function trustFailure(report: TrustReport): string {
	if (report.kind === "unsigned") return "wm: image is not signed (--require-trusted needs a signature from a trusted key)";
	if (report.kind === "invalid") return `wm: image signature: ${report.error}`;
	return `wm: image trust: ${report.error}`;
}

function trustRequested(parsed: Parsed): boolean {
	return parsed.flags.get("require-trusted") === "true";
}

async function requireTrustedReport(manifest: WmiManifest, parsed: Parsed): Promise<TrustReport | undefined> {
	if (!trustRequested(parsed)) return undefined;
	return trustReport(manifest, resolve(keyringDirectory(parsed.flags.get("keyring"))));
}

interface ExtractEntry {
	/** Archive-relative path using forward slashes. */
	path: string;
	data: Uint8Array;
}

async function lstatIfExists(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function ensureDirectoryWithin(root: string, target: string): Promise<void> {
	const nested = relative(root, target);
	if (nested === ".." || nested.startsWith(`..${sep}`) || nested.startsWith(sep)) {
		throw new Error(`refusing to write outside ${root}`);
	}
	let current = root;
	for (const segment of nested.split(sep).filter(Boolean)) {
		current = join(current, segment);
		const info = await lstatIfExists(current);
		if (!info) {
			await mkdir(current);
			continue;
		}
		if (info.isSymbolicLink()) throw new Error(`refusing to extract through symlink: ${current}`);
		if (!info.isDirectory()) throw new Error(`refusing to extract into non-directory: ${current}`);
	}
}

/**
 * Extract archive entries below `root`, verifying containment and refusing
 * symlinked parents. Without `force`, existing files are refused with O_EXCL.
 * The final component is opened with O_NOFOLLOW so a symlink cannot redirect
 * the write outside the target tree.
 */
async function extractEntries(root: string, entries: ExtractEntry[], force: boolean): Promise<void> {
	const absoluteRoot = resolve(root);
	await mkdir(absoluteRoot, { recursive: true });
	const realRoot = await realpath(absoluteRoot);
	const planned: Array<{ dest: string; data: Uint8Array }> = [];
	for (const entry of entries) {
		const segments = entry.path.split("/");
		const dest = resolve(realRoot, ...segments);
		if (dest !== realRoot && !dest.startsWith(realRoot + sep)) {
			throw new Error(`refusing to write outside ${realRoot}: ${entry.path}`);
		}
		let parent = realRoot;
		for (const segment of segments.slice(0, -1)) {
			parent = join(parent, segment);
			const info = await lstatIfExists(parent);
			if (!info) break;
			if (info.isSymbolicLink()) throw new Error(`refusing to extract through symlink: ${parent}`);
			if (!info.isDirectory()) throw new Error(`refusing to extract into non-directory: ${parent}`);
		}
		const info = await lstatIfExists(dest);
		if (info) {
			if (info.isSymbolicLink()) throw new Error(`refusing to overwrite symlink: ${dest}`);
			if (info.isDirectory()) throw new Error(`refusing to overwrite directory: ${dest}`);
			if (!force) throw new Error(`target exists: ${dest} (use --force)`);
		}
		planned.push({ dest, data: entry.data });
	}
	for (const { dest, data } of planned) {
		await ensureDirectoryWithin(realRoot, dirname(dest));
		if (!force) {
			const handle = await open(
				dest,
				constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | constants.O_EXCL,
				0o644,
			);
			try {
				await handle.writeFile(data);
			} finally {
				await handle.close();
			}
			continue;
		}
		// With --force, write a fresh file in the destination directory and
		// rename it into place. O_TRUNC would follow an existing hardlink and
		// rewrite the other name(s) of that inode; rename replaces only this
		// directory entry and leaves any linked victim untouched. It also
		// replaces a symlink planted after the lstat check instead of following
		// it.
		const temporary = join(
			dirname(dest),
			`.${basename(dest)}.${randomBytes(8).toString("hex")}.wm-tmp`,
		);
		const handle = await open(
			temporary,
			constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | constants.O_EXCL,
			0o644,
		);
		try {
			await handle.writeFile(data);
			await handle.sync();
		} catch (error) {
			await handle.close();
			await rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
		await handle.close();
		try {
			await rename(temporary, dest);
		} catch (error) {
			await rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
	}
}

function containerEntries(archive: OpenedContainer): ExtractEntry[] {
	return [
		{ path: "manifest.json", data: archive.manifestBytes },
		...archive.layers.map(({ archivePath, data }) => ({ path: archivePath, data })),
	];
}

async function bootContainer(parsed: Parsed, archive: OpenedContainer): Promise<number> {
	const manifest = archive.manifest;
	if (manifest.machine.network && manifest.machine.network !== "none") {
		console.error("wm: this image requests networking; wm boot cannot supply a relay yet");
		return 2;
	}
	// Unkernel opens layer files lazily, so the extracted tree must outlive
	// runMachine(). Remove it on every path, including boot and exec failures.
	const temporary = createTemporaryDirectory();
	try {
		await extractEntries(temporary, containerEntries(archive), true);
		const layerPath = (role: "distro" | "kernel"): string | undefined => {
			const found = archive.layers.find((entry) => entry.layer.role === role);
			return found ? join(temporary, ...found.archivePath.split("/")) : undefined;
		};
		const distro = layerPath("distro");
		const kernel = layerPath("kernel");
		const memory = Number(parsed.flags.get("mem") ?? manifest.machine.memoryMiB);
		const cpus = manifest.machine.cpus ?? 1;
		return await runMachine(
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
	} finally {
		await removeTemporaryDirectory(temporary);
	}
}

async function bootImage(imagePath: string, parsed: Parsed): Promise<number> {
	const file = resolve(imagePath);
	const bytes = await readFile(file);
	if (isContainer(bytes)) {
		let archive: OpenedContainer;
		try {
			archive = openContainer(bytes);
		} catch (error) {
			console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
			return 2;
		}
		const signature = await signatureReport(archive.manifest);
		if (!signature.ok) {
			console.error(`wm: image signature: ${signature.error}`);
			return 2;
		}
		const trust = await requireTrustedReport(archive.manifest, parsed);
		if (trust && !trust.trusted) {
			console.error(trustFailure(trust));
			return 2;
		}
		return bootContainer(parsed, archive);
	}

	const manifest = parseWmiManifest(bytes.toString("utf8"));
	const signature = await signatureReport(manifest);
	if (!signature.ok) {
		console.error(`wm: image signature: ${signature.error}`);
		return 2;
	}
	const trust = await requireTrustedReport(manifest, parsed);
	if (trust && !trust.trusted) {
		console.error(trustFailure(trust));
		return 2;
	}
	const checks = await verifyLayers(manifest, file);
	const failed = checks.filter((check) => !check.ok);
	if (failed.length > 0) {
		for (const check of failed) {
			console.error(
				`wm: layer ${check.layer.role} ${safeText(check.layer.path ?? "")}: ${safeText(check.problem ?? "failed")}`,
			);
		}
		return 2;
	}
	if (manifest.machine.network && manifest.machine.network !== "none") {
		console.error("wm: this image requests networking; wm boot cannot supply a relay yet");
		return 2;
	}

	// Remote layers are fetched into a private temp directory, verified against
	// the signed size/SHA-256 while streaming, and then booted from the local
	// verified file. The URL is never handed to the runtime, so there is no
	// verify-then-refetch window.
	let temporary: string | undefined;
	try {
		const remoteFiles = new Map<string, string>();
		for (let index = 0; index < manifest.layers.length; index++) {
			const layer = manifest.layers[index]!;
			if (!isRemoteLayer(layer.path)) continue;
			temporary ??= createTemporaryDirectory();
			const destination = join(temporary, `layer-${index}.bin`);
			try {
				await downloadRemoteLayer(layer.path, { size: layer.size, sha256: layer.sha256 }, destination);
			} catch (error) {
				console.error(
					`wm: layer ${layer.role} ${safeText(layer.path)}: ${safeText(error instanceof Error ? error.message : String(error))}`,
				);
				return 2;
			}
			remoteFiles.set(layer.path, destination);
		}

		const layerFile = (role: "distro" | "kernel"): string | undefined => {
			const check = checks.find((candidate) => candidate.layer.role === role && candidate.ok);
			if (!check) return undefined;
			if (check.remote) return remoteFiles.get(check.layer.path!);
			return check.file ?? check.path;
		};
		const distro = layerFile("distro");
		const kernel = layerFile("kernel");
		const memory = Number(parsed.flags.get("mem") ?? manifest.machine.memoryMiB);
		const cpus = manifest.machine.cpus ?? 1;
		return await runMachine(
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
	} finally {
		if (temporary) await removeTemporaryDirectory(temporary);
	}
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
		// Never truncate the input: both the exact path and an existing
		// hardlink/symlink that resolves to the same inode are refused.
		const existingOutput = await stat(output).catch(() => undefined);
		if (
			resolve(output) === source ||
			(existingOutput && existingOutput.dev === info.dev && existingOutput.ino === info.ino)
		) {
			console.error(`wm: image create --out ${safeText(output)} would overwrite the --distro input`);
			return 2;
		}
		const sourceDigest = await hashFileBounded(source, info.size);
		// A .wmi references its layers by relative path. If the source is not
		// already beside the manifest, copy it into a sidecar layer, but never
		// overwrite different bytes in an existing image directory.
		const layerPath = join(outputDir, basename(distro));
		if (source !== layerPath) {
			await mkdir(outputDir, { recursive: true });
			const existing = await stat(layerPath).catch(() => undefined);
			if (existing?.isFile()) {
				const existingHash = await hashFileBounded(layerPath);
				if (existingHash.sha256 !== sourceDigest.sha256) {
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
			size: sourceDigest.size,
			sha256: sourceDigest.sha256,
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
	await writeFileAtomic(output, serializeWmiManifest(manifest));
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

async function imageKeygen(parsed: Parsed): Promise<number> {
	const out = parsed.flags.get("out");
	if (!out) {
		console.error("wm: image keygen needs --out <dir>");
		return 2;
	}
	try {
		const pair = await generateEd25519KeyPair();
		const files = await writeKeyPair(resolve(out), pair, parsed.flags.get("force") === "true");
		console.log(
			JSON.stringify(
				{
					written: files,
					alg: "Ed25519",
					publicKey: encodeBase64(pair.publicKeySpki),
				},
				null,
				2,
			),
		);
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}
}

async function imageSign(parsed: Parsed): Promise<number> {
	const file = parsed.command[0];
	const keyArgument = parsed.flags.get("key");
	if (!file || !keyArgument) {
		console.error("wm: image sign needs <file.wmi> --key <private.pkcs8|generate>");
		return 2;
	}
	const target = resolve(file);
	const force = parsed.flags.get("force") === "true";

	let signing: SigningKey;
	let generated: KeyFiles | undefined;
	try {
		if (keyArgument === "generate") {
			const directory = resolve(parsed.flags.get("key-out") ?? `${target}.keys`);
			const pair = await generateEd25519KeyPair();
			generated = await writeKeyPair(directory, pair, force);
			signing = { privateKey: await importEd25519PrivateKey(pair.privateKeyPkcs8), publicKeySpki: pair.publicKeySpki };
		} else {
			signing = await loadSigningKey(keyArgument);
		}
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}

	let bytes: Buffer;
	try {
		bytes = await readFile(target);
	} catch (error) {
		console.error(`wm: cannot read ${target}: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}

	const container = isContainer(bytes);
	try {
		if (container) {
			// Re-pack the already verified archive with a signed manifest. Layer
			// bytes and paths are unchanged, so their hashes still match.
			const archive = openContainer(bytes);
			const signed = await signWmiManifest(archive.manifest, signing.privateKey, signing.publicKeySpki);
			const manifestBytes = Buffer.from(serializeWmiManifest(signed), "utf8");
			const packed = packContainer(
				manifestBytes,
				archive.layers.map(({ layer, data }) => ({ path: layer.path, data })),
			);
			await writeFile(target, packed);
			console.log(
				JSON.stringify(
					{
						signed: target,
						container: true,
						alg: "Ed25519",
						publicKey: signed.provenance?.signature?.publicKey,
						signature: signed.provenance?.signature?.signature,
						...(generated ? { keys: generated } : {}),
					},
					null,
					2,
				),
			);
			return 0;
		}

		const manifest = parseWmiManifest(bytes.toString("utf8"));
		const signed = await signWmiManifest(manifest, signing.privateKey, signing.publicKeySpki);
		await writeFile(target, serializeWmiManifest(signed));
		console.log(
			JSON.stringify(
				{
					signed: target,
					container: false,
					alg: "Ed25519",
					publicKey: signed.provenance?.signature?.publicKey,
					signature: signed.provenance?.signature?.signature,
					...(generated ? { keys: generated } : {}),
				},
				null,
				2,
			),
		);
		return 0;
	} catch (error) {
		console.error(`wm: cannot sign ${target}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

async function imageVerify(parsed: Parsed): Promise<number> {
	const file = parsed.command[0];
	const keyPath = parsed.flags.get("key");
	const trusted = parsed.flags.get("trusted") === "true";
	if (!file || (!keyPath && !trusted)) {
		console.error("wm: image verify needs <file.wmi> --key <public.spki> | --trusted [--keyring <dir>]");
		return 2;
	}
	if (keyPath && trusted) {
		console.error("wm: image verify accepts --key or --trusted, not both");
		return 2;
	}
	let publicKey: Uint8Array | undefined;
	if (keyPath) {
		try {
			publicKey = await loadPublicKey(keyPath);
		} catch (error) {
			console.error(`wm: cannot load public key ${keyPath}: ${error instanceof Error ? error.message : String(error)}`);
			return 2;
		}
	}

	let manifest: WmiManifest;
	let container = false;
	// `image verify` checks the signature only. A container is also fully
	// opened here (which verifies every embedded layer); a sidecar's local and
	// remote layer bytes are not read by this command.
	let layerBytesVerified = false;
	try {
		const bytes = await readFile(file);
		if (isContainer(bytes)) {
			container = true;
			layerBytesVerified = true;
			manifest = openContainer(bytes).manifest;
		} else {
			manifest = parseWmiManifest(bytes.toString("utf8"));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.log(JSON.stringify({ file, signed: false, ok: false, layerBytesVerified: false, error: message }, null, 2));
		console.error(`wm: ${message}`);
		return 1;
	}

	const signature = manifest.provenance?.signature;
	if (!signature) {
		console.log(
			JSON.stringify(
				{ file, container, signed: false, trusted: false, ok: false, layerBytesVerified, error: "image is not signed" },
				null,
				2,
			),
		);
		console.error("wm: image is not signed");
		return 1;
	}

	if (trusted) {
		const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
		const report = await trustReport(manifest, directory);
		if (!report.trusted) {
			console.log(
				JSON.stringify(
					{
						file,
						container,
						signed: true,
						signatureValid: report.signatureValid,
						trusted: false,
						reason: report.kind,
						alg: signature.alg,
						publicKey: signature.publicKey,
						...(report.fingerprint ? { fingerprint: report.fingerprint } : {}),
						...(report.name ? { name: report.name } : {}),
						...(report.expiresAt ? { expiresAt: report.expiresAt } : {}),
						...(report.revokedAt ? { revokedAt: report.revokedAt } : {}),
						...(report.revokedReason ? { revokedReason: report.revokedReason } : {}),
						keyring: directory,
						ok: false,
						layerBytesVerified,
						error: report.error,
					},
					null,
					2,
				),
			);
			console.error(trustFailure(report));
			return 1;
		}
		console.log(
			JSON.stringify(
				{
					file,
					container,
					signed: true,
					signatureValid: true,
					trusted: {
						name: report.name,
						fingerprint: report.fingerprint,
						...(report.expiresAt ? { expiresAt: report.expiresAt } : {}),
						...(report.rotatedFrom ? { rotatedFrom: report.rotatedFrom } : {}),
					},
					reason: "trusted",
					alg: signature.alg,
					publicKey: signature.publicKey,
					keyring: directory,
					ok: true,
					layerBytesVerified,
				},
				null,
				2,
			),
		);
		return 0;
	}

	try {
		await verifyWmiManifestSignature(manifest, publicKey);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.log(
			JSON.stringify(
				{ file, container, signed: true, alg: signature.alg, publicKey: signature.publicKey, ok: false, layerBytesVerified, error: message },
				null,
				2,
			),
		);
		console.error(`wm: image signature: ${message}`);
		return 1;
	}
	console.log(
		JSON.stringify(
			{ file, container, signed: true, alg: signature.alg, publicKey: signature.publicKey, ok: true, layerBytesVerified },
			null,
			2,
		),
	);
	return 0;
}

async function keyTrust(parsed: Parsed): Promise<number> {
	const [name, source] = parsed.command;
	if (!name || !source) {
		console.error("wm: key trust needs <name> <public-key-file-or-pem> [--expires <ISO>]");
		return 2;
	}
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	try {
		const publicKeySpki = await readPublicKeyArgument(source);
		const expiresAt = normalizeExpiresAt(parsed.flags.get("expires"));
		const entry = await trustKey(directory, name, publicKeySpki, parsed.flags.get("force") === "true", {
			...(expiresAt ? { expiresAt } : {}),
		});
		console.log(
			JSON.stringify(
				{
					keyring: directory,
					trusted: {
						name: entry.name,
						fingerprint: entry.fingerprint,
						publicKey: entry.publicKey,
						addedAt: entry.addedAt,
						...keyStatusFields(entry),
					},
				},
				null,
				2,
			),
		);
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}
}

async function keyRevoke(parsed: Parsed): Promise<number> {
	const name = parsed.command[0];
	if (!name) {
		console.error("wm: key revoke needs <name> [--reason <text>]");
		return 2;
	}
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	try {
		const entry = await revokeKey(directory, name, parsed.flags.get("reason"));
		console.log(
			JSON.stringify(
				{
					keyring: directory,
					revoked: {
						name: entry.name,
						fingerprint: entry.fingerprint,
						revokedAt: entry.revokedAt,
						...(entry.revokedReason ? { revokedReason: entry.revokedReason } : {}),
						status: "revoked" as const,
					},
				},
				null,
				2,
			),
		);
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

async function keyRotate(parsed: Parsed): Promise<number> {
	const [oldName, newName, source] = parsed.command;
	const oldPrivateKey = parsed.flags.get("old-private-key");
	if (!oldName || !newName || !source || !oldPrivateKey) {
		console.error("wm: key rotate needs <old-name> <new-name> <new-public-key> --old-private-key <pkcs8>");
		return 2;
	}
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	try {
		const publicKeySpki = await readPublicKeyArgument(source);
		const signing = await loadSigningKey(oldPrivateKey);
		const expiresAt = normalizeExpiresAt(parsed.flags.get("expires"));
		const result = await rotateKey(directory, oldName, newName, publicKeySpki, signing, {
			force: parsed.flags.get("force") === "true",
			revokeOld: parsed.flags.get("revoke-old") === "true",
			...(expiresAt ? { expiresAt } : {}),
			...(parsed.flags.get("reason") ? { reason: parsed.flags.get("reason")! } : {}),
		});
		console.log(
			JSON.stringify(
				{
					keyring: directory,
					rotated: {
						from: {
							name: result.previous.name,
							fingerprint: result.previous.fingerprint,
							rotatedTo: result.previous.rotatedTo,
							...keyStatusFields(result.previous),
						},
						to: {
							name: result.trusted.name,
							fingerprint: result.trusted.fingerprint,
							...(result.trusted.expiresAt ? { expiresAt: result.trusted.expiresAt } : {}),
							rotation: result.trusted.rotation,
						},
					},
				},
				null,
				2,
			),
		);
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}
}

/** Serialize the expiry/revocation state of one entry for JSON output. */
function keyStatusFields(entry: TrustedKey): Record<string, unknown> {
	const status = keyStatus(entry);
	return {
		status: status.state,
		...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
		...(entry.revokedAt ? { revokedAt: entry.revokedAt } : {}),
		...(entry.revokedReason ? { revokedReason: entry.revokedReason } : {}),
	};
}

async function keyUntrust(parsed: Parsed): Promise<number> {
	const name = parsed.command[0];
	if (!name) {
		console.error("wm: key untrust needs <name>");
		return 2;
	}
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	try {
		const removed = await untrustKey(directory, name);
		console.log(JSON.stringify({ keyring: directory, removed: name, file: removed }, null, 2));
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

async function keyList(parsed: Parsed): Promise<number> {
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	try {
		const keys = await listTrustedKeys(directory);
		const byFingerprint = new Map(keys.map((entry) => [entry.fingerprint, entry]));
		const reported = [];
		for (const entry of keys) {
			let rotationVerified: boolean | undefined;
			if (entry.rotation) {
				const old = byFingerprint.get(entry.rotation.fromFingerprint);
				// A rotation chain is verified against the rotated-away key when
				// it is still in the keyring; an absent old key leaves it
				// unverifiable rather than failing the new key's own pin.
				rotationVerified = old ? await verifyRotation(entry.rotation, entry.fingerprint, old.publicKeySpki) : false;
			}
			reported.push({
				name: entry.name,
				alg: "Ed25519" as const,
				fingerprint: entry.fingerprint,
				publicKey: entry.publicKey,
				addedAt: entry.addedAt,
				...keyStatusFields(entry),
				...(entry.rotatedTo ? { rotatedTo: entry.rotatedTo } : {}),
				...(entry.rotation ? { rotation: { ...entry.rotation, verified: rotationVerified } } : {}),
			});
		}
		console.log(JSON.stringify({ keyring: directory, keys: reported }, null, 2));
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/**
 * Refuse misspelt or valued switches before anything is written: a `--dry-run`
 * that swallowed the file name, or `--dryrun`, must not turn into a real import.
 */
function checkFlags(parsed: Parsed, switches: string[], valued: string[]): string | undefined {
	for (const [flag, value] of parsed.flags) {
		if (switches.includes(flag)) {
			if (value !== "true") return `--${flag} takes no value (put the file name first)`;
		} else if (!valued.includes(flag)) {
			return `unknown option --${flag}`;
		} else if (value === "true") {
			return `--${flag} needs a value`;
		}
	}
	return undefined;
}

function listValues(parsed: Parsed, flag: string): string[] {
	return (parsed.values.get(flag) ?? []).flatMap((value) => value.split(",")).filter(Boolean);
}

/** A full fingerprint, or a unique prefix of at least 16 characters, of a key in the bundle. */
function resolveFingerprint(bundle: readonly TrustRecord[], value: string): string {
	const wanted = value.trim().toLowerCase();
	if (!/^[0-9a-f]{16,64}$/.test(wanted)) {
		throw new Error(`"${safeText(value)}" is not a key fingerprint (16 to 64 hex characters)`);
	}
	const matches = bundle.filter((entry) => entry.fingerprint.startsWith(wanted));
	if (matches.length !== 1) {
		throw new Error(`${matches.length === 0 ? "no key" : "more than one key"} in the bundle matches ${wanted}`);
	}
	return matches[0]!.fingerprint;
}

/** Read at most one byte over the bundle limit, from a regular file only. */
async function readBundleFile(path: string): Promise<Buffer> {
	const info = await stat(path);
	if (!info.isFile()) throw new Error(`not a regular file: ${safeText(path)}`);
	if (info.size > TRUST_BUNDLE_MAX_BYTES) {
		throw new Error(`invalid trust bundle: larger than ${TRUST_BUNDLE_MAX_BYTES} bytes`);
	}
	return readFile(path);
}

async function keyExport(parsed: Parsed): Promise<number> {
	const usage = checkFlags(parsed, ["force"], ["out", "keyring"]) ?? (parsed.command.length ? "key export takes no arguments" : undefined);
	if (usage) {
		console.error(`wm: ${usage}`);
		return 2;
	}
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	const out = parsed.flags.get("out");
	try {
		const { text, entries, warnings } = await createTrustBundle(await listTrustedKeys(directory, { includeRemoved: true }));
		for (const warning of warnings) console.error(`wm: warning: ${safeText(warning)}`);
		if (!out) {
			process.stdout.write(text);
			return 0;
		}
		const target = resolve(out);
		if (dirname(target) === directory) {
			throw new Error("refusing to write the bundle into the keyring directory");
		}
		if (parsed.flags.get("force") !== "true" && (await lstatIfExists(target))) {
			throw new Error(`target exists: ${target} (use --force)`);
		}
		// Public keys only, but the list of whom you trust is still private.
		await writeFileAtomic(target, text, 0o600);
		console.log(
			JSON.stringify(
				{
					keyring: directory,
					written: target,
					entries: entries.length,
					revoked: entries.filter((entry) => entry.revokedAt !== undefined).length,
					bytes: Buffer.byteLength(text),
					sha256: sha256Bytes(Buffer.from(text)),
					warnings,
				},
				null,
				2,
			),
		);
		return 0;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/** Exit status 3: the import is incomplete until the user decides the rest. */
const IMPORT_PENDING = 3;

function pendingHint(plan: TrustImportPlan): string[] {
	return plan.items
		.filter((item) => item.status !== "apply")
		.map((item) => {
			const what = `${item.action} "${item.name}" ${item.fingerprint}`;
			if (item.status === "needs-name") return `${what}: the name is taken; --rename ${item.fingerprint}=<name> --trust ${item.fingerprint}`;
			return `${what}: ${item.action === "add" ? "--trust" : "--extend"} ${item.fingerprint}`;
		});
}

async function keyImport(parsed: Parsed): Promise<number> {
	const file = parsed.command[0];
	const usage =
		checkFlags(parsed, ["dry-run"], ["trust", "extend", "rename", "keyring"]) ??
		(parsed.command.length === 1 ? undefined : "key import needs one <bundle.json>");
	if (usage || !file) {
		console.error(`wm: ${usage ?? "key import needs one <bundle.json>"}`);
		return 2;
	}
	const directory = resolve(keyringDirectory(parsed.flags.get("keyring")));
	const dryRun = parsed.flags.get("dry-run") === "true";

	let bytes: Buffer;
	let bundle: TrustRecord[];
	try {
		bytes = await readBundleFile(file);
		bundle = await parseTrustBundle(bytes);
	} catch (error) {
		// Parser messages can quote the file, which is untrusted.
		console.error(`wm: ${safeText(error instanceof Error ? error.message : String(error))}`);
		return 1;
	}

	let trust: string[];
	let extend: string[];
	const rename = new Map<string, string>();
	try {
		trust = listValues(parsed, "trust").map((value) => resolveFingerprint(bundle, value));
		extend = listValues(parsed, "extend").map((value) => resolveFingerprint(bundle, value));
		for (const value of listValues(parsed, "rename")) {
			const separator = value.indexOf("=");
			if (separator < 0) throw new Error(`--rename needs <fingerprint>=<name>, got "${safeText(value)}"`);
			const name = value.slice(separator + 1);
			assertKeyringName(name);
			rename.set(resolveFingerprint(bundle, value.slice(0, separator)), name);
		}
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}

	try {
		const plan = await planTrustImport(await listTrustedKeys(directory), bundle, { trust, extend, rename }, nowMilliseconds());
		if (!dryRun) await applyTrustWrites(directory, plan.writes);
		console.log(
			JSON.stringify(
				{
					keyring: directory,
					bundle: { file: resolve(file), sha256: sha256Bytes(bytes), entries: bundle.length },
					dryRun,
					changes: plan.items,
					notes: plan.notes,
					applied: dryRun ? 0 : plan.items.filter((item) => item.status === "apply").length,
					pending: plan.pending,
				},
				null,
				2,
			),
		);
		if (plan.pending === 0) return 0;
		console.error(`wm: ${plan.pending} change(s) need your decision and were not made:`);
		for (const line of pendingHint(plan)) console.error(`wm:   ${line}`);
		return IMPORT_PENDING;
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

async function key(args: string[]): Promise<number> {
	const [subcommand, ...rest] = args;
	switch (subcommand) {
		case "trust":
			return keyTrust(parse(rest));
		case "revoke":
			return keyRevoke(parse(rest));
		case "rotate":
			return keyRotate(parse(rest));
		case "untrust":
			return keyUntrust(parse(rest));
		case "list":
			return keyList(parse(rest));
		case "export":
			return keyExport(parse(rest));
		case "import":
			return keyImport(parse(rest));
		case undefined:
		case "help":
			console.log(HELP);
			return subcommand === undefined ? 1 : 0;
		default:
			console.error(`wm: unknown key command: ${subcommand}`);
			return 2;
	}
}

async function imageInspect(parsed: Parsed): Promise<number> {
	const file = parsed.command[0];
	if (!file) {
		console.error("wm: image inspect needs a .wmi file");
		return 2;
	}
	const bytes = await readFile(file);
	if (isContainer(bytes)) {
		try {
			const archive = openContainer(bytes);
			const signature = await signatureReport(archive.manifest);
			const entries = archive.entries.map((entry) => ({
				path: entry.path,
				type: "file",
				size: entry.size,
				sha256: sha256Bytes(entry.data),
			}));
			const verification = archive.layers.map(({ layer, archivePath, data }) => ({
				role: layer.role,
				path: layer.path,
				archivePath,
				size: data.byteLength,
				sha256: sha256Bytes(data),
				ok: true,
				verified: true,
			}));
			if (!signature.ok) {
				console.log(
					JSON.stringify(
						{
							file,
							container: true,
							entries,
							manifest: archive.manifest,
							verification,
							layerBytesVerified: true,
							signature,
							ok: false,
						},
						null,
						2,
					),
				);
				console.error(`wm: image signature: ${signature.error}`);
				return 1;
			}
			console.log(
				JSON.stringify(
					{
						file,
						container: true,
						entries,
						manifest: archive.manifest,
						verification,
						layerBytesVerified: true,
						signature,
						ok: true,
					},
					null,
					2,
				),
			);
			return 0;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.log(JSON.stringify({ file, container: true, ok: false, error: message }, null, 2));
			console.error(`wm: ${message}`);
			return 1;
		}
	}

	const manifest = parseWmiManifest(bytes.toString("utf8"));
	// Always verify local layer hashes; `--no-verify` is intentionally not
	// honored. Remote layers are structurally valid here but deferred: inspect
	// performs no network I/O and never claims their bytes were checked.
	const checks = await verifyLayers(manifest, file);
	const signature = await signatureReport(manifest);
	const layerBytesVerified = checks.every((check) => check.verified);
	const ok = checks.every((check) => check.ok) && signature.ok;
	console.log(
		JSON.stringify(
			{ file, container: false, manifest, verification: checks, layerBytesVerified, signature, ok },
			null,
			2,
		),
	);
	if (!ok) {
		if (!signature.ok) console.error(`wm: image signature: ${signature.error}`);
		for (const check of checks.filter((entry) => !entry.ok)) {
			console.error(
				`wm: layer ${check.layer.role} ${safeText(check.layer.path ?? "")}: ${safeText(check.problem ?? "failed")}`,
			);
		}
	}
	return ok ? 0 : 1;
}

async function imagePack(parsed: Parsed): Promise<number> {
	const manifestFile = parsed.command[0];
	const out = parsed.flags.get("out");
	if (!manifestFile || !out) {
		console.error("wm: image pack needs <manifest.wmi> --out <file.wmi>");
		return 2;
	}
	if (resolve(out) === resolve(manifestFile)) {
		throw new Error("image pack --out must differ from the input manifest");
	}
	const manifestBytes = await readFile(manifestFile);
	const manifest = parseWmiManifest(manifestBytes.toString("utf8"));
	const base = dirname(resolve(manifestFile));
	const layers: Array<{ path: string; data: Uint8Array }> = [];
	for (const layer of manifest.layers) {
		if (layer.path.startsWith("http://") || layer.path.startsWith("https://")) {
			throw new Error(`layer ${layer.role} ${layer.path}: remote layers cannot be packed into a container`);
		}
		if (layer.size === undefined || layer.sha256 === undefined) {
			throw new Error(`layer ${layer.role} ${layer.path}: size and sha256 are required to pack a container`);
		}
		const source = resolve(base, layer.path);
		const info = await lstatIfExists(source);
		if (!info?.isFile()) {
			throw new Error(`layer ${layer.role} ${layer.path}: missing or not a regular file (${source})`);
		}
		const data = await readFile(source);
		if (data.byteLength !== layer.size) {
			throw new Error(`layer ${layer.role} ${layer.path}: size ${data.byteLength}, expected ${layer.size}`);
		}
		const digest = sha256Bytes(data);
		if (digest !== layer.sha256) {
			throw new Error(`layer ${layer.role} ${layer.path}: sha256 ${digest}, expected ${layer.sha256}`);
		}
		layers.push({ path: layer.path, data });
	}

	const container = packContainer(manifestBytes, layers);
	await mkdir(dirname(resolve(out)), { recursive: true });
	await writeFile(out, container);
	console.log(
		JSON.stringify(
			{
				written: out,
				container: true,
				entries: [
					{ path: "manifest.json", size: manifestBytes.byteLength, sha256: sha256Bytes(manifestBytes) },
					...layers.map((layer) => ({
						path: `layers/${layer.path}`,
						size: layer.data.byteLength,
						sha256: sha256Bytes(layer.data),
					})),
				],
			},
			null,
			2,
		),
	);
	return 0;
}

async function imageUnpack(parsed: Parsed): Promise<number> {
	const file = parsed.command[0];
	const out = parsed.flags.get("out");
	if (!file || !out) {
		console.error("wm: image unpack needs <file.wmi> --out <dir>");
		return 2;
	}
	const bytes = await readFile(file);
	if (!isContainer(bytes)) {
		console.error("wm: image unpack needs a packed .wmi container (gzip magic not found)");
		return 2;
	}
	let archive: OpenedContainer;
	try {
		archive = openContainer(bytes);
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	const signature = await signatureReport(archive.manifest);
	if (!signature.ok) {
		console.error(`wm: image signature: ${signature.error}`);
		return 1;
	}
	const trust = await requireTrustedReport(archive.manifest, parsed);
	if (trust && !trust.trusted) {
		console.error(trustFailure(trust));
		return 1;
	}
	try {
		await extractEntries(out, containerEntries(archive), parsed.flags.get("force") === "true");
	} catch (error) {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	console.log(
		JSON.stringify(
			{
				written: resolve(out),
				container: true,
				manifest: join(resolve(out), "manifest.json"),
				entries: archive.entries.map((entry) => ({ path: entry.path, size: entry.size })),
			},
			null,
			2,
		),
	);
	return 0;
}

async function image(args: string[]): Promise<number> {
	const [subcommand, ...rest] = args;
	switch (subcommand) {
		case "create":
			return imageCreate(parse(rest));
		case "pack":
			return imagePack(parse(rest));
		case "inspect":
			return imageInspect(parse(rest));
		case "keygen":
			return imageKeygen(parse(rest));
		case "sign":
			return imageSign(parse(rest));
		case "verify":
			return imageVerify(parse(rest));
		case "unpack":
			return imageUnpack(parse(rest));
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
		case "doctor":
			return doctor(parse(rest));
		case "boot":
			return boot(parse(rest));
		case "image":
			return image(rest);
		case "key":
			return key(rest);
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
