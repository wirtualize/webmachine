# Security and robustness audit — untrusted `.wmi` images, trust, guest boundary, supply chain

- **Commit audited:** `8ba74538bb00d4868672311fc7a6e13f2c61982c`
  (`Merge branch 'feat/package-release'`, branch `research/security-audit`,
  based on `origin/main` at the same commit).
- **Audit date:** 2026-11-29.
- **Scope:** read-only review of the parts of Wirtualize WebMachine that consume
  untrusted input. No product code or tests were changed. Files written:
  `docs/research/security-audit.md` only.
- **Environment:** Ubuntu Linux VM, Node `v24.22.2`, pnpm `12.18.0`,
  `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm test`.
- **Evidence labels:** **Verified** = reproduced in this worktree against the
  real CLI or the real browser loader module; **Verified by inspection** = the
  code path was read end to end and the behaviour follows from it, but no
  end-to-end reproduction was run; **Suspected/untested** = plausible, not
  reproduced.

---

## 1. Threat model

### Assets

| Asset | Why it matters |
| --- | --- |
| Host browser tab / CLI process | Runs the wasm kernel, parser, DOM and filesystem writes. |
| User files and terminal | `wm image unpack`, `wm boot --image` and CLI error output touch the user's filesystem and terminal. |
| Signing keys | `wm image keygen` private keys; the keyring decides which author is trusted. |
| Trust store | `~/.config/webmachine/trust` (or `$WM_KEYRING` / `$XDG_CONFIG_HOME`) is the only durable author identity. |
| Guest data / persistent disks | IndexedDB data disks (`v64-disk:*`) and the Unkernel data disk. |
| Image bytes and layer bytes | Local sidecars, packed containers and remote layers. |
| Build and release assets | `unkernel` npm package, v64 commit, Alpine ISO, SeaBIOS/OVMF firmware, `distros.json`, SMP kernel. |
| CI / release pipeline | Runs `pnpm test`, image pack/sign/unpack and browser tests. |

### Actors

1. **Malicious image author** — supplies a `.wmi` (sidecar or container) and/or
   layer bytes; may also supply a signature with their own embedded key.
2. **Network attacker / compromised mirror** — controls or alters a remote
   layer URL, a DNS answer, a CDN object or a GitHub release asset.
3. **Local attacker** — can write to an output directory, a key directory or
   the keyring, or race another process.
4. **Malicious guest** — arbitrary code inside the VM; can drive virtio, 9p,
   the framebuffer, disk and network devices.
5. **Crafted-link attacker** — sends a victim a URL with `?distro=`, `?iso=`,
   `?wisp=` or `?diskname=`.
6. **Supply-chain attacker** — tampers with npm/GitHub/ISO/firmware artifacts.

### Trust boundaries

1. **`.wmi` bytes → CLI parser.** Container gzip/tar and manifest JSON are
   untrusted; the parser is expected to bound resources and refuse unsafe paths,
   links, duplicates and unknown entries.
2. **Manifest signature → author identity.** The embedded key is *not* an
   identity. Only a pinned key (`--key`) or the local keyring (`--trusted`,
   `--require-trusted`) is a trust anchor.
3. **Manifest → layer bytes.** The signature covers layer `path`, `size` and
   `sha256`; layer bytes must be checked against those values *at the time they
   are consumed*.
4. **Image → browser DOM.** Manifest name/layer metadata is attacker-controlled
   and must not become HTML or script.
5. **Guest → host.** Guest code reaches the host only through defined devices:
   9p shared folder, Wisp network, framebuffer/WebGL/WebGPU, IndexedDB and the
   terminal. The wasm sandbox and browser origin isolation are the primary
   boundary.
6. **CLI → filesystem.** `--out`, `--force`, `--key-out`, unpack destinations
   and temp directories are host filesystem writes. Symlinks, hardlinks and
   races matter here.
7. **Build scripts → release assets.** Setup scripts and npm installation are
   trust decisions outside the guest sandbox.

### Security claims this audit checked

The format documentation makes explicit promises that were tested directly:

- strict tar/manifest validation, including links, traversal, duplicates and
  size caps (`docs/wmi.md:287-313`);
- layer integrity against declared size/SHA-256 **in both sidecars and
  containers** (`docs/wmi.md:331-338`);
- extraction that refuses symlinked parents and writes outside `--out`
  (`docs/wmi.md:334-335`);
- signature/trust semantics, including `--require-trusted` refusing unsigned or
  unknown signers (`docs/wmi.md:178-207`, ADR-0008).

Two of those promises are not true for sidecars; see **F1** and **F2**.

---

## 2. Findings, by severity

### Summary

| ID | Severity | Title | Status |
| --- | --- | --- | --- |
| F1 | **High** | Sidecar layers may omit `size`/`sha256`; a signed/trusted image then does not bind layer bytes | Verified |
| F2 | **High** | Remote sidecar layers are never fetched, size-checked or hash-checked; `inspect`/`verify --trusted` report OK and `boot` runs whatever the URL returns | Verified |
| F3 | Medium | Decompression/read amplification: browser `.wmi` decompression has no output cap; CLI caps at 2 GiB but peaks at ~2×; sidecar hashing reads whole files with no bound | Verified (browser/CLI); sidecar by inspection |
| F4 | Medium | v64 ISO/firmware/v86-wasm hashes are provenance only; runtime never verifies asset bytes | Fixed for wasm/plugins/firmware; ISO verify is opt-in (2026-11-29) |
| F5 | Low | Browser loader verifies only the `distro` layer hash; it accepts a container with a wrong `disk` layer hash | Verified |
| F6 | Low | Browser loader has no keyring/trust-anchor equivalent; it verifies the embedded key only | Verified by inspection |
| F7 | Low | `wm image unpack --force` follows an existing hardlink and overwrites the linked file | Verified |
| F8 | Low | `wm image keygen --force` follows symlinked output files (arbitrary overwrite / key corruption) | Verified |
| F9 | Low | `wm boot --image ... -- <cmd>` leaks its `wm-wmi-*` temp directory on SIGTERM/SIGINT | Verified |
| F10 | Low | `wm image create` silently overwrites its `--out`, including when `--out` is the `--distro` input | Verified |
| F11 | Low | Terminal escape injection via a sidecar `layer.path` in CLI error output | Verified |
| F12 | Low | Attacker-controlled URLs (`?distro=`, `?iso=`, `?wisp=`) cause arbitrary browser fetch/connect (limited SSRF/CSRF) | Verified by inspection |
| F13 | Low | `?diskname=` / IndexedDB disk-name collisions and guest-driven quota exhaustion | Suspected/untested |
| F14 | Info | Signature canonicalization is inconsistent for unknown `machine.display` fields; deep objects can throw | Verified |
| F15 | Info | Keyring is fail-closed: one symlinked/malformed entry blocks every trusted operation | Verified |
| F16 | Info | Supply-chain anchors and gaps (npm, GitHub release index, runtime assets) | Verified by inspection |
| F17 | Info | Wisp/9p/WebGPU guest-boundary notes | Verified by inspection / untested in part |

