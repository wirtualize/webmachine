import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import test from "node:test";

import {
	assertTrustName,
	decodePublicKeySpki,
	findTrustedKey,
	isTrustName,
	parseTrustedKeyRecord,
	publicKeyFingerprint,
	validateTrustedPublicKey,
} from "../src/trust-store.ts";

function spkiOf(publicKey: KeyObject): { spki: Uint8Array; publicKey: string } {
	const spki = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
	return { spki, publicKey: Buffer.from(spki).toString("base64") };
}

function keyPair(): { spki: Uint8Array; publicKey: string } {
	return spkiOf(generateKeyPairSync("ed25519").publicKey);
}

const ADDED_AT = "2026-11-29T00:00:00.000Z";

test("the fingerprint is SHA-256 of the SPKI DER and is recomputed on read", async () => {
	const key = keyPair();
	const expected = createHash("sha256").update(key.spki).digest("hex");
	assert.equal(await publicKeyFingerprint(key.spki), expected);

	const record = await parseTrustedKeyRecord({
		name: "alice",
		publicKey: key.publicKey,
		// A stored fingerprint is attacker-editable data; it must be ignored.
		fingerprint: "0".repeat(64),
		addedAt: ADDED_AT,
	});
	assert.equal(record.fingerprint, expected);
	assert.notEqual(record.fingerprint, "0".repeat(64));
	assert.equal(record.publicKey, key.publicKey);
});

test("trusted key names follow the CLI keyring rule", () => {
	for (const name of ["alice", "A1", "a.b_c-d", "a".repeat(64)]) {
		assert.equal(isTrustName(name), true, name);
		assert.equal(assertTrustName(name), name);
	}
	for (const name of ["", "-alice", "a".repeat(65), "alice/bob", "../alice", "ali ce", "alicé"]) {
		assert.equal(isTrustName(name), false, name);
		assert.throws(() => assertTrustName(name), /invalid trusted key name/);
	}
	assert.throws(() => assertTrustName(42), /invalid trusted key name/);
});

test("a trusted key must be base64 Ed25519 SPKI", async () => {
	await assert.rejects(
		() => parseTrustedKeyRecord({ name: "alice", publicKey: "not base64", addedAt: ADDED_AT }),
		/invalid base64/,
	);
	await assert.rejects(
		() =>
			parseTrustedKeyRecord({
				name: "alice",
				publicKey: Buffer.from("this is not a public key").toString("base64"),
				addedAt: ADDED_AT,
			}),
		/not an Ed25519 SPKI public key/,
	);
	await assert.rejects(
		() => parseTrustedKeyRecord({ name: "bob", publicKey: "AAAA", addedAt: "not a date" }),
		/invalid addedAt/,
	);
	assert.throws(() => decodePublicKeySpki(undefined), /no publicKey/);
	await assert.rejects(() => validateTrustedPublicKey("AAAA"), /not an Ed25519 SPKI/);
});

test("lookup matches SPKI bytes, so an untrusted key is not silently accepted", () => {
	const alice = keyPair();
	const mallory = keyPair();
	const trusted = [{ name: "alice", publicKey: alice.publicKey }];

	assert.equal(findTrustedKey(trusted, alice.spki), "alice");
	assert.equal(findTrustedKey(trusted, mallory.spki), undefined);
	assert.equal(findTrustedKey([], alice.spki), undefined);
	assert.equal(findTrustedKey(undefined, alice.spki), undefined);

	// A malformed pinned entry fails loudly instead of matching by accident.
	assert.throws(
		() => findTrustedKey([{ name: "alice", publicKey: "not base64" }], alice.spki),
		/invalid trusted key "alice"/,
	);
	assert.throws(
		() => findTrustedKey([{ name: "../alice", publicKey: alice.publicKey }], alice.spki),
		/invalid trusted key name/,
	);
});
