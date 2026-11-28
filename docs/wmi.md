# `.wmi` machine definitions (format `wmi/1`)

A `.wmi` file is a portable machine definition for WebMachine. It records the
backend, guest architecture, memory, CPU and device configuration, the kernel
build, and content-addressed references to disk layers.

There are two on-disk forms with the same `wmi/1` manifest:

- **Sidecar** — a JSON manifest plus layer files beside it (or HTTPS URLs).
  Human-reviewable and layer-reusable.
- **Container** — one gzip-compressed ustar archive containing `manifest.json`
  and every local layer. Self-contained and portable as a single file.

`wm image inspect` and `wm boot --image` detect the form by the gzip magic
(`1f 8b`). A plain JSON file keeps working exactly as before.

**Containers are unsigned.** SHA-256 verification detects corruption and
tampering relative to the manifest, but it does not prove who created the
image. A manifest and its hashes can be replaced together. Signatures are not
implemented.

## Manifest example

```json
{
  "format": "wmi/1",
  "name": "alpine-dev",
  "createdAt": "2026-11-28T11:00:00.000Z",
  "machine": {
    "backend": "unkernel",
    "arch": "aarch64",
    "memoryMiB": 256,
    "cpus": 1,
    "display": { "width": 640, "height": 480 },
    "network": "none",
    "persistence": false
  },
  "layers": [
    {
      "role": "distro",
      "path": "alpine.erofs",
      "size": 4046848,
      "sha256": "2b4d5ce3a4eaec57d772bce26d15647b1fd9fd48d52eeb2563b3a1bd66735115",
      "description": "alpine.erofs"
    }
  ],
  "kernel": { "package": "unkernel", "version": "0.2.0-261127-3b71fa5" },
  "provenance": {
    "generator": "wm 0.1.0",
    "license": "MIT (WebMachine); see THIRD_PARTY_NOTICES.md"
  }
}
```

## Commands

```bash
pnpm build

# Sidecar manifest (copies the distro beside the manifest if needed).
pnpm exec wm image create --name alpine-dev \
  --distro ./apps/web/public/distros/alpine.erofs \
  --out ./alpine-dev.wmi --mem 512

# Single-file container: manifest + all local layers, verified before packing.
pnpm exec wm image pack ./alpine-dev.wmi --out ./alpine-dev.wmi.gz

# Validate structure, manifest and layer hashes without writing anything.
pnpm exec wm image inspect ./alpine-dev.wmi.gz

# Safe extraction; refuses existing files unless --force.
pnpm exec wm image unpack ./alpine-dev.wmi.gz --out ./alpine-dev --force

# Boot directly from a container (unpacked to a private temp dir, then removed).
pnpm exec wm boot --image ./alpine-dev.wmi.gz -- uname -m
```

`wm image create` computes each local layer's size and SHA-256 and writes
relative layer paths so the manifest directory can be moved. `wm image inspect`
validates the schema; for sidecars it checks paths, sizes and checksums relative
to the manifest, and for containers it also validates the archive.

`wm image pack` requires `size` and `sha256` for every layer, rejects remote
(`http`/`https`) layers, and refuses missing, non-regular, resized or
tampered files. It stores the manifest bytes unchanged.

`wm image unpack` verifies the whole archive and every layer before writing.
It writes `manifest.json` and `layers/<layer.path>` beneath `--out`, matching
the container layout. The extracted manifest is unchanged, so its layer paths
are still relative to the original sidecar location; use the container with
`wm boot --image` or move the extracted layers to reconstruct a sidecar tree.

`wm boot --image` verifies a container, unpacks it to a private
`wm-wmi-*` directory under the OS temp dir, boots, and removes the directory on
success, failure and normal signal-driven shutdown. An image with no layers
boots the bundled base shell. A `kernel` layer may reference the SMP bundle,
and `cpus > 1` enables it.

## Container layout

A container is `gzip(ustar)`:

```
manifest.json              exact bytes of the `wmi/1` manifest
layers/<layer.path>        one regular file per local manifest layer
```

`<layer.path>` is the manifest's relative layer path, so `layers/alpine.erofs`
corresponds to `"path": "alpine.erofs"`. No other top-level entries are
allowed, and every archive layer must be referenced by the manifest. Layers
are stored uncompressed inside the tar; gzip compresses the whole archive.

Container metadata is deterministic: regular files only, mode `0644`,
uid/gid `0`, empty uname/gname, mtime `0`, no link targets. `pack` writes the
manifest first and layers sorted by archive path, then gzip level 9. Identical
input produces identical bytes on the same Node/zlib build and platform; the
gzip OS byte and deflate output are not promised across zlib versions.

## Validation and limits

Reading is strict and rejects the following with a non-zero exit and a clear
error:

- absolute paths, `..`, empty path segments, backslashes and control characters
- symlinks, hardlinks, directories and device entries (only regular files)
- duplicate entry names, duplicate/unreferenced layers and unknown entries
- truncated headers/data/end markers, bad tar checksums and non-ustar headers
- non-deterministic metadata, non-octal size fields and out-of-bounds sizes
- missing `size`/`sha256`, size mismatches and SHA-256 mismatches
- malformed manifests (the existing schema and relative-path validation)

Hard caps:

| Limit | Value |
| --- | --- |
| archive entries (including `manifest.json`) | 512 |
| archive path length | 255 UTF-8 bytes |
| embedded manifest | 1 MiB |
| one layer, declared or actual | 1 GiB |
| total uncompressed archive | 2 GiB (also the gunzip output cap) |

Inspect, unpack and boot decompress the archive into memory and verify hashes
there, so practical image size is bounded by available RAM as well as the
table above. There is no streaming extraction yet. Images that fit the limits
but exceed free memory fail rather than being partially extracted.

## Load in the browser

The demo's **open image** action reads a single-file `.wmi` container,
decompresses it with `DecompressionStream`, validates the tar (bounds, paths,
checksums, duplicate/unreferenced entries), checks the embedded layer sizes and
SHA-256 with WebCrypto, and boots the distro layer through an in-memory
read-only `BlockDevice`. No HTTP Range server is needed.

The browser loader currently supports the `unkernel` backend and an embedded
`distro` layer. Kernel layers, remote layers and sidecar-only JSON manifests
must be staged by the CLI/server path instead; errors are explicit. Invalid
files leave the running machine untouched.

## Guarantees and limits

- Schema and path validation reject malformed manifests and path traversal.
- Layer integrity is checked against declared size/SHA-256 in both sidecars and
  containers; container inspection never trusts tar boundaries.
- Extraction refuses to follow symlinked parents or write outside `--out`;
  existing files require `--force`.
- Remote HTTPS layers are accepted by the sidecar schema; `inspect` does not
  fetch them, and `wm boot --image` passes a remote distro/kernel URL through.
  `wm image pack` refuses them because a container must embed its layers.
- The manifest does not embed credentials, game images or copyrighted OS
  images; layer provenance and distribution are the caller's responsibility.
- Not yet implemented: signatures/authentication, streaming or random-access
  container reads, multi-layer disambiguation, migration/reboot policy, and
  browser-side image loading. Those are tracked in `ROADMAP.md`.
