import assert from "node:assert/strict";
import test from "node:test";

import {
	normalizeSha256,
	sha256Hex,
	V64IntegrityError,
	V64Machine,
	verifyArtifactBytes,
} from "../dist/index.js";

const ABC = new TextEncoder().encode("abc").buffer;
const ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("hashes bytes with SHA-256", async () => {
	assert.equal(await sha256Hex(ABC), ABC_SHA256);
	assert.equal(await sha256Hex(new Uint8Array(ABC)), ABC_SHA256);
});

test("a recorded digest that matches passes and is marked verified", async () => {
	const result = await verifyArtifactBytes("SeaBIOS", ABC, ABC_SHA256);
	assert.equal(result.verified, true);
	assert.equal(result.recordedSha256, ABC_SHA256);
	assert.equal(result.sha256, ABC_SHA256);
	assert.equal(result.bytes, 3);
});

test("one changed byte fails and names the artifact", async () => {
	const changed = new Uint8Array(ABC.slice(0));
	changed[2] = (changed[2] ?? 0) ^ 1;
	await assert.rejects(
		() => verifyArtifactBytes("SeaBIOS", changed, ABC_SHA256),
		(error: unknown) =>
			error instanceof V64IntegrityError &&
			/SeaBIOS/.test(error.message) &&
			/SHA-256 mismatch/.test(error.message) &&
			error.message.includes(ABC_SHA256),
	);
});

test("an absent digest is unverified, not a failure, unless required", async () => {
	const result = await verifyArtifactBytes("VGA BIOS", ABC, undefined);
	assert.equal(result.verified, false);
	assert.equal(result.recordedSha256, null);
	assert.equal(result.sha256, ABC_SHA256);

	const alsoNull = await verifyArtifactBytes("VGA BIOS", ABC, null);
	assert.equal(alsoNull.verified, false);

	await assert.rejects(
		() => verifyArtifactBytes("VGA BIOS", ABC, undefined, { require: true }),
		/VGA BIOS: no SHA-256 recorded/,
	);
});

test("a malformed digest is rejected instead of silently skipped", async () => {
	for (const bad of ["", "abc", "g".repeat(64), ABC_SHA256 + "00"]) {
		assert.throws(() => normalizeSha256(bad, "OVMF code"), /OVMF code: sha256 must be a 64-character/);
		await assert.rejects(() => verifyArtifactBytes("OVMF code", ABC, bad), /sha256 must be a 64-character/);
	}
	assert.equal(normalizeSha256(ABC_SHA256.toUpperCase(), "OVMF code"), ABC_SHA256);
	assert.equal(normalizeSha256(undefined, "OVMF code"), undefined);
});

test("spec validation rejects malformed pins and an unverifiable ISO", () => {
	assert.throws(
		() => new V64Machine({ artifacts: { wasmSha256: "not-a-digest" } }),
		/v86 wasm core: sha256 must be a 64-character/,
	);
	assert.throws(
		() => new V64Machine({ iso: { url: "/v64/alpine.iso", verify: true } }),
		/iso\.verify requires iso\.sha256/,
	);
	assert.throws(
		() => new V64Machine({ iso: { url: "/v64/alpine.iso", sha256: ABC_SHA256, verify: true, verifyMaxMiB: 0 } }),
		/iso\.verifyMaxMiB must be a positive integer/,
	);
});

test("stats before a boot report no verified or recorded artifacts", () => {
	const machine = new V64Machine({ artifacts: { biosSha256: ABC_SHA256 } });
	const integrity = machine.stats().integrity;
	assert.deepEqual(integrity.verified, []);
	assert.deepEqual(integrity.recordedOnly, []);
	assert.deepEqual(integrity.unrecorded, []);
	assert.deepEqual(integrity.assets, []);
	assert.equal(integrity.iso, null);
	assert.equal(integrity.verificationMs, null);
});
