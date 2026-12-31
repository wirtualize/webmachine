import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import test from "node:test";

import { createTrustBundle, parseTrustBundle, planTrustImport } from "@wirtualize/webmachine";

import {
	assertTrustName,
	decodePublicKeySpki,
	evaluateTrustedKey,
	findTrustedKey,
	isRemovedTrustRecord,
	isTrustName,
	matchTrustedKey,
	openTrustStore,
	parseTrustedKeyRecord,
	removedTrustRecord,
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

test("expiry and revocation metadata are parsed, normalized and evaluated against a clock", async () => {
	const key = keyPair();
	const now = Date.parse("2026-12-04T00:00:00.000Z");

	const plain = await parseTrustedKeyRecord({ name: "alice", publicKey: key.publicKey, addedAt: ADDED_AT });
	assert.equal(plain.expiresAt, undefined);
	assert.equal(evaluateTrustedKey(plain, now).status, "trusted");

	const expiring = await parseTrustedKeyRecord({
		name: "alice",
		publicKey: key.publicKey,
		addedAt: ADDED_AT,
		expiresAt: "2027-01-01T00:00:00Z",
	});
	assert.equal(expiring.expiresAt, "2027-01-01T00:00:00.000Z");
	assert.equal(evaluateTrustedKey(expiring, now).status, "trusted");
	assert.equal(evaluateTrustedKey(expiring, Date.parse("2027-01-01T00:00:00.000Z")).status, "expired");
	const expired = evaluateTrustedKey(expiring, Date.parse("2027-06-01T00:00:00.000Z"));
	assert.equal(expired.status, "expired");
	assert.match(expired.reason ?? "", /expired at 2027-01-01T00:00:00.000Z/);

	const revoked = await parseTrustedKeyRecord({
		name: "alice",
		publicKey: key.publicKey,
		addedAt: ADDED_AT,
		expiresAt: "2027-01-01T00:00:00Z",
		revokedAt: "2026-12-02T00:00:00Z",
		revokedReason: "key compromise",
	});
	assert.equal(revoked.revokedAt, "2026-12-02T00:00:00.000Z");
	// Revocation wins over expiry and never lapses.
	const evaluation = evaluateTrustedKey(revoked, now);
	assert.equal(evaluation.status, "revoked");
	assert.match(evaluation.reason ?? "", /key compromise/);
	assert.equal(evaluateTrustedKey(revoked, Date.parse("2030-01-01T00:00:00Z")).status, "revoked");

	await assert.rejects(
		() => parseTrustedKeyRecord({ name: "bob", publicKey: key.publicKey, addedAt: ADDED_AT, expiresAt: "soon" }),
		/invalid expiresAt/,
	);
	await assert.rejects(
		() => parseTrustedKeyRecord({ name: "bob", publicKey: key.publicKey, addedAt: ADDED_AT, revokedAt: "yesterday" }),
		/invalid revokedAt/,
	);
	assert.throws(() => evaluateTrustedKey({ expiresAt: "not a date" }), /invalid expiresAt/);
	assert.throws(() => evaluateTrustedKey({ revokedAt: "not a date" }), /invalid revokedAt/);
});

test("rotation metadata is kept for re-export, and damage to it never discards a revocation", async () => {
	const key = keyPair();
	const rotation = { fromName: "old", fromFingerprint: "a".repeat(64), signedAt: ADDED_AT, signature: "AAAA" };
	const base = { name: "alice", publicKey: key.publicKey, addedAt: ADDED_AT, revokedAt: ADDED_AT };

	const kept = await parseTrustedKeyRecord({ ...base, rotatedTo: "b".repeat(64), rotation });
	assert.equal(kept.rotatedTo, "b".repeat(64));
	assert.deepEqual(kept.rotation, rotation);

	const damaged = await parseTrustedKeyRecord({ ...base, rotatedTo: "nope", rotation: { ...rotation, fromName: "../x" } });
	assert.equal(damaged.rotatedTo, undefined);
	assert.equal(damaged.rotation, undefined);
	assert.equal(damaged.revokedAt, ADDED_AT);
});

test("matchTrustedKey reports the status of the pinned key without dropping the name", () => {
	const alice = keyPair();
	const mallory = keyPair();
	const now = Date.parse("2026-12-04T00:00:00.000Z");
	const trusted = [
		{ name: "alice", publicKey: alice.publicKey, expiresAt: "2027-01-01T00:00:00.000Z" },
		{ name: "bob", publicKey: mallory.publicKey, revokedAt: "2026-12-01T00:00:00.000Z" },
	];

	const active = matchTrustedKey(trusted, alice.spki, now);
	assert.equal(active?.status, "trusted");
	assert.equal(active?.key.name, "alice");
	assert.equal(findTrustedKey(trusted, alice.spki), "alice");

	const expired = matchTrustedKey(trusted, alice.spki, Date.parse("2027-02-01T00:00:00.000Z"));
	assert.equal(expired?.status, "expired");
	assert.equal(expired?.key.name, "alice");
	// The legacy name-only helper still names the matched entry; callers that
	// make a trust decision use matchTrustedKey and check the status.
	assert.equal(findTrustedKey(trusted, alice.spki), "alice");

	const revoked = matchTrustedKey(trusted, mallory.spki, now);
	assert.equal(revoked?.status, "revoked");
	assert.equal(revoked?.key.name, "bob");
	assert.equal(matchTrustedKey(undefined, alice.spki, now), undefined);
});

test("remove keeps a hidden removal tombstone that exports as revoked and re-pin clears it", async () => {
	const key = keyPair();
	const active = await parseTrustedKeyRecord({ name: "alice", publicKey: key.publicKey, addedAt: ADDED_AT });
	assert.equal(isRemovedTrustRecord(active), false);

	const removed = removedTrustRecord(active, Date.parse("2026-12-03T00:00:00.000Z"));
	assert.equal(isRemovedTrustRecord(removed), true);
	assert.equal(removed.removedAt, "2026-12-03T00:00:00.000Z");
	assert.equal(removed.revokedAt, undefined);

	// The marker round-trips through the stored record format.
	const parsed = await parseTrustedKeyRecord(removed);
	assert.equal(parsed.removedAt, "2026-12-03T00:00:00.000Z");
	assert.equal(isRemovedTrustRecord(parsed), true);
	await assert.rejects(
		() => parseTrustedKeyRecord({ name: "bob", publicKey: key.publicKey, addedAt: ADDED_AT, removedAt: "yesterday" }),
		/invalid removedAt/,
	);

	// A revoked-then-removed record keeps its revocation metadata for export.
	const revoked = await parseTrustedKeyRecord({
		name: "alice",
		publicKey: key.publicKey,
		addedAt: ADDED_AT,
		revokedAt: "2026-12-02T00:00:00.000Z",
		revokedReason: "key compromise",
	});
	const both = removedTrustRecord(revoked, Date.parse("2026-12-03T00:00:00.000Z"));
	assert.equal(both.revokedAt, "2026-12-02T00:00:00.000Z");
	assert.equal(both.revokedReason, "key compromise");
});

/** Small in-memory IndexedDB subset used by BrowserTrustStore. */
function memoryIndexedDB(): IDBFactory {
	const databases = new Map<string, Map<string, Map<string, unknown>>>();
	const open = (name: string) => {
		const request: Record<string, unknown> = {};
		queueMicrotask(() => {
			let stores = databases.get(name);
			const upgraded = stores === undefined;
			if (!stores) {
				stores = new Map();
				databases.set(name, stores);
			}
			const database = {
				objectStoreNames: { contains: (storeName: string) => stores!.has(storeName) },
				createObjectStore: (storeName: string) => {
					stores!.set(storeName, new Map());
					return {};
				},
				transaction: (storeName: string) => {
					const data = stores!.get(storeName)!;
					const transaction: Record<string, unknown> & {
						pending: number;
						aborted: boolean;
						error: unknown;
						oncomplete?: () => void;
						onerror?: () => void;
						onabort?: () => void;
						maybeComplete: () => void;
						fail: (error: unknown) => void;
					} = {
						pending: 0,
						aborted: false,
						error: undefined,
						maybeComplete() {
							if (this.pending === 0 && !this.aborted) {
								queueMicrotask(() => {
									if (!this.aborted) this.oncomplete?.();
								});
							}
						},
						fail(error: unknown) {
							if (this.aborted) return;
							this.aborted = true;
							this.error = error;
							this.onerror?.();
							this.onabort?.();
						},
						abort() {
							if (this.aborted) return;
							this.aborted = true;
							this.error = new Error("Aborted");
							this.onabort?.();
						},
					};
					const makeRequest = <T>(run: () => T) => {
						const req: Record<string, unknown> & { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
						transaction.pending++;
						queueMicrotask(() => {
							if (transaction.aborted) return;
							try {
								req.result = run();
							} catch (error) {
								req.error = error;
								req.onerror?.();
								transaction.fail(error);
								return;
							}
							req.onsuccess?.();
							transaction.pending--;
							transaction.maybeComplete();
						});
						return req;
					};
					const store = {
						getAll: () => makeRequest(() => [...data.values()]),
						get: (key: string) => makeRequest(() => data.get(key)),
						put: (value: unknown, key: string) => makeRequest(() => (data.set(key, value), key)),
						add: (value: unknown, key: string) => {
							return makeRequest(() => {
								if (data.has(key)) throw new Error("ConstraintError");
								data.set(key, value);
								return key;
							});
						},
						delete: (key: string) => makeRequest(() => void data.delete(key)),
					};
					transaction.objectStore = () => store;
					return transaction;
				},
				close: () => undefined,
			};
			request.result = database;
			if (upgraded) (request.onupgradeneeded as (() => void) | undefined)?.();
			(request.onsuccess as (() => void) | undefined)?.();
		});
		return request;
	};
	return { open } as unknown as IDBFactory;
}

test("browser remove exports a revocation, re-import revokes elsewhere, and name reuse keeps it", async () => {
	const store = await openTrustStore(memoryIndexedDB());
	assert.ok(store);
	const alice = keyPair();
	const trusted = await store.trust("alice", alice.publicKey);
	assert.equal((await store.list()).length, 1);

	assert.equal(await store.untrust(trusted.fingerprint), true);
	assert.equal(await store.list().then((keys) => keys.length), 0);
	assert.equal(await store.find(trusted.fingerprint), undefined);
	assert.equal(await store.untrust(trusted.fingerprint), false);
	const records = await store.exportRecords();
	assert.equal(records.length, 1);
	assert.equal(records[0]!.removedAt !== undefined, true);

	const bundle = await createTrustBundle(records);
	assert.equal(bundle.entries.length, 1);
	assert.equal(bundle.entries[0]!.revokedAt, records[0]!.removedAt);
	assert.equal("removedAt" in bundle.entries[0]!, false);
	const parsed = await parseTrustBundle(bundle.text);

	// Importing the exported bundle elsewhere revokes the pinned key.
	const elsewhere = await openTrustStore(memoryIndexedDB());
	assert.ok(elsewhere);
	await elsewhere.trust("bob-knows-alice", alice.publicKey);
	const plan = await planTrustImport(await elsewhere.list(), parsed);
	assert.deepEqual(plan.items.map((item) => `${item.action}:${item.status}`), ["revoke:apply"]);
	const { token } = await elsewhere.snapshot();
	await elsewhere.applyImport(plan.writes, token);
	assert.equal((await elsewhere.find(trusted.fingerprint))?.revokedAt, records[0]!.removedAt);
	assert.deepEqual((await planTrustImport(await elsewhere.list(), parsed)).items, []);
	elsewhere.close();

	// Re-pinning the same key wins over its stale removal tombstone.
	const repinned = await store.trust("alice", alice.publicKey);
	assert.equal(repinned.removedAt, undefined);
	const live = await createTrustBundle(await store.exportRecords());
	assert.equal(live.entries[0]!.revokedAt, undefined);
	store.close();

	// Reusing a removed key's name keeps the old key's removal in exports.
	const reused = await openTrustStore(memoryIndexedDB());
	assert.ok(reused);
	const oldKey = keyPair();
	const newKey = keyPair();
	const oldRecord = await reused.trust("shared", oldKey.publicKey);
	await reused.untrust(oldRecord.fingerprint);
	const newRecord = await reused.trust("shared", newKey.publicKey);
	assert.equal(newRecord.name, "shared");
	const all = await reused.exportRecords();
	assert.equal(all.length, 2);
	assert.equal(new Set(all.map((key) => key.name.toLowerCase())).size, 2);
	const exported = await createTrustBundle(all);
	assert.equal(exported.entries.length, 2);
	const oldEntry = exported.entries.find((entry) => entry.publicKey === oldKey.publicKey);
	const newEntry = exported.entries.find((entry) => entry.publicKey === newKey.publicKey);
	assert.ok(oldEntry?.revokedAt);
	assert.match(oldEntry.name, /^shared\.removed-[0-9a-f]{8}$/);
	assert.equal(newEntry?.revokedAt, undefined);
	reused.close();

	// An imported revocation under that name displaces, not deletes, the old removal.
	const hostileTarget = await openTrustStore(memoryIndexedDB());
	assert.ok(hostileTarget);
	const targetOld = await hostileTarget.trust("shared", oldKey.publicKey);
	await hostileTarget.untrust(targetOld.fingerprint);
	const hostileEntry = {
		name: "shared",
		publicKey: newKey.publicKey,
		fingerprint: await publicKeyFingerprint(newKey.spki),
		addedAt: ADDED_AT,
		revokedAt: "2026-12-04T00:00:00.000Z",
	};
	const hostile = (await createTrustBundle([hostileEntry])).entries;
	const hostilePlan = await planTrustImport(await hostileTarget.list(), hostile);
	const hostileSnap = await hostileTarget.snapshot();
	await hostileTarget.applyImport(hostilePlan.writes, hostileSnap.token);
	const hostileAll = await hostileTarget.exportRecords();
	assert.equal(hostileAll.length, 2);
	assert.equal(new Set(hostileAll.map((key) => key.name.toLowerCase())).size, 2);
	const keptOld = hostileAll.find((key) => key.fingerprint === targetOld.fingerprint);
	assert.ok(keptOld?.removedAt);
	assert.match(keptOld.name, /^shared\.removed-[0-9a-f]{8}$/);
	assert.equal(hostileAll.find((key) => key.fingerprint === hostileEntry.fingerprint)?.revokedAt, hostileEntry.revokedAt);
	hostileTarget.close();
});
