/**
 * Portable WebMachine image manifests (`.wmi`, format `wmi/1`).
 *
 * A v1 manifest is a small JSON machine definition: backend, memory, CPU and
 * device configuration, plus content-addressed layer references. It is not a
 * self-contained container yet; layers live beside it or at a URL. Keeping the
 * manifest separate makes it reviewable and lets a layer be reused by several
 * machines. A future `wmi/2` can package the same fields into one archive.
 */

import { isBase64 } from "./base64.js";

export type WmiBackend = "unkernel" | "v64";

export type WmiLayerRole = "distro" | "disk" | "kernel";

export interface WmiLayer {
	role: WmiLayerRole;
	/** Relative path (or URL) to the layer; no absolute paths or `..`. */
	path: string;
	/**
	 * Exact layer size in bytes. Required, including for remote layers: the
	 * size and hash are what bind the signed manifest to the layer bytes.
	 */
	size: number;
	/** Lowercase hex SHA-256 of the layer bytes. Required for every layer. */
	sha256: string;
	/** Human-readable provenance/description. */
	description?: string;
}

export interface WmiMachineConfig {
	backend: WmiBackend;
	/** Guest architecture, e.g. "aarch64" or "x86_64". */
	arch: string;
	memoryMiB: number;
	cpus?: number;
	display?: false | { width: number; height: number };
	network?: "none" | "wisp" | "direct";
	persistence?: boolean;
}

/** An Ed25519 signature over the canonical manifest bytes. */
export interface WmiSignature {
	alg: "Ed25519";
	/** Base64-encoded SubjectPublicKeyInfo (SPKI) DER public key. */
	publicKey: string;
	/** Base64-encoded 64-byte Ed25519 signature. */
	signature: string;
}

export interface WmiManifest {
	format: "wmi/1";
	name: string;
	createdAt: string;
	machine: WmiMachineConfig;
	layers: WmiLayer[];
	kernel: {
		package: string;
		version: string;
		smp?: boolean;
	};
	provenance?: {
		generator?: string;
		source?: string;
		license?: string;
		signature?: WmiSignature;
	};
}

export interface CreateWmiManifestInput {
	name: string;
	machine: WmiMachineConfig;
	layers?: WmiLayer[];
	kernel: WmiManifest["kernel"];
	provenance?: WmiManifest["provenance"];
	createdAt?: string;
}

const NAME_MAX = 128;
const SHA256 = /^[a-f0-9]{64}$/;

