import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import test from "node:test";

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
