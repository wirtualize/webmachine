# @wirtualize/webmachine-cli

The `wm` command-line interface for Wirtualize WebMachine. It drives the real
Unkernel backend from Node: boot a Linux machine, run a command, open an
interactive console, and create, sign or verify portable `.wmi` machine
definitions.

Status: pre-alpha. The CLI is intentionally small; the SDK
(`@wirtualize/webmachine`) is the primary API. The experimental x86-64 v64
backend is browser-only and is not bootable from `wm`.

## Install

```sh
npm install --global @wirtualize/webmachine-cli
wm --version
```

Or run it without a global install:

```sh
npx @wirtualize/webmachine-cli --version
npx @wirtualize/webmachine-cli boot -- uname -a
```

Requirements: Node 24 or newer with JSPI (`WebAssembly.Suspending`). The
installed package contains the CLI, the SDK and the pinned `unkernel` kernel
bundle; no separate download is needed for the base shell.

## Use

```sh
wm info                         # backend support, capabilities, Node version
wm doctor                       # required runtime checks + optional demo assets
wm boot -- uname -a             # boot the base shell and run one command
wm boot --mem 512               # interactive console (Ctrl-] to leave)
wm boot --distro ./alpine.erofs -- uname -a
```

`wm boot` defaults to a 256 MiB guest, the aarch64 JIT and Unkernel's base
shell (busybox and the `kw` tools). Pass `--distro <path>` to boot an Alpine or
Debian `.erofs` image that is already on disk. Boot happens locally; no host
process is virtualized and nothing is sent to a server.

### Portable images

`.wmi` machine definitions record the guest configuration and layer hashes.
`pack` writes a deterministic single-file gzip+ustar container; `create`,
`inspect`, `unpack` and `boot --image` accept both containers and plain JSON
manifests.

```sh
wm image create --name dev --distro ./alpine.erofs --out dev.wmi
wm image pack dev.wmi --out dev.wmi
wm image inspect dev.wmi
wm boot --image dev.wmi -- uname -m
```

Ed25519 signatures and a named trust store are supported:

```sh
wm image keygen --out ./keys
wm image sign dev.wmi --key ./keys/private.pkcs8
wm image verify dev.wmi --key ./keys/public.spki
wm key trust dev-team ./keys/public.spki
wm image verify dev.wmi --trusted
wm image unpack dev.wmi --out ./dev --require-trusted
```

`verify --key` pins a public key. Without it, verification only checks the key
embedded in the manifest, which does not prove authorship. `wm key trust` is
trust-on-first-use; revocation and rotation are manual.

Trust moves between machines, and to the browser demo, as a trust bundle of
public keys:

```sh
wm key export --out trust-bundle.json
wm key import trust-bundle.json --dry-run
wm key import trust-bundle.json --trust <fingerprint>
```

Revocations and earlier expiries apply on import; new keys and later expiries
only when named. Exit status 3 means items still wait for a decision. The full
container format and trust model are in
[`docs/wmi.md`](https://github.com/wirtualize/webmachine/blob/main/docs/wmi.md).

## Limits

- Node only. The browser uses the SDK directly.
- One Unkernel backend: aarch64 Linux with the aarch64 user-mode JIT. The
  experimental v64 x86-64 backend (`@wirtualize/webmachine-v64`) needs a
  browser, a pinned v64 build and a staged ISO; it is reported by `wm info`
  but not wired into `wm boot`.
- Networking is not exposed by the CLI. The SDK app has an opt-in Wisp path.
- No PTY, signal or binary-stdin surface beyond the interactive console.
- Container images are decompressed into memory under a hard cap (2 GiB total,
  1 GiB per layer) and the decoder aborts while streaming if the cap is
  exceeded. Sidecar layers are hashed with a stream bounded by their declared
  size. Remote layers are fetched into a private temp file and verified before
  boot; `inspect` does not fetch them.

## Licence

MIT. See `LICENSE` in the package and `THIRD_PARTY_NOTICES.md` in the
repository. Unkernel's kernel bundle is GPL-2.0; Alpine and Debian images are
downloaded by the user and are not redistributed here.
