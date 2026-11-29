import assert from "node:assert/strict";
import test from "node:test";

import { validateWmiManifest } from "../dist/index.js";

const HASH = "0".repeat(64);

function manifest(layer: Record<string, unknown>): unknown {
	return {
		format: "wmi/1",
		name: "layers",
		createdAt: "2026-11-29T00:00:00.000Z",
		machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 256 },
		kernel: { package: "unkernel", version: "0.2.0" },
		layers: [layer],
	};
}

test("a layer must carry both a positive size and a SHA-256", () => {
	const valid = manifest({ role: "distro", path: "alpine.erofs", size: 4, sha256: HASH });
	assert.equal(validateWmiManifest(valid).layers[0]!.sha256, HASH);

	for (const [label, layer, pattern] of [
		["no size and no hash", { role: "distro", path: "alpine.erofs" }, /size/],
		["size only", { role: "distro", path: "alpine.erofs", size: 4 }, /sha256/],
		["hash only", { role: "distro", path: "alpine.erofs", sha256: HASH }, /size/],
		["zero size", { role: "distro", path: "alpine.erofs", size: 0, sha256: HASH }, /size/],
		["non-hex hash", { role: "distro", path: "alpine.erofs", size: 4, sha256: "A".repeat(64) }, /sha256/],
	] as const) {
		assert.throws(() => validateWmiManifest(manifest(layer)), pattern, label);
	}
});

test("remote layers need size and SHA-256 too", () => {
	assert.throws(
		() => validateWmiManifest(manifest({ role: "distro", path: "https://example.invalid/a.erofs" })),
		/size/,
	);
	const valid = validateWmiManifest(
		manifest({ role: "distro", path: "https://example.invalid/a.erofs", size: 4, sha256: HASH }),
	);
	assert.equal(valid.layers[0]!.path, "https://example.invalid/a.erofs");
});

test("layer paths reject terminal control characters", () => {
	assert.throws(
		() => validateWmiManifest(manifest({ role: "distro", path: "bad\u001b]0;pwned\u0007.erofs", size: 4, sha256: HASH })),
		/control characters/,
	);
	assert.throws(
		() => validateWmiManifest(manifest({ role: "distro", path: "bad\u009b2J.erofs", size: 4, sha256: HASH })),
		/control characters/,
	);
});

