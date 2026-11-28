# `.wmi` machine definitions (format `wmi/1`)

A `.wmi` file is a portable, reviewable JSON machine definition for
WebMachine. It records the backend, guest architecture, memory, CPU and device
configuration, the kernel build, and content-addressed references to disk
layers.

**It is not a self-contained container yet.** In v1, layers live beside the
manifest (or at an HTTPS URL). A later format can package the same fields into
one archive without changing the meaning of the manifest.

## Example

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

## Create, inspect, boot

```bash
pnpm build
pnpm exec wm image create --name alpine-dev \
  --distro ./apps/web/public/distros/alpine.erofs \
  --out ./alpine-dev.wmi --mem 512
pnpm exec wm image inspect ./alpine-dev.wmi
pnpm exec wm boot --image ./alpine-dev.wmi -- uname -m
```

`wm image create` copies a distro layer into the manifest's directory when it
is not already there, computes its size and SHA-256, and writes relative layer
paths so the directory can be moved. `wm image inspect` validates the schema,
relative paths (no `..`, no absolute paths), layer sizes and checksums; it
exits non-zero on a mismatch. `wm boot --image` verifies the same before
booting.

An image with no layers boots the bundled base shell. A `kernel` layer may
reference the SMP bundle, and `cpus > 1` enables it in `wm boot`.

## Guarantees and limits

- Schema and path validation reject malformed manifests and path traversal.
- Layer integrity is checked against declared size/SHA-256.
- Remote HTTPS layers are accepted by the schema; `inspect` does not fetch
  them, and `wm boot --image` passes a remote distro/kernel URL through.
- The manifest does not embed credentials, game images or copyrighted OS
  images; layer provenance and distribution are the caller's responsibility.
- Not yet implemented: single-file packaging, signatures, compression,
  multi-layer disambiguation, migration/reboot policy, and browser-side image
  loading. Those are tracked in `ROADMAP.md`.