Counts: **0 critical, 2 high, 2 medium, 9 low, 4 info**.

### Remediation status (2026-11-29)

This section is maintained after the audit; the findings above are the state at
the audited commit.

| Finding | Status |
| --- | --- |
| F1, F2, F3, F5, F7, F8, F9, F10, F11 | **Fixed** on `main` (`fix/security-findings`): mandatory layer `size`/`sha256`, remote layers fetched and hash-verified before boot, bounded browser decompression, all-layer browser checks, hardlink/symlink-safe writes, signal cleanup, input/output refusal, control-character escaping. Regression tests in `packages/{core,cli}/test` and `apps/web/test`. |
| F14 | **Fixed**: `validateWmiManifest` rebuilds `machine.display` as `{width,height}`, so unknown nested fields are dropped like every other unknown field; test in `packages/core/test/signature.test.ts`. |
| F4 | **Fixed on `main`** (`feat/asset-integrity`): v64 fetches and hashes wasm/BIOS/OVMF/TPM assets before boot and passes the verified bytes; the streamed ISO is recorded-only unless `iso.verify` is set, and stats distinguish verified from recorded. `libv86.js` still executes before the SDK, so a compromised same-origin script remains out of scope. |
| F6 | **Fixed on `main`** (`feat/browser-trust`): per-origin IndexedDB trust store keyed by SHA-256 SPKI, signer badge (`unsigned` / `signed · untrusted` / `signed · trusted (<name>)`), `?requireTrusted=1` and an image-UI checkbox. Trust is TOFU, public-keys-only and separate from layer hashing; see `docs/wmi.md` and ADR-0008. |
| F12, F13, F15, F16, F17 | **Open**, recorded in `STATUS.md`. |

---

### F1 — High: sidecar layers can omit `size`/`sha256`, so a signed/trusted image does not bind layer bytes

**Status: Verified.**

**Where**

- `packages/core/src/image.ts:135-140` — `size` and `sha256` are optional in the
  schema for every layer.
- `packages/cli/src/cli.ts:347-373` — `verifyLayers` checks the size only when
  `layer.size` is present and hashes only when `layer.sha256` is present; then
  it records `ok: true`.
- `packages/cli/src/cli.ts:663-668` and `1150-1162` — `boot --image` and
  `image inspect` trust that result.
- `docs/wmi.md:297` and `332-333` claim missing `size`/`sha256` is rejected and
  layer integrity is checked for sidecars. Only containers enforce this
  (`packages/cli/src/container.ts:343-361`).

**Attack scenario (reproduced).** A maintainer publishes a sidecar manifest
with `layers: [{ "role": "distro", "path": "x.erofs" }]` (no `size`, no
`sha256`) and signs it. The user pins the maintainer's key and runs
`wm boot --image x.wmi --require-trusted`. An attacker who can replace
`x.erofs` (shared directory, download cache, compromised host, or a local
attacker) supplies different bytes. The signature still verifies because it
covers only the path, and `verifyLayers` never hashes the file. The guest boots
the attacker's bytes, and a `kernel` layer would execute attacker-chosen wasm on
the host side of the sandbox.

The PoC created a signed sidecar with a distro layer that had no `size`/`sha256`.
`image inspect` reported `ok: true`; `image verify --trusted` reported
`ok: true`; the layer was then replaced with different bytes; both commands still
reported `ok: true`; `boot --require-trusted` read the replaced file and failed
only because the bytes were not a valid filesystem
(`wm: distro: ... is neither an erofs nor an ext4 image`). With a valid malicious
image the same path boots it.

The same gap exists when only `size` is present (same-size replacement is
undetected) and when only `sha256` is present (content is hashed, but the size is
not checked; the hash still binds content, so this case is weaker).

**Impact.** Breaks the integrity and authorship guarantee a user expects from a
signed and explicitly trusted image. Guest code execution is contained by the
wasm sandbox, but a `kernel` layer is host-side wasm and the trust claim is
false. Severity reflects the broken trust boundary, not a host escape.

**Fix.** Require both `size` and `sha256` for every local layer that is booted,
inspected or trusted. Do it in `verifyLayers` (and therefore in `image inspect`,
`boot --image`, and `--require-trusted`), and have `image verify --trusted`
report the same failure for sidecars. Keep `wmi/1` readable for diagnosis, but
never boot or mark an unhashed local layer `ok`. Add tests for: both absent,
size-only, hash-only, and a layer replaced after signing.

**Effort:** S (about 1–2 hours plus tests).

---

### F2 — High: remote sidecar layers are never fetched or verified

**Status: Verified.**

**Where**

- `packages/cli/src/cli.ts:351-353` — any `http://`/`https://` layer is pushed
  as `ok: true` without fetching it.
- `packages/cli/src/cli.ts:663-687` — `boot --image` then passes the URL
  straight to the runtime.
- `packages/core/src/machine.ts:702-703` — the SDK receives only
  `distro = <url>`; no size or hash is passed.
- `docs/wmi.md:336-338` documents that remote layers are accepted and passed
  through, but the guarantee at `docs/wmi.md:332-333` still claims layer
  integrity is checked in sidecars.

**Attack scenario (reproduced).** A trusted author signs a sidecar with a remote
distro or kernel:
`"path": "https://cdn.example/alpine.erofs", "size": 1234, "sha256": "00…"`.
The user pins the key and runs `wm boot --image ... --require-trusted`. An
attacker who controls the CDN object, DNS, an expired domain or a proxy serves
different bytes. `image inspect` and `image verify --trusted` return success
without a request; `boot` performs `GET ... Range: bytes=0-262143` and feeds the
response to the runtime. The declared hash is never compared.

The PoC used a local HTTP server returning 1234 bytes of `A` for a manifest that
declared an all-zero SHA-256. A signed, trusted sidecar passed
`image inspect` and `verify --trusted`; `boot --require-trusted` fetched the URL
and failed only at filesystem parsing. A valid malicious filesystem or kernel
would have been accepted.

**Impact.** Same trust break as F1, but worse: a correctly authored, hashed,
signed manifest is still not sufficient. This defeats the stated purpose of
signing layer hashes and is the most likely real-world integrity failure for
sidecar images that use URLs.

**Fix.** Choose one:

