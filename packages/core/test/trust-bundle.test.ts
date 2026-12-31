import assert from "node:assert/strict";
import test from "node:test";

import {
	createTrustBundle,
	encodeBase64,
	generateEd25519KeyPair,
	importEd25519PrivateKey,
	parseTrustBundle,
	planTrustImport,
	rotationPayloadBytes,
	TRUST_BUNDLE_MAX_BYTES,
	TRUST_BUNDLE_MAX_ENTRIES,
	type TrustImportPlan,
	type TrustRecord,
} from "../dist/index.js";

const NOW = Date.parse("2026-12-24T00:00:00.000Z");
const ADDED = "2026-11-29T00:00:00.000Z";
const REVOKED = "2026-12-01T00:00:00.000Z";
const SOON = "2027-01-01T00:00:00.000Z";
const LATER = "2028-01-01T00:00:00.000Z";

interface Key {
	record: TrustRecord;
	privateKeyPkcs8: Uint8Array;
}

async function key(name: string, fields: Partial<TrustRecord> = {}): Promise<Key> {
	const pair = await generateEd25519KeyPair();
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", pair.publicKeySpki as Uint8Array<ArrayBuffer>));
	const fingerprint = Buffer.from(digest).toString("hex");
	return {
		record: { name, publicKey: encodeBase64(pair.publicKeySpki), fingerprint, addedAt: ADDED, ...fields },
		privateKeyPkcs8: pair.privateKeyPkcs8,
	};
}

function as(source: Key, fields: Partial<TrustRecord>): TrustRecord {
	return { ...source.record, ...fields };
}

/** `successor` with a rotation record signed by `old`. */
async function rotated(successor: Key, old: Key, signer: Key = old): Promise<TrustRecord> {
	const signedAt = "2026-12-20T00:00:00.000Z";
	const signature = await crypto.subtle.sign(
		"Ed25519",
		await importEd25519PrivateKey(signer.privateKeyPkcs8),
		rotationPayloadBytes(old.record.fingerprint, successor.record.fingerprint, signedAt) as Uint8Array<ArrayBuffer>,
	);
	return as(successor, {
		rotation: {
			fromName: old.record.name,
			fromFingerprint: old.record.fingerprint,
			signedAt,
			signature: encodeBase64(new Uint8Array(signature)),
		},
	});
}

/** Apply a plan the way a store would, refusing to replace anything. */
function apply(local: TrustRecord[], plan: TrustImportPlan): TrustRecord[] {
	const store = new Map(local.map((record) => [record.name, record]));
	for (const { op, record } of plan.writes) {
		if (op === "add") {
			assert.ok(![...store.keys()].some((name) => name.toLowerCase() === record.name.toLowerCase()), `add replaces ${record.name}`);
		} else {
			assert.equal(store.get(record.name)?.publicKey, record.publicKey, "an update never changes the key behind a name");
		}
		store.set(record.name, record);
	}
	return [...store.values()];
}

