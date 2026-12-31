/**
 * v64 write-back disk snapshot references.
 *
 * v64's save_state serializes a disk backend's get_state() return value. Its
 * contract (src/disk_writeback.js, docs/plan/disk-persistence-plan.md) is an
 * array `["v86-writeback", 1, identityJson, generation, byteLength]`: a
 * reference to the persistent image, never the image's bytes. IdbDisk and
 * OpfsDisk return this shape so v64 can include them in a snapshot; restoring
 * accepts only the same identity, generation and size.
 */

export const V64_WRITEBACK_STATE = "v86-writeback";
export const V64_WRITEBACK_STATE_VERSION = 1;

/** The array v64 stores in a snapshot for a write-back disk. */
export type V64WritebackState = [string, number, string, string, number];

export interface V64DiskIdentity {
	kind: "v64-idb-disk" | "v64-opfs-disk";
	name: string;
	/** Disk capacity in bytes. */
	size: number;
	/** Stable id of this stored image; a deleted/recreated image gets another. */
	uuid: string;
}

export interface V64DiskStateExpectation {
	kind: V64DiskIdentity["kind"];
	name: string;
	size: number;
	uuid: string;
	generation: number;
	byteLength: number;
}

/**
 * Parse a disk generation as a non-negative safe integer. Both a JSON number
 * and a canonical decimal string are accepted; anything else (including
 * floats, signs, whitespace or non-numeric strings) is rejected.
 */
export function parseGeneration(value: unknown): number | null {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value >= 0 ? value : null;
	}
	if (typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value)) {
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) ? parsed : null;
	}
	return null;
}

export function diskIdentityJson(identity: V64DiskIdentity): string {
	return JSON.stringify({
		kind: identity.kind,
		name: identity.name,
		size: identity.size,
		uuid: identity.uuid,
	});
}

export function makeWritebackState(
	identity: V64DiskIdentity,
	generation: number,
	byteLength: number,
): V64WritebackState {
	return [V64_WRITEBACK_STATE, V64_WRITEBACK_STATE_VERSION, diskIdentityJson(identity), String(generation), byteLength];
}

function parseIdentity(text: string): Partial<V64DiskIdentity> | null {
	try {
		const value = JSON.parse(text) as unknown;
		return typeof value === "object" && value !== null ? (value as Partial<V64DiskIdentity>) : null;
	} catch {
		return null;
	}
}

/** Throw unless `state` is a write-back reference to exactly the expected image. */
export function checkWritebackState(state: unknown, expected: V64DiskStateExpectation): void {
	const name = expected.name;
	if (!Array.isArray(state) || state[0] !== V64_WRITEBACK_STATE) {
		throw new Error(`snapshot's disk ${name} is not a v64 write-back reference (disk identity mismatch)`);
	}
	if (state[1] !== V64_WRITEBACK_STATE_VERSION) {
		throw new Error(
			`snapshot's disk ${name} has a write-back reference of version ${String(state[1])}; ` +
				`this build reads version ${V64_WRITEBACK_STATE_VERSION}`,
		);
	}
	if (typeof state[2] !== "string") {
		throw new Error(`snapshot's disk ${name} has an invalid identity`);
	}
	const identity = parseIdentity(state[2]);
	if (!identity) {
		throw new Error(`snapshot's disk ${name} has an invalid identity`);
	}
	if (
		identity.kind !== expected.kind ||
		identity.name !== expected.name ||
		identity.size !== expected.size ||
		identity.uuid !== expected.uuid
	) {
		throw new Error(
			`snapshot's disk ${name} is a different image (${JSON.stringify(identity)}); ` +
				`this machine's is ${JSON.stringify({ kind: expected.kind, name: expected.name, size: expected.size, uuid: expected.uuid })}`,
		);
	}
	const savedGeneration = parseGeneration(state[3]);
	if (savedGeneration === null) {
		throw new Error(
			`snapshot's disk ${name} has an invalid generation ${JSON.stringify(state[3])} (expected a non-negative integer)`,
		);
	}
	if (savedGeneration !== expected.generation) {
		const suffix =
			expected.generation > savedGeneration ? " (the disk was written after the snapshot)" : "";
		throw new Error(
			`snapshot's disk ${name} has generation ${savedGeneration}, ` +
				`this machine's has ${expected.generation}${suffix}`,
		);
	}
	if (state[4] !== expected.byteLength) {
		throw new Error(
			`snapshot's disk ${name} is ${String(state[4])} bytes, this machine's is ${expected.byteLength}`,
		);
	}
}

export function randomDiskUuid(): string {
	const crypto = globalThis.crypto;
	if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
	return "disk-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
