import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import test from "node:test";

import {
	encodeBase64,
	generateEd25519KeyPair,
	importEd25519PrivateKey,
	parseWmiManifest,
	signWmiManifest,
} from "@wirtualize/webmachine";

import { WMI_CONTAINER_LIMITS, openWmiContainer } from "../src/wmi-container.ts";

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function rawHeader(path: string, size: number): Buffer {
	const header = Buffer.alloc(512, 0);
	header.write(path, 0, 100, "utf8");
	header.write("0000644\0", 100, "ascii");
	header.write("0000000\0", 108, "ascii");
	header.write("0000000\0", 116, "ascii");
	header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
	header.write("00000000000\0", 136, "ascii");
	header.fill(0x20, 148, 156);
	header.write("0", 156, 1, "ascii");
	header.write("ustar\0", 257, "ascii");
	header.write("00", 263, "ascii");
	header.write("0000000\0", 329, "ascii");
	header.write("0000000\0", 337, "ascii");
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(checksum.toString(8).padStart(6, "0"), 148, "ascii");
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

function tar(entries: Array<{ path: string; data: Uint8Array }>): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const data = Buffer.from(entry.data);
		blocks.push(rawHeader(entry.path, data.byteLength), data);
		const padding = (512 - (data.byteLength % 512)) % 512;
		if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
	}
	blocks.push(Buffer.alloc(1024, 0));
	return Buffer.concat(blocks);
}

function manifest(layers: Array<Record<string, unknown>>): string {
	return JSON.stringify({
		format: "wmi/1",
		name: "browser-layers",
		createdAt: "2026-11-29T00:00:00.000Z",
		machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 128 },
		kernel: { package: "unkernel", version: "0.2.0" },
		layers,
	});
}

function container(manifestText: string, layers: Array<{ path: string; data: Uint8Array }>): Buffer {
	return gzipSync(
		tar([
			{ path: "manifest.json", data: Buffer.from(manifestText) },
			...layers.map((layer) => ({ path: `layers/${layer.path}`, data: layer.data })),
		]),
	);
}

test("the browser loader verifies every local layer, not just the distro", async () => {
	const distro = Buffer.from("distro-bytes");
	const disk = Buffer.from("disk-bytes");
	const validManifest = manifest([
		{ role: "distro", path: "alpine.erofs", size: distro.byteLength, sha256: sha256(distro) },
		{ role: "disk", path: "data.img", size: disk.byteLength, sha256: sha256(disk) },
	]);

	const valid = await openWmiContainer(
		container(validManifest, [
			{ path: "alpine.erofs", data: distro },
			{ path: "data.img", data: disk },
		]),
	);
	assert.equal(new TextDecoder().decode(valid.distro.data), "distro-bytes");

	const badManifest = manifest([
		{ role: "distro", path: "alpine.erofs", size: distro.byteLength, sha256: sha256(distro) },
		{ role: "disk", path: "data.img", size: disk.byteLength, sha256: "0".repeat(64) },
	]);
	await assert.rejects(
		() =>
			openWmiContainer(
				container(badManifest, [
					{ path: "alpine.erofs", data: distro },
					{ path: "data.img", data: disk },
				]),
			),
		/disk layer SHA-256 mismatch/,
	);
});

test("the browser loader stops a decompression bomb at the configured cap", async () => {
	assert.equal(WMI_CONTAINER_LIMITS.maxTotalBytes, 2 * 1024 * 1024 * 1024);
	// 4 MiB of zeros compresses to a few KiB and expands far beyond the 1 MiB
	// test cap. The loader must reject while streaming, not after buffering.
	const bomb = gzipSync(Buffer.alloc(4 * 1024 * 1024, 0), { level: 9 });
	assert.ok(bomb.byteLength < 64 * 1024, `bomb fixture is unexpectedly large: ${bomb.byteLength}`);
	const started = Date.now();
	await assert.rejects(
		() => openWmiContainer(bomb, { maxTotalBytes: 1024 * 1024 }),
		/decompressed data exceeds 1048576 bytes/,
	);
	assert.ok(Date.now() - started < 10_000, "the cap must abort the stream promptly");
});