1. Fetch remote layers into a bounded buffer/temp file, verify `size` and
   `sha256`, then boot from the verified local copy; or
2. refuse remote layers for `--require-trusted`/`verify --trusted`/`boot
   --image` unless an explicit opt-in says “run unpinned remote bytes”; or
3. add a runtime API that verifies fetched bytes against the expected hash
   before the guest sees them.

Whichever is chosen, `image inspect` must not report `ok: true` for a remote
layer it did not check; it should say “not fetched/not verified” distinctly.

**Effort:** M (about half a day; fetch/caching, timeout/size caps, tests).

---

### F3 — Medium: decompression and read amplification

**Status: Verified for the browser loader and CLI decompression; sidecar
full-file hashing verified by inspection only.**

**Where**

- `apps/web/src/wmi-container.ts:134-143` — the whole gzip stream is collected
  with `new Response(stream).arrayBuffer()` **before** `readTar` applies
  `MAX_TOTAL` (`89-125`). The limit constants at `15-20` therefore do not bound
  decompression memory.
- `packages/cli/src/container.ts:315-326` — `gunzipSync` is capped at 2 GiB
  (`33-44`), but the cap is large and the decompressed buffer is held in memory.
- `packages/cli/src/cli.ts:192-194` — `sha256File` uses `readFile` (whole file).
- `packages/cli/src/cli.ts:347-373` and `1175-1199` — sidecar inspection and
  packing read whole layers; sidecars have no per-layer cap equivalent to the
  container's 1 GiB.
- `apps/web/src/main.ts:1393` — the uploaded file is read whole into memory
  before the loader checks anything.

**Measured.** A 521,844-byte gzip expanding to 512 MiB of zeros:

- CLI `wm image inspect`: 5.52 s, **1,138,704 KiB** peak RSS, then rejected for
  missing `manifest.json`.
- Real browser loader module (`openWmiContainer`) invoked under Node with
  `DecompressionStream`: 4.89 s, **1,765,160 KiB** peak RSS, then rejected for
  missing `manifest.json`.

The browser has no output cap, so a few-hundred-KiB file can inflate until the
tab is killed (or the machine swaps). The CLI cap limits one file to 2 GiB, but
peak RSS is roughly 2× the uncompressed size and a sidecar can point at a much
larger local file; `sha256File` then reads it whole.

**Impact.** Denial of service against a user opening an untrusted image, a CI job
inspecting one, or a browser demo. No code execution.

**Fix.** Stream-decompress with a running byte counter and abort at the cap;
parse the tar incrementally or at least reject before buffering the whole
output. Cap `file.size` in the upload handler. Hash sidecar layers with
`createReadStream`, enforce the same 1 GiB per-layer limit (or a configured
lower limit), and reject files whose `stat` size is over the cap before reading.

**Effort:** M (browser streaming parser is the largest part; CLI streaming hash
is small).

---

### F4 — Medium: v64 ISO/firmware/v86-wasm hashes are provenance only

**Status: Fixed for the small artifacts; ISO verification is opt-in
(2026-11-29).** The original inspection follows, then the implemented fix and
its residual risks.

**Where**

- `packages/v64/src/types.ts:28-29` explicitly says the ISO `sha256` is
  “Recorded provenance only; the SDK does not re-hash a streamed ISO.”
- `packages/v64/src/machine.ts:379-383` only prints the hash in a progress
  message.
- `packages/v64/src/machine.ts:441-445` passes the ISO URL/size to v64; the
  hash is never compared.
- `packages/v64/src/machine.ts:392-435` loads v86 wasm, BIOS/VGA BIOS and OVMF
  images from URLs with no hash check.
- `scripts/fetch-v64.mjs:29-73` and `scripts/prepare-v64-demo.mjs:66-89` verify
  hashes at fetch/stage time, but nothing verifies the served file at use time.

The v64 demo passes `current.iso.sha256` into the machine
(`apps/web/src/v64-demo.ts:239-244`) and displays it
(`apps/web/src/v64-demo.ts:158-165`), which can read as a stronger claim than
the SDK actually enforces.

**Attack scenario.** After staging, an attacker or a broken deploy replaces
`apps/web/public/v64/alpine.iso`, `seabios.bin`, `ovmf-code.fd` or `v86.wasm`
(asset-only tampering, stale cache, partial deploy, compromised CDN). The page
boots modified guest media or firmware while still showing the recorded hash.
A same-origin server compromise that can rewrite the JS bundle is a stronger
attacker and would defeat this check too, but asset-only tampering is a distinct
and common failure mode.

**Impact.** Arbitrary guest code (ISO) or firmware/wasm changes can run; the
displayed provenance is misleading. The wasm sandbox is still the boundary.

**Fix.** Verify small artifacts (BIOS/OVMF/v86 wasm) with WebCrypto before
handing them to v86. For the streamed ISO, either pre-download and verify (size
is bounded), use a Service Worker that hashes while serving, or require an
explicit “unverified media” mode and label it in the UI. At minimum, verify the
`cached` path against `/meta.json` and stop displaying a hash as if it had been
checked.

**Implemented (2026-11-29).** `V64BootSpec.artifacts` now takes optional
`*Sha256` pins: `wasmSha256`, `graphicsAdapterSha256`, `biosSha256`,
`vgaBiosSha256`, `uefiCodeSha256`, `uefiVarsSha256`, `uefiSecureCodeSha256`,
`uefiSecureVarsSha256`, `tpmPluginSha256` and `tpmWasmSha256`. Before v64 is
constructed, `V64Machine` fetches every artifact the selected firmware/TPM path
uses and hashes the bytes with `crypto.subtle` (`packages/v64/src/integrity.ts`).
A recorded mismatch throws `V64IntegrityError` naming the artifact; an absent
pin is reported as `unrecorded`, never as verified; a malformed pin is rejected
at construction. `requireIntegrity: true` turns a missing pin into a failure.

The checked bytes are what v64 receives. v64 accepts `{ buffer: ArrayBuffer }`
for `bios`, `vga_bios`, `firmware.code`, `firmware.vars` and `cdrom`, so those
paths have no verify-then-refetch window. The options that v64 only accepts as
URLs (`wasm_path`, `graphics_adapter_path`, `tpm.plugin_path`,
`tpm.wasm_path`) are passed `blob:` URLs created from the verified bytes, so
they are not re-fetched either. `stats().integrity` lists `verified`,
`recordedOnly` and `unrecorded` names plus per-asset delivery; `stats().iso`
has `sha256Verified`.

