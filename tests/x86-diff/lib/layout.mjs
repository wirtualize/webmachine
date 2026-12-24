// The addresses of native/layout.h, parsed so that there is one definition.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const ROOT = path.dirname(path.dirname(HERE));
export const V64_DIR = process.env.V64_DIR || path.join(ROOT, "experiments/v64/.cache/v64");
export const V64_WASM = process.env.V64_WASM || path.join(V64_DIR, "build/v86.wasm");
export const V64_COMMIT = "bc033e209fe7add85f6f66a0b29d8c23ea896eeb";
/** Built harness and temporary batches (gitignored) */
export const BUILD_DIR = path.join(ROOT, "experiments/v64/.cache/x86-diff");

export const L = {};
for (const [, name, value] of fs
	.readFileSync(path.join(HERE, "native/layout.h"), "utf8")
	.matchAll(/^#define\s+(\w+)\s+(0x[0-9a-fA-F]+|\d+)\b/gm)) {
	L[name] = Number(value);
}

export const REGISTERS = [
	"rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
	"r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
];
export const FLAG = { CF: 1, PF: 4, AF: 16, ZF: 64, SF: 128, TF: 256, IF: 512, DF: 1024, OF: 2048, RF: 65536, AC: 1 << 18 };
export const STATUS_FLAGS = 0x8d5;