test("the browser loader reports the signer and enforces an explicit trust policy", async () => {
	const distro = Buffer.from("signed-distro-bytes");
	const text = manifest([{ role: "distro", path: "alpine.erofs", size: distro.byteLength, sha256: sha256(distro) }]);
	const pair = await generateEd25519KeyPair();
	const privateKey = await importEd25519PrivateKey(pair.privateKeyPkcs8);
	const signed = await signWmiManifest(parseWmiManifest(text), privateKey, pair.publicKeySpki);
	const bytes = container(JSON.stringify(signed), [{ path: "alpine.erofs", data: distro }]);
	const trustedKeys = [{ name: "alice", publicKey: encodeBase64(pair.publicKeySpki) }];

	const trusted = await openWmiContainer(bytes, { trustedKeys });
	assert.equal(trusted.signer.present, true);
	assert.match(trusted.signer.fingerprint ?? "", /^[0-9a-f]{64}$/);
	assert.equal(trusted.signer.trustedName, "alice");

	// Without a pinned key the signature is valid but the signer is untrusted;
	// the permissive default still loads it and reports that fact.
	const untrusted = await openWmiContainer(bytes);
	assert.equal(untrusted.signer.present, true);
	assert.equal(untrusted.signer.trustedName, undefined);

	const enforced = await openWmiContainer(bytes, { trustedKeys, requireTrusted: true });
	assert.equal(enforced.signer.trustedName, "alice");
	await assert.rejects(
		() => openWmiContainer(bytes, { trustedKeys: [], requireTrusted: true }),
		/not trusted and this page requires a trusted signer/,
	);
	const other = await generateEd25519KeyPair();
	await assert.rejects(
		() =>
			openWmiContainer(bytes, {
				trustedKeys: [{ name: "mallory", publicKey: encodeBase64(other.publicKeySpki) }],
				requireTrusted: true,
			}),
		/not trusted and this page requires a trusted signer/,
	);

	// Unsigned images are rejected by the policy even though they load by
	// default; a present-but-invalid signature is always rejected.
	const unsigned = container(text, [{ path: "alpine.erofs", data: distro }]);
	await assert.rejects(
		() => openWmiContainer(unsigned, { trustedKeys, requireTrusted: true }),
		/is not signed and this page requires a trusted signer/,
	);
	assert.equal((await openWmiContainer(unsigned)).signer.present, false);

	const changed = { ...signed, name: "changed-after-signing" };
	await assert.rejects(
		() => openWmiContainer(container(JSON.stringify(changed), [{ path: "alpine.erofs", data: distro }]), { trustedKeys }),
		/signature: signature does not match the manifest/,
	);
});

test("the browser loader labels expired and revoked pinned keys and refuses them under requireTrusted", async () => {
	const distro = Buffer.from("expiring-distro-bytes");
	const text = manifest([{ role: "distro", path: "alpine.erofs", size: distro.byteLength, sha256: sha256(distro) }]);
	const pair = await generateEd25519KeyPair();
	const privateKey = await importEd25519PrivateKey(pair.privateKeyPkcs8);
	const signed = await signWmiManifest(parseWmiManifest(text), privateKey, pair.publicKeySpki);
	const bytes = container(JSON.stringify(signed), [{ path: "alpine.erofs", data: distro }]);
	const publicKey = encodeBase64(pair.publicKeySpki);

	// An expired pin still matches by bytes so the UI can name it, but it is
	// never "trusted" and requireTrusted refuses it with a distinct message.
	const expiredKeys = [{ name: "alice", publicKey, expiresAt: "2026-01-01T00:00:00.000Z" }];
	const expired = await openWmiContainer(bytes, { trustedKeys: expiredKeys });
	assert.equal(expired.signer.trustStatus, "expired");
	assert.equal(expired.signer.trustedName, "alice");
	await assert.rejects(
		() => openWmiContainer(bytes, { trustedKeys: expiredKeys, requireTrusted: true }),
		/the signing key trusted as "alice" has expired and this page requires a currently-trusted signer/,
	);

	const revokedKeys = [
		{ name: "alice", publicKey, revokedAt: "2026-12-01T00:00:00.000Z", revokedReason: "key compromise" },
	];
	const revoked = await openWmiContainer(bytes, { trustedKeys: revokedKeys });
	assert.equal(revoked.signer.trustStatus, "revoked");
	assert.equal(revoked.signer.trustedName, "alice");
	await assert.rejects(
		() => openWmiContainer(bytes, { trustedKeys: revokedKeys, requireTrusted: true }),
		/the signing key trusted as "alice" is revoked and this page requires a currently-trusted signer/,
	);

	// A currently-valid pin still passes, and carries no status ambiguity.
	const active = await openWmiContainer(bytes, {
		trustedKeys: [{ name: "alice", publicKey, expiresAt: "2030-01-01T00:00:00.000Z" }],
		requireTrusted: true,
	});
	assert.equal(active.signer.trustStatus, "trusted");
	assert.equal(active.signer.trustedName, "alice");
});