The ISO is still streamed with HTTP Range in the default SeaBIOS path and is
reported as `recordedOnly`; `/v64.html` now labels the manifest digest
"recorded, not verified". Opt-in `iso.verify: true` (or `?verifyiso=1`) fetches
the whole image, checks its declared size and SHA-256, and boots the verified
ArrayBuffer. That path refuses an ISO larger than `iso.verifyMaxMiB` (default
128 MiB; the pinned Alpine virt ISO is 69 206 016 bytes) unless the caller
raises the budget explicitly, because the image is held in memory for the
machine's lifetime.

Measured on the shared development host (Chromium 159): small-artifact
verification took 76.6–94.9 ms on the BIOS path (2.9 MiB wasm + 44 KiB plugin +
SeaBIOS + VGA BIOS) and 133.9 ms on the OVMF path (wasm + plugin + 3.6 MiB
code + 0.5 MiB vars). The corrupted-SeaBIOS browser test fails in 0.4 s with
`SeaBIOS: SHA-256 mismatch`, before any guest code runs. Whole-ISO verification
took 0.62 s and the page reached `running` in 95.1 s versus 83.3–90.8 s on the
default streaming path in the same session series (full-system boot variance
dominates the hash cost). Evidence: `apps/web/v64-results/demo.json`,
`uefi.json`, `iso-verify.json`; tests:
`packages/v64/test/integrity.test.ts` and
`tests/browser/v64-demo.spec.ts`.

**Residual risks.** `build/libv86.js` executes before the SDK can hash it, so a
same-origin attacker who can rewrite JavaScript still controls the emulator;
the pins close asset-only tampering (ISO, firmware, wasm/plugin files, stale
cache, partial deploy), not a compromised JavaScript origin. The default ISO is
not hashed at use time, by design, and is only as trustworthy as the staging
step until `iso.verify` is enabled. Blob delivery requires a CSP that permits
`blob:` for scripts/workers and fetches; the lab has no CSP, and a host adding
one must allow it. Hashing fetches use `cache: "no-store"`, so the small
artifacts are re-downloaded on every boot rather than served from HTTP cache.
The TPM artifact path is wired but was not booted in this change because the
TPM plugin and LTS ISO are not staged by default.

**Effort:** M (small for firmware/wasm; ISO streaming verification is larger).

---

### F5 — Low: browser loader checks only the `distro` layer hash

**Status: Verified.**

**Where:** `apps/web/src/wmi-container.ts:159-176`.

The loader requires the distro layer to have `size`/`sha256` and checks both
(`162-167`), then loops over the remaining layers only to require that an
archive entry exists (`168-171`). It never checks their size or SHA-256.

**Reproduced.** A container with a valid distro layer and a `disk` layer whose
manifest hash was all zeros was accepted by the real `openWmiContainer`; the CLI
rejected the same file (`layer data.img: size 23, expected 4`).

**Impact.** Latent today: the browser loader currently ignores `disk` layers
and rejects `kernel` layers, so the unverified bytes are not consumed. It becomes
a real integrity gap as soon as disk layers are wired into the browser path.
It also means browser and CLI disagree about what “valid” means.

**Fix.** Verify `size` and `sha256` for every layer the loader accepts, or reject
non-distro roles until they are supported. Add a browser test with a bad disk
layer.

**Effort:** S.

---

### F6 — Low: browser loader has no trust-anchor equivalent

**Status: Fixed on `feat/browser-trust` (2026-11-29).** The original finding
follows.

**Where:** `apps/web/src/wmi-container.ts:148-154` verifies only the embedded
key. ADR-0008 records this as future work (`docs/decisions/0008-wmi-author-trust.md:47-49`).

A browser deployment cannot say “only run images signed by key X” the way the
CLI can with `--key`/`--trusted`/`--require-trusted`. An unsigned image and an
image signed by an attacker's freshly generated key both load. The UI does not
claim authorship, but the same `.wmi` format and the word “signature” can create
that expectation.

**Impact.** Policy gap, not an implementation bug. A deployment that assumes the
browser enforces author trust is wrong.

**Fix.** Add an optional expected public key / pinned-key set to the loader and
a “require signature” switch; surface “integrity only, embedded key” in the UI
when no key is configured. Keep the current behaviour as the default for
compatibility.

**Effort:** S/M.

**Implemented (2026-11-29).** `apps/web/src/trust-store.ts` adds a per-origin
IndexedDB store (`webmachine-trust`, `keys`) keyed by the SHA-256 SPKI
fingerprint. Records are `{ name, publicKey, fingerprint, addedAt }`; names and
Ed25519 SPKI keys are validated and the fingerprint is recomputed on every read
(a stored fingerprint is ignored). `openWmiContainer` accepts `trustedKeys` and
`requireTrusted`, returns the signer's presence/fingerprint/trusted name, and
rejects unsigned or untrusted images under the policy. The page shows a badge
(`unsigned`, `signed · untrusted`, `signed · trusted (<name>)`), a trust panel
with the fingerprint, a name prompt, and remove actions. `?requireTrusted=1`
and a checkbox set the policy; the default stays permissive but a valid
untrusted signature is always labelled. Layer hashing is unchanged and runs for
every load. This is trust-on-first-use, per origin/profile, with public keys
stored unencrypted; there is no revocation, expiry, transparency log or sharing
with the CLI keyring.

---

### F7 — Low: `wm image unpack --force` follows an existing hardlink

**Status: Verified.**

**Where:** `packages/cli/src/cli.ts:562-583`. The code rejects symlinks and
directories, then opens the destination with `O_TRUNC` when `--force` is set.
`O_TRUNC` follows a hardlink: the inode is the same file, so truncating and
writing the archive entry modifies every name linked to it.

**Reproduced.** A regular file `victim` was hardlinked to
`out/manifest.json`; `wm image unpack valid.wmi --out out --force` exited 0 and
the victim file became the manifest JSON (link count 2). No symlink was
involved.

**Impact.** A local attacker who can create a hardlink in the output directory
can make a `--force` unpack overwrite an unrelated file the user can write.
Requires local access and a chosen output directory; the archive itself cannot
create the hardlink.

**Fix.** Even with `--force`, `lstat` the destination and unlink it before
creating a new file with `O_EXCL` (or write a temp file and `rename` over the
destination), so a pre-existing hardlink is replaced rather than written
through. Keep the symlink refusal. Consider `nlink > 1` refusal as a belt-and-
braces check.

**Effort:** S.

---

### F8 — Low: `wm image keygen --force` follows symlinked key files

**Status: Verified.**

**Where:** `packages/cli/src/keys.ts:87-95`. Without `--force`, `lstat` refuses
any existing path. With `--force`, the check is skipped and `writeFile` follows
an existing symlink.

