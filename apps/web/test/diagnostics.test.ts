import assert from "node:assert/strict";
import test from "node:test";

import {
	DIAGNOSTIC_ERROR_CODES,
	buildDiagnostics,
	classifyError,
	type DiagnosticsInput,
} from "../src/diagnostics.ts";

const AT = "2026-11-29T12:00:00.000Z";
const SHA = "a".repeat(64);
const FINGERPRINT = "b".repeat(64);

function fullInput(): DiagnosticsInput {
	return {
		generatedAt: AT,
		app: {
			version: "0.1.0",
			backend: "unkernel",
			guestArch: "aarch64",
			state: "running",
			source: "base shell (busybox)",
		},
		capabilities: {
			cpus: 1,
			memoryMiB: 256,
			smp: true,
			kernelExecution: "compiled-wasm",
			userExecution: "emulated-jit",
			persistence: ["data-disk"],
			snapshots: true,
			snapshotCompression: true,
			integrity: true,
			graphics: ["framebuffer", "virgl"],
			network: ["wisp", "direct"],
			audio: true,
			exec: true,
			pty: true,
		},
		stats: {
			switches: 1234,
			idles: 99,
			yields: 12,
			uptimeMs: 4321.5,
			compileMs: 240,
			cpus: 1,
			jit: {
				enabled: true,
				requested: true,
				compiled: 42,
				live: 10,
				maxLive: 12,
				freed: 32,
				failed: 1,
				compileMs: 80.5,
				maxCompileMs: 9.5,
				bytes: 1024,
				retained: 2,
				refused: 0,
			},
			jitCpus: [{ enabled: true, compiled: 42 }],
			block: { reads: 10, writes: 20, flushes: 1, bytesRead: 4096, bytesWritten: 8192 },
		},
		boot: {
			startedAt: 1000,
			runningAt: 2500,
			stages: [
				{ stage: "boot", atMs: 0 },
				{ stage: "download", atMs: 100, loadedBytes: 512, totalBytes: 1024 },
				{ stage: "run", atMs: 1500 },
			],
		},
		counters: { consoleBytes: 2048, consoleChunks: 17, execCalls: 3 },
		persistence: { enabled: true, kind: "indexeddb", snapshot: true, notice: "one tab" },
		disk: { generation: 7, identity: "idb:webmachine-disk" },
		snapshot: {
			state: "saved",
			format: "chunked",
			createdAt: AT,
			memoryMiB: 256,
			persistence: true,
			chunks: 3,
			chunkBytes: 4 * 1024 * 1024,
			containerBytes: 11 * 1024 * 1024,
			sha256: SHA,
			diskGen: 7,
			diskIdentity: "idb:webmachine-disk",
		},
		presenter: {
			requested: true,
			backend: "webgpu",
			state: "active",
			active: true,
			format: "bgra8unorm",
			adapter: { vendor: "intel", architecture: "gen-9", device: "gpu", fallback: false },
			stats: { frames: 120, uploads: 120, partialUploads: 3, skippedUploads: 10, drawMs: 5.5 },
		},
		sharedFolder: { backend: "opfs", notice: "durable" },
		trust: { available: true, keys: 2 },
		image: {
			name: "alpine-demo",
			signer: {
				present: true,
				trusted: true,
				name: "alice",
				fingerprint: FINGERPRINT,
				// Extra, key-like fields must never be copied into the export.
				publicKey: "SECRET-PUBLIC-KEY",
			},
			integrity: { layers: 1, bytes: 4096, verified: true, roles: ["distro"] },
		},
		environment: {
			crossOriginIsolated: true,
			jspi: true,
			userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140",
			indexedDB: true,
			opfs: true,
			hardwareConcurrency: 8,
			webgpu: true,
		},
		error: classifyError(new Error("invalid .wmi image: not a gzip container"), "image-upload", AT),
	};
}

test("assembles a complete report with stable, serialisable fields", () => {
	const diagnostics = buildDiagnostics(fullInput());

	assert.equal(diagnostics.schema, "webmachine-diagnostics/1");
	assert.equal(diagnostics.generatedAt, AT);
	assert.deepEqual(diagnostics.app, {
		name: "webmachine",
		version: "0.1.0",
		backend: "unkernel",
		guestArch: "aarch64",
		state: "running",
		source: "base shell (busybox)",
	});
	assert.equal(diagnostics.capabilities.memoryMiB, 256);
	assert.equal(diagnostics.machine.uptimeMs, 4321.5);
	assert.equal(diagnostics.machine.stats?.jit?.compiled, 42);
	assert.equal(diagnostics.machine.stats?.jitCpus.length, 1);
	assert.equal(diagnostics.machine.console.bytes, 2048);
	assert.equal(diagnostics.machine.exec.calls, 3);
	assert.equal(diagnostics.boot.durationMs, 1500);
	assert.equal(diagnostics.boot.stages.length, 3);
	assert.equal(diagnostics.persistence.disk.generation, 7);
	assert.equal(diagnostics.snapshot.state, "saved");
	assert.equal(diagnostics.snapshot.format, "chunked");
	assert.equal(diagnostics.snapshot.sha256, SHA);
	assert.equal(diagnostics.presenter.stats?.frames, 120);
	assert.equal(diagnostics.sharedFolder.durable, true);
	assert.equal(diagnostics.trust.keys, 2);
	assert.equal(diagnostics.image?.signer.fingerprintPrefix, "bbbbbbbbbbbbbbbb");
	assert.equal(diagnostics.image?.integrity.verified, true);
	assert.equal(diagnostics.environment.crossOriginIsolated, true);
	assert.equal(diagnostics.error?.code, "image-invalid");
	assert.equal(diagnostics.error?.where, "image-upload");

	const json = JSON.stringify(diagnostics);
	const roundTrip = JSON.parse(json) as typeof diagnostics;
	assert.deepEqual(roundTrip, diagnostics);
	assert.ok(json.length < 64 * 1024, `report is ${json.length} bytes`);
	// No key material, full fingerprint or console buffer in the export.
	assert.ok(!json.includes("SECRET-PUBLIC-KEY"));
	assert.ok(!json.includes(FINGERPRINT));
});

