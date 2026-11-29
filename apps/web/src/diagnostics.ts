/**
 * Local, user-triggered diagnostics for the running page.
 *
 * `buildDiagnostics()` is a pure assembler: it copies only named, bounded
 * fields out of the input and never serialises an SDK object wholesale. That
 * keeps the export JSON-safe (no BigInt, functions or cycles), small enough to
 * paste into an issue, and free of console buffers, private keys or full
 * fingerprints. The page collects the inputs; this module invents nothing.
 */

/** Stable failure categories shown in the diagnostics drawer. */
export type DiagnosticErrorCode =
	| "support-missing"
	| "image-invalid"
	| "image-untrusted"
	| "snapshot-corrupt"
	| "boot-timeout"
	| "unknown";

export const DIAGNOSTIC_ERROR_CODES: readonly DiagnosticErrorCode[] = [
	"support-missing",
	"image-invalid",
	"image-untrusted",
	"snapshot-corrupt",
	"boot-timeout",
	"unknown",
];

/** The last boot/upload/resume failure, already classified. */
export interface DiagnosticFailure {
	code: DiagnosticErrorCode;
	/** Human message as reported by the browser/SDK, control characters removed. */
	message: string;
	/** Where it happened, e.g. `boot`, `image-upload`, `resume`, `resume-saved`. */
	where: string;
	/** ISO-8601 time the page recorded it. */
	at: string;
	/** The failure step when the error carries one (Unkernel `BootError.stage`). */
	stage?: string;
}

export interface DiagnosticStatsInput {
	switches?: unknown;
	idles?: unknown;
	yields?: unknown;
	uptimeMs?: unknown;
	compileMs?: unknown;
	cpus?: unknown;
	jit?: unknown;
	jitCpus?: unknown;
	block?: unknown;
}

export interface DiagnosticStageInput {
	stage?: unknown;
	atMs?: unknown;
	loadedBytes?: unknown;
	totalBytes?: unknown;
}

export interface DiagnosticsInput {
	/** Injectable for deterministic tests; defaults to the current time. */
	generatedAt?: string;
	app?: {
		version?: unknown;
		backend?: unknown;
		guestArch?: unknown;
		state?: unknown;
		source?: unknown;
	} | null;
	capabilities?: {
		cpus?: unknown;
		memoryMiB?: unknown;
		smp?: unknown;
		kernelExecution?: unknown;
		userExecution?: unknown;
		persistence?: unknown;
		snapshots?: unknown;
		snapshotCompression?: unknown;
		integrity?: unknown;
		graphics?: unknown;
		network?: unknown;
		audio?: unknown;
		exec?: unknown;
		pty?: unknown;
	} | null;
	stats?: DiagnosticStatsInput | null;
	boot?: {
		startedAt?: unknown;
		runningAt?: unknown;
		durationMs?: unknown;
		stages?: unknown;
	} | null;
	counters?: {
		consoleBytes?: unknown;
		consoleChunks?: unknown;
		execCalls?: unknown;
	} | null;
	persistence?: {
		enabled?: unknown;
		kind?: unknown;
		snapshot?: unknown;
		notice?: unknown;
	} | null;
	disk?: {
		generation?: unknown;
		identity?: unknown;
	} | null;
	snapshot?: {
		state?: unknown;
		format?: unknown;
		createdAt?: unknown;
		memoryMiB?: unknown;
		persistence?: unknown;
		chunks?: unknown;
		chunkBytes?: unknown;
		containerBytes?: unknown;
		bytes?: unknown;
		sha256?: unknown;
		compressed?: unknown;
		diskGen?: unknown;
		diskIdentity?: unknown;
	} | null;
	presenter?: {
		requested?: unknown;
		backend?: unknown;
		state?: unknown;
		active?: unknown;
		reason?: unknown;
		format?: unknown;
		adapter?: unknown;
		stats?: unknown;
	} | null;
	sharedFolder?: {
		backend?: unknown;
		notice?: unknown;
	} | null;
	trust?: {
		available?: unknown;
		keys?: unknown;
	} | null;
	image?: {
		name?: unknown;
		signer?: unknown;
		integrity?: unknown;
	} | null;
	environment?: {
		crossOriginIsolated?: unknown;
		jspi?: unknown;
		userAgent?: unknown;
		indexedDB?: unknown;
		opfs?: unknown;
		hardwareConcurrency?: unknown;
		webgpu?: unknown;
		/** Result of asking the browser to keep this origin's storage. */
		persistentStorage?: {
			supported?: unknown;
			persisted?: unknown;
			quotaBytes?: unknown;
			usageBytes?: unknown;
		} | null;
	} | null;
	error?: DiagnosticFailure | null;
}