**Reproduced.** In a target directory, `public.spki` was a symlink to
`private.pkcs8`. `wm image keygen --out ... --force` wrote the private key, then
followed the public-key symlink and overwrote `private.pkcs8` with the 44-byte
public key. The target of a symlink can be any file the user can write; the
content written is key material, not attacker-chosen, but the private key can be
lost or copied into a less-protected file.

**Impact.** Local data corruption / private-key loss or exposure when `--force`
is used in a directory an attacker can write to. Surprising for a command whose
whole job is key custody.

**Fix.** Always `lstat` key paths and refuse symlinks, even with `--force`; write
both files with `O_NOFOLLOW|O_CREAT|O_EXCL` or temp-file + `rename`; keep the
private key at `0600` and do not change an existing file's mode silently.

**Effort:** S.

---

### F9 — Low: `wm boot --image ... -- <cmd>` leaks its temp directory on a signal

**Status: Verified.**

**Where:** `packages/cli/src/cli.ts:601-625` wraps extraction and boot in
`try/finally`, but `runMachine` installs SIGINT/SIGTERM handlers only for the
*interactive* path, after boot (`packages/cli/src/cli.ts:304-318`). With a
command argument, or before `runMachine` is reached, the default signal action
terminates the process without running the `finally`.

**Reproduced.** `wm boot --image base.wmi.gz --quiet -- sleep 30` was sent
SIGTERM after 3 s. The process exited 143 and left
`/tmp/wm-wmi-YtFOVM` behind. The directory is mode 0700 and contains public
image bytes, so this is a disk-space/tidiness bug rather than a secret leak.

**Impact.** Repeated CI/boot failures or signals can accumulate multi-GiB image
copies in the OS temp directory.

**Fix.** Install signal handlers for the whole `bootContainer` lifetime (or a
top-level `process.once("exit", ...)` synchronous best-effort `rmSync`) and
clean the temp directory on every termination path. Keep the existing
success/failure cleanup.

**Effort:** S.

---

### F10 — Low: `wm image create` silently overwrites its output, including its own input

**Status: Verified.**

**Where:** `packages/cli/src/cli.ts:697,716-728,758-759`. `image create` always
`writeFile`s the output. If `--out` equals `--distro`, the source layer is
overwritten before it can be hashed/packed; if `--out` is an existing manifest or
unrelated file, it is replaced without `--force`. `image pack` also overwrites an
existing `--out` (it only guards `--out == manifest`).

**Reproduced.** `wm image create --name self --distro x.wmi --out x.wmi` exited
0, replaced the 12-byte source with a 651-byte manifest, and left an image whose
layer size/hash could never match. `image inspect` then failed.

**Impact.** User data loss and a silently broken image from a plausible command
line. Not an attacker-controlled path, but a robustness/footgun issue in a tool
that handles valuable layers.

**Fix.** Refuse when the resolved output equals the resolved distro (mirror the
`image pack` guard), refuse to overwrite an existing output without `--force`,
and write via temp file + `rename`.

**Effort:** S.

---

### F11 — Low: terminal escape injection via sidecar `layer.path`

**Status: Verified.**

**Where:** `packages/core/src/image.ts:97-103` (`layerPath`) checks absolute
paths and `..` but not control characters. `packages/cli/src/cli.ts:666` and
`1159` print `layer.path` raw in `wm: layer ...` errors. Container paths are
protected by `validateArchivePath` (`packages/cli/src/container.ts:94-111`),
which does reject control characters.

**Reproduced.** A sidecar with
`"path": "bad\u001b]0;pwned\u0007.erofs"` caused `wm boot --image ...` to write
the raw `ESC ] 0 ; pwned BEL` bytes to stderr; the terminal interpreted them as
a title-change sequence. OSC 52 (clipboard) and hyperlink sequences are also
possible on terminals that support them.

**Impact.** Terminal spoofing, title/clipboard manipulation, or misleading
output from a malicious image when a user inspects/boots it. CLI only; no host
code execution.

**Fix.** Reject control characters in `layerPath` (same rule as archive paths),
and sanitize/escape any attacker-controlled string before printing errors. Add a
test with `\u001b`/`\u0007`.

**Effort:** S.

---

### F12 — Low: attacker-controlled URLs cause arbitrary browser fetch/connect

**Status: Verified by inspection (no end-to-end PoC).**

**Where**

- `apps/web/src/main.ts:907-928,1301-1324` — `?distro=` may be any absolute
  URL, including protocol-relative `//host/path`; `?wisp=` is any WebSocket URL.
- `apps/web/src/windows-demo.ts:198,450-510` — `?iso=` becomes `fetch` HEAD/Range
  target (`new URL(url, location.href)`).
- `packages/v64/src/machine.ts:120-143` — HEAD/Range probes to an arbitrary ISO
  URL.

A crafted link can make the victim's browser send requests to a third party or
to localhost/intranet services (`?iso=http://127.0.0.1:...`), or open a WebSocket
to an attacker relay. Cross-origin response bodies cannot be read without CORS,
so this is limited SSRF/CSRF/port-probing, not a data-exfiltration primitive.
The `?wisp=` connection is a full relay to the guest when the user also boots
with it.

**Impact.** IP/UA leakage to an attacker, blind requests to local services,
unexpected network connections, and guest traffic through an attacker-chosen
relay. Requires the user to open a crafted link; no host compromise.

**Fix.** Default to same-origin/local paths and an allowlist for distro/ISO
origins; require an explicit query/confirmation for cross-origin media and
custom Wisp relays; never accept protocol-relative paths as first-party. Show
the resolved origin in the UI before booting remote media.

**Effort:** S/M.

---

### F13 — Low (suspected): IndexedDB disk-name collisions and guest quota exhaustion

**Status: Suspected/untested.**

**Where:** `apps/web/src/v64-demo.ts:219-251` takes `?diskname=` verbatim;
`packages/v64/src/idb-disk.ts:46-59` uses it directly in
`v64-disk:${name}`; `packages/v64/src/machine.ts:230-243` bounds the declared
size but the guest can write anywhere in that size.

A crafted link can select an existing disk name and attach another image to the
user's persistent disk, mixing or corrupting data. A malicious guest can write
the full declared disk (up to 64 GiB) and consume origin storage quota; the
browser should enforce quota and the UI reports persistence state, but the
behaviour under quota exhaustion was not tested. The name is origin-scoped, so
this is not cross-origin access.

**Fix.** Validate/normalize `diskname` (length/charset), namespace it with the
image/media identity, require confirmation before attaching an existing
non-empty disk, and surface `QuotaExceededError` explicitly.

**Effort:** S.

---

### F14 — Info: canonicalization is inconsistent for unknown `machine.display` fields

