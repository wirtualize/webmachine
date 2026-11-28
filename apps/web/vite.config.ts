import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Cross-origin isolation is required for SharedArrayBuffer, worker SMP and
// unkernel's shared-memory transports. Production hosts must send these too.
const isolationHeaders = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
	"Cross-Origin-Resource-Policy": "cross-origin",
};

export default defineConfig({
	server: {
		headers: isolationHeaders,
		port: 5173,
	},
	preview: {
		headers: isolationHeaders,
		port: 4173,
	},
	resolve: {
		alias: {
			"@wirtualize/webmachine": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
			"@wirtualize/webmachine-v64": fileURLToPath(new URL("../../packages/v64/src/index.ts", import.meta.url)),
		},
	},
	build: {
		target: "es2022",
		rollupOptions: {
			// Two pages: the aarch64 Unkernel demo at / and the separate
			// full-system x86-64 v64 lab at /v64.html. They share the public
			// directory but not the runtime.
			input: {
				main: fileURLToPath(new URL("./index.html", import.meta.url)),
				v64: fileURLToPath(new URL("./v64.html", import.meta.url)),
			},
		},
	},
	optimizeDeps: {
		// unkernel resolves its wasm with `new URL(..., import.meta.url)`;
		// keeping it out of the dep optimizer preserves that asset URL.
		exclude: ["unkernel"],
	},
});
