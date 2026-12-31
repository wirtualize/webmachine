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

**Signatures are optional.** A manifest may carry an Ed25519 signature in
`provenance.signature`. Without one, an image behaves exactly as before and
SHA-256 only detects corruption relative to the manifest. With one, the
signature proves that the manifest — including every layer hash and the machine
configuration — was signed by the holder of the private key. A present
signature that does not verify is rejected by `wm image inspect`, `unpack`,
`boot --image` and the browser loader. The embedded key alone only proves the
manifest and signature were made together; it does not identify the author.
Authorship requires pinning a key out of band: either
`wm image verify --key <public.spki>`, or a named key in the trust store
(`wm key trust`) with `wm image verify --trusted` and
`--require-trusted` on `unpack`/`boot --image`. The browser demo has its own
per-origin trust store and can pin keys with the same rules; see
[Author trust in the browser](#author-trust-in-the-browser).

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

That example is unsigned. A signed manifest adds `provenance.signature`; see
[Signatures](#signatures).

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

# Refuse unsigned or untrusted images in a deployment.
pnpm exec wm image unpack ./alpine-dev.wmi.gz --out ./alpine-dev --require-trusted

# Boot directly from a container (unpacked to a private temp dir, then removed).
pnpm exec wm boot --image ./alpine-dev.wmi.gz -- uname -m
pnpm exec wm boot --image ./alpine-dev.wmi.gz --require-trusted -- uname -m

# Generate an Ed25519 keypair: keys/public.spki and keys/private.pkcs8.
pnpm exec wm image keygen --out ./keys

# Sign a sidecar manifest or a packed container in place.
pnpm exec wm image sign ./alpine-dev.wmi.gz --key ./keys/private.pkcs8

# Generate a new keypair and sign in one step. Without --key-out the pair is
# written to ./alpine-dev.wmi.gz.keys/.
pnpm exec wm image sign ./alpine-dev.wmi --key generate --key-out ./generated-keys

# Verify against the public key you trust; exits 0 only on a match.
pnpm exec wm image verify ./alpine-dev.wmi.gz --key ./keys/public.spki

# Pin that key under a name in the user keyring, then verify by name.
pnpm exec wm key trust alpine-maintainers ./keys/public.spki
pnpm exec wm key trust alpine-2027 ./keys-2027/public.spki --expires 2027-12-31T00:00:00Z
pnpm exec wm key list
pnpm exec wm image verify ./alpine-dev.wmi.gz --trusted

# Revoke a key: kept as a tombstone, so it never satisfies trust again.
pnpm exec wm key revoke alpine-maintainers --reason "laptop lost"

# Rotate: the old private key signs the new key, which becomes trusted.
pnpm exec wm key rotate alpine-maintainers alpine-2027 ./keys-2027/public.spki \
  --old-private-key ./keys/private.pkcs8 --revoke-old

# Remove trust; locally untrusted, and exported as a revocation tombstone.
pnpm exec wm key untrust alpine-maintainers

# Carry trust to another machine or the browser (ADR-0017).
pnpm exec wm key export --out ./trust-bundle.json
pnpm exec wm key import ./trust-bundle.json --dry-run
pnpm exec wm key import ./trust-bundle.json --trust <fingerprint>
```

`wm image create` computes each local layer's size and SHA-256 and writes
relative layer paths so the manifest directory can be moved. Every layer in
`wmi/1` — sidecar or container, local or remote — **must** carry both a positive
`size` and a lowercase hex `sha256`; the schema rejects a manifest that omits
either. That is an intentional tightening: a hashless sidecar layer is not bound
to the bytes a trusted author signed, so it is no longer a valid image.

`wm image inspect` validates the schema; for sidecars it checks each local
path, size and checksum and streams the file with the declared size as a bound
(it does not read the whole layer into memory). It performs no network I/O, so a
remote (`http`/`https`) layer is reported as `remote: true, verified: false` and
the report's top-level `layerBytesVerified` is `false`. For containers it also
validates the archive and verifies every embedded layer.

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
success, failure and SIGINT/SIGTERM as well. A sidecar's remote layers are
downloaded into the same kind of private directory one at a time, hashed while
streaming, checked against the signed `size` and `sha256`, and only then handed
to the runtime as local files. Redirects are followed only to `http`/`https`
(at most five), non-2xx responses fail, and the URL itself is never passed to
the SDK, so there is no verify-then-refetch window. An image with no layers
boots the bundled base shell. A `kernel` layer may reference the SMP bundle,
and `cpus > 1` enables it.

## Signatures

A signature is the optional object:

```json
{ "alg": "Ed25519", "publicKey": "<base64 SPKI>", "signature": "<base64>" }
```

`publicKey` is the DER SubjectPublicKeyInfo (SPKI) encoded as standard base64;
`signature` is the 64-byte Ed25519 signature encoded as standard base64.
Keys use DER: PKCS#8 for the private key and SPKI for the public key.
`wm image sign` also accepts a PEM PKCS#8 private key and `verify` accepts a PEM
SPKI public key. Signing and verification use WebCrypto Ed25519, available in
browsers and Node >= 24; there is no third-party cryptography dependency.

### Canonical bytes

The signature covers exactly these bytes:

1. Parse the manifest with the normal `wmi/1` schema validation. Canonical bytes
   are derived from the parsed manifest, so the original file's whitespace and
   key order do not matter.
2. Remove `provenance.signature`. If `provenance` then has no members, remove
   the `provenance` key entirely.
3. Serialize to UTF-8 JSON with no insignificant whitespace: object keys sorted
   by UTF-16 code unit (JavaScript's default `Array.prototype.sort`), array
   order preserved, and strings escaped exactly as `JSON.stringify` does.
   Numbers must be finite.

`canonicalWmiManifestText()` and `canonicalWmiManifestBytes()` in
`packages/core/src/signature.ts` are the reference implementation; the CLI and
the browser loader both call them. Changing a manifest byte that affects a
value — a name, a memory size, a `sha256` — changes the canonical bytes and
invalidates the signature; changing the signature field directly invalidates
it too. Reformatting the JSON (for example `wm image sign` rewriting the
sidecar with tabs) does not, and neither do fields the schema ignores (they
are ignored by every reader as well).

The signature covers the machine configuration and every layer's `path`, `size`
and `sha256`, not the layer bytes. Layer bytes are checked separately against
the signed hashes, so replacing either the manifest or a layer fails
verification.

### Behaviour

- Unsigned images continue to load, inspect, unpack and boot exactly as before.
- A present signature is verified by `inspect`, `unpack`, `boot --image` and the
  browser loader. If it does not verify, they fail with an explicit
  `image signature:` error and do not write or boot anything.
- `wm image verify` needs exactly one of `--key <public.spki>` or `--trusted`,
  and exits 0 only when the signature matches that key or a **currently
  trusted** key in the trust store: an expired or revoked keyring entry no
  longer satisfies trust even though its signature still verifies. An unsigned
  image fails either form. The failure reasons are never conflated, in the
  stderr line and in the JSON `reason` field: `unsigned`, `invalid` (the
  signature does not verify), `untrusted` (valid signature from an unknown
  key, `image trust: signature is valid but the signer is not trusted`),
  `expired` (`signer key "name" expired at …`) and `revoked` (`signer key
  "name" is revoked at …`). Exit codes keep their classes (`verify` 1,
  `unpack` 1, `boot` 2).
- `wm image sign` rewrites the manifest and preserves all other provenance
  fields. For a container it re-packs the already verified archive with the
  signed manifest; layer bytes and paths are unchanged, so their hashes still
  match. `--key generate` writes `public.spki` and `private.pkcs8` to
  `--key-out` (default `<file>.keys`) and refuses to overwrite them without
  `--force`.
- `wm image pack` stores the manifest bytes unchanged and does not itself verify
  a signature; the resulting container is checked by `inspect`, `boot --image`
  and the browser loader.
- `--require-trusted` on `wm image unpack` and `wm boot --image` turns an
  untrusted or unsigned image into a hard failure. Without the flag, unsigned
  images keep loading exactly as before and a present signature is only checked
  for validity against its embedded key.
- Verification with the embedded key proves the manifest is self-consistent; it
  does not prove who signed it, because an attacker can replace the key and the
  signature together. Use `--trusted`/`--key` (a key obtained out of band) when
  authenticity matters. See [Author trust](#author-trust-keyring).
- In the browser, a valid signature from an untrusted key is accepted by
  default but is visibly labelled `signed · untrusted`; it is never silent.
  `?requireTrusted=1` (or the image-UI checkbox) makes the loader reject
  unsigned and untrusted images before boot. A present-but-invalid signature is
  rejected either way. See
  [Author trust in the browser](#author-trust-in-the-browser).

### Author trust (keyring)

Design and alternatives: [ADR-0008](decisions/0008-wmi-author-trust.md) and
[ADR-0013](decisions/0013-wmi-key-expiry-revocation-rotation.md).

`wm key trust <name> <public-key-file-or-pem>` stores a named Ed25519 public
key. `wm key list` prints each name, fingerprint and status; `wm key untrust
<name>` removes local trust while keeping an exportable removal tombstone. The
keyring is a directory of one JSON file per name:

```json
{
  "format": "wm-trust/1",
  "name": "alpine-maintainers",
  "alg": "Ed25519",
  "publicKey": "<base64 SPKI>",
  "addedAt": "2026-11-29T00:00:00.000Z",
  "expiresAt": "2027-11-29T00:00:00.000Z"
}
```

Entries written by older versions without `format` and without the optional
metadata fields keep working unchanged. `expiresAt`, `revokedAt`,
`revokedReason`, `rotatedTo` and `rotation` are all optional.

The default location is `$WM_KEYRING` when set, otherwise
`$XDG_CONFIG_HOME/webmachine/trust`, otherwise `~/.config/webmachine/trust`.
Every command that reads or writes it accepts `--keyring <dir>` for tests,
CI and per-project trust. The fingerprint is the SHA-256 of the SPKI DER,
printed as lowercase hex; it is recomputed from the key on every read, never
taken from the file. `wm key trust` accepts DER SPKI and PEM, rejects
non-Ed25519 keys with a message, restricts names to
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}` so a name can never escape the directory,
and refuses to replace an existing name without `--force`. A key is public
data; the keyring contains no secrets and is not trusted to be tamper-proof
against a local attacker who can already rewrite your config.

### Expiry, revocation and rotation

Trust metadata is evaluated at verification time against a clock:
`$WM_NOW` (an ISO timestamp) overrides the wall clock — a test hook.

- **Expiry.** `wm key trust --expires <ISO>` records a deadline. After it, the
  key's signature stays valid and `verify --key` still passes, but the key no
  longer satisfies `--trusted` / `--require-trusted`: `wm image verify
  --trusted` fails with `reason: "expired"`, and `unpack`/`boot
  --require-trusted` refuse the image. `wm key list` shows each key's status
  (`trusted`, `expired`, `revoked`).
- **Revocation.** `wm key revoke <name> [--reason <text>]` keeps the entry as
  a tombstone that never satisfies trust again; the reason stays visible in
  `wm key list` and in verification errors (`reason: "revoked"`). This is
  deliberately different from `wm key untrust`, which hides the entry locally
  (the key is untrusted, absent from `wm key list`, and reports `untrusted`)
  but keeps a hidden removal tombstone that `wm key export` carries as a
  revocation so other machines stop trusting it. Re-pinning the same key with
  `wm key trust <name> <key>` writes a fresh entry and supersedes a stale
  removal tombstone — an explicit operator decision. Revocation wins over
  expiry.
- **Rotation.** `wm key rotate <old> <new> <new-public-key> --old-private-key
  <old-pkcs8>` trusts the new key under `<new>` with a rotation record: the
  canonical payload `webmachine-key-rotation/v1\nfrom: <oldFp>\nto:
  <newFp>\nat: <ISO>\n` signed by the old key's private half (the command
  refuses when the given private key does not match the old entry). The old
  entry is marked `rotatedTo`; by default it stays trusted so
  already-published images keep verifying, and `--revoke-old` also revokes it
  for a hard cutover. `wm key list` re-verifies the rotation signature against
  the stored old key and reports `rotation.verified`; a tampered or missing
  old key is reported as unverified, while the new key's trust still rests on
  the pin itself. Revocation is per-keyring: there is no CRL, transparency log
  or network lookup, so distributing a revocation or a rotated keyring to
  other machines is an out-of-band step (`wm key list` output is what an
  operator ships). When several entries pin the same key, a currently
  trust-worthy entry satisfies verification even if an older alias of it was
  revoked.

### Threat model

- **What a signature proves.** A valid signature proves that the holder of the
  private key signed this exact canonical manifest: machine configuration,
  layer paths, sizes and SHA-256 hashes. It does not prove the image is safe,
  free of malware, or that the layers came from upstream.
- **Why the embedded key is not authorship.** The public key travels inside the
  manifest. Anyone can generate a keypair, sign a malicious manifest with it
  and embed that public key. Checking the signature against the embedded key
  only rules out accidental corruption and edits that do not update the
  signature.
- **What the trust store adds.** It pins the mapping `name → public key` in a
  location the image cannot rewrite. `--trusted` succeeds only when the
  manifest signature is valid **and** its signing key equals a stored key, and
  it reports the matched name.
- **Trust on first use.** `wm key trust` trusts whatever key you give it. That
  is only meaningful if the key reached you through a channel you trust — the
  project's published key, a signed release note, a colleague, or a previous
  verified download. Trusting the key embedded in a downloaded image is
  circular and gives no authorship guarantee.
- **Revocation and rotation are local.** `wm key revoke` records a tombstone
  in *this* keyring and `wm key rotate` records a chain; there is no CRL,
  transparency log or key-server lookup, so every other machine must receive
  the revocation or rotated keyring out of band. A compromised key remains
  trusted on machines that never learn about the revocation. Expiry is a
  deadline on trust, not a claim that old images became invalid.
- **Layer bytes are checked separately.** The signature covers hashes, not
  layer contents. The reader still checks each layer's size and SHA-256, so
  substituting a layer fails even when the manifest signature is trusted.

### Author trust in the browser

The demo can pin author keys without the CLI. Its trust store is a separate,
per-origin keyring in IndexedDB: database `webmachine-trust`, object store
`keys`, one record per key, keyed by the lowercase-hex SHA-256 of the SPKI DER:

```json
{
  "name": "alpine-maintainers",
  "publicKey": "<base64 SPKI>",
  "fingerprint": "<sha256(spki)>",
  "addedAt": "2026-11-29T00:00:00.000Z",
  "expiresAt": "2027-11-29T00:00:00.000Z"
}
```

Records may also carry `revokedAt` and `revokedReason`; they are optional and
older records without them keep working. Expiry and revocation are evaluated
against the browser clock when a signer is matched: such a key still matches by
bytes (so the badge can name it) but never satisfies `requireTrusted`.

The same validation rules apply: names must match
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, keys must import as Ed25519 SPKI, and the
fingerprint is recomputed from the key on every read. A `fingerprint` field in
a stored record is never trusted; a lookup ignores a record whose recomputed
identity differs from the fingerprint it was stored under. The store contains
public keys only. It is **not encrypted**, is scoped to one browser origin and
profile, and is not shared with the CLI keyring
(`$WM_KEYRING` / `~/.config/webmachine/trust`).

After a container is loaded, the machine-source area shows one of:

- `unsigned` — no signature; layer hashes are checked, authorship is not;
- `signed · untrusted` — signature valid against its embedded key, but no
  stored key matches it;
- `signed · trusted (<name>)` — signature valid and the signing key matches a
  pinned key with that name;
- `signed · expired key (<name>)` — the pinned key matched but its `expiresAt`
  has passed; it no longer satisfies trust;
- `signed · revoked key (<name>)` — the pinned key matched but is revoked; it
  never satisfies trust again.

The badge opens a small panel with the full signer fingerprint, a **trust this
signer** action that asks for a name and an optional expiry, and the list of
pinned keys, each with its current status and **revoke** / **remove** actions.
Revoking keeps the record as a visible tombstone (with a generated reason);
removing hides it locally and keeps a removal tombstone that an exported trust
bundle carries as a revocation. Re-pinning the key clears that stale
tombstone. Trusting is trust-on-first-use: the panel can only pin the key
that is in the loaded image, so only do it when that key reached you through a
channel you trust. Removing a key immediately returns the loaded image to
`signed · untrusted`, and revoking it turns the badge into
`signed · revoked key (<name>)`. Rotation records are produced by the CLI
keyring (`wm key rotate`); the browser pins the key it sees and keeps its own
expiry/revocation metadata.

**trust keys** in the image toolbar opens the same panel without a loaded
image. **export bundle** downloads the store as a trust bundle and **import
bundle** shows every change it would make before **apply**; see
[Trust bundles](#trust-bundles).

`?requireTrusted=1` — or the **require trusted** checkbox in the image UI —
changes the load policy: an unsigned container, a container signed by an
untrusted key, and a container whose signer is pinned but expired or revoked
are all rejected before the running machine is touched, each with a distinct
message. The default stays permissive for compatibility, but an untrusted
signature is always labelled. A present signature that does not verify is
rejected regardless. Trust decisions apply to the manifest signature only;
every embedded layer's size and SHA-256 is still checked against the manifest,
trusted signer or not.

Trust can also be withdrawn after an image was loaded. With trusted signers
required, the page will not boot that image again, and will not resume a
suspended or saved session of it, including after a reload; a machine already
running is left alone. Sessions saved before their origin was recorded are kept
but not resumed unless they name a distro
([ADR-0017](decisions/0017-trust-bundles.md#trust-withdrawn-after-a-load)).

There is no revocation list, transparency log or key server in either store.
Revocation and rotation reach another machine or origin only when someone
carries a trust bundle there. The browser store is only as strong as the page
origin: script running in this origin, or anyone who can edit this profile's
IndexedDB, can change it.

## Trust bundles

`wm key export` / `wm key import` and the signer panel's export and import move
keys, expiries, revocations and rotation records between keyrings in one JSON
file. It never holds private keys and it is not signed. Format, limits (1 MiB,
1024 entries), the full merge table and the threat model are in
[ADR-0017](decisions/0017-trust-bundles.md). In short:

- revocations and earlier expiries apply on import without asking;
- a new key is added only when you name its fingerprint (`--trust`, or the
  checkbox), and a later or removed expiry only with `--extend`;
- a live name already used by another key is never overwritten; a hidden
  removal tombstone holding a reused name is displaced to
  `<name>.removed-<fp8>` so its revocation still exports
  (`--rename <fingerprint>=<name>`);
- `--dry-run` prints the same JSON without writing; exit status 3 means some
  items still wait for a decision;
- a key revoked under any name is exported as revoked; a key removed with
  `wm key untrust` or the browser's **remove** is exported as revoked too
  (a live re-pin supersedes a stale removal tombstone).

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
table above. The decompressor counts output bytes while streaming and aborts as
soon as the total would exceed the cap, in the browser and in the CLI; a
small compressed file cannot expand without bound. There is no streaming
extraction yet. Sidecar hashing streams the file and stops if it grows past the
declared `size`. Images that fit the limits but exceed free memory fail rather
than being partially extracted.

## Load in the browser

The demo's **open image** action reads a single-file `.wmi` container,
decompresses it with `DecompressionStream` under the same total output cap,
validates the tar (bounds, paths, checksums, duplicate/unreferenced entries),
checks **every** embedded layer's size and SHA-256 with WebCrypto, verifies an
embedded Ed25519 signature when present, and boots the distro layer through an
in-memory read-only `BlockDevice`. A bad non-distro layer hash rejects the whole
container, matching the CLI. No HTTP Range server is needed.

The loader reports the signer's presence, recomputed fingerprint and matched
trusted name. With `requireTrusted` it refuses an unsigned or untrusted image
before boot; the UI shows the signer state badge described in
[Author trust in the browser](#author-trust-in-the-browser).

The browser loader currently supports the `unkernel` backend and an embedded
`distro` layer. Kernel layers, remote layers and sidecar-only JSON manifests
must be staged by the CLI/server path instead; errors are explicit. Invalid
files leave the running machine untouched.

## Guarantees and limits

- Schema and path validation reject malformed manifests and path traversal.
- Layer integrity is checked against declared size/SHA-256 in both sidecars and
  containers; container inspection never trusts tar boundaries. Every layer
  must declare both values.
- Extraction refuses to follow symlinked parents or write outside `--out`;
  existing files require `--force`.
- Remote HTTP(S) layers are accepted by the sidecar schema with mandatory
  `size`/`sha256`. `inspect` does not fetch them and marks them
  `remote: true, verified: false`; it never claims their bytes were checked.
  `wm boot --image` downloads each remote layer to a private temp file, verifies
  its length and SHA-256 while streaming, boots that local copy, and removes the
  copy on exit or signal. `wm image verify` checks signatures only; its output
  includes `layerBytesVerified` (`true` only for a container, whose layers are
  opened and verified) and never implies that remote bytes were fetched.
  `wm image pack` refuses remote layers because a container must embed them.
- The manifest does not embed credentials, game images or copyrighted OS
  images; layer provenance and distribution are the caller's responsibility.
- An optional Ed25519 signature binds the manifest and its layer hashes. It is
  checked when present but does not establish a trust anchor by itself; pin the
  public key with `wm image verify --key` or the local keyring with
  `wm image verify --trusted`. `image verify` checks the signature only: for a
  sidecar it does not read local or remote layer bytes, and reports
  `layerBytesVerified: false`.
- The keyring pins named keys locally. Revocation, expiry and rotation are
  local metadata (no automatic distribution or remote lookup), and trusting a
  key is trust-on-first-use unless that key came from a channel you trust.
- The browser demo's trust store is a separate per-origin IndexedDB database of
  public keys. It is unencrypted, is not shared with the CLI, and is only as
  strong as the page origin and browser profile. `?requireTrusted=1` pins the
  policy for that page load; the default remains permissive but labels an
  untrusted signature. F6 is closed by this store; attacker-controlled
  `?distro=`/`?iso=`/`?wisp=` URLs (F12) and `?diskname=` namespacing (F13)
  remain separate open findings.
- Not yet implemented: streaming or random-access container reads, multi-layer
  disambiguation, migration/reboot policy, and sharing a trust decision between
  the CLI keyring and the browser store. Those are tracked in `ROADMAP.md`.
