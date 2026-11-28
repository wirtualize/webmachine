#!/usr/bin/env node
/**
 * Fetch the SMP kernel bundle for multi-CPU machines.
 *
 *   node scripts/fetch-smp.mjs [--force]
 *
 * The UP kernel is bundled in the `unkernel` npm package; the SMP build is a
 * release asset. It is gitignored; the demo falls back to one CPU without it.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const corePkg = JSON.parse(await readFile(join(root, "packages/core/package.json"), "utf8"));
const version = corePkg.dependencies.unkernel;
const release = `v${version}`;
const outDir = join(root, "apps/web/public/kernels");
const out = join(outDir, "unkernel-smp.wasm");
// Release asset for the pinned unkernel version. Override only deliberately.
const expectedSha256 = process.env.WM_SMP_SHA256 ?? "311be402b1d3ab31ebff2a5bac8dc460a89a11da5643a7247b7413ccc4c5ba34";

const force = process.argv.includes("--force");
const existing = await stat(out).catch(() => undefined);
if (existing && !force) {
	console.log(`${out} already present (${(existing.size / 1e6).toFixed(1)} MB)`);
} else {
	await mkdir(outDir, { recursive: true });
	const url = `https://github.com/pithings/unkernel/releases/download/${release}/unkernel-smp.wasm`;
	console.log(`downloading ${url}`);
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	await writeFile(out, bytes);
	console.log(`wrote ${out} (${(bytes.byteLength / 1e6).toFixed(1)} MB)`);
}

const bytes = await readFile(out);
const sha256 = createHash("sha256").update(bytes).digest("hex");
if (expectedSha256 && sha256 !== expectedSha256) {
	throw new Error(`sha256 mismatch: got ${sha256}, expected ${expectedSha256}`);
}
console.log(`sha256 ${sha256}`);
console.log("SMP kernel ready; open the demo with ?cpus=2");