test("missing pieces become explicit nulls, never invented values", () => {
	const diagnostics = buildDiagnostics({});

	assert.equal(diagnostics.schema, "webmachine-diagnostics/1");
	assert.equal(diagnostics.app.version, null);
	assert.equal(diagnostics.app.backend, null);
	assert.equal(diagnostics.capabilities.cpus, null);
	assert.deepEqual(diagnostics.capabilities.persistence, []);
	assert.equal(diagnostics.machine.uptimeMs, null);
	assert.equal(diagnostics.machine.stats, null);
	assert.equal(diagnostics.machine.console.bytes, null);
	assert.equal(diagnostics.boot.durationMs, null);
	assert.deepEqual(diagnostics.boot.stages, []);
	assert.equal(diagnostics.snapshot.state, "none");
	assert.equal(diagnostics.snapshot.format, null);
	assert.equal(diagnostics.sharedFolder.durable, null);
	assert.equal(diagnostics.image, null);
	assert.equal(diagnostics.error, null);
	assert.equal(diagnostics.environment.crossOriginIsolated, null);

	assert.deepEqual(JSON.parse(JSON.stringify(diagnostics)), diagnostics);
});

test("output stays bounded and ignores circular or oversized input", () => {
	const input = fullInput() as DiagnosticsInput & { circular?: unknown };
	input.circular = input;
	input.snapshot!.notice = "x".repeat(100_000);
	input.presenter!.reason = "r".repeat(100_000);
	input.environment!.userAgent = "u".repeat(100_000);
	input.image!.signer = { present: true, fingerprint: "not a digest", publicKey: "PRIVATE" };
	input.stats!.jitCpus = Array.from({ length: 100 }, () => ({
		enabled: true,
		compiled: 1,
		bytes: Number.POSITIVE_INFINITY,
	}));
	input.boot!.stages = Array.from({ length: 1000 }, (_, index) => ({
		stage: `stage-${index}`,
		atMs: index,
	}));

	const diagnostics = buildDiagnostics(input);
	const json = JSON.stringify(diagnostics);

	assert.ok(json.length < 64 * 1024, `report is ${json.length} bytes`);
	assert.equal(diagnostics.boot.stages.length, 24);
	assert.equal(diagnostics.boot.stages[0]?.stage, "stage-976");
	assert.equal(diagnostics.machine.stats?.jitCpus.length, 8);
	assert.equal(diagnostics.machine.stats?.jitCpus[0]?.bytes, null);
	assert.equal(diagnostics.presenter.reason?.length, 300);
	assert.equal(diagnostics.environment.userAgent?.length, 300);
	assert.equal(diagnostics.image?.signer.fingerprintPrefix, null);
	assert.ok(!json.includes("PRIVATE"));
	// `Object.values` of a thrown BigInt would break JSON; only numbers survive.
	assert.deepEqual(JSON.parse(json), diagnostics);
});

test("classifies boot, upload and resume failures into stable codes", () => {
	const cases: Array<[unknown, string, string]> = [
		[new Error("WebAssembly.Suspending is unavailable"), "boot", "support-missing"],
		[Object.assign(new Error("no JSPI"), { stage: "support" }), "boot", "support-missing"],
		[new Error("invalid .wmi image: not a gzip-compressed .wmi container"), "image-upload", "image-invalid"],
		[new Error("signature: invalid signature"), "image-upload", "image-invalid"],
		[
			new Error("image is not signed and this page requires a trusted signer (?requireTrusted=1)"),
			"image-upload",
			"image-untrusted",
		],
		[new Error("signature verified, but the signing key is not trusted"), "image-upload", "image-untrusted"],
		[
			new Error("snapshot: chunk 2 is missing from IndexedDB (key \"latest:chunk:2\")"),
			"resume-saved",
			"snapshot-corrupt",
		],
		[new Error("disk generation mismatch"), "resume", "snapshot-corrupt"],
		[new Error("boot timed out after 120000 ms"), "boot", "boot-timeout"],
		[new Error("the guest panicked"), "boot", "unknown"],
	];
	for (const [error, where, code] of cases) {
		const failure = classifyError(error, where, AT);
		assert.equal(failure.code, code, `${where}: ${String(error)}`);
		assert.equal(failure.where, where);
		assert.equal(failure.at, AT);
		assert.ok(DIAGNOSTIC_ERROR_CODES.includes(failure.code));
	}
});

test("classifyError bounds its human message and keeps the failure stage", () => {
	const failure = classifyError(
		Object.assign(new Error(`bad\n\u001b[31m${"x".repeat(1000)}`), { stage: "memory" }),
		"boot",
		AT,
	);
	assert.equal(failure.code, "unknown");
	assert.equal(failure.stage, "memory");
	assert.ok(!failure.message.includes("\n"));
	assert.ok(!failure.message.includes("\u001b"));
	assert.ok(failure.message.length <= 500);
});
