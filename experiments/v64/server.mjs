// Minimal static server for the v64 spike.
//
// It exists for one reason: the Alpine ISO is served with HTTP Range support
// so v64's async CD-ROM reader fetches 4 KiB-ish chunks instead of the whole
// 66 MiB image. The server also serves the pinned v64 browser build, BIOS and
// the harness page. It is a local experiment server, not production code.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const CACHE = path.join(ROOT, ".cache");
export const V64_DIR = path.join(CACHE, "v64");
export const IMAGE_DIR = path.join(CACHE, "images");
export const DEBIAN_DIR = path.join(CACHE, "debian");
export const RESULT_DIR = path.join(ROOT, "results");
const ARTIFACTS = path.join(CACHE, "artifacts.json");
const DEBIAN_METADATA = path.join(DEBIAN_DIR, "debian.json");

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".bin": "application/octet-stream",
    ".iso": "application/octet-stream",
    ".png": "image/png",
};

// Only these files are exposed. The v64 tree is 400+ MiB of build products
// and tests; a page needs one bundle, one Wasm module, one adapter and BIOS.
const FILES = {
    "/v64/build/libv86.js": path.join(V64_DIR, "build/libv86.js"),
    "/v64/build/v86.wasm": path.join(V64_DIR, "build/v86.wasm"),
    "/v64/build/v86-bochs-vga.js": path.join(V64_DIR, "build/v86-bochs-vga.js"),
    "/v64/build/v86-e1000.js": path.join(V64_DIR, "build/v86-e1000.js"),
    "/v64/build/v86-tpm.js": path.join(V64_DIR, "build/v86-tpm.js"),
    "/v64/build/libtpms.wasm": path.join(V64_DIR, "build/libtpms.wasm"),
    "/v64/bios/seabios.bin": path.join(V64_DIR, "bios/seabios.bin"),
    "/v64/bios/vgabios.bin": path.join(V64_DIR, "bios/vgabios.bin"),
    "/v64/bios/ovmf-code.fd": path.join(V64_DIR, "bios/ovmf-code.fd"),
    "/v64/bios/ovmf-vars.fd": path.join(V64_DIR, "bios/ovmf-vars.fd"),
    "/v64/bios/ovmf-secure-code.fd": path.join(V64_DIR, "bios/ovmf-secure-code.fd"),
    "/v64/bios/ovmf-vars-ms.fd": path.join(V64_DIR, "bios/ovmf-vars-ms.fd"),
};

/** @param {string} header @param {number} size */
export function parse_range(header, size)
{
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
    if(!match) return null;
    let start, end;
    if(match[1] === "")
    {
        const suffix = Number(match[2]);
        if(!Number.isSafeInteger(suffix) || suffix <= 0) return null;
        start = Math.max(0, size - suffix);
        end = size - 1;
    }
    else
    {
        start = Number(match[1]);
        end = match[2] === "" ? size - 1 : Number(match[2]);
    }
    if(!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) return null;
    return { start, end: Math.min(end, size - 1) };
}

function read_artifacts()
{
    if(!fs.existsSync(ARTIFACTS)) return null;
    return JSON.parse(fs.readFileSync(ARTIFACTS, "utf8"));
}

function iso_path(artifacts)
{
    return path.join(IMAGE_DIR, artifacts.iso.name);
}

function optional_iso_path(artifacts)
{
    return artifacts.tpm_iso ? path.join(IMAGE_DIR, artifacts.tpm_iso.name) : null;
}

/**
 * The optional Debian netinst image, staged by `pnpm setup:v64-debian`. It is
 * kept in its own small metadata file so `setup:v64` does not have to know
 * about it. Absent is not an error: the Alpine harness and proofs still work.
 */
function read_debian()
{
    if(!fs.existsSync(DEBIAN_METADATA)) return null;
    const metadata = JSON.parse(fs.readFileSync(DEBIAN_METADATA, "utf8"));
    if(!metadata?.name || !Number.isSafeInteger(metadata.size) || typeof metadata.sha256 !== "string")
    {
        throw new Error("invalid " + DEBIAN_METADATA + ": expected {name,size,sha256}");
    }
    return { ...metadata, path: path.join(DEBIAN_DIR, metadata.name) };
}