export interface DiagnosticStats {
	switches: number | null;
	idles: number | null;
	yields: number | null;
	uptimeMs: number | null;
	compileMs: number | null;
	cpus: number | null;
	jit: DiagnosticJitStats | null;
	jitCpus: DiagnosticJitStats[];
	block: DiagnosticBlockStats | null;
}

export interface DiagnosticJitStats {
	enabled: boolean | null;
	requested: boolean | null;
	compiled: number | null;
	live: number | null;
	maxLive: number | null;
	freed: number | null;
	failed: number | null;
	compileMs: number | null;
	maxCompileMs: number | null;
	bytes: number | null;
	retained: number | null;
	refused: number | null;
}

export interface DiagnosticBlockStats {
	reads: number | null;
	writes: number | null;
	flushes: number | null;
	bytesRead: number | null;
	bytesWritten: number | null;
}

export interface DiagnosticPresenterStats {
	frames: number | null;
	uploads: number | null;
	partialUploads: number | null;
	skippedUploads: number | null;
	uploadedPixels: number | null;
	presentedPixels: number | null;
	lastUploadPixels: number | null;
	lastUploadMs: number | null;
	uploadMs: number | null;
	lastDamageMs: number | null;
	damageMs: number | null;
	lastDrawMs: number | null;
	drawMs: number | null;
	dropped: number | null;
}

export interface DiagnosticBootStage {
	stage: string;
	atMs: number | null;
	loadedBytes: number | null;
	totalBytes: number | null;
}

export interface WebMachineDiagnostics {
	schema: "webmachine-diagnostics/1";
	generatedAt: string;
	app: {
		name: "webmachine";
		version: string | null;
		backend: string | null;
		guestArch: string | null;
		state: string | null;
		source: string | null;
	};
	capabilities: {
		cpus: number | null;
		memoryMiB: number | null;
		smp: boolean | null;
		kernelExecution: string | null;
		userExecution: string | null;
		persistence: string[];
		snapshots: boolean | null;
		snapshotCompression: boolean | null;
		integrity: boolean | null;
		graphics: string[];
		network: string[];
		audio: boolean | null;
		exec: boolean | null;
		pty: boolean | null;
	};
	machine: {
		uptimeMs: number | null;
		stats: DiagnosticStats | null;
		console: { bytes: number | null; chunks: number | null };
		exec: { calls: number | null };
	};
	boot: {
		startedAtMs: number | null;
		runningAtMs: number | null;
		durationMs: number | null;
		stages: DiagnosticBootStage[];
	};
	persistence: {
		enabled: boolean | null;
		kind: string | null;
		snapshot: boolean | null;
		notice: string | null;
		disk: {
			generation: number | null;
			identity: string | null;
		};
	};
	snapshot: {
		state: "none" | "in-memory" | "saved";
		format: "chunked" | "legacy" | null;
		createdAt: string | null;
		memoryMiB: number | null;
		persistence: boolean | null;
		chunks: number | null;
		chunkBytes: number | null;
		containerBytes: number | null;
		bytes: number | null;
		compressed: boolean | null;
		sha256: string | null;
		diskGen: number | null;
		diskIdentity: string | null;
	};
	presenter: {
		requested: boolean | null;
		backend: string | null;
		state: string | null;
		active: boolean | null;
		reason: string | null;
		format: string | null;
		adapter: {
			vendor: string | null;
			architecture: string | null;
			device: string | null;
			fallback: boolean | null;
		};
		stats: DiagnosticPresenterStats | null;
	};
	sharedFolder: {
		backend: string | null;
		durable: boolean | null;
		notice: string | null;
	};
	trust: {
		available: boolean | null;
		keys: number | null;
	};
	image: {
		name: string | null;
		signer: {
			present: boolean | null;
			trusted: boolean | null;
			name: string | null;
			/** First 16 hex characters only; never a key or a whole fingerprint. */
			fingerprintPrefix: string | null;
		};
		integrity: {
			layers: number | null;
			bytes: number | null;
			verified: boolean | null;
			roles: string[];
		};
	} | null;
	environment: {
		crossOriginIsolated: boolean | null;
		jspi: boolean | null;
		userAgent: string | null;
		indexedDB: boolean | null;
		opfs: boolean | null;
		hardwareConcurrency: number | null;
		webgpu: boolean | null;
		persistentStorage: {
			supported: boolean | null;
			persisted: boolean | null;
			quotaBytes: number | null;
			usageBytes: number | null;
		};
	};
	error: DiagnosticFailure | null;
}

