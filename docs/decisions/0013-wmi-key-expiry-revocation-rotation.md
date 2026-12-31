# ADR-0013: `.wmi` keyring expiry, revocation and rotation

- Status: accepted
- Date: 2026-12-04
- Extends: ADR-0008 (author trust for `.wmi` images)

Evidence labels used below: **Verified** = reproduced in this repository;
**Reported** = upstream documentation; **Open** = not measured.

## Context

ADR-0008 added a user-owned keyring (`wm key trust`, `verify --trusted`,
`--require-trusted`) and a browser per-origin trust store, but explicitly left
three gaps: there was no expiry, no revocation list, and rotation meant
`wm key trust --force` with no verifiable history. A key that leaked stayed
trusted until a human remembered to run `wm key untrust` on every machine —
and deleting the entry also deleted the memory that it had ever existed, so an
image signed before the key was removed and one signed after are
indistinguishable.

## Decision

Trust metadata lives in the keyring entries (not in images) and is evaluated
at verification time, against the clock. The `.wmi` format itself is
unchanged; every pre-metadata keyring and image keeps working.

### Entry format (`wm-trust/1`)

A keyring entry is still one JSON file per name. New entries carry
`"format": "wm-trust/1"`; entries without the field are accepted (pre-0013
keyrings). Optional fields, all additive:

- `expiresAt` (ISO): after this instant the key no longer satisfies trust.
- `revokedAt` (ISO), `revokedReason`: the key was revoked. A revoked key never
  satisfies trust again while the record exists, whatever the clock says.
- `rotatedTo` (fingerprint): set on the rotated-away key.
- `rotation { fromName, fromFingerprint, signedAt, signature }`: set on the
  successor key; the old key's Ed25519 signature over a canonical payload.

The fingerprint is still always recomputed from the SPKI DER. The browser
store (IndexedDB `webmachine-trust`) stores the same optional fields in its
records; the two stores are still separate per ADR-0008 and are not synced.

### Semantics