function common_headers(response)
{
    // The production page is cross-origin isolated. Single-core v64 does not
    // need SharedArrayBuffer, but serving the same headers here exercises the
    // deployment shape and would allow v64's parallel mode later.
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Cache-Control", "no-store");
}

export async function start_server({ port = 0, host = "127.0.0.1", harnessDir = ROOT, sdkDir = null } = {})
{
    const artifacts = read_artifacts();
    if(!artifacts) throw new Error("missing " + ARTIFACTS + ": run `pnpm setup:v64` first");
    const iso = iso_path(artifacts);
    if(!fs.existsSync(iso)) throw new Error("missing Alpine ISO " + iso + ": run `pnpm setup:v64`");
    const tpm_iso = optional_iso_path(artifacts);
    if(tpm_iso && !fs.existsSync(tpm_iso))
    {
        throw new Error("missing Alpine LTS ISO " + tpm_iso + ": run `pnpm setup:v64 -- --tpm`");
    }
    const debian = read_debian();
    if(debian && !fs.existsSync(debian.path))
    {
        throw new Error("missing Debian ISO " + debian.path + ": run `pnpm setup:v64-debian`");
    }
    const sdk_root = sdkDir ? path.resolve(sdkDir) : null;

    const iso_size = fs.statSync(iso).size;
    if(iso_size !== artifacts.iso.size) throw new Error(`ISO size changed: ${iso_size} != ${artifacts.iso.size}`);
    if(tpm_iso)
    {
        const tpm_iso_size = fs.statSync(tpm_iso).size;
        if(tpm_iso_size !== artifacts.tpm_iso.size)
        {
            throw new Error(`LTS ISO size changed: ${tpm_iso_size} != ${artifacts.tpm_iso.size}`);
        }
    }
    if(debian)
    {
        const debian_size = fs.statSync(debian.path).size;
        if(debian_size !== debian.size)
        {
            throw new Error(`Debian ISO size changed: ${debian_size} != ${debian.size}; rerun \`pnpm setup:v64-debian\``);
        }
    }

    const stats = {
        requests: 0,
        range_requests: 0,
        full_iso_requests: 0,
        iso_bytes_sent: 0,
        range_status: { 206: 0, 200: 0, 416: 0 },
        paths: new Set(),
    };

    const server = http.createServer((request, response) => {
        stats.requests++;
        common_headers(response);

        const url = new URL(request.url || "/", "http://127.0.0.1");
        stats.paths.add(url.pathname);

        if(url.pathname === "/" || url.pathname === "/index.html")
        {
            const body = fs.readFileSync(path.join(harnessDir, "harness.html"));
            response.setHeader("Content-Type", MIME[".html"]);
            response.setHeader("Content-Length", body.length);
            response.end(request.method === "HEAD" ? undefined : body);
            return;
        }

        if(url.pathname === "/harness.js")
        {
            return send_file(request, response, path.join(harnessDir, "harness.js"), MIME[".js"]);
        }

        if(sdk_root && url.pathname.startsWith("/sdk/"))
        {
            // SDK modules built by `pnpm build`. Keep the mapping inside the
            // directory: no traversal into the rest of the checkout.
            const file = path.resolve(sdk_root, url.pathname.slice("/sdk/".length));
            if(file !== sdk_root && !file.startsWith(sdk_root + path.sep))
            {
                response.statusCode = 404;
                response.end("not found\n");
                return;
            }
            if(!fs.existsSync(file) || !fs.statSync(file).isFile())
            {
                response.statusCode = 404;
                response.end("missing SDK module " + url.pathname + "\nrun `pnpm build`\n");
                return;
            }
            return send_file(request, response, file, MIME[path.extname(file)] || MIME[".bin"]);
        }

        if(url.pathname === "/meta.json")
        {
            // The Debian metadata is additive and optional; the harness and
            // proofs read it only when they ask for the Debian image.
            const meta = debian
                ? {
                    ...artifacts,
                    debian: { name: debian.name, size: debian.size, sha256: debian.sha256, release: debian.release ?? null },
                }
                : artifacts;
            const body = Buffer.from(JSON.stringify(meta, null, 2) + "\n");
            response.setHeader("Content-Type", MIME[".json"]);
            response.setHeader("Content-Length", body.length);
            response.end(request.method === "HEAD" ? undefined : body);
            return;
        }

        if(url.pathname === "/image/alpine.iso")
        {
            return send_file(request, response, iso, MIME[".iso"], stats);
        }

        if(url.pathname === "/image/debian.iso")
        {
            if(!debian)
            {
                response.statusCode = 404;
                response.end("the Debian ISO is not staged; run `pnpm setup:v64-debian`\n");
                return;
            }
            return send_file(request, response, debian.path, MIME[".iso"], stats);
        }

        if(url.pathname === "/image/alpine-standard.iso")
        {
            if(!tpm_iso)
            {
                response.statusCode = 404;
                response.end("the LTS ISO is not staged; run `pnpm setup:v64 -- --tpm`\n");
                return;
            }
            return send_file(request, response, tpm_iso, MIME[".iso"], stats);
        }

        if(Object.hasOwn(FILES, url.pathname))
        {
            const file = FILES[url.pathname];
            if(!fs.existsSync(file))
            {
                response.statusCode = 500;
                response.end("missing build artifact " + file + "\nrun `pnpm setup:v64`");
                return;
            }
            return send_file(request, response, file, MIME[path.extname(file)] || MIME[".bin"]);
        }

        response.statusCode = 404;
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.end("not found\n");
    });

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = /** @type {{port: number}} */ (server.address());
    return {
        url: `http://${host}:${address.port}`,
        port: address.port,
        server,
        artifacts,
        debian: debian
            ? { name: debian.name, size: debian.size, sha256: debian.sha256, release: debian.release ?? null, url: "/image/debian.iso" }
            : null,
        stats,
        close: () => new Promise(resolve => server.close(() => resolve())),
    };
}

