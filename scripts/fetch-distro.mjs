#!/usr/bin/env node
/**
 * Fetch and verify a distro image for the browser demo.
 *
 *   node scripts/fetch-distro.mjs [alpine|debian] [--force]
 *
 * Images are release assets of the pinned unkernel version. They are not
 * committed; the demo falls back to the base shell when they are absent.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const corePkg = JSON.parse(await readFile(join(root, "packages/core/package.json"), "utf8"));
const version = corePkg.dependencies.unkernel;
const release = `v${version}`;
const outDir = join(root, "apps/web/public/distros");

const argv = process.argv.slice(2);
const force = argv.includes("--force");
const name = argv.find((arg) => !arg.startsWith("-")) ?? "alpine";

async function fetchOk(url) {
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error(`GET ${url} -> ${response.status} ${response.statusText}`);
	return response;
}

async function main() {
	console.log(`unkernel ${version} (${release})`);
	const index = await (await fetchOk(`https://github.com/pithings/unkernel/releases/download/${release}/distros.json`)).json();
	const distro = index.distros?.find((entry) => entry.name === name);
	if (!distro) throw new Error(`no distro named ${name}; available: ${index.distros?.map((d) => d.name).join(", ")}`);

	await mkdir(outDir, { recursive: true });
	const out = join(outDir, distro.file);
	const existing = await stat(out).catch(() => undefined);
	if (existing && existing.size === distro.size && !force) {
		console.log(`${out} already present (${distro.size} bytes); verifying checksum`);
	} else {
		console.log(`downloading ${distro.file} (${(distro.size / 1e6).toFixed(1)} MB)`);
		const response = await fetchOk(`https://github.com/pithings/unkernel/releases/download/${release}/${distro.file}`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.byteLength !== distro.size) {
			throw new Error(`size mismatch: got ${bytes.byteLength}, expected ${distro.size}`);
		}
		await writeFile(out, bytes);
	}

	const bytes = await readFile(out);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha256 !== distro.sha256) throw new Error(`sha256 mismatch: got ${sha256}, expected ${distro.sha256}`);
	await writeFile(join(outDir, "distros.json"), JSON.stringify(index, null, "\t") + "\n");
	console.log(`verified ${out} (sha256 ${sha256.slice(0, 16)}…)`);
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