**Status: Verified.**

`validateWmiManifest` builds new objects for most fields, dropping unknown
properties, but assigns `machine.display` by reference
(`packages/core/src/image.ts:119-123,159`). Unknown top-level or provenance
fields are dropped and therefore not signed; an unknown field inside
`machine.display` is retained and signed.

Reproduced: adding `"unexpected": "ignored"` at the top level after signing left
`image inspect` OK; adding `"extra": 1` inside `machine.display` made the
signature fail. This is not a bypass (the signature still covers what the reader
uses), but it makes the documented “fields the schema ignores are ignored by
every reader” rule untrue for `display`, and it is a compatibility hazard.

Deeply nested unknown `display` fields are also passed to `stableStringify`,
whose recursion (`packages/core/src/signature.ts:28-47`) can throw
`RangeError` for very deep JSON. The error is caught by callers, so this is a
robustness/DoS edge, not a crash of the CLI.

**Fix.** Rebuild `display` as `{ width, height }` (or reject extra fields), bound
JSON depth, and add a canonicalization test with extra/unknown display fields.

---

### F15 — Info: keyring is fail-closed to a fault

**Status: Verified.**

`listTrustedKeys` rejects any `.json` entry that is not a regular file
(`packages/cli/src/trust.ts:140-149`). A symlink or malformed file planted in the
keyring makes every `--trusted`/`--require-trusted` operation fail, rather than
skipping the bad entry. `trustKey` itself refuses symlinked targets and uses
temp+rename (`174-201`), which is good.

**Impact.** A local attacker who can write the keyring can deny trusted boots.
That attacker can also rewrite images, so this is a low-value DoS; fail-closed is
defensible. Worth documenting the behaviour.

**Fix (optional).** Skip invalid entries with a warning, or add a `key doctor`
command; never silently ignore a malformed entry in a way that weakens a match.

---

### F16 — Info: supply-chain anchors and gaps

**Status: Verified by inspection; no registry provenance check run.**

| Asset | Pinned in repo | Verified at fetch/install | Verified at use |
| --- | --- | --- | --- |
| `unkernel` npm | exact `0.2.0-261127-3b71fa5` (`package.json`, all workspace packages) | pnpm lockfile SHA-512 (`pnpm-lock.yaml:671-673`) | package manager integrity; no npm provenance/Sigstore check |
| v64 source | commit `bc033e209fe7add85f6f66a0b29d8c23ea896eeb` (`scripts/fetch-v64.mjs:25-26`) | git clone/build | build-time |
| Alpine ISO | SHA-256 `6cd1…6102` (`scripts/fetch-v64.mjs:29-33`) | `fetch-v64.mjs:281-291` | **no** (F4) |
| TPM ISO | SHA-256 `9f8b…bd9f` (`scripts/fetch-v64.mjs:38-42`) | fetch | **no** |
| SeaBIOS/VGA BIOS/OVMF | per-file SHA-256 (`scripts/fetch-v64.mjs:46-74`) | fetch + stage (`prepare-v64-demo.mjs:66-89`) | **no** (F4) |
| `distros.json` / distro | hash comes from the same GitHub release index (`scripts/fetch-distro.mjs:31-55`) | size + SHA | **no** runtime check |
| SMP kernel | `WM_SMP_SHA256` default `311b…ba34` (`scripts/fetch-smp.mjs:20-43`) | SHA | runtime uses local file |
| `.wmi` layer | manifest `sha256` | container: yes; sidecar: conditional (F1), remote: no (F2) | same |

The trust root for npm is the lockfile and the registry/package contents; for
v64/ISO/firmware it is the repository commit plus HTTPS GitHub/Alpine CDN. There
is no signed release, transparency log or npm provenance verification in this
repo. This is acceptable for a project that treats the repo as the root, but it
should be stated in release docs.

**Fix.** Add an `npm audit signatures`/provenance step to release CI if
available, publish checksums alongside releases, and make runtime asset checks
match the setup checks (F4).

---

### F17 — Info: guest-boundary notes (Wisp, 9p, WebGPU/WebGL)

**Status: Verified by inspection; 9p traversal and Wisp egress behaviour not
tested end to end.**

- **Network is opt-in.** Unkernel only attaches `kernel.net` when
  `network === "wisp"` and `wispUrl` is set (`packages/core/src/machine.ts:707-711`).
  The browser sets that only from `?wisp=` (`apps/web/src/main.ts:1301-1324`).
  A manifest's `machine.network` value is ignored by the browser loader and
  rejected by `wm boot` (`packages/cli/src/cli.ts:595-598,673-676`); v64 always
  uses `net_device: none` (`packages/v64/src/machine.ts:470`).
- **Wisp is a general TCP relay.** A guest can reach any destination the relay
  permits; the relay sees hostnames and plaintext HTTP, while guest TLS is
  end-to-end. There is no per-page destination allowlist. This is by design but
  means opening a page with an untrusted `?wisp=` deliberately delegates guest
  egress to that relay.
- **9p shared folder is host memory, not host filesystem.** `workFs` is a
  `MemoryFs` mounted at `/mnt/work` only in non-worker mode
  (`apps/web/src/main.ts:61-62,1328`). Guest writes reach the host memory FS and
  are mirrored to IndexedDB; guest reads see host-provided files. The page never
  mounts a real directory. Whether the Unkernel 9p server itself rejects `..`
  paths that bypass the guest VFS is an upstream property and was not tested;
  the normal guest mount path normalizes `..` before 9p.
- **Framebuffer/GPU.** WebGPU presentation validates positive dimensions and
  `maxTextureDimension2D` (`apps/web/src/present-webgpu.ts:313-318`); guest GL
  runs through wasm virgl on page WebGL2. GPU driver bugs are inside the browser
  sandbox; guest-controlled sizes can still consume GPU memory up to browser
  limits. No host filesystem or network capability is exposed by these devices.
- **Terminal output** is parsed by xterm.js, not injected as HTML. A malicious
  guest can still emit terminal control sequences (title, hyperlinks, and
  terminal-dependent clipboard OSC), which is a UI-integrity concern rather than
  a host compromise.

---

## 3. Safe by construction / already mitigated

The following were checked because they are the obvious attack surface; they are
**not** findings.

### Container parsing (`packages/cli/src/container.ts`)

The reader is deliberately strict and was exercised with crafted archives. All
of these were rejected with exit 1 and a clear message:

| Crafted input | Result |
| --- | --- |
| `../evil` entry | `unsafe entry path` |
| `/etc/evil` entry | `entry path is absolute` |
| `layers\..\evil` | `entry path contains a backslash` |
| symlink entry (`type 2`) | `unsupported archive entry symlink` |
| hardlink entry (`type 1`) | `unsupported archive entry hardlink` |
| directory entry (`type 5`) | `unsupported archive entry directory` |
| PAX header (`type x`) | `unsupported archive entry type 'x'` |
| GNU longname (`type L`) | `unsupported archive entry type 'L'` |
| duplicate `manifest.json` | `duplicate entry: manifest.json` |
| unreferenced layer | `archive entry is not referenced by the manifest` |
| non-deterministic mode 0755 | `not deterministic (mode 0644, uid/gid 0, mtime 0)` |
| layer bytes swapped at equal size | `sha256 …, expected …` |

Also enforced by code and covered by `packages/cli/test/container.test.ts`:
absolute/empty/`.`/`..` segments, control characters, non-ustar headers, bad
checksums, link targets, truncated headers/data/end markers, trailing data,
non-octal/out-of-bounds sizes, 512-entry/255-byte/1 MiB/1 GiB/2 GiB caps,
duplicate/unreferenced layers, and manifest schema validation. `openContainer`
verifies every embedded layer's declared size and SHA-256 **before** `unpack` or
`boot` writes/extracts anything (`container.ts:315-367`). Packing refuses remote,
missing, resized or tampered layers (`packages/cli/src/cli.ts:1175-1200`).

### Extraction (`packages/cli/src/cli.ts:519-584`)

- containment is checked with `resolve` and a prefix check;
- symlinked parents are refused (`refusing to extract through symlink`);
- a symlink at the final component is refused (`refusing to overwrite symlink`);
- directories are refused as files;
- existing files require `--force`; without it `O_EXCL` is used;
- `O_NOFOLLOW` is set for the final open.

Reproduced: a symlinked `out/layers` was refused and the victim directory was
untouched; a symlinked `out/manifest.json` was refused. (The hardlink case is
F7.)

### Signatures and trust

- A present-but-invalid signature is rejected by `inspect`, `unpack`,
  `boot --image` and the browser loader; the existing tests
  (`packages/cli/test/signature.test.ts`, `tests/browser/boot.spec.ts`) cover a
  changed manifest byte.
- `--require-trusted` refuses unsigned and untrusted-but-valid signatures; the
  three outcomes (unsigned / invalid / untrusted) are distinct
  (`packages/cli/src/cli.ts:407-493`; `packages/cli/test/trust.test.ts`).
- Key substitution works as documented: re-signing the same manifest with an
  attacker's key passes `inspect` against the embedded key but fails
  `verify --key <original>` with “public key does not match the expected key”.
  The embedded key is not treated as authorship.
- Base64 is strict and length-bounded (`packages/core/src/base64.ts:9-28`);
  public keys/signatures over the schema limit are rejected; a one-bit signature
  change is rejected; WebCrypto imports DER and rejects non-Ed25519 keys
  (`packages/cli/src/keys.ts:18-40`).
- Trust entries are constrained to `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, so a name
  cannot escape the keyring directory; the fingerprint is recomputed from SPKI
  every read, never taken from the file; writes are temp+rename; symlinked
  entries are refused (`packages/cli/src/trust.ts:30-32,100-127,174-201`). The
  unsafe-name and private-key cases are covered by tests.
- Key files are written `0600` (private) and `0644` (public) on creation
  (`packages/cli/src/keys.ts:93-94`); the existing-key refusal is tested.

### Browser DOM and teardown

- `grep` found no `innerHTML`, `outerHTML`, `insertAdjacentHTML`,
  `document.write`, `eval` or `new Function` in `apps/web/src`,
  `packages/core/src`, `packages/v64/src` or `packages/cli/src`.
- The manifest name is restricted to `[a-zA-Z0-9][a-zA-Z0-9._-]*`
  (`packages/core/src/image.ts:109-110`), so `<`, `>`, quotes and spaces cannot
  reach the DOM through the name at all; the UI also uses `textContent`
  (`apps/web/src/main.ts:1313-1318`, `1386-1401`; `apps/web/src/v64-demo.ts:148,158-165`).
- Workspace downloads use a `Blob` object URL with the `download` attribute and
  revoke it after 10 s (`apps/web/src/main.ts:968-976`); no navigation to an
  untrusted URL.
- An invalid upload is caught and toasted; the running machine is not touched
  (`apps/web/src/main.ts:1391-1401`; the existing Playwright test asserts this,
  though the browser suite could not be run here; see §4).
- The browser loader rejects path traversal, absolute paths, backslashes, NUL,
  duplicate entries, links, non-regular types, bad checksums, non-ustar headers,
  truncation, unreferenced entries, non-unkernel backends and kernel layers
  (`apps/web/src/wmi-container.ts:62-125,143-176`).

### Guest and resource limits

- Unkernel memory is clamped, CPU count bounded, and the browser requires worker
  mode for SMP (`packages/core/src/machine.ts:660-680`; `packages/core/src/machine.ts:124-128`).
- v64 memory/CPU/display/disk sizes are validated in `normalizeSpec`
  (`packages/v64/src/machine.ts:145-245`); `IdbDisk` requires a positive safe
  integer size, refuses whole-image snapshots above 256 MiB, and serializes
  writes (`packages/v64/src/idb-disk.ts:16-18,37-47,85-95,189-195`).
- WebGPU validates `maxTextureDimension2D` (`apps/web/src/present-webgpu.ts:313-318`).
- Network is off unless explicitly requested; the manifest cannot turn it on in
  the browser and `wm boot` refuses non-`none` manifests.
- The shared folder is a virtual `MemoryFs`; no host directory is mounted.

---

## 4. Reproductions and test runs

### Build and test suite

```text
pnpm install --frozen-lockfile   -> lockfile up to date; supply-chain policy verified
pnpm build                       -> success (tsc packages + Vite app)
pnpm test                        -> exit 0
  packages/v64    21 pass, 0 fail
  packages/core   13 pass, 0 fail
  apps/web        12 pass, 0 fail
  packages/runtime 2 pass, 0 fail
  packages/cli    26 pass, 0 fail
  total           74 pass, 0 fail
