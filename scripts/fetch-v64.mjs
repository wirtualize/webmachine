#!/usr/bin/env node
// Fetch, pin and build the v64 emulator plus the Alpine x86_64 image used by
// the Stage 1 spike. Everything lands in experiments/v64/.cache/ (gitignored);
// no emulator source, BIOS or OS image is committed.
//
//   pnpm setup:v64
//   pnpm setup:v64 -- --force      rebuild/re-download
//   pnpm setup:v64 -- --tpm        also fetch the LTS ISO used by the TPM gate
//   pnpm setup:v64 -- --diagnostics  also apply patches/v64/diagnostics/ (guest
//                                    debugging; slower, never the default)
//
// The build is the pinned commit plus the committed series in patches/v64/
// (docs/decisions/0014-v64-patch-set.md). Edits made inside the cached checkout
// are replaced, and saved in .cache/discarded/ first (--force deletes the whole
// checkout instead).
//
// Requires: git, node >= 24, rustc + wasm32-unknown-unknown, make, cc, java
// (the stock v64 Makefile uses Google Closure Compiler for the browser bundle;
// this script downloads the pinned jar, so wget is not required).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadPatchSet, patchRecords, samePatches, syncCheckout } from "./v64-patches.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CACHE = path.join(ROOT, "experiments/v64/.cache");
const V64_DIR = path.join(CACHE, "v64");
const IMAGE_DIR = path.join(CACHE, "images");
// What the current build outputs were built from; written only after a
// successful build, so an interrupted one is rebuilt.
const BUILD_STATE = path.join(CACHE, "build-state.json");

export const V64_REPO = "https://github.com/speedyHKjournalist/v64.git";
export const V64_COMMIT = "bc033e209fe7add85f6f66a0b29d8c23ea896eeb";
const CLOSURE_URL = "https://repo1.maven.org/maven2/com/google/javascript/closure-compiler/v20210601/closure-compiler-v20210601.jar";
// The same pinned image and digest as v64's tests/lib/alpine_image.mjs.
export const ISO = {
    name: "alpine-virt-3.24.0-x86_64.iso",
    url: "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-virt-3.24.0-x86_64.iso",
    sha256: "6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102",
};
// TPM 2.0 needs Alpine's LTS kernel: the virt kernel is built without
// CONFIG_TCG_TPM (a pinned fact from its boot/config-6.18.35-0-virt). The
// standard ISO is the image v64's tests/tpm/linux_tpm.mjs boots. Fetched only
// with --tpm because it is 352 MiB.
export const TPM_ISO = {
    name: "alpine-standard-3.24.0-x86_64.iso",
    url: "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-standard-3.24.0-x86_64.iso",
    sha256: "9f8bf67c1604381bf056f907d77adaf301fad9cc7b9e1fb73660c1b66f3ebd9f",
};
// BIOS files come from the pinned v64 tree. Recorded for the report; their
// licences are SeaBIOS/SeaVGABIOS (LGPLv3) and edk2/OVMF
// (BSD-2-Clause-Patent), not the adapter's BSD-2-Clause.
const BIOS = ["bios/seabios.bin", "bios/vgabios.bin"];
// OVMF pflash images, copied from the same pinned commit by
// prepare-v64-demo.mjs. The digests are the upstream blobs at V64_COMMIT;
// they are checked here and again when staging so a modified checkout or a
// tampered cache cannot silently change the firmware. `-ms` are the Secure
// Boot variants with Microsoft's enrolled keys. OVMF is licensed
// BSD-2-Clause-Patent (edk2).
const FIRMWARE = [
    {
        path: "bios/ovmf-code.fd",
        size: 3_653_632,
        sha256: "33090cc07675baa5190d9f1e84bf5176b33bcbfa9bacac522961150cdb6dbb2a",
    },
    {
        path: "bios/ovmf-vars.fd",
        size: 540_672,
        sha256: "5d2ac383371b408398accee7ec27c8c09ea5b74a0de0ceea6513388b15be5d1e",
    },
    {
        path: "bios/ovmf-secure-code.fd",
        size: 3_653_632,
        sha256: "32807682a9e5c0e2d192ecb6077941d4be8bcfa6b9cd6e60830c3a9f48c0555a",
    },
    {
        path: "bios/ovmf-vars-ms.fd",
        size: 540_672,
        sha256: "939b65c9cde1c802fa5fee66c76e83b9da3ad0bc27c17d03a9a6da9f710e6253",
    },
];
const BUILD = [
    "build/v86.wasm",           // release Rust/Wasm CPU + devices
    "build/v86-bochs-vga.js",   // display adapter plugin
    "build/v86-e1000.js",       // Intel e1000 NIC plugin (network: "wisp")
    "build/libv86.js",          // release browser bundle (Closure, DEBUG=false)
    "build/v86-tpm.js",         // TPM 2.0 (CRB) device plugin (Closure)
    "build/libtpms.wasm",       // libtpms 0.10.2 + OpenSSL, Emscripten build
];

