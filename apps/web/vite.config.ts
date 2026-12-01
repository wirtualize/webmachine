import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

// Cross-origin isolation is required for SharedArrayBuffer, worker SMP and
// unkernel's shared-memory transports. Production hosts must send these too.
const isolationHeaders = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
	"Cross-Origin-Resource-Policy": "cross-origin",
};

/**
 * Serve the user-provided Windows ISO at /win10.iso with Range support.
 *
 * It cannot live in `public/`: Vite copies public files into `dist`, which
 * would duplicate a 6 GB image and fill the disk. The lab page only needs the
 * dev/preview server.
 */
function windowsIso(route: string, env: string, fallback: string): Plugin {
	const file = process.env[env] ?? fallback;
	const handler = (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void => {
		if (!req.url || !req.url.startsWith(route)) return next();
		if (!existsSync(file)) {
			res.statusCode = 404;
			res.end(`${route} not staged (expected ${file}; set ${env})`);
			return;
		}
		const size = statSync(file).size;
		const headers = { "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes" };
		const range = req.headers.range;
		if (range) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(range);
			if (!match) {
				res.statusCode = 416;
				res.end();
				return;
			}
			const start = match[1] ? Number(match[1]) : 0;
			const end = match[2] ? Number(match[2]) : size - 1;
			if (start >= size || end < start) {
				res.writeHead(416, { "Content-Range": `bytes */${size}` });
				res.end();
				return;
			}
			res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
			if (req.method === "HEAD") res.end();
			else createReadStream(file, { start, end }).pipe(res);
			return;
		}
		res.writeHead(200, { ...headers, "Content-Length": size });
		if (req.method === "HEAD") res.end();
		else createReadStream(file).pipe(res);
	};
	return {
		name: `iso:${route}`,
		configureServer(server) {
			server.middlewares.use(handler);
		},
		configurePreviewServer(server) {
			server.middlewares.use(handler);
		},
	};
}

export default defineConfig({
	plugins: [
		windowsIso("/win10.iso", "WM_WIN10_ISO", "/home/agent/assets/win10-22h2.iso"),
		windowsIso("/win81.iso", "WM_WIN81_ISO", "/home/agent/assets/win81-eval-ja.iso"),
		windowsIso("/tiny10.iso", "WM_TINY10_ISO", "/home/agent/assets/tiny10-x64-23h2.iso"),
		windowsIso("/nano11.iso", "WM_NANO11_ISO", "/home/agent/assets/nano11-25h2.iso"),
		// FAT media disks built by experiments/windows/media/build-fat-media.py.
		// The browser fetches the whole image as an ArrayBuffer and v64 attaches
		// it as hda; these are outside the repository and never in `public/`.
		windowsIso("/nano11-fat.img", "WM_NANO11_FAT_IMG", "/home/agent/.cache/wm-nano11/nano11-fat.img"),
		windowsIso("/nano11-boot.img", "WM_NANO11_BOOT_IMG", "/home/agent/.cache/wm-nano11/nano11-boot-probe.img"),
		// Host-built target disk image streamed into the IdbDisk by
		// experiments/windows/nano11/preload-disk.mjs (Range requests only).
		windowsIso("/wm-disk.img", "WM_NANO11_DISK_IMG", ""),
	],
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
			"@wirtualize/webmachine-runtime": fileURLToPath(new URL("../../packages/runtime/src/index.ts", import.meta.url)),
			"@wirtualize/webmachine-v64": fileURLToPath(new URL("../../packages/v64/src/index.ts", import.meta.url)),
		},
	},
	build: {
		target: "es2022",
		rollupOptions: {
			// Separate pages: the aarch64 Unkernel demo at /, the full-system
			// x86-64 v64 lab at /v64.html, the Windows media lab at
			// /windows.html and the experimental multi-machine lab at
			// /multi.html. They share the public directory but not the runtime.
			input: {
				main: fileURLToPath(new URL("./index.html", import.meta.url)),
				v64: fileURLToPath(new URL("./v64.html", import.meta.url)),
				windows: fileURLToPath(new URL("./windows.html", import.meta.url)),
				multi: fileURLToPath(new URL("./multi.html", import.meta.url)),
			},
		},
	},
	optimizeDeps: {
		// unkernel resolves its wasm with `new URL(..., import.meta.url)`;
		// keeping it out of the dep optimizer preserves that asset URL.
		exclude: ["unkernel"],
	},
});