```

`pnpm test` boots the real base-shell Linux guest, so the CLI integration tests
are real, not mocks. `pnpm test:browser` was not run to completion: a targeted
Playwright run of `boot.spec.ts -g "rejects an invalid .wmi upload"` stalled at
`waitForRunning` with the page stuck at “compiling kernel” in this headless
environment after 120 s. That is an environment result, not a product failure;
the browser claims above are therefore labelled “by inspection” unless they were
reproduced with the actual loader module under Node. The failed run's
`test-results/` directory was removed.

### Targeted CLI / loader PoCs

All PoCs wrote only under `/tmp/wm-audit` and temporary directories; no product
files or tests were modified.

| PoC | Command (abridged) | Observed result |
| --- | --- | --- |
| F1 no-hash sidecar | sign sidecar with layer lacking size/hash; `image inspect`, `verify --trusted`; replace layer; boot | both OK before and after replacement; boot read replaced bytes |
| F2 remote layer | signed+trusted sidecar URL on a local HTTP server with a mismatched hash; `inspect`, `verify --trusted`, `boot` | inspect/verify OK without a request; boot issued `GET … Range: bytes=0-262143` and parsed the response |
| F3 bomb (CLI) | 521,844-byte gzip → 512 MiB zeros; `image inspect` | 5.52 s, 1,138,704 KiB max RSS, rejected missing manifest |
| F3 bomb (browser loader) | same file through `openWmiContainer` | 4.89 s, 1,765,160 KiB max RSS, rejected missing manifest |
| F5 disk-layer hash | container with good distro + bad disk hash through `openWmiContainer` | accepted by browser loader; CLI rejected size mismatch |
| F7 hardlink | `image unpack valid.wmi --out out --force` with `out/manifest.json` a hardlink to `victim` | exit 0; victim file replaced; link count 2 |
| F8 keygen symlink | `image keygen --out keys --force` with `public.spki -> private.pkcs8` | exit 0; private key overwritten by public key |
| F9 signal leak | `boot --image base.wmi.gz --quiet -- sleep 30`, SIGTERM after 3 s | exit 143; `/tmp/wm-wmi-*` left behind |
| F10 self-overwrite | `image create --distro x.wmi --out x.wmi` | exit 0; source replaced by manifest; later inspect fails |
| F11 terminal escape | sidecar layer path with `ESC ] 0 ; pwned BEL`; `boot --image` | raw escape bytes on stderr |
| F14 canonical scope | add unknown top-level field / `machine.display.extra` after signing | top-level OK; display field causes signature failure |
| F14 signature sanity | one-bit signature change; oversized publicKey | both rejected |
| F15 keyring | symlinked `.json` entry; `key list`, `key trust` | list fails closed; trust refuses the symlink |

Crafted container matrix (all rejected): symlink, hardlink, directory, PAX, GNU
longname, absolute path, backslash, `..`, bad mode, duplicate manifest,
unreferenced layer, swapped layer hash. A valid container was accepted.

### What was not verified

- **Browser end-to-end** image upload/boot (headless Chromium stalled compiling
  the kernel in this VM); only the loader module was exercised directly.
- **Wisp egress policy** (the relay's destination policy is external).
- **9p server path traversal** beyond the guest VFS (upstream Unkernel code).
- **Ed25519 signature malleability** (non-canonical `S`); WebCrypto rejects the
  one-bit mutation we tried, but no systematic malleability test was run.
- **The 2 GiB gunzip cap** (>2 GiB would need a multi-GiB allocation in this
  15 GiB VM; the 512 MiB amplification was measured instead).
- **TOCTOU races** between `verifyLayers`/`extractEntries` and the consumer.
- **Case-insensitive filesystems** (two layers differing only by case could
  collide on macOS/Windows during `unpack`; not tested).
- **WebGPU/WebGL driver-level robustness** under a malicious guest.
- **npm provenance / GitHub release signatures** (none configured in repo).

---

## 5. Prioritized remediation plan

| Order | Item | Why first | Effort | Test idea |
| --- | --- | --- | --- | --- |
| 1 | F2: verify or refuse remote layers | A correctly signed, trusted image can still run attacker bytes | M | Serve a remote layer with a bad hash; `verify --trusted`/`boot --require-trusted` must fail before booting; assert no fetch or a verified fetch |
| 2 | F1: require `size`+`sha256` for local layers | Signed/trusted sidecar is not bound to bytes | S | Table-driven: absent/one-of-two/both; replace layer after signing; inspect and boot must fail |
| 3 | F3: stream and cap decompression/hash; cap upload size | Reachable DoS with one file, browser and CI | M | 512 MiB/2 GiB zero bombs; peak-memory assertion or byte-counter assertion; sidecar 2 GiB sparse file |
| 4 | F4: verify v64 ISO/firmware/wasm at use | Asset tampering silently changes guest/firmware | M | Replace a staged BIOS/ISO with one byte changed; boot must refuse (or label unverified) |
| 5 | F5: verify all browser layers | Prevents a latent integrity gap when disks arrive | S | Browser loader test with bad disk layer; expect rejection |
| 6 | F6: optional browser key pinning | Closes the policy gap between CLI and browser | S/M | Loader with expected key: unsigned/foreign key rejected, pinned key accepted |
| 7 | F7/F8: hardlink/symlink-safe writes | Local overwrite footguns in key/unpack paths | S | Pre-create hardlink/symlink at destination; `--force` must replace the directory entry, not the target |
| 8 | F9/F10: signal cleanup and output guards | Prevents temp leaks and source destruction | S | SIGTERM test for temp dir; `--out == --distro` and existing-output tests |
| 9 | F11/F12/F13: escaping, URL allowlist, disk-name validation | Defense in depth for crafted images/links | S each | ESC byte in layer path; `?distro=//host` and `?iso=http://127.0.0.1`; `?diskname=../x`/reuse |
| 10 | F14/F15/F16: canonicalization/test/docs hardening | Prevents fragile signatures and documents trust roots | S | Extra display field canonicalization; corrupt keyring entry; release provenance checklist |

### Suggested release-blocking policy

Until F1/F2 are fixed, documentation and UI should say clearly:

- a **container** is the only form whose layer bytes are fully checked;
- a **sidecar** is integrity-checked only when every layer has both `size` and
  `sha256` **and** is local;
- `--require-trusted` currently means “the manifest was signed by a trusted key”,
  not “every layer byte was fetched and checked”.

That wording is narrower than `docs/wmi.md:331-338` today and should be corrected
even if code fixes land later.

---

## 6. Bottom line

The container parser and extraction path are the strongest parts of the code:
crafted traversal, link, duplicate, truncation and size cases were all rejected,
and symlinked parents/finals are refused. The signature/keyring machinery is
also sound for the property it implements (self-consistency plus pinned-key
match), with the documented limitation that the embedded key is not an identity.

The material gaps are at the **layer-bytes trust boundary**: sidecar layers can
be unhashed (F1) and remote layers are never verified (F2). Both let a trusted
image run bytes the signer did not bind, which is exactly the guarantee a user
reads into “signed image”. Resource bounds (F3) and runtime asset provenance (F4)
are the next tier. The remaining low findings are local filesystem/terminal
hardening and browser policy gaps, not host escapes.