const force = process.argv.includes("--force");
const no_iso = process.argv.includes("--no-iso");
const want_tpm = process.argv.includes("--tpm");
const diagnostics = process.argv.includes("--diagnostics");

function log(message)
{
    console.log("[v64-setup] " + message);
}

function sha256(bytes)
{
    return createHash("sha256").update(bytes).digest("hex");
}

function file_sha256(file)
{
    return sha256(fs.readFileSync(file));
}

function run(command, args, options = {})
{
    const result = spawnSync(command, args, { encoding: "utf8", ...options });
    if(result.error) throw result.error;
    if(result.status !== 0)
    {
        throw new Error(`${command} ${args.join(" ")} failed (${result.status})\n${result.stderr || result.stdout || ""}`);
    }
    return result.stdout;
}

function check_tool(command, args = ["--version"])
{
    const result = spawnSync(command, args, { encoding: "utf8" });
    if(result.error || result.status !== 0) throw new Error(`required tool not found: ${command}`);
    return (result.stdout || result.stderr).trim().split("\n")[0];
}

async function download(url, destination, expected_sha256, label)
{
    if(!force && fs.existsSync(destination))
    {
        const digest = file_sha256(destination);
        if(digest === expected_sha256)
        {
            log(`${label}: cached, sha256 ${digest}`);
            return;
        }
        log(`${label}: cached file has sha256 ${digest}, expected ${expected_sha256}; re-downloading`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    log(`${label}: downloading ${url}`);
    const response = await fetch(url, { redirect: "follow" });
    assert.ok(response.ok, `${url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = sha256(bytes);
    assert.equal(digest, expected_sha256, `${label}: SHA-256 mismatch (got ${digest})`);
    const temporary = destination + ".part";
    fs.writeFileSync(temporary, bytes);
    fs.renameSync(temporary, destination);
    log(`${label}: ${bytes.length} bytes, sha256 ${digest}`);
}

async function ensure_v64()
{
    const head = path.join(V64_DIR, ".git");
    if(fs.existsSync(head) && !force)
    {
        const current = run("git", ["-C", V64_DIR, "rev-parse", "HEAD"]).trim();
        if(current === V64_COMMIT)
        {
            log(`v64: pinned checkout ${V64_COMMIT} already present`);
            return;
        }
        log(`v64: checkout is ${current}, replacing with ${V64_COMMIT}`);
    }
    fs.rmSync(V64_DIR, { recursive: true, force: true });
    fs.mkdirSync(V64_DIR, { recursive: true });
    run("git", ["init", "-q", V64_DIR]);
    run("git", ["-C", V64_DIR, "remote", "add", "origin", V64_REPO]);
    // Fetching the commit directly is supported by GitHub. Fall back to
    // deepening the branch if the server refuses an arbitrary SHA.
    let fetched = false;
    for(const depth of ["1", "64", "512", "4096"])
    {
        try
        {
            run("git", ["-C", V64_DIR, "fetch", "-q", "--depth", depth, "origin", V64_COMMIT]);
            fetched = true;
            break;
        }
        catch(error)
        {
            log(`v64: depth ${depth} fetch of ${V64_COMMIT.slice(0, 12)} failed; trying deeper`);
        }
    }
    if(!fetched) run("git", ["-C", V64_DIR, "fetch", "-q", "origin", "master"]);
    run("git", ["-C", V64_DIR, "checkout", "-q", V64_COMMIT]);
    const current = run("git", ["-C", V64_DIR, "rev-parse", "HEAD"]).trim();
    assert.equal(current, V64_COMMIT, "v64 checkout is not the pinned commit");
    log(`v64: checked out ${current}`);
}

// Verify the OVMF blobs in the pinned checkout against the upstream digests.
// git already pins them by commit; this catches a hand-edited or partial
// cache before prepare-v64-demo.mjs stages them into the web app.
function ensure_firmware()
{
    for(const firmware of FIRMWARE)
    {
        const file = path.join(V64_DIR, firmware.path);
        assert.ok(
            fs.existsSync(file),
            `the pinned v64 checkout is missing ${firmware.path}; delete experiments/v64/.cache/v64 and rerun pnpm setup:v64`,
        );
        const size = fs.statSync(file).size;
        assert.equal(size, firmware.size, `${firmware.path}: size ${size} != pinned ${firmware.size}`);
        const digest = file_sha256(file);
        assert.equal(
            digest,
            firmware.sha256,
            `${firmware.path}: SHA-256 ${digest} != pinned ${firmware.sha256} at ${V64_COMMIT}`,
        );
        log(`${firmware.path}: OVMF, ${size} bytes, sha256 ${digest}`);
    }
}

async function ensure_closure()
{
    const jar = path.join(V64_DIR, "closure-compiler/compiler.jar");
    if(!force && fs.existsSync(jar) && fs.statSync(jar).size > 1_000_000)
    {
        log("closure: cached compiler.jar");
        return;
    }
    fs.mkdirSync(path.dirname(jar), { recursive: true });
    log("closure: downloading the Makefile's pinned compiler");
    const response = await fetch(CLOSURE_URL);
    assert.ok(response.ok, `${CLOSURE_URL}: HTTP ${response.status}`);
    fs.writeFileSync(jar, Buffer.from(await response.arrayBuffer()));
    log(`closure: ${fs.statSync(jar).size} bytes`);
}

function read_build_state()
{
    try
    {
        return JSON.parse(fs.readFileSync(BUILD_STATE, "utf8"));
    }
    catch
    {
        return null;
    }
}

/** Why the existing build outputs cannot be reused, or null when they can. */
function stale_reason(state, patches, source)
{
    if(force) return "--force";
    if(!state) return "no record of what the outputs were built from";
    if(source.changed) return "the sources were rewritten";
    if(state.commit !== V64_COMMIT || state.tree !== source.tree || !samePatches(state.patches, patches))
    {
        return "the patch set changed";
    }
    const altered = BUILD.find(file => {
        const full = path.join(V64_DIR, file);
        return !fs.existsSync(full) || file_sha256(full) !== state.artifacts?.[file];
    });
    return altered ? `${altered} is missing or not the recorded build` : null;
}

async function build_v64(patches)
{
    const state = read_build_state();
    const source = syncCheckout({
        checkout: V64_DIR,
        commit: V64_COMMIT,
        patches,
        known_tree: state?.tree,
        backup_dir: path.join(CACHE, "discarded"),
        log,
    });
    const reason = stale_reason(state, patches, source);
    if(!reason)
    {
        log("v64: all build artifacts present and built from this patch set");
        return source.tree;
    }
    log(`v64: building ${BUILD.join(", ")} (${reason})`);
    fs.rmSync(BUILD_STATE, { force: true });
    for(const file of BUILD) fs.rmSync(path.join(V64_DIR, file), { force: true });
    run("make", BUILD, { cwd: V64_DIR, stdio: "inherit" });
    for(const file of BUILD)
    {
        assert.ok(fs.existsSync(path.join(V64_DIR, file)), `build did not produce ${file}`);
    }
    fs.writeFileSync(BUILD_STATE, JSON.stringify({
        commit: V64_COMMIT,
        tree: source.tree,
        patches: patchRecords(patches),
        artifacts: Object.fromEntries(BUILD.map(file => [file, file_sha256(path.join(V64_DIR, file))])),
    }, null, 2) + "\n");
    return source.tree;
}

function record_host()
{
    return {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        cpu: (() => {
            try
            {
                return fs.readFileSync("/proc/cpuinfo", "utf8").match(/^model name\s*:\s*(.+)$/m)?.[1] || null;
            }
            catch
            {
                return null;
            }
        })(),
        cpus: (() => { try { return fs.readFileSync("/proc/cpuinfo", "utf8").match(/^processor\s*:/gm)?.length || null; } catch { return null; } })(),
        memory_kib: (() => {
            try { return Number(fs.readFileSync("/proc/meminfo", "utf8").match(/^MemTotal:\s+(\d+)/m)?.[1]) || null; } catch { return null; }
        })(),
        date: new Date().toISOString(),
    };
}

async function main()
{
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
    log(`v64: ${check_tool("git")}`);
    log(`node: ${process.version}`);
    log(`rustc: ${check_tool("rustc")}`);
    log(`java: ${check_tool("java", ["-version"])}`);
    const targets = run("rustup", ["target", "list", "--installed"]);
    assert.match(targets, /\bwasm32-unknown-unknown\b/, "install the Rust target: rustup target add wasm32-unknown-unknown");

    await ensure_v64();
    await ensure_closure();
    const patches = loadPatchSet({ diagnostics });
    const tree = await build_v64(patches);
    // after build_v64, which restores any tracked file that had been changed
    ensure_firmware();

    const iso_file = path.join(IMAGE_DIR, ISO.name);
    if(no_iso)
    {
        assert.ok(fs.existsSync(iso_file), "--no-iso was given but the ISO is not cached");
        assert.equal(file_sha256(iso_file), ISO.sha256, "cached ISO SHA-256");
        log("ISO: using the cached image (--no-iso)");
    }
    else
    {
        await download(ISO.url, iso_file, ISO.sha256, "ISO");
    }

    // The LTS image is optional: only the TPM gate needs it. Record it when
    // requested or already cached, so setup:v64-demo can stage it.
    const tpm_iso_file = path.join(IMAGE_DIR, TPM_ISO.name);
    let tpm_iso = null;
    if(want_tpm || fs.existsSync(tpm_iso_file))
    {
        if(no_iso)
        {
            assert.ok(fs.existsSync(tpm_iso_file), "--no-iso --tpm was given but the LTS ISO is not cached");
            assert.equal(file_sha256(tpm_iso_file), TPM_ISO.sha256, "cached LTS ISO SHA-256");
            log("LTS ISO: using the cached image (--no-iso)");
        }
        else
        {
            await download(TPM_ISO.url, tpm_iso_file, TPM_ISO.sha256, "LTS ISO");
        }
        tpm_iso = {
            name: TPM_ISO.name,
            url: TPM_ISO.url,
            size: fs.statSync(tpm_iso_file).size,
            sha256: file_sha256(tpm_iso_file),
        };
    }

    const artifacts = {
        v64: {
            repo: V64_REPO,
            commit: V64_COMMIT,
            license: "BSD-2-Clause",
            source: path.relative(ROOT, V64_DIR),
            patches: patchRecords(patches),
            ...(diagnostics ? { diagnostics: true } : {}),
            tree,
        },
        iso: {
            name: ISO.name,
            url: ISO.url,
            size: fs.statSync(iso_file).size,
            sha256: file_sha256(iso_file),
        },
        ...(tpm_iso ? { tpm_iso } : {}),
        artifacts: Object.fromEntries(BUILD.map(file => {
            const full = path.join(V64_DIR, file);
            return [file, { size: fs.statSync(full).size, sha256: file_sha256(full) }];
        })),
        bios: Object.fromEntries([...BIOS, ...FIRMWARE.map(firmware => firmware.path)].map(file => {
            const full = path.join(V64_DIR, file);
            assert.ok(fs.existsSync(full), `missing ${file}`);
            return [file, { size: fs.statSync(full).size, sha256: file_sha256(full) }];
        })),
        host: record_host(),
        built_at: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(CACHE, "artifacts.json"), JSON.stringify(artifacts, null, 2) + "\n");
    log("wrote " + path.relative(ROOT, path.join(CACHE, "artifacts.json")));
    log("next: pnpm test:v64-sdk");
    log(want_tpm ? "next: pnpm setup:v64-demo && pnpm test:v64-tpm" : "TPM gate: rerun with `-- --tpm` to fetch the LTS ISO");
}

await main();
