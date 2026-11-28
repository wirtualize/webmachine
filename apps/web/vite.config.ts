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
		},
	},
	build: {
		target: "es2022",
	},
	optimizeDeps: {
		// unkernel resolves its wasm with `new URL(..., import.meta.url)`;
		// keeping it out of the dep optimizer preserves that asset URL.
		exclude: ["unkernel"],
	},
});
