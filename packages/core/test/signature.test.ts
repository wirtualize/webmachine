import assert from "node:assert/strict";
import test from "node:test";

import {
	canonicalWmiManifestText,
	createWmiManifest,
	generateEd25519KeyPair,
	importEd25519PrivateKey,
	parseWmiManifest,
	signWmiManifest,
	validateWmiManifest,
	verifyWmiManifestSignature,
	type WmiManifest,
} from "../dist/index.js";

function sampleManifest(): WmiManifest {
	return createWmiManifest({
		name: "signed-dev",
		createdAt: "2026-11-29T00:00:00.000Z",
		machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 256 },
		layers: [{ role: "distro", path: "alpine.erofs", size: 4, sha256: "0".repeat(64) }],
		kernel: { package: "unkernel", version: "0.2.0" },
		provenance: { generator: "wm test", license: "MIT" },
	});
}

test("canonical manifest bytes ignore key order and the signature", async () => {
	const manifest = sampleManifest();
	// Same manifest serialized with keys in a different order and with extra
	// whitespace: canonicalization is over the parsed value, not the file.
	const reordered = `{
		"kernel": { "version": "0.2.0", "package": "unkernel" },
		"layers": [ { "sha256": "${"0".repeat(64)}", "size": 4, "path": "alpine.erofs", "role": "distro" } ],
		"machine": { "memoryMiB": 256, "arch": "aarch64", "backend": "unkernel" },
		"createdAt": "2026-11-29T00:00:00.000Z",
		"name": "signed-dev",
		"format": "wmi/1",
		"provenance": { "license": "MIT", "generator": "wm test" }
	}`;
	assert.equal(canonicalWmiManifestText(parseWmiManifest(reordered)), canonicalWmiManifestText(manifest));

	const pair = await generateEd25519KeyPair();
	const signed = await signWmiManifest(manifest, await importEd25519PrivateKey(pair.privateKeyPkcs8), pair.publicKeySpki);
	assert.equal(canonicalWmiManifestText(signed), canonicalWmiManifestText(manifest));
	assert.ok(signed.provenance?.signature);
	assert.equal(canonicalWmiManifestText(signed).includes("signature"), false);
});

test("unknown fields are dropped consistently, including inside machine.display", async () => {
	const manifest = createWmiManifest({
		name: "display-dev",
		createdAt: "2026-11-29T00:00:00.000Z",
		machine: {
			backend: "unkernel",
			arch: "aarch64",
			memoryMiB: 256,
			display: { width: 640, height: 480 },
		},
		layers: [{ role: "distro", path: "alpine.erofs", size: 4, sha256: "0".repeat(64) }],
		kernel: { package: "unkernel", version: "0.2.0" },
	});
	const pair = await generateEd25519KeyPair();
	const signed = await signWmiManifest(manifest, await importEd25519PrivateKey(pair.privateKeyPkcs8), pair.publicKeySpki);

	// The reader drops fields it does not define, so a manifest that gained
	// unknown fields after signing still verifies for what the reader uses.
	const withUnknown = JSON.parse(JSON.stringify(signed)) as WmiManifest & Record<string, unknown>;
	withUnknown.unexpected = "ignored";
	(withUnknown.machine.display as unknown as Record<string, unknown>).extra = { deep: [1, 2, 3] };
	const validated = validateWmiManifest(withUnknown);
	assert.deepEqual(validated.machine.display, { width: 640, height: 480 });
	assert.equal("unexpected" in validated, false);
	await verifyWmiManifestSignature(validated);
});

test("a good signature verifies and an unsigned manifest stays acceptable", async () => {
	const manifest = sampleManifest();
	const pair = await generateEd25519KeyPair();
	const signed = await signWmiManifest(manifest, await importEd25519PrivateKey(pair.privateKeyPkcs8), pair.publicKeySpki);

	await verifyWmiManifestSignature(signed);
	await verifyWmiManifestSignature(signed, pair.publicKeySpki);
	await verifyWmiManifestSignature(manifest);
	await assert.rejects(() => verifyWmiManifestSignature(manifest, pair.publicKeySpki), /not signed/);

	// A manifest without provenance signs into a provenance object that holds
	// only the signature; canonicalization drops the empty object on both sides.
	const bare = createWmiManifest({
		name: "bare",
		createdAt: "2026-11-29T00:00:00.000Z",
		machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 128 },
		kernel: { package: "unkernel", version: "0.2.0" },
	});
	assert.equal(bare.provenance, undefined);
	const signedBare = await signWmiManifest(bare, await importEd25519PrivateKey(pair.privateKeyPkcs8), pair.publicKeySpki);
	assert.equal(canonicalWmiManifestText(signedBare), canonicalWmiManifestText(bare));
	await verifyWmiManifestSignature(signedBare);
});

test("verification fails when a manifest value is tampered after signing", async () => {
	const manifest = sampleManifest();
	const pair = await generateEd25519KeyPair();
	const signed = await signWmiManifest(manifest, await importEd25519PrivateKey(pair.privateKeyPkcs8), pair.publicKeySpki);

	const tampered = validateWmiManifest({ ...signed, machine: { ...signed.machine, memoryMiB: 512 } });
	await assert.rejects(() => verifyWmiManifestSignature(tampered), /does not match/);
	await assert.rejects(() => verifyWmiManifestSignature(tampered, pair.publicKeySpki), /does not match/);

	// Replacing the embedded key with another valid key must not validate the
	// old signature either.
	const other = await generateEd25519KeyPair();
	const rekeyed = validateWmiManifest({
		...signed,
		provenance: {
			...signed.provenance,
			signature: { ...signed.provenance!.signature!, publicKey: Buffer.from(other.publicKeySpki).toString("base64") },
		},
	});
	await assert.rejects(() => verifyWmiManifestSignature(rekeyed), /signature|key/i);
});

test("the manifest schema rejects malformed signature fields", () => {
	const base = sampleManifest();
	const withSignature = (signature: unknown) => ({ ...base, provenance: { ...base.provenance, signature } });
	assert.throws(() => validateWmiManifest(withSignature({ alg: "RSA", publicKey: "AAAA", signature: "AAAA" })), /Ed25519/);
	assert.throws(() => validateWmiManifest(withSignature({ alg: "Ed25519", publicKey: "not base64!", signature: "AAAA" })), /base64/);
});