function send_file(request, response, file, content_type, stats)
{
    const size = fs.statSync(file).size;
    const range_header = request.headers.range;

    response.setHeader("Content-Type", content_type);
    response.setHeader("Accept-Ranges", "bytes");

    if(!range_header)
    {
        if(stats && file.endsWith(".iso")) stats.full_iso_requests++;
        response.setHeader("Content-Length", size);
        if(request.method === "HEAD")
        {
            response.end();
            return;
        }
        fs.createReadStream(file).on("data", chunk => {
            if(stats && file.endsWith(".iso")) stats.iso_bytes_sent += chunk.length;
        }).pipe(response);
        return;
    }

    const range = parse_range(range_header, size);
    if(!range)
    {
        response.statusCode = 416;
        response.setHeader("Content-Range", `bytes */${size}`);
        response.end();
        if(stats) stats.range_status[416]++;
        return;
    }

    const length = range.end - range.start + 1;
    response.statusCode = 206;
    response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    response.setHeader("Content-Length", length);
    if(stats)
    {
        stats.range_requests++;
        stats.range_status[206]++;
        if(file.endsWith(".iso")) stats.iso_bytes_sent += length;
    }
    if(request.method === "HEAD")
    {
        response.end();
        return;
    }
    fs.createReadStream(file, { start: range.start, end: range.end }).pipe(response);
}

export function sha256_file(file)
{
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// `node experiments/v64/server.mjs` for a manual look at the page.
if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    const running = await start_server({ port: Number(process.env.PORT || 0) });
    console.log(`v64 spike: ${running.url}/`);
    console.log(`ISO: ${running.artifacts.iso.name} (${running.artifacts.iso.size} bytes, sha256 ${running.artifacts.iso.sha256})`);
}
