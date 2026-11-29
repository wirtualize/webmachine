import type { V64SupportReport } from "./types.js";

interface SupportScope {
	WebAssembly?: unknown;
	document?: unknown;
	V86?: unknown;
	crypto?: { getRandomValues?: unknown; subtle?: { digest?: unknown } };
}

/**
 * Feature-detect the pieces the v64 MVP actually needs.
 *
 * Unlike Unkernel, v64 does not require JSPI: its Wasm build runs through the
 * regular WebAssembly API. SharedArrayBuffer / COOP+COEP are only needed for
 * v64's parallel mode, which this one-core backend does not use. The browser
 * document is still required for the VGA canvas.
 */
export function checkV64Support(scope: SupportScope = globalThis as SupportScope): V64SupportReport {
	const reasons: string[] = [];
	if (typeof scope.document === "undefined") reasons.push("a browser document is required for the VGA canvas");
	if (typeof scope.WebAssembly !== "object" && typeof scope.WebAssembly !== "function") {
		reasons.push("WebAssembly is unavailable");
	}
	if (typeof scope.V86 !== "function") {
		reasons.push("v64's build/libv86.js is not loaded (global V86 is missing)");
	}
	if (!scope.crypto || typeof scope.crypto.getRandomValues !== "function") {
		reasons.push("crypto.getRandomValues is unavailable");
	}
	if (!scope.crypto?.subtle || typeof scope.crypto.subtle.digest !== "function") {
		reasons.push("crypto.subtle is unavailable (artifact SHA-256 checks need a secure context)");
	}
	return { supported: reasons.length === 0, reasons };
}
