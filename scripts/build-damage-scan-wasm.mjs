#!/usr/bin/env node
/**
 * Assemble the WebAssembly SIMD damage-scan module embedded in
 * `apps/web/src/damage-scan.ts`.
 *
 *   node scripts/build-damage-scan-wasm.mjs          # print base64 bytes
 *   node scripts/build-damage-scan-wasm.mjs --check  # verify the embedded copy
 *
 * The module imports `env.memory` and exports
 *
 *   scan(base: i32, current: i32, stride: i32, width: i32, height: i32,
 *        largeArea: i32, result: i32) -> i32
 *
 * It compares `height` rows of `width * 4` visible bytes at `stride` byte
 * pitch using `v128` loads and `i32x4.ne` (16 bytes per iteration), writes the
 * half-open pixel bounding box `[minX, maxX, minY, maxY]` to `result`
 * (`maxY = -1` when nothing changed) and returns 1 as soon as the bounding box
 * reaches `largeArea`, otherwise 0. `stride` and the buffer offsets must be
 * 4-byte aligned (the tracker's word-aligned path); the last row may stop
 * after `width * 4` bytes.
 *
 * This is a hand-written encoder so the bytes can be regenerated without a
 * wasm toolchain; `apps/web/test/damage-scan.test.ts` cross-checks the module
 * against a byte-by-byte reference and runs this file's --check mode.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function leb(n) {
	n = n >>> 0;
	const out = [];
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return out;
}

function sleb(n) {
	const out = [];
	let more = true;
	while (more) {
		let b = n & 0x7f;
		n >>= 7;
		if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) more = false;
		else b |= 0x80;
		out.push(b & 0xff);
	}
	return out;
}

const I32 = 0x7f;
const V128 = 0x7b;
const i32c = (n) => [0x41, ...sleb(n)];
const lget = (i) => [0x20, ...leb(i)];
const lset = (i) => [0x21, ...leb(i)];
const ltee = (i) => [0x22, ...leb(i)];
const i32load = (align, offset) => [0x28, ...leb(align), ...leb(offset)];
const i32store = (align, offset) => [0x36, ...leb(align), ...leb(offset)];
const v128load = (align, offset) => [0xfd, 0x00, ...leb(align), ...leb(offset)];
const v128anytrue = [0xfd, 0x53];
const i32x4ne = [0xfd, 0x38];
const v128or = [0xfd, 0x50];
const v128const = (bytes16) => [0xfd, 0x0c, ...bytes16];

// Params: base, cur, stride, width, height, largeArea, result.
const P = { base: 0, cur: 1, stride: 2, width: 3, height: 4, large: 5, result: 6 };
// Locals (indices after the 7 params): 13 i32, then 3 v128.
const L = {
	minX: 7,
	maxX: 8,
	minY: 9,
	maxY: 10,
	y: 11,
	rb: 12,
	i: 13,
	cRow: 14,
	bRow: 15,
	first: 16,
	last: 17,
	tail: 18,
	tmp: 19,
	v1: 20,
	v2: 21,
	acc: 22,
};

export function buildDamageScanWasm() {
	const body = [];
	// minX = width; maxX = -1; minY = height; maxY = -1
	body.push(...lget(P.width), ...lset(L.minX));
	body.push(...i32c(-1), ...lset(L.maxX));
	body.push(...lget(P.height), ...lset(L.minY));
	body.push(...i32c(-1), ...lset(L.maxY));
	// rb = width << 2 (visible bytes per row)
	body.push(...lget(P.width), ...i32c(2), 0x74, ...lset(L.rb));
	// y = 0
	body.push(...i32c(0), ...lset(L.y));

	// block $done; loop $row
	body.push(0x02, 0x40);
	body.push(0x03, 0x40);
	// if y >= height: br_if 1 (leave the loop)
	body.push(...lget(L.y), ...lget(P.height), 0x4e, 0x0d, 1);
	// cRow = cur + y * stride
	body.push(...lget(P.cur), ...lget(L.y), ...lget(P.stride), 0x6c, 0x6a, ...lset(L.cRow));
	// bRow = base + y * stride
	body.push(...lget(P.base), ...lget(L.y), ...lget(P.stride), 0x6c, 0x6a, ...lset(L.bRow));
	// i = 0; acc = zero
	body.push(...i32c(0), ...lset(L.i));
	body.push(...v128const(new Array(16).fill(0)), ...lset(L.acc));

	// SIMD chunk loop: while i + 16 <= rb
	body.push(0x02, 0x40);
	body.push(0x03, 0x40);
	body.push(...lget(L.i), ...i32c(16), 0x6a, ...lget(L.rb), 0x4a, 0x0d, 1);
	body.push(...lget(L.cRow), ...lget(L.i), 0x6a, ...v128load(0, 0), ...lset(L.v1));
	body.push(...lget(L.bRow), ...lget(L.i), 0x6a, ...v128load(0, 0), ...lset(L.v2));
	body.push(...lget(L.acc), ...lget(L.v1), ...lget(L.v2), ...i32x4ne, ...v128or, ...lset(L.acc));
	body.push(...lget(L.i), ...i32c(16), 0x6a, ...lset(L.i));
	body.push(0x0c, 0);
	body.push(0x0b, 0x0b);

	// Scalar tail: while i + 4 <= rb, fold differing words into tail.
	body.push(...i32c(0), ...lset(L.tail));
	body.push(0x02, 0x40);
	body.push(0x03, 0x40);
	body.push(...lget(L.i), ...i32c(4), 0x6a, ...lget(L.rb), 0x4a, 0x0d, 1);
	body.push(
		...lget(L.tail),
		...lget(L.cRow),
		...lget(L.i),
		0x6a,
		...i32load(2, 0),
		...lget(L.bRow),
		...lget(L.i),
		0x6a,
		...i32load(2, 0),
		0x73,
		0x72,
		...lset(L.tail),
	);
	body.push(...lget(L.i), ...i32c(4), 0x6a, ...lset(L.i));
	body.push(0x0c, 0);
	body.push(0x0b, 0x0b);

	// If tail == 0 and any_true(acc) == 0: y++; continue.
	body.push(...lget(L.tail), ...lget(L.acc), ...v128anytrue, 0x72, 0x45);
	body.push(0x04, 0x40);
	body.push(...lget(L.y), ...i32c(1), 0x6a, ...lset(L.y));
	body.push(0x0c, 1);
	body.push(0x0b);

	// First differing word: i = 0; while i < rb and equal: i += 4.
	body.push(...i32c(0), ...lset(L.i));
	body.push(0x02, 0x40);
	body.push(0x03, 0x40);
	body.push(...lget(L.i), ...lget(L.rb), 0x4e, 0x0d, 1);
	body.push(
		...lget(L.cRow),
		...lget(L.i),
		0x6a,
		...i32load(2, 0),
		...lget(L.bRow),
		...lget(L.i),
		0x6a,
		...i32load(2, 0),
		0x47,
		0x0d,
		1,
	);
	body.push(...lget(L.i), ...i32c(4), 0x6a, ...lset(L.i));
	body.push(0x0c, 0);
	body.push(0x0b, 0x0b);
	body.push(...lget(L.i), ...i32c(2), 0x76, ...lset(L.first));

	// Last differing word: i = rb - 4; while i > first*4 and equal: i -= 4.
	body.push(...lget(L.rb), ...i32c(4), 0x6b, ...lset(L.i));
	body.push(0x02, 0x40);
	body.push(0x03, 0x40);
	body.push(...lget(L.i), ...lget(L.first), ...i32c(2), 0x74, 0x4c, 0x0d, 1);
	body.push(
		...lget(L.cRow),
		...lget(L.i),
		0x6a,
		...i32load(2, 0),
		...lget(L.bRow),
		...lget(L.i),
		0x6a,
		...i32load(2, 0),
		0x47,
		0x0d,
		1,
	);
	body.push(...lget(L.i), ...i32c(4), 0x6b, ...lset(L.i));
	body.push(0x0c, 0);
	body.push(0x0b, 0x0b);
	body.push(...lget(L.i), ...i32c(2), 0x76, ...lset(L.last));

	// Bounding box updates.
	body.push(...lget(L.first), ...lget(L.minX), 0x48, 0x04, 0x40);
	body.push(...lget(L.first), ...lset(L.minX));
	body.push(0x0b);
	body.push(...lget(L.last), ...i32c(1), 0x6a, ...ltee(L.tmp), ...lget(L.maxX), 0x4a, 0x04, 0x40);
	body.push(...lget(L.tmp), ...lset(L.maxX));
	body.push(0x0b);
	body.push(...lget(L.y), ...lget(L.minY), 0x48, 0x04, 0x40);
	body.push(...lget(L.y), ...lset(L.minY));
	body.push(0x0b);
	body.push(...lget(L.y), ...lset(L.maxY));
	// if (maxY - minY + 1) * (maxX - minX) >= largeArea: return 1.
	body.push(
		...lget(L.maxY),
		...lget(L.minY),
		0x6b,
		...i32c(1),
		0x6a,
		...lget(L.maxX),
		...lget(L.minX),
		0x6b,
		0x6c,
		...lget(P.large),
		0x4e,
		0x04,
		0x40,
		...i32c(1),
		0x0f,
		0x0b,
	);
	// y++; continue the row loop.
	body.push(...lget(L.y), ...i32c(1), 0x6a, ...lset(L.y));
	body.push(0x0c, 0);
	body.push(0x0b);
	body.push(0x0b);

	// Store [minX, maxX, minY, maxY] at result and return 0.
	body.push(...lget(P.result), ...lget(L.minX), ...i32store(2, 0));
	body.push(...lget(P.result), ...lget(L.maxX), ...i32store(2, 4));
	body.push(...lget(P.result), ...lget(L.minY), ...i32store(2, 8));
	body.push(...lget(P.result), ...lget(L.maxY), ...i32store(2, 12));
	body.push(...i32c(0), 0x0b);

	const funcBody = [
		// Two local groups: 13 i32 (indices 7..19), then 3 v128 (20..22).
		0x02,
		13,
		I32,
		3,
		V128,
		...body,
	];
	const typeSec = [1, 0x60, 7, I32, I32, I32, I32, I32, I32, I32, 1, I32];
	const importSec = [1, 3, 0x65, 0x6e, 0x76, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 1];
	const funcSec = [1, 0];
	const exportSec = [1, 4, 0x73, 0x63, 0x61, 0x6e, 0x00, 0];
	const codeSec = [1, ...leb(funcBody.length), ...funcBody];
	const section = (id, content) => [id, ...leb(content.length), ...content];
	return new Uint8Array([
		0x00,
		0x61,
		0x73,
		0x6d,
		0x01,
		0x00,
		0x00,
		0x00,
		...section(1, typeSec),
		...section(2, importSec),
		...section(3, funcSec),
		...section(7, exportSec),
		...section(10, codeSec),
	]);
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourcePath = join(root, "apps/web/src/damage-scan.ts");
const base64 = Buffer.from(buildDamageScanWasm()).toString("base64");

if (process.argv.includes("--check")) {
	const source = readFileSync(sourcePath, "utf8");
	const match = /const DAMAGE_SCAN_WASM_BASE64 =\s*\n?\s*"([A-Za-z0-9+/=]+)"/.exec(source);
	if (!match || match[1] !== base64) {
		console.error("apps/web/src/damage-scan.ts does not match the generator; run this script and update the embedded base64");
		process.exit(1);
	}
	console.log(`ok   damage-scan wasm matches (${base64.length} base64 chars)`);
} else {
	console.log(base64);
}