test("a bundle round-trips canonically and holds only public records", async () => {
	const alice = await key("alice", { expiresAt: SOON });
	const bob = await key("bob", { revokedAt: REVOKED, revokedReason: "lost" });
	const { text, entries, warnings } = await createTrustBundle([bob.record, alice.record]);
	assert.deepEqual(warnings, []);
	assert.deepEqual(entries, [alice.record, bob.record]);
	assert.deepEqual(await parseTrustBundle(new TextEncoder().encode(text)), entries);
	assert.equal((await createTrustBundle(entries)).text, text);
	assert.deepEqual(Object.keys(JSON.parse(text)), ["format", "version", "entries"]);
	assert.doesNotMatch(text, /fingerprint"|PRIVATE/);
	assert.deepEqual(await parseTrustBundle((await createTrustBundle([])).text), []);
});

test("export never loses a revocation behind a second name for the key", async () => {
	const pinned = await key("zzz-new", { expiresAt: SOON });
	const { entries, warnings } = await createTrustBundle([
		pinned.record,
		as(pinned, { name: "aaa-old", revokedAt: REVOKED, expiresAt: undefined }),
	]);
	assert.equal(entries.length, 1);
	assert.equal(entries[0]!.name, "aaa-old");
	assert.equal(entries[0]!.revokedAt, REVOKED);
	assert.match(warnings.join("\n"), /revoked as "aaa-old" but still pinned as "zzz-new"/);

	// Without a revocation, the expiry is what the keyring enforces: the latest.
	const live = await createTrustBundle([pinned.record, as(pinned, { name: "other", expiresAt: LATER })]);
	assert.equal(live.entries[0]!.expiresAt, LATER);
	const forever = await createTrustBundle([pinned.record, as(pinned, { name: "other", expiresAt: undefined })]);
	assert.equal(forever.entries[0]!.expiresAt, undefined);
});

test("a removed entry exports as a revocation, while a live re-pin wins over it", async () => {
	const removed = await key("alice", { removedAt: REVOKED });
	const { text, entries, warnings } = await createTrustBundle([removed.record]);
	assert.deepEqual(warnings, []);
	assert.equal(entries[0]!.name, "alice");
	assert.equal(entries[0]!.revokedAt, REVOKED);
	assert.equal("removedAt" in entries[0]!, false);
	assert.deepEqual(await parseTrustBundle(text), entries);

	// Revoked then removed keeps the original revocation time and reason.
	const revoked = await key("bob", {
		revokedAt: "2026-12-02T00:00:00.000Z",
		revokedReason: "leak",
		removedAt: REVOKED,
	});
	const kept = await createTrustBundle([revoked.record]);
	assert.equal(kept.entries[0]!.revokedAt, "2026-12-02T00:00:00.000Z");
	assert.equal(kept.entries[0]!.revokedReason, "leak");

	// A live re-pin of the same key supersedes its stale removal tombstone.
	const live = await createTrustBundle([removed.record, as(removed, { name: "alice-new", removedAt: undefined })]);
	assert.equal(live.entries.length, 1);
	assert.equal(live.entries[0]!.name, "alice-new");
	assert.equal(live.entries[0]!.revokedAt, undefined);
	assert.deepEqual(live.warnings, []);
});

test("unfiltered removed records are neither live pins nor trusted rotation signers", async () => {
	const removed = await key("alice", { removedAt: REVOKED });
	const liveEntry = as(removed, { removedAt: undefined });
	const liveBundle = (await createTrustBundle([liveEntry])).entries;
	const plan = await planTrustImport([removed.record], liveBundle, {}, NOW);
	assert.deepEqual(plan.items.map((item) => `${item.action}:${item.status}`), ["add:needs-approval"]);
	assert.deepEqual(plan.writes, []);

	const old = await key("old", { removedAt: REVOKED });
	const next = await key("next");
	const signed = await rotated(next, old);
	const rotationBundle = (await createTrustBundle([signed])).entries;
	const rotationPlan = await planTrustImport([old.record], rotationBundle, { trust: [next.record.fingerprint] }, NOW);
	assert.equal(rotationPlan.items[0]!.rotation, "old-key-unknown");
});

test("export cleans a reason the other side would refuse", async () => {
	const bad = await key("bob", { revokedAt: REVOKED, revokedReason: `a\u001b[31m\u202eb${"x".repeat(400)}` });
	const { entries, warnings } = await createTrustBundle([bad.record]);
	assert.equal(entries[0]!.revokedReason!.length, 256);
	assert.match(entries[0]!.revokedReason!, /^a \[31m bx+$/);
	assert.equal(warnings.length, 1);
});

test("parsing rejects anything but one canonical, well-formed, public bundle", async () => {
	const alice = await key("alice");
	const bob = await key("bob");
	const { text } = await createTrustBundle([alice.record, bob.record]);
	const edit = (change: (bundle: any) => void): string => {
		const bundle = JSON.parse(text);
		change(bundle);
		return `${JSON.stringify(bundle, null, 2)}\n`;
	};
	const cases: Array<[string, string | Uint8Array, RegExp]> = [
		["not JSON", "{", /not JSON/],
		["not UTF-8", new Uint8Array([0xff, 0xfe, 0x7b]), /not UTF-8/],
		["another file", "[]\n", /not a wm-trust-bundle/],
		["unknown format", edit((b) => (b.format = "wm-trust/1")), /not a wm-trust-bundle/],
		["unknown version", edit((b) => (b.version = 2)), /unsupported version 2/],
		["oversized", `${text}${" ".repeat(TRUST_BUNDLE_MAX_BYTES)}`, /larger than 1048576 bytes/],
		["too many entries", edit((b) => (b.entries = Array.from({ length: TRUST_BUNDLE_MAX_ENTRIES + 1 }, () => ({})))), /more than 1024 entries/],
		["unknown top-level field", edit((b) => (b.signature = "x")), /unknown field "signature"/],
		["unknown entry field", edit((b) => (b.entries[0].privateKey = "x")), /unknown field "privateKey"/],
		["duplicate name", edit((b) => (b.entries[1].name = "alice")), /duplicate name "alice"/],
		["duplicate key", edit((b) => (b.entries[1].publicKey = b.entries[0].publicKey)), /duplicate key/],
		["unsafe name", edit((b) => (b.entries[0].name = "../alice")), /invalid name/],
		["markup name", edit((b) => (b.entries[0].name = "<img src=x>")), /invalid name/],
		["wrong algorithm", edit((b) => (b.entries[0].alg = "RSA")), /unsupported algorithm/],
		["not a key", edit((b) => (b.entries[0].publicKey = "AAAA")), /not a base64 Ed25519 SPKI/],
		["loose timestamp", edit((b) => (b.entries[0].addedAt = "2026-11-29")), /canonical ISO timestamp/],
		["null expiry", edit((b) => (b.entries[0].expiresAt = null)), /canonical ISO timestamp/],
		["reason without revocation", edit((b) => (b.entries[0].revokedReason = "x")), /no revokedAt/],
		[
			"control characters",
			edit((b) => Object.assign(b.entries[0], { revokedAt: REVOKED, revokedReason: "a\u001bb" })),
			/unprintable/,
		],
		["bad rotation", edit((b) => (b.entries[0].rotation = { fromName: "x" })), /invalid fromFingerprint/],
		["bad rotatedTo", edit((b) => (b.entries[0].rotatedTo = "abc")), /invalid rotatedTo/],
		["compact form", JSON.stringify(JSON.parse(text)), /not in canonical form/],
		// JSON.parse keeps the last of two equal keys; a reviewer reads the first.
		["repeated JSON key", text.replace('"name": "alice",', '"name": "mallory",\n      "name": "alice",'), /not in canonical form/],
		["reordered entries", edit((b) => b.entries.reverse()), /not in canonical form/],
		[
			"PEM private key",
			edit((b) => Object.assign(b.entries[0], { revokedAt: REVOKED, revokedReason: "-----BEGIN PRIVATE KEY-----" })),
			/private key material/,
		],
		[
			"PKCS#8 private key as a public key",
			edit((b) => (b.entries[0].publicKey = encodeBase64(alice.privateKeyPkcs8))),
			/private key material/,
		],
	];
	for (const [label, input, expected] of cases) {
		await assert.rejects(() => parseTrustBundle(input), expected, label);
	}
});

test("merge table: distrust applies on its own, grants wait for the user", async () => {
	const k = await key("alice");
	const other = await key("alice");
	const rows: Array<{
		row: string;
		local: TrustRecord[];
		incoming: TrustRecord;
		/** `action:status` of every item with no decisions. */
		undecided: string[];
		/** The local store after importing with no decisions. */
		result: TrustRecord[];
	}> = [
		{
			row: "revoked beats live",
			local: [k.record],
			incoming: as(k, { revokedAt: REVOKED, revokedReason: "leak" }),
			undecided: ["revoke:apply"],
			result: [as(k, { revokedAt: REVOKED, revokedReason: "leak" })],
		},
		{
			row: "revocation reaches every local pin of the key, whatever its name",
			local: [as(k, { name: "a" }), as(k, { name: "b", expiresAt: SOON })],
			incoming: as(k, { revokedAt: REVOKED }),
			undecided: ["revoke:apply", "revoke:apply"],
			result: [as(k, { name: "a", revokedAt: REVOKED }), as(k, { name: "b", expiresAt: SOON, revokedAt: REVOKED })],
		},
		{
			row: "a live entry never undoes a revocation",
			local: [as(k, { revokedAt: REVOKED })],
			incoming: k.record,
			undecided: [],
			result: [as(k, { revokedAt: REVOKED })],
		},
		{
			row: "nor does one under a new name",
			local: [as(k, { revokedAt: REVOKED })],
			incoming: as(k, { name: "fresh" }),
			undecided: [],
			result: [as(k, { revokedAt: REVOKED })],
		},
		{
			row: "an existing revocation keeps its own time",
			local: [as(k, { revokedAt: REVOKED })],
			incoming: as(k, { revokedAt: "2026-01-01T00:00:00.000Z", revokedReason: "other" }),
			undecided: [],
			result: [as(k, { revokedAt: REVOKED })],
		},
		{
			row: "unknown revoked key is stored as a tombstone",
			local: [],
			incoming: as(k, { revokedAt: REVOKED }),
			undecided: ["add-revoked:apply"],
			result: [as(k, { revokedAt: REVOKED })],
		},
		{
			row: "a tombstone takes a free name instead of being lost",
			local: [other.record],
			incoming: as(k, { revokedAt: REVOKED }),
			undecided: ["add-revoked:apply"],
			result: [other.record, as(k, { name: `alice.revoked-${k.record.fingerprint.slice(0, 8)}`, revokedAt: REVOKED })],
		},
		{
			row: "adding an expiry shortens",
			local: [k.record],
			incoming: as(k, { expiresAt: SOON }),
			undecided: ["shorten-expiry:apply"],
			result: [as(k, { expiresAt: SOON })],
		},
		{
			row: "an earlier expiry shortens",
			local: [as(k, { expiresAt: LATER })],
			incoming: as(k, { expiresAt: SOON }),
			undecided: ["shorten-expiry:apply"],
			result: [as(k, { expiresAt: SOON })],
		},
		{
			row: "a later expiry waits",
			local: [as(k, { expiresAt: SOON })],
			incoming: as(k, { expiresAt: LATER }),
			undecided: ["extend-expiry:needs-approval"],
			result: [as(k, { expiresAt: SOON })],
		},
		{
			row: "removing an expiry waits",
			local: [as(k, { expiresAt: SOON })],
			incoming: k.record,
			undecided: ["extend-expiry:needs-approval"],
			result: [as(k, { expiresAt: SOON })],
		},
		{ row: "unknown key waits", local: [], incoming: k.record, undecided: ["add:needs-approval"], result: [] },
		{
			row: "a taken name is a conflict",
			local: [other.record],
			incoming: k.record,
			undecided: ["add:needs-name"],
			result: [other.record],
		},
		{
			row: "names that differ only in case collide",
			local: [as(other, { name: "ALICE" })],
			incoming: k.record,
			undecided: ["add:needs-name"],
			result: [as(other, { name: "ALICE" })],
		},
		{
			row: "a revoked holder of the name is not replaced either",
			local: [as(other, { revokedAt: REVOKED })],
			incoming: k.record,
			undecided: ["add:needs-name"],
			result: [as(other, { revokedAt: REVOKED })],
		},
		{ row: "same key, other name", local: [as(k, { name: "mine" })], incoming: k.record, undecided: [], result: [as(k, { name: "mine" })] },
		{ row: "identical entry", local: [k.record], incoming: k.record, undecided: [], result: [k.record] },
	];
	for (const { row, local, incoming, undecided, result } of rows) {
		const bundle = (await createTrustBundle([incoming])).entries;
		const plan = await planTrustImport(local, bundle, {}, NOW);
		assert.deepEqual(plan.items.map((item) => `${item.action}:${item.status}`), undecided, row);
		assert.equal(plan.pending, undecided.filter((item) => !item.endsWith(":apply")).length, row);
		const after = apply(local, plan);
		assert.deepEqual(after, result, row);

		// Importing the same bundle again changes nothing.
		const again = await planTrustImport(after, bundle, {}, NOW);
		assert.deepEqual(again.writes, [], `${row}: second import`);
	}
});

test("approval, extension and rename are explicit, per fingerprint and idempotent", async () => {
	const k = await key("alice", { expiresAt: LATER });
	const other = await key("alice");
	const bundle = (await createTrustBundle([k.record])).entries;
	const fp = k.record.fingerprint;

	const added = await planTrustImport([], bundle, { trust: [fp] }, NOW);
	assert.deepEqual(apply([], added), [k.record]);
	assert.deepEqual((await planTrustImport(apply([], added), bundle, { trust: [fp] }, NOW)).writes, []);

	const local = [as(k, { expiresAt: SOON })];
	const extended = await planTrustImport(local, bundle, { extend: [fp] }, NOW);
	assert.deepEqual(apply(local, extended), [k.record]);
	assert.equal(extended.pending, 0);

	const taken = [other.record];
	// Approval alone cannot take a name; a name alone does not approve.
	assert.equal((await planTrustImport(taken, bundle, { trust: [fp] }, NOW)).items[0]!.status, "needs-name");
	const named = await planTrustImport(taken, bundle, { rename: new Map([[fp, "alice-2"]]) }, NOW);
	assert.equal(named.items[0]!.status, "needs-approval");
	const still = await planTrustImport(taken, bundle, { trust: [fp], rename: new Map([[fp, "Alice"]]) }, NOW);
	assert.equal(still.items[0]!.status, "needs-name");
	const both = await planTrustImport(taken, bundle, { trust: [fp], rename: new Map([[fp, "alice-2"]]) }, NOW);
	assert.deepEqual(apply(taken, both), [other.record, as(k, { name: "alice-2" })]);

	await assert.rejects(() => planTrustImport([], bundle, { trust: [other.record.fingerprint] }, NOW), /no key with fingerprint/);
	await assert.rejects(
		() => planTrustImport([], bundle, { rename: new Map([[fp, "../x"]]) }, NOW),
		/invalid trusted key name/,
	);
});

test("a rotation is recorded only when a locally trusted old key signed it", async () => {
	const old = await key("release-1");
	const next = await key("release-2");
	const mallory = await key("mallory");
	const fp = next.record.fingerprint;
	const signed = await rotated(next, old);
	const forged = await rotated(next, old, mallory);

	const rows: Array<[string, TrustRecord[], TrustRecord, string]> = [
		["verified", [old.record], signed, "verified"],
		["forged signature", [old.record], forged, "invalid-signature"],
		["unknown old key", [], signed, "old-key-unknown"],
		["revoked old key", [as(old, { revokedAt: REVOKED })], signed, "old-key-not-trusted"],
		["expired old key", [as(old, { expiresAt: ADDED })], signed, "old-key-not-trusted"],
	];
	for (const [row, local, incoming, check] of rows) {
		const bundle = (await createTrustBundle([incoming])).entries;
		const undecided = await planTrustImport(local, bundle, {}, NOW);
		// A good rotation is evidence for the user, never approval by itself.
		assert.deepEqual(undecided.items.map((item) => [item.status, item.rotation]), [["needs-approval", check]], row);
		assert.deepEqual(undecided.writes, [], row);

		const after = apply(local, await planTrustImport(local, bundle, { trust: [fp] }, NOW));
		const successor = after.find((record) => record.fingerprint === fp)!;
		const predecessor = after.find((record) => record.fingerprint === old.record.fingerprint);
		assert.equal(successor.rotation !== undefined, check === "verified", row);
		assert.equal(predecessor?.rotatedTo, check === "verified" ? fp : undefined, row);
		assert.deepEqual((await planTrustImport(after, bundle, { trust: [fp] }, NOW)).writes, [], `${row}: second import`);
	}

	// `wm key rotate --revoke-old`: the old key is judged as it was before this
	// import, so one approved import keeps the chain and applies the revocation.
	const cutover = (await createTrustBundle([as(old, { revokedAt: REVOKED, rotatedTo: fp }), signed])).entries;
	const after = apply([old.record], await planTrustImport([old.record], cutover, { trust: [fp] }, NOW));
	assert.equal(after.find((record) => record.name === "release-1")!.revokedAt, REVOKED);
	assert.equal(after.find((record) => record.name === "release-2")!.rotation!.fromName, "release-1");

	// Approving both keys at once records the chain at once, so that running
	// the same import again has nothing left to do.
	const pair = (await createTrustBundle([old.record, signed])).entries;
	const approved = { trust: [old.record.fingerprint, fp] };
	const together = apply([], await planTrustImport([], pair, approved, NOW));
	assert.equal(together.find((record) => record.name === "release-2")!.rotation!.fromName, "release-1");
	assert.equal(together.find((record) => record.name === "release-1")!.rotatedTo, fp);
	assert.deepEqual((await planTrustImport(together, pair, approved, NOW)).writes, []);
	// Likewise when the same import extends an expired old key.
	const lapsed = [as(old, { expiresAt: ADDED })];
	const revive = { trust: [fp], extend: [old.record.fingerprint] };
	const revived = apply(lapsed, await planTrustImport(lapsed, pair, revive, NOW));
	assert.equal(revived.find((record) => record.name === "release-2")!.rotation!.fromName, "release-1");
	assert.deepEqual((await planTrustImport(revived, pair, revive, NOW)).writes, []);

	// A record for a key already pinned here is metadata only.
	const both = [old.record, next.record];
	const known = await planTrustImport(both, (await createTrustBundle([signed])).entries, {}, NOW);
	assert.deepEqual(known.items.map((item) => `${item.action}:${item.status}`), ["record-rotation:apply"]);
	assert.equal(apply(both, known).find((record) => record.name === "release-1")!.rotatedTo, fp);
});

test("tightenings are written before anything that grants", async () => {
	const gone = await key("zed");
	const fresh = await key("abe");
	const bundle = (await createTrustBundle([fresh.record, as(gone, { revokedAt: REVOKED })])).entries;
	const plan = await planTrustImport([gone.record], bundle, { trust: [fresh.record.fingerprint] }, NOW);
	assert.deepEqual(plan.writes.map((write) => `${write.op}:${write.record.name}`), ["update:zed", "add:abe"]);
});