const LIMITS = {
	version: 64,
	backend: 32,
	guestArch: 32,
	state: 24,
	source: 180,
	notice: 300,
	message: 500,
	where: 64,
	at: 48,
	creatdAt: 48,
	identity: 120,
	name: 128,
	userAgent: 300,
	sha256: 64,
	fingerprintPrefix: 16,
	stages: 24,
	jitCpus: 8,
	roles: 8,
	list: 16,
	string: 64,
} as const;

function cleanString(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	// Control characters can make a pasted report hard to read (or carry
	// terminal escapes); collapse whitespace and drop the rest.
	const cleaned = value
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return null;
	if (cleaned.length <= max) return cleaned;
	return `${cleaned.slice(0, Math.max(0, max - 1))}\u2026`;
}

function finiteNumber(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return Math.min(max, Math.max(min, value));
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
	const number = finiteNumber(value, min, max);
	return number === null ? null : Math.round(number);
}

function boolean(value: unknown): boolean | null {
	return typeof value === "boolean" ? value : null;
}

function stringList(value: unknown, max: number = LIMITS.list): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) {
		const text = cleanString(item, LIMITS.string);
		if (text !== null) out.push(text);
		if (out.length >= max) break;
	}
	return out;
}

function recordOf(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function jitStatsOf(value: unknown): DiagnosticJitStats | null {
	const record = recordOf(value);
	if (!record) return null;
	const stats: DiagnosticJitStats = {
		enabled: boolean(record.enabled),
		requested: boolean(record.requested),
		compiled: integer(record.compiled),
		live: integer(record.live),
		maxLive: integer(record.maxLive),
		freed: integer(record.freed),
		failed: integer(record.failed),
		compileMs: finiteNumber(record.compileMs),
		maxCompileMs: finiteNumber(record.maxCompileMs),
		bytes: integer(record.bytes),
		retained: integer(record.retained),
		refused: integer(record.refused),
	};
	return Object.values(stats).some((field) => field !== null) ? stats : null;
}

function blockStatsOf(value: unknown): DiagnosticBlockStats | null {
	const record = recordOf(value);
	if (!record) return null;
	const stats: DiagnosticBlockStats = {
		reads: integer(record.reads),
		writes: integer(record.writes),
		flushes: integer(record.flushes),
		bytesRead: integer(record.bytesRead),
		bytesWritten: integer(record.bytesWritten),
	};
	return Object.values(stats).some((field) => field !== null) ? stats : null;
}

function statsOf(input: DiagnosticsInput["stats"]): DiagnosticStats | null {
	const record = recordOf(input);
	if (!record) return null;
	const jitCpus: DiagnosticJitStats[] = [];
	if (Array.isArray(record.jitCpus)) {
		for (const cpu of record.jitCpus.slice(0, LIMITS.jitCpus)) {
			const stats = jitStatsOf(cpu);
			if (stats) jitCpus.push(stats);
		}
	}
	const stats: DiagnosticStats = {
		switches: integer(record.switches),
		idles: integer(record.idles),
		yields: integer(record.yields),
		uptimeMs: finiteNumber(record.uptimeMs),
		compileMs: finiteNumber(record.compileMs),
		cpus: integer(record.cpus, 0, 1024),
		jit: jitStatsOf(record.jit),
		jitCpus,
		block: blockStatsOf(record.block),
	};
	const hasStats =
		stats.switches !== null ||
		stats.idles !== null ||
		stats.yields !== null ||
		stats.uptimeMs !== null ||
		stats.compileMs !== null ||
		stats.cpus !== null ||
		stats.jit !== null ||
		stats.jitCpus.length > 0 ||
		stats.block !== null;
	return hasStats ? stats : null;
}

function bootStagesOf(value: unknown): DiagnosticBootStage[] {
	if (!Array.isArray(value)) return [];
	const stages: DiagnosticBootStage[] = [];
	for (const entry of value.slice(-LIMITS.stages)) {
		const record = recordOf(entry);
		if (!record) continue;
		const stage = cleanString(record.stage, 40);
		if (!stage) continue;
		stages.push({
			stage,
			atMs: finiteNumber(record.atMs),
			loadedBytes: integer(record.loadedBytes),
			totalBytes: integer(record.totalBytes),
		});
	}
	return stages;
}

function presenterStatsOf(value: unknown): DiagnosticPresenterStats | null {
	const record = recordOf(value);
	if (!record) return null;
	const stats: DiagnosticPresenterStats = {
		frames: integer(record.frames),
		uploads: integer(record.uploads),
		partialUploads: integer(record.partialUploads),
		skippedUploads: integer(record.skippedUploads),
		uploadedPixels: integer(record.uploadedPixels),
		presentedPixels: integer(record.presentedPixels),
		lastUploadPixels: integer(record.lastUploadPixels),
		lastUploadMs: finiteNumber(record.lastUploadMs),
		uploadMs: finiteNumber(record.uploadMs),
		lastDamageMs: finiteNumber(record.lastDamageMs),
		damageMs: finiteNumber(record.damageMs),
		lastDrawMs: finiteNumber(record.lastDrawMs),
		drawMs: finiteNumber(record.drawMs),
		dropped: integer(record.dropped),
	};
	return Object.values(stats).some((field) => field !== null) ? stats : null;
}

function isHexDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * Classify the last boot/upload/resume error into a stable code.
 *
 * Unkernel tags support failures with `BootError.stage === "support"`; the
 * message rules cover the app's untrusted-image policy, container parsing,
 * snapshot chunk restore and timeouts. Everything else is `unknown`, never a
 * guessed category.
 */
export function classifyError(
	error: unknown,
	where: string,
	at = new Date().toISOString(),
): DiagnosticFailure {
	const record = recordOf(error);
	const name = cleanString(record?.name, 64);
	const rawMessage =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: record && typeof record.message === "string"
					? record.message
					: String(error);
	const message = cleanString(rawMessage, LIMITS.message) ?? "unknown error";
	const stage = cleanString(record?.stage, 32) ?? undefined;
	const scope = cleanString(where, LIMITS.where) ?? "unknown";
	const haystack = `${stage ?? ""} ${name ?? ""} ${message}`.toLowerCase();

	let code: DiagnosticErrorCode = "unknown";
	if (
		/requires a trusted signer|not trusted|untrusted|trusted signer|not signed|requires trust/.test(haystack)
	) {
		code = "image-untrusted";
	} else if (stage === "support") {
		code = "support-missing";
	} else if (
		/invalid \.wmi|\.wmi\b|gzip|ustar|tar (header|checksum|end)|\bmanifest\b|\blayer\b|sha-?256|checksum|signature|archive|decompress/.test(
			haystack,
		)
	) {
		code = "image-invalid";
	} else if (
		/snapshot|chunk|\brestore\b|kwzip|kwsnap|disk generation|generation mismatch|sealed disk/.test(
			haystack,
		) ||
		scope.includes("resume")
	) {
		code = "snapshot-corrupt";
	} else if (/timed? ?out|timeout|deadline/.test(haystack)) {
		code = "boot-timeout";
	} else if (
		/jspsi|suspending|cross-origin|sharedarraybuffer|not supported|unsupported|\bsupport\b|webassembly\.(compile|instantiate)/.test(
			haystack,
		)
	) {
		code = "support-missing";
	} else if (scope.startsWith("image")) {
		code = "image-invalid";
	}

	return {
		code,
		message,
		where: scope,
		at: cleanString(at, LIMITS.at) ?? "",
		...(stage ? { stage } : {}),
	};
}

function failureOf(value: unknown): DiagnosticFailure | null {
	const record = recordOf(value);
	if (!record) return null;
	const code = DIAGNOSTIC_ERROR_CODES.includes(record.code as DiagnosticErrorCode)
		? (record.code as DiagnosticErrorCode)
		: "unknown";
	return {
		code,
		message: cleanString(record.message, LIMITS.message) ?? "",
		where: cleanString(record.where, LIMITS.where) ?? "unknown",
		at: cleanString(record.at, LIMITS.at) ?? "",
		...(cleanString(record.stage, 32) ? { stage: cleanString(record.stage, 32)! } : {}),
	};
}

/** Build the bounded, JSON-serialisable diagnostics document. */
export function buildDiagnostics(input: DiagnosticsInput): WebMachineDiagnostics {
	const app = recordOf(input.app);
	const capabilities = recordOf(input.capabilities);
	const boot = recordOf(input.boot);
	const counters = recordOf(input.counters);
	const persistence = recordOf(input.persistence);
	const disk = recordOf(input.disk);
	const snapshot = recordOf(input.snapshot);
	const presenter = recordOf(input.presenter);
	const sharedFolder = recordOf(input.sharedFolder);
	const trust = recordOf(input.trust);
	const image = recordOf(input.image);
	const environment = recordOf(input.environment);
	const storage = recordOf(environment?.persistentStorage);

	const startedAtMs = finiteNumber(boot?.startedAt);
	const runningAtMs = finiteNumber(boot?.runningAt);
	const explicitDuration = finiteNumber(boot?.durationMs);
	const durationMs =
		explicitDuration ??
		(startedAtMs !== null && runningAtMs !== null ? Math.max(0, runningAtMs - startedAtMs) : null);

	const snapshotState =
		snapshot?.state === "saved" || snapshot?.state === "in-memory" ? snapshot.state : "none";
	const snapshotFormat =
		snapshot?.format === "chunked" || snapshot?.format === "legacy" ? snapshot.format : null;
	const signer = recordOf(image?.signer);
	const integrity = recordOf(image?.integrity);
	const adapter = recordOf(presenter?.adapter);
	const backend = cleanString(sharedFolder?.backend, 32);

	const diagnostics: WebMachineDiagnostics = {
		schema: "webmachine-diagnostics/1",
		generatedAt: cleanString(input.generatedAt, LIMITS.at) ?? new Date().toISOString(),
		app: {
			name: "webmachine",
			version: cleanString(app?.version, LIMITS.version),
			backend: cleanString(app?.backend, LIMITS.backend),
			guestArch: cleanString(app?.guestArch, LIMITS.guestArch),
			state: cleanString(app?.state, LIMITS.state),
			source: cleanString(app?.source, LIMITS.source),
		},
		capabilities: {
			cpus: integer(capabilities?.cpus, 0, 1024),
			memoryMiB: integer(capabilities?.memoryMiB, 0, 8192),
			smp: boolean(capabilities?.smp),
			kernelExecution: cleanString(capabilities?.kernelExecution, 40),
			userExecution: cleanString(capabilities?.userExecution, 40),
			persistence: stringList(capabilities?.persistence),
			snapshots: boolean(capabilities?.snapshots),
			snapshotCompression: boolean(capabilities?.snapshotCompression),
			integrity: boolean(capabilities?.integrity),
			graphics: stringList(capabilities?.graphics),
			network: stringList(capabilities?.network),
			audio: boolean(capabilities?.audio),
			exec: boolean(capabilities?.exec),
			pty: boolean(capabilities?.pty),
		},
		machine: {
			uptimeMs: finiteNumber(input.stats?.uptimeMs),
			stats: statsOf(input.stats),
			console: {
				bytes: integer(counters?.consoleBytes),
				chunks: integer(counters?.consoleChunks),
			},
			exec: { calls: integer(counters?.execCalls) },
		},
		boot: {
			startedAtMs,
			runningAtMs,
			durationMs,
			stages: bootStagesOf(boot?.stages),
		},
		persistence: {
			enabled: boolean(persistence?.enabled),
			kind: cleanString(persistence?.kind, 32),
			snapshot: boolean(persistence?.snapshot),
			notice: cleanString(persistence?.notice, LIMITS.notice),
			disk: {
				generation: integer(disk?.generation),
				identity: cleanString(disk?.identity, LIMITS.identity),
			},
		},
		snapshot: {
			state: snapshotState,
			format: snapshotFormat,
			createdAt: cleanString(snapshot?.createdAt, LIMITS.creatdAt),
			memoryMiB: integer(snapshot?.memoryMiB, 0, 8192),
			persistence: boolean(snapshot?.persistence),
			chunks: integer(snapshot?.chunks),
			chunkBytes: integer(snapshot?.chunkBytes),
			containerBytes: integer(snapshot?.containerBytes),
			bytes: integer(snapshot?.bytes),
			compressed: boolean(snapshot?.compressed),
			sha256: isHexDigest(snapshot?.sha256) ? snapshot.sha256 : null,
			diskGen: integer(snapshot?.diskGen),
			diskIdentity: cleanString(snapshot?.diskIdentity, LIMITS.identity),
		},
		presenter: {
			requested: boolean(presenter?.requested),
			backend: cleanString(presenter?.backend, 32),
			state: cleanString(presenter?.state, 32),
			active: boolean(presenter?.active),
			reason: cleanString(presenter?.reason, LIMITS.notice),
			format: cleanString(presenter?.format, 40),
			adapter: {
				vendor: cleanString(adapter?.vendor, 80),
				architecture: cleanString(adapter?.architecture, 80),
				device: cleanString(adapter?.device, 80),
				fallback: boolean(adapter?.fallback),
			},
			stats: presenterStatsOf(presenter?.stats),
		},
		sharedFolder: {
			backend,
			durable: backend === null ? null : backend !== "memory",
			notice: cleanString(sharedFolder?.notice, LIMITS.notice),
		},
		trust: {
			available: boolean(trust?.available),
			keys: integer(trust?.keys, 0, 10_000),
		},
		image: image
			? {
					name: cleanString(image.name, LIMITS.name),
					signer: {
						present: boolean(signer?.present),
						trusted: boolean(signer?.trusted),
						name: cleanString(signer?.name, 64),
						fingerprintPrefix: isHexDigest(signer?.fingerprint)
							? signer.fingerprint.slice(0, LIMITS.fingerprintPrefix)
							: null,
					},
					integrity: {
						layers: integer(integrity?.layers, 0, 10_000),
						bytes: integer(integrity?.bytes),
						verified: boolean(integrity?.verified),
						roles: stringList(integrity?.roles, LIMITS.roles),
					},
				}
			: null,
		environment: {
			crossOriginIsolated: boolean(environment?.crossOriginIsolated),
			jspi: boolean(environment?.jspi),
			userAgent: cleanString(environment?.userAgent, LIMITS.userAgent),
			indexedDB: boolean(environment?.indexedDB),
			opfs: boolean(environment?.opfs),
			hardwareConcurrency: integer(environment?.hardwareConcurrency, 0, 1024),
			webgpu: boolean(environment?.webgpu),
			persistentStorage: {
				supported: boolean(storage?.supported),
				persisted: boolean(storage?.persisted),
				quotaBytes: integer(storage?.quotaBytes, 0, 2 ** 53),
				usageBytes: integer(storage?.usageBytes, 0, 2 ** 53),
			},
		},
		error: failureOf(input.error),
	};

	return diagnostics;
}
