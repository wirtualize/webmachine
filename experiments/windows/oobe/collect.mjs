#!/usr/bin/env node
/**
 * Tiny evidence collector for the Windows lab.
 *
 * The guest reaches the host through the Wisp relay, so a `curl
 * --data-binary @C:\wm-diag.txt http://<host>:8099/upload/diag` inside the
 * guest lands here. Bodies are written verbatim to the output directory; no
 * other verb or path is accepted. This exists because typing multi-kilobyte
 * logs through the emulated PS/2 keyboard is lossy and slow.
 *
 *   node experiments/windows/oobe/collect.mjs [port] [outDir]
 */
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, basename } from "node:path";

const port = Number(process.argv[2] ?? 8099);
const outDir = resolve(process.argv[3] ?? "/tmp/opencode/wm-uploads");
mkdirSync(outDir, { recursive: true });

const server = createServer((request, response) => {
	const url = new URL(request.url ?? "/", "http://collector");
	const match = /^\/upload\/([A-Za-z0-9._-]{1,64})$/.exec(url.pathname);
	if (request.method !== "POST" || !match) {
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("expected POST /upload/<name>\n");
		return;
	}
	const chunks = [];
	let size = 0;
	request.on("data", (chunk) => {
		size += chunk.length;
		if (size > 4 * 1024 * 1024) {
			request.destroy();
			return;
		}
		chunks.push(chunk);
	});
	request.on("end", () => {
		if (size > 4 * 1024 * 1024) return;
		const body = Buffer.concat(chunks);
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const file = resolve(outDir, `${stamp}-${basename(match[1])}.txt`);
		writeFileSync(file, body);
		console.log(JSON.stringify({ at: new Date().toISOString(), remote: request.socket.remoteAddress, name: match[1], bytes: body.length, file }));
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("ok\n");
	});
});

server.listen(port, "0.0.0.0", () => {
	console.log(JSON.stringify({ ready: true, port, outDir }));
});