function fail(path: string, message: string): never {
	throw new Error(`invalid .wmi manifest: ${path}: ${message}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "expected an object");
	return value as Record<string, unknown>;
}

function string(value: unknown, path: string, max = 4096): string {
	if (typeof value !== "string" || value.length === 0 || value.length > max) fail(path, `expected a non-empty string (max ${max})`);
	return value;
}

function integer(value: unknown, path: string, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(path, `expected an integer in [${min}, ${max}]`);
	return value;
}

function layerPath(value: unknown, path: string): string {
	const p = string(value, path);
	if (p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:/.test(p)) fail(path, "must be relative");
	if (p.split(/[\\/]/).includes("..")) fail(path, "must not contain '..'");
	// Control characters can reach a terminal as escape sequences (OSC title,
	// hyperlinks, clipboard) when the path is printed in an error message.
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f-\u009f]/.test(p)) fail(path, "must not contain control characters");
	if (!p.startsWith("https://") && !p.startsWith("http://") && p.includes(":")) fail(path, "unsupported URL scheme");
	return p;
}

/** Validate an unknown value and narrow it to a `WmiManifest`. */
export function validateWmiManifest(value: unknown): WmiManifest {
	const root = record(value, "$");
	if (root.format !== "wmi/1") fail("$.format", 'expected "wmi/1"');
	const name = string(root.name, "$.name", NAME_MAX);
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) fail("$.name", "use letters, digits, dot, underscore or dash");
	const createdAt = string(root.createdAt, "$.createdAt", 64);
	if (Number.isNaN(Date.parse(createdAt))) fail("$.createdAt", "expected an ISO-8601 timestamp");

	const machine = record(root.machine, "$.machine");
	if (machine.backend !== "unkernel" && machine.backend !== "v64") fail("$.machine.backend", 'expected "unkernel" or "v64"');
	const arch = string(machine.arch, "$.machine.arch", 32);
	const memoryMiB = integer(machine.memoryMiB, "$.machine.memoryMiB", 64, 8192);
	const cpus = machine.cpus === undefined ? undefined : integer(machine.cpus, "$.machine.cpus", 1, 16);
	// Rebuild `display` instead of keeping the parsed object by reference:
	// fields the schema does not define must be dropped everywhere, or they
	// stay inside the signed canonical form while every other unknown field
	// is ignored. It also bounds the depth `stableStringify` can recurse into.
	let display: false | { width: number; height: number } | undefined;
	if (machine.display === false) {
		display = false;
	} else if (machine.display !== undefined) {
		const source = record(machine.display, "$.machine.display");
		display = {
			width: integer(source.width, "$.machine.display.width", 1, 8192),
			height: integer(source.height, "$.machine.display.height", 1, 8192),
		};
	}
	if (machine.network !== undefined && !["none", "wisp", "direct"].includes(String(machine.network))) {
		fail("$.machine.network", 'expected "none", "wisp" or "direct"');
	}
	if (machine.persistence !== undefined && typeof machine.persistence !== "boolean") fail("$.machine.persistence", "expected a boolean");

	if (!Array.isArray(root.layers)) fail("$.layers", "expected an array");
	const layers: WmiLayer[] = root.layers.map((entry, index) => {
		const where = `$.layers[${index}]`;
		const layer = record(entry, where);
		if (!["distro", "disk", "kernel"].includes(String(layer.role))) fail(`${where}.role`, 'expected "distro", "disk" or "kernel"');
		const path = layerPath(layer.path, `${where}.path`);
		// Layer integrity is not optional: a signed manifest only binds layer
		// bytes through these two fields. `wm image create` always writes both.
		const size = integer(layer.size, `${where}.size`, 1, Number.MAX_SAFE_INTEGER);
		const digest = string(layer.sha256, `${where}.sha256`, 64);
		if (!SHA256.test(digest)) fail(`${where}.sha256`, "expected a lowercase hex SHA-256");
		const out: WmiLayer = { role: layer.role as WmiLayerRole, path, size, sha256: digest };
		if (layer.description !== undefined) out.description = string(layer.description, `${where}.description`);
		return out;
	});

	const kernel = record(root.kernel, "$.kernel");
	const kernelPackage = string(kernel.package, "$.kernel.package", 64);
	const kernelVersion = string(kernel.version, "$.kernel.version", 128);
	if (kernel.smp !== undefined && typeof kernel.smp !== "boolean") fail("$.kernel.smp", "expected a boolean");

	const manifest: WmiManifest = {
		format: "wmi/1",
		name,
		createdAt,
		machine: {
			backend: machine.backend as WmiBackend,
			arch,
			memoryMiB,
			...(cpus !== undefined ? { cpus } : {}),
			...(display !== undefined ? { display } : {}),
			...(machine.network !== undefined ? { network: machine.network as "none" | "wisp" | "direct" } : {}),
			...(machine.persistence !== undefined ? { persistence: machine.persistence as boolean } : {}),
		},
		layers,
		kernel: { package: kernelPackage, version: kernelVersion, ...(kernel.smp !== undefined ? { smp: kernel.smp as boolean } : {}) },
	};
	if (root.provenance !== undefined) {
		const provenance = record(root.provenance, "$.provenance");
		manifest.provenance = {};
		for (const key of ["generator", "source", "license"] as const) {
			if (provenance[key] !== undefined) manifest.provenance[key] = string(provenance[key], `$.provenance.${key}`);
		}
		if (provenance.signature !== undefined) {
			const signature = record(provenance.signature, "$.provenance.signature");
			if (signature.alg !== "Ed25519") fail("$.provenance.signature.alg", 'expected "Ed25519"');
			const publicKey = string(signature.publicKey, "$.provenance.signature.publicKey", 1024);
			if (!isBase64(publicKey)) fail("$.provenance.signature.publicKey", "expected base64");
			const value = string(signature.signature, "$.provenance.signature.signature", 1024);
			if (!isBase64(value)) fail("$.provenance.signature.signature", "expected base64");
			manifest.provenance.signature = { alg: "Ed25519", publicKey, signature: value };
		}
	}
	return manifest;
}

export function parseWmiManifest(text: string): WmiManifest {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new Error(`invalid .wmi manifest: not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	return validateWmiManifest(value);
}

export function createWmiManifest(input: CreateWmiManifestInput): WmiManifest {
	return validateWmiManifest({
		format: "wmi/1",
		name: input.name,
		createdAt: input.createdAt ?? new Date().toISOString(),
		machine: input.machine,
		layers: input.layers ?? [],
		kernel: input.kernel,
		...(input.provenance ? { provenance: input.provenance } : {}),
	});
}

export function serializeWmiManifest(manifest: WmiManifest): string {
	return JSON.stringify(validateWmiManifest(manifest), null, "\t") + "\n";
}

export function isWmiManifest(value: unknown): value is WmiManifest {
	try {
		validateWmiManifest(value);
		return true;
	} catch {
		return false;
	}
}
