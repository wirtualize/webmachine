#!/usr/bin/env node
/**
 * Reproducible chunked-snapshot measurement.
 *
 *   node tests/bench/snapshot-chunks.mjs              # base shell, 128 MiB
 *   node tests/bench/snapshot-chunks.mjs --alpine     # Alpine if staged
 *   node tests/bench/snapshot-chunks.mjs --runs 3 --chunk-kib 1024
 *
 * Boots a real Unkernel guest, takes the compressed `KWZIP01` container,
 * splits it at the default 4 MiB and at `--chunk-kib`, joins both back and
 * checks they reproduce the container byte for byte. Prints one JSON report
 * and writes it to bench/results/. It measures the split/join CPU path only;
 * IndexedDB write/read times are measured in the browser gate
 * (`tests/browser/boot.spec.ts`), because Node has no IndexedDB.
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	compressSnapshotBytes,
	decompressSnapshotBytes,
	joinSnapshotChunks,
	SNAPSHOT_CHUNK_BYTES,
	splitSnapshotChunks,
	WebMachine,
} from "../../packages/core/dist/index.js";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};
const runs = Number(option("runs", 1));
const chunkKiB = Number(option("chunk-kib", 1024));
const fillMiB = Number(option("fill-mib", 0));
const alpinePath = join(root, "apps/web/public/distros/alpine.erofs");
const useAlpine = args.includes("--alpine");

if (Number.isNaN(runs) || runs < 1) throw new Error("--runs must be a positive integer");
if (!Number.isSafeInteger(chunkKiB) || chunkKiB < 4) throw new Error("--chunk-kib must be an integer of at least 4");
if (!Number.isSafeInteger(fillMiB) || fillMiB < 0) throw new Error("--fill-mib must be a non-negative integer");
if (!existsSync(join(root, "packages/core/dist/index.js"))) {
	throw new Error("packages/core/dist is missing; run `pnpm build` first");
}
if (useAlpine && !existsSync(alpinePath)) throw new Error("Alpine image missing; run `pnpm setup`");

const distro = useAlpine ? alpinePath : undefined;
const chunkBytes = chunkKiB * 1024;
const report = {
	guest: useAlpine ? "alpine-erofs" : "base-shell",
	memoryMiB: 128,
	fillMiB,
	defaultChunkBytes: SNAPSHOT_CHUNK_BYTES,
	requestedChunkBytes: chunkBytes,
	runs: [],
};

async function measure(size, container) {
	const started = performance.now();
	const split = await splitSnapshotChunks(container, { chunkBytes: size });
	const splitMs = performance.now() - started;
	const joinStarted = performance.now();
	const joined = await joinSnapshotChunks(
		split.manifest,
		split.chunks.map((bytes, index) => ({ index, bytes })),
	);
	const joinMs = performance.now() - joinStarted;
	if (Buffer.compare(Buffer.from(joined), Buffer.from(container)) !== 0) {
		throw new Error(`${size}-byte chunk join did not reproduce the container`);
	}
	return { chunks: split.manifest.chunks, splitMs: Number(splitMs.toFixed(1)), joinMs: Number(joinMs.toFixed(1)) };
}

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
		const marker = `snapshot-chunks-${run}`;
		const written = await machine.exec("sh", ["-c", `echo ${marker} > /tmp/wm-chunks-bench`]);
		if (written.exitCode !== 0) throw new Error(`guest write failed: ${written.exitCode}`);
		if (fillMiB > 0) {
			// Incompressible guest pages: 6 MiB of /dev/urandom pushes the
			// compressed container past the 4 MiB default chunk size.
			const filled = await machine.exec("dd", [
				"if=/dev/urandom",
				"of=/tmp/wm-chunks-fill",
				"bs=1M",
				`count=${fillMiB}`,
			]);
			if (filled.exitCode !== 0) throw new Error(`guest fill failed: ${filled.exitCode}`);
		}

		const rawStart = performance.now();
		const raw = await machine.snapshotBytes({ stop: true });
		const rawMs = performance.now() - rawStart;
		await machine.exited;

		const compressStart = performance.now();
		const container = await compressSnapshotBytes(raw);
		const compressMs = performance.now() - compressStart;
		const decoded = await decompressSnapshotBytes(container);
		if (Buffer.compare(Buffer.from(decoded), Buffer.from(raw)) !== 0) {
			throw new Error("decompression did not reproduce the raw snapshot");
		}

		const atDefault = await measure(SNAPSHOT_CHUNK_BYTES, container);
		const atRequested = await measure(chunkBytes, container);
		report.runs.push({
			rawBytes: raw.byteLength,
			compressedBytes: container.byteLength,
			ratio: Number((container.byteLength / raw.byteLength).toFixed(4)),
			rawEncodeMs: Number(rawMs.toFixed(1)),
			compressMs: Number(compressMs.toFixed(1)),
			chunksAt4MiB: atDefault.chunks,
			splitAt4MiBMs: atDefault.splitMs,
			joinAt4MiBMs: atDefault.joinMs,
			chunksAtRequestedSize: atRequested.chunks,
			splitAtRequestedMs: atRequested.splitMs,
			joinAtRequestedMs: atRequested.joinMs,
			roundTripExact: true,
		});
	} finally {
		await machine.stop().catch(() => undefined);
	}
}

const out = join(root, "bench/results", `${new Date().toISOString().replace(/[:.]/g, "-")}-snapshot-chunks.json`);
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
console.log(`wrote ${out}`);
