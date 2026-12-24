import assert from "node:assert/strict";
import test from "node:test";

import { missingImage, recordedOrigin, resumeRefusal, type MachineOrigin, type SignerStatus } from "../src/snapshot-origin.ts";

const FINGERPRINT = "a".repeat(64);

test("a record's origin is read back, and anything unclear stays unknown", () => {
	const image = { kind: "image", name: "lab", fingerprint: FINGERPRINT };
	assert.deepEqual(recordedOrigin({ origin: image }), image);
	assert.deepEqual(recordedOrigin({ origin: { kind: "image", name: "lab" } }), { kind: "image", name: "lab" });
	assert.deepEqual(recordedOrigin({ origin: { kind: "builtin" } }), { kind: "builtin" });

	// Records from before the field: a distro URL rules an image out.
	assert.deepEqual(recordedOrigin({ distroUrl: "/distros/alpine.erofs" }), { kind: "builtin" });
	assert.equal(recordedOrigin({ memoryMiB: 64 }), undefined);
	assert.equal(recordedOrigin(undefined), undefined);

	for (const origin of [
		null,
		"builtin",
		{ kind: "other" },
		{ kind: "image" },
		{ kind: "image", name: "lab", fingerprint: "abc" },
	]) {
		// A damaged field must not fall back to the distro rule.
		assert.equal(recordedOrigin({ origin, distroUrl: "/distros/alpine.erofs" }), undefined, JSON.stringify(origin));
	}
});

test("an image session needs that very image loaded again", () => {
	const image: MachineOrigin = { kind: "image", name: "lab", fingerprint: FINGERPRINT };
	assert.equal(missingImage(image, { ...image }), undefined);
	for (const loaded of [
		{ kind: "builtin" },
		{ kind: "image", name: "other", fingerprint: FINGERPRINT },
		{ kind: "image", name: "lab", fingerprint: "b".repeat(64) },
		{ kind: "image", name: "lab" },
	] as MachineOrigin[]) {
		assert.match(missingImage(image, loaded)!, /runs lab; open that image again/, JSON.stringify(loaded));
	}
	assert.equal(missingImage({ kind: "builtin" }, { kind: "image", name: "lab" }), undefined);
	// An unrecorded origin is left to the restore itself.
	assert.equal(missingImage(undefined, { kind: "builtin" }), undefined);
});

test("only an image-free session or a currently trusted signer may resume", async () => {
	const store = (status?: SignerStatus) => async (fingerprint: string) => {
		assert.equal(fingerprint, FINGERPRINT);
		return status;
	};
	const image: MachineOrigin = { kind: "image", name: "lab", fingerprint: FINGERPRINT };

	assert.equal(await resumeRefusal({ kind: "builtin" }, store()), undefined);
	assert.equal(await resumeRefusal(image, store("trusted")), undefined);
	assert.match((await resumeRefusal(image, store("revoked")))!, /no longer signed by a trusted key \(its key is revoked\)/);
	assert.match((await resumeRefusal(image, store("expired")))!, /expired/);
	assert.match((await resumeRefusal(image, store()))!, /not trusted/);
	assert.match((await resumeRefusal({ kind: "image", name: "lab" }, store("trusted")))!, /unsigned/);
	assert.match((await resumeRefusal(undefined, store("trusted")))!, /does not record.*untick "require trusted"/);
});
