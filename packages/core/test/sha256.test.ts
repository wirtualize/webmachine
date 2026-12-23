import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

import { Sha256 } from "../dist/sha256.js";

test("incremental SHA-256 matches OpenSSL for every length around the block edges", () => {
	const data = randomBytes(300);
	for (let length = 0; length <= data.byteLength; length++) {
		const bytes = data.subarray(0, length);
		const expected = createHash("sha256").update(bytes).digest("hex");
		for (const step of [1, 7, 63, 64, 65, 300]) {
			const hash = new Sha256();
			for (let i = 0; i < length; i += step) hash.update(bytes.subarray(i, i + step));
			assert.equal(hash.digestHex(), expected, `length ${length}, step ${step}`);
		}
	}
});

test("incremental SHA-256 matches OpenSSL across its input buffer", () => {
	// Longer than the module's 64 KiB page, in pieces that do not line up with it.
	const data = randomBytes(1_000_003);
	const expected = createHash("sha256").update(data).digest("hex");
	for (const step of [65_535, 65_536, 65_472, 100_001, data.byteLength]) {
		const hash = new Sha256();
		for (let i = 0; i < data.byteLength; i += step) hash.update(data.subarray(i, i + step));
		assert.equal(hash.digestHex(), expected, `step ${step}`);
	}
	// Two hashes at once do not share state.
	const [one, two] = [new Sha256(), new Sha256()];
	one.update(data);
	two.update(data.subarray(0, 10));
	assert.equal(one.digestHex(), expected);
});

test("incremental SHA-256 matches the FIPS 180-4 vectors", () => {
	const hash = (text: string) => new Sha256().update(new TextEncoder().encode(text)).digestHex();
	assert.equal(hash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	assert.equal(hash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	const spent = new Sha256();
	spent.digestHex();
	assert.throws(() => spent.digestHex(), /already taken/);
	assert.throws(() => spent.update(new Uint8Array(1)), /after digest/);
});
