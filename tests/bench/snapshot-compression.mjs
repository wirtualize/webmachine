#!/usr/bin/env node
/**
 * Reproducible snapshot-compression measurement.
 *
 *   node tests/bench/snapshot-compression.mjs            # base shell, 128 MiB
 *   node tests/bench/snapshot-compression.mjs --alpine   # Alpine if staged
 *   node tests/bench/snapshot-compression.mjs --runs 3
 *
 * Boots a real Unkernel guest, writes a file, takes a raw `snapshotBytes()`
 * snapshot, compresses that exact encoding, decompresses it (asserting the
 * bytes are identical), restores from the compressed container and reads the
 * file back. Prints one JSON report with the measured sizes and times. It
 * fails if the round trip or the restore is wrong; it does not compare
 * timings against a fixed budget (hosts vary).
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { WebMachine, compressSnapshotBytes, compressedSnapshotInfo, decompressSnapshotBytes } from "../../packages/core/dist/index.js";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};
const runs = Number(option("runs", 1));
const alpinePath = join(root, "apps/web/public/distros/alpine.erofs");
const useAlpine = args.includes("--alpine");

if (Number.isNaN(runs) || runs < 1) throw new Error("--runs must be a positive integer");
if (!existsSync(join(root, "packages/core/dist/index.js"))) {
	throw new Error("packages/core/dist is missing; run `pnpm build` first");
}
if (useAlpine && !existsSync(alpinePath)) throw new Error("Alpine image missing; run `pnpm setup`");

const distro = useAlpine ? alpinePath : undefined;
const report = { guest: useAlpine ? "alpine-erofs" : "base-shell", memoryMiB: 128, runs: [] };

for (let run = 1; run <= runs; run++) {
	const machine = await WebMachine.boot({
		memoryMiB: 128,
		display: false,
		...(distro ? { distroUrl: distro } : {}),
	});
	try {
		if (useAlpine) {
			const uid = await machine.exec("id", ["-u"]);
			if (uid.stdout.trim() !== "1000") throw new Error(`expected Alpine uid 1000, got ${uid.stdout.trim()}`);
		}
		const marker = `snapshot-compression-${run}`;
		const written = await machine.exec("sh", ["-c", `echo ${marker} > /tmp/wm-compression-bench`]);
		if (written.exitCode !== 0) throw new Error(`guest write failed: ${written.exitCode}`);

		const rawStart = performance.now();
		const raw = await machine.snapshotBytes({ stop: true });
		const rawMs = performance.now() - rawStart;
		await machine.exited;

		const compressStart = performance.now();
		const compressed = await compressSnapshotBytes(raw);
		const compressMs = performance.now() - compressStart;
		const info = compressedSnapshotInfo(compressed);
		if (!info || info.rawBytes !== raw.byteLength) throw new Error("compressed header does not describe the raw bytes");

		const decodeStart = performance.now();
		const decoded = await decompressSnapshotBytes(compressed);
		const decodeMs = performance.now() - decodeStart;
		if (Buffer.compare(Buffer.from(decoded), Buffer.from(raw)) !== 0) {
			throw new Error("decompression did not reproduce the raw snapshot");
		}

		const restoreStart = performance.now();
		const restored = await WebMachine.restoreCompressedBytes(compressed, {
			display: false,
			...(distro ? { distroUrl: distro } : {}),
		});
		const restoreMs = performance.now() - restoreStart;
		try {
			const readBack = await restored.exec("cat", ["/tmp/wm-compression-bench"]);
			if (readBack.stdout.trim() !== marker) {
				throw new Error(`restored guest file is ${JSON.stringify(readBack.stdout.trim())}, expected ${JSON.stringify(marker)}`);
			}
		} finally {
			await restored.stop().catch(() => undefined);
		}

		const ratio = compressed.byteLength / raw.byteLength;
		if (!(ratio < 0.6)) throw new Error(`compression ratio ${ratio.toFixed(3)} is not below 0.6`);
		report.runs.push({
			rawBytes: raw.byteLength,
			compressedBytes: compressed.byteLength,
			ratio: Number(ratio.toFixed(4)),
			rawEncodeMs: Number(rawMs.toFixed(1)),
			compressMs: Number(compressMs.toFixed(1)),
			decodeMs: Number(decodeMs.toFixed(1)),
			restoreMs: Number(restoreMs.toFixed(1)),
			roundTripExact: true,
		});
	} finally {
		await machine.stop().catch(() => undefined);
	}
}

const out = join(root, "bench/results", `${new Date().toISOString().replace(/[:.]/g, "-")}-snapshot-compression.json`);
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
console.log(`wrote ${out}`);