1. **Expiry** is a deadline on trust, not on validity. `wm key trust --expires
   <ISO>` records it; an expired key's *signature* stays valid and `verify
   --key` still passes, but `verify --trusted` fails with reason `expired`
   and `--require-trusted` gates boot/unpack. A past `--expires` is accepted
   (the key simply does not satisfy trust). Trust decisions read the clock
   from `$WM_NOW` (ISO) when set, otherwise the wall clock — a test hook only.
2. **Revocation** is a durable tombstone, distinct from `untrust`:
   `wm key revoke <name> [--reason <text>]` keeps the record on disk and it
   never satisfies trust again, so the reason is still visible after the fact.
   `wm key untrust` hides the entry locally (the key is untrusted, absent from
   `wm key list` and reports `untrusted`, not `revoked`) but keeps a hidden
   removal tombstone (`removedAt`) so a later trust bundle carries the removal
   as a revocation (ADR-0017). Re-pinning with `wm key trust <name> <key>`
   (with or without `--force`) writes a fresh entry without tombstones — a
   live re-pin wins over the stale removal tombstone; reusing a removed name
   for another key displaces the old tombstone to `<name>.removed-<fp8>` so
   the old removal still exports. Revocation wins over expiry.
3. **Rotation** produces a verifiable chain: `wm key rotate <old> <new>
   <new-public-key> --old-private-key <old-pkcs8>` requires the caller to hold
   the old private key (its fingerprint must match the old entry), signs the
   canonical payload
   `webmachine-key-rotation/v1\nfrom: <oldFp>\nto: <newFp>\nat: <ISO>\n`
   with it, trusts the new key under `<new>` with that record, and marks the
   old entry `rotatedTo`. By default the old key stays trusted so published
   images keep verifying; `--revoke-old` also revokes it for operators who
   want hard cutover. `wm key list` re-verifies the rotation signature against
   the stored old key and reports `rotation.verified`; a missing or tampered
   old key is reported as unverified, never silently trusted-looking. The
   new key's trust still comes from being pinned by the user — the record
   preserves *who endorsed the change*, it does not create trust by itself.
4. **Verification outcomes stay distinguishable.** `wm image verify
   --trusted` reports `reason`: `unsigned`, `invalid` (signature does not
   verify), `untrusted` (valid signature, unknown signer), `expired`,
   `revoked`, or `trusted`. Exit codes keep their existing classes (verify 1,
   unpack 1, boot 2); the stderr line names the specific cause and the JSON
   output carries `reason`, `expiresAt` / `revokedAt` / `revokedReason`.
   When several entries pin the same key (for example a rename), an entry
   that currently satisfies trust wins; only if none does is a failure
   reported. That keeps a leftover tombstone from defeating a fresh pin.
5. **The browser store gains the same evaluation.** `evaluateTrustedKey`
   classifies a record (`trusted` / `expired` / `revoked`), `matchTrustedKey`
   matches a signer by SPKI bytes and reports its status, and the loader's
   `requireTrusted` policy refuses unsigned, unknown, *expired* and *revoked*
   signers with distinct messages. The badge shows `signed · trusted (name)`,
   `signed · expired key (name)`, `signed · revoked key (name)` or `signed ·
   untrusted`; the panel lists each key's status with revoke/remove actions,
   and the pin form accepts an optional expiry. Rotation records are produced
   by the CLI keyring; the browser stores the key it pins and its own
   expiry/revocation metadata.

### What this does not do

- There is still no CRL file, transparency log or network lookup. Revocation
  is per-keyring: every consumer must obtain the revocation (or rotated
  keyring) out of band. `wm key list` output is what an operator ships.
- Revocation does not retroactively invalidate images, only trust.
- The browser store does not import the CLI keyring wholesale; both speak the
  same entry semantics so a future importer is a mechanical step (STATUS.md
  follow-up).

## Alternatives considered

- **A signed revocation-list file in the keyring**: strictly more general,
  but it needs a distribution story the project does not have yet. Per-entry
  tombstones give the same guarantee offline; a `crl.json` can be added later
  without breaking the entry format.
- **Storing expiry/revocation inside the `.wmi` manifest**: lets the image
  author claim their own key was not compromised — worthless against the
  attacker in ADR-0008's threat model, who rewrites the manifest.
- **X.509 certificates with notAfter**: a CA hierarchy for one project; the
  whole design stays Ed25519 + SHA-256 with no certificate parsing.

## Evidence

- `packages/cli/test/trust.test.ts`: an expired pin fails `verify --trusted`,
  `unpack --require-trusted` and `boot --require-trusted` with reason
  `expired` while an unknown signer stays `untrusted`; `WM_NOW` moves the
  deadline; `key revoke` creates a tombstone that fails trust with reason
  `revoked` while `--key` pinning still verifies; `key rotate` trusts the
  successor, reports a verified chain in `key list`, detects a tampered
  rotation signature, refuses a rotation signed by the wrong private key and
  a rotation to the same key; `--revoke-old` retires the old key; a live pin
  of the same key wins over a revoked alias.
- `apps/web/test/trust-store.test.ts`: metadata is parsed and normalized,
  invalid dates are rejected, revocation wins over expiry,
  `matchTrustedKey` reports status, `findTrustedKey` keeps its shape.
- `apps/web/test/wmi-container.test.ts`: the loader labels
  `expired`/`revoked` pinned signers and `requireTrusted` refuses them with
  distinct messages while a currently-valid pin passes.
- `tests/browser/boot.spec.ts`: the trust spec revokes the pinned signer and
  the badge becomes `signed · revoked key`, `requireTrusted` rejects the
  reload without touching the running machine, and re-pinning with a past
  expiry shows `signed · expired key` before removal returns it to untrusted.
- `packages/cli/test/trust-bundle.test.ts`: `wm key untrust` stays locally
  untrusted/absent from `list` but exports a revoked entry that revokes the
  key on another machine; a re-pin exports live and import stays monotonic;
  revoke-then-untrust preserves the revocation reason.
- `apps/web/test/trust-store.test.ts`: the hidden `removedAt` marker is parsed
  and normalized, removal preserves revocation metadata, and a live record is
  not removed.
- `docs/wmi.md`: commands, semantics and the `WM_NOW` test hook.
