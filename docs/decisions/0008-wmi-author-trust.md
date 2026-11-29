# ADR-0008: Author trust for `.wmi` images

- Status: accepted
- Date: 2026-11-29

Evidence labels used below: **Verified** = reproduced in this repository;
**Reported** = upstream documentation; **Open** = not measured.

## Context

A `.wmi` container is self-contained: the manifest carries its own layer
hashes, and an optional Ed25519 signature carries the public key that verifies
it. That proves the manifest and signature were produced together and that the
layers match the manifest. It does **not** prove who produced them: an attacker
who can rewrite the manifest can replace the key and the signature together.

Users and deployments still need a way to answer "did the author I expect
produce this image?" without a server, an account or a PKI. The browser loader
and the CLI both consume the same format, and the CLI is also used in CI.

## Decision

Keep signing inside the manifest and add a **separate, user-owned keyring** for
authorship:

1. The signature covers the canonical manifest with `provenance.signature`
   removed, so layer bytes, machine configuration and name are all signed.
   Verification itself is unchanged (`55eccd9`).
2. Authorship is a second check, never inferred from the embedded key:
   - `wm key trust <name> <spki|pem>` stores a named Ed25519 public key in
     `$WM_KEYRING`, else `$XDG_CONFIG_HOME/webmachine/trust`, else
     `~/.config/webmachine/trust`.
   - `wm image verify --trusted` requires the signing key to equal a stored
     key and reports the matched name and fingerprint.
   - `wm image unpack` and `wm boot --image` accept `--require-trusted`, which
     refuses unsigned or unknown signers. Without the flag, unsigned images
     keep loading exactly as before.
   - `wm key list` / `wm key untrust` inspect and remove entries.
3. An entry is one JSON file per name with the algorithm (Ed25519), base64
   SPKI and `addedAt`. The fingerprint is always recomputed as SHA-256 of the
   SPKI DER; it is never read from the file. Names are restricted to a
   filename-safe alphabet, writes are temp-file + rename, and symlinked
   entries are refused.
4. Verification distinguishes three outcomes: unsigned, signature invalid, and
   signature valid but signer untrusted. They are never conflated in the exit
   code or message.
5. The browser loader has a **separate per-origin trust store** in IndexedDB
   (`webmachine-trust`, object store `keys`), keyed by the SHA-256 of the SPKI
   DER. It uses the same name alphabet and key validation; the fingerprint is
   always recomputed from the key. `openWmiContainer` accepts a trusted key set
   and a `requireTrusted` policy, returns the signer's presence, fingerprint and
   matched trusted name, and the page exposes `?requireTrusted=1` plus a
   checkbox. A valid untrusted signature is labelled, never silent. Trust
   decisions are separate from layer hashing.
6. Layer hashes are not optional and are checked at the point of use. Every
   `wmi/1` layer carries `size` and `sha256`; `wm boot --image` downloads each
   remote sidecar layer into a private temp file and verifies both while
   streaming before booting that file. `inspect` performs no network I/O and
   marks remote layers deferred, and `image verify` reports that it checked the
   signature only (`layerBytesVerified: false` for sidecars).

## Consequences

- Signature verification stays offline and dependency-free: Node's `crypto` and
  WebCrypto, no certificate chain, no clock, no network. Layer bytes are
  separate: `boot --image` may fetch remote layers, but only into a private
  temp file that is size/hash-checked before the runtime sees it.
- Trust is **trust on first use** for a key obtained out of band. There is no
  revocation list, expiry, transparency log or remote lookup. Rotation means
  `wm key trust --force` with the new key and re-verification of what matters.
- The keyring stores public keys only and relies on filesystem permissions; a
  local attacker who can rewrite it can also rewrite the images. The browser
  store is the analogous per-origin store: public keys only, unencrypted, not
  shared with the CLI and not synced between browsers or profiles. It is only
  as strong as the page origin; script in that origin or a profile editor can
  change it. Removing a key updates the badge to `signed · untrusted`
  immediately.
- `wm image inspect` remains a validity check and does not require trust, so
  diagnosing an image does not depend on the keyring.
- A deployment that must not run unknown code should use
  `--require-trusted` (CLI) or the browser's `?requireTrusted=1` and pass the
  public key out of band, not rely on an image's own signature.
- Browser trust is intentionally not a new layer in the `.wmi` format: layer
  size and SHA-256 checks run for unsigned, untrusted and trusted images alike.
  The signature and trust decision cover the manifest and the hashes it binds.

## Alternatives considered

- **X.509 / a CA hierarchy**: heavier than the problem, and there is no CA for
  this project's images.
- **A transparency log or key server**: needs an online service and an
  availability story; the format must work offline.
- **Signing the packed archive bytes**: would bind compression and packaging,
  so re-packing or re-compressing a valid image would invalidate the
  signature. The canonical-manifest signature survives re-packing.
- **Treating the embedded key as the identity**: rejected; it proves only
  internal consistency (see Context).

## Evidence

- `packages/cli/test/signature.test.ts`: a changed manifest byte fails
  `verify`/`inspect` even when layer hashes still match.
- `packages/cli/test/trust.test.ts`: trusted signer passes `--trusted`; an
  untrusted-but-valid signature is reported distinctly from an invalid one;
  `untrust` removes trust; keyrings are isolated per config directory;
  `--require-trusted` gates `unpack` and `boot` while unsigned default boot
  still works; malformed keys, private keys, unsafe names and duplicates are
  rejected.
- `tests/browser/boot.spec.ts`: the browser loads a signed container, labels
  it `signed · untrusted`, pins the signer through the UI, rejects a
  post-signing change with the running machine untouched, and returns to
  untrusted after removing the key. `?requireTrusted=1` refuses an unsigned
  container; the image-UI checkbox restores the permissive default.
- `apps/web/test/trust-store.test.ts`: the fingerprint is recomputed from the
  SPKI and a stored one is ignored; names and Ed25519 SPKI keys are validated;
  an untrusted key does not match by bytes.
- `packages/core/test/image.test.ts`: missing size, missing hash and zero size
  are rejected for local and remote layers; control characters are rejected.
- `packages/cli/test/image.test.ts`: `inspect`, `verify` and `boot --image`
  reject a sidecar layer without size/sha256.
- `packages/cli/test/security.test.ts`: a remote sidecar layer is not reported
  verified by `inspect`, mismatched bytes are rejected before boot, matching
  bytes boot, and a non-http(s) redirect is refused.
- `apps/web/test/wmi-container.test.ts`: the browser loader rejects a bad
  `disk` layer hash, stops a gzip expansion at the configured cap, reports the
  signer fingerprint/trusted name, and enforces `trustedKeys`/`requireTrusted`.
- `docs/wmi.md` documents the commands, keyring layout and threat model.
