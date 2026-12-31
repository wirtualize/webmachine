# ADR-0017: Trust bundles between the CLI keyring and the browser store

- Status: accepted
- Date: 2026-12-24
- Extends: ADR-0008 (author trust), ADR-0013 (expiry, revocation, rotation)

Evidence labels used below: **Verified** = reproduced in this repository;
**Reported** = upstream documentation; **Open** = not measured.

## Context

The CLI keyring and the browser's per-origin store implement the same
`wm-trust/1` semantics but cannot see each other. The serious consequence is
one-sided distrust: a key revoked with `wm key revoke` stays trusted in every
browser that pinned it. There is no server, account or distribution channel,
and ADR-0013 rejected adding one.

## Decision

Trust moves in a file the user carries. `wm key export` / `wm key import` and
the signer panel's **export bundle** / **import bundle** read and write one
format with one implementation, `packages/core/src/trust-bundle.ts`. The two
sides differ only in how they store the result.

### Format

```json
{
  "format": "wm-trust-bundle",
  "version": 1,
  "entries": [
    {
      "name": "alice",
      "alg": "Ed25519",
      "publicKey": "<base64 SPKI>",
      "addedAt": "2026-11-29T00:00:00.000Z",
      "expiresAt": "…", "revokedAt": "…", "revokedReason": "…",
      "rotatedTo": "<fingerprint>",
      "rotation": { "fromName": "…", "fromFingerprint": "…", "signedAt": "…", "signature": "…" }
    }
  ]
}
```

Fields after `addedAt` are optional. There is no fingerprint field: it is
always recomputed from the key.

The form is canonical: entries sorted by name, fields in the order above,
two-space JSON and a final newline. A reader serializes what it parsed and
requires the same bytes. That rejects hand edits, unknown fields and repeated
JSON keys (which `JSON.parse` would otherwise resolve silently to the last
value). The whole file is also rejected for an unknown `format` or `version`,
a duplicate name or key, a malformed entry, a key that is not a 44-byte
Ed25519 SPKI, anything that looks like private key material, or a size over
the limits.

**Limits:** 1 MiB and 1024 entries, the size checked before the file is read
into memory. An entry is about 300 bytes, or 700 with a rotation record, so
1 MiB is far more authors than a hand-managed keyring holds while bounding
what a hostile file can make either side allocate and verify. A revocation
reason is at most 256 characters with no control or bidirectional-override
characters; export shortens and cleans a longer one and says so.

### Export

A bundle has one entry per public key, while the CLI may pin a key under
several names. A key with **any** revoked pin is exported as revoked, even if
another name still pins it live (which the exporting keyring accepts, per
ADR-0013). Losing a revocation in transit is the failure this feature exists
to prevent, so export takes the distrustful reading and warns. An explicit
revocation always wins over a live pin. `wm key untrust` and the browser's
remove action keep a hidden local removal tombstone (`removedAt`): the key is
untrusted and absent from local lists, but export carries it as a revoked
entry. A live re-pin of the same key supersedes a stale removal tombstone,
and only removal tombstones (not explicit revocations) yield that way.
Otherwise the latest expiry among the live pins is exported.

### Merge

Importing is monotonic for distrust. Rules apply by **key**, not by name, and
to every local pin of that key.

| Incoming | Local | Result |
| --- | --- | --- |
| revoked | live | revoke every live pin, automatically |
| revoked | unknown | store the tombstone, automatically |
| revoked, active name held by another key | unknown | store under `<name>.revoked-<fp8>` |
| revoked, name held only by a hidden removal tombstone | unknown | displace old tombstone to `<name>.removed-<fp8>`, store new under `<name>` |
| live | revoked | stays revoked; noted |
| revoked | revoked | unchanged (the local time and reason stay) |
| earlier expiry, or an expiry where there is none | live | shorten, automatically |
| later expiry, or none where there is one | live | only with explicit confirmation |
| live | unknown | only with explicit approval |
| live, name held by another key | unknown | conflict: only under another name, plus approval |
| live, different name | same key | name ignored; other rules apply |

- **No live key is overwritten.** No rule replaces the key behind an active
  name. A hidden removal tombstone (`removedAt`) that holds a name is not a
  live pin: when another key takes the name, the old removal is displaced to
  `<name>.removed-<fp8>` (so its revocation still exports) and the new entry
  takes the name; when the same key is re-pinned, the stale removal tombstone
  is superseded. Names are compared case-insensitively, because on a
  case-insensitive filesystem `Alice.json` and `alice.json` are one file; the
  CLI creates new active entries with a no-clobber link (except replacing a
  same-key hidden tombstone).
- **New trust is opt-in per key.** A bundle proves nothing about who wrote it.
  Approval names the fingerprint (`--trust <fingerprint>`, or a checkbox next
  to it), never just the name, which the bundle chooses.
- **Rotation** is recorded only when the old key is trusted here (not revoked
  or expired), either before this import or once it is applied, and its
  signature over the old and new fingerprints verifies. "Before" covers `wm key
  rotate --revoke-old`, whose bundle revokes the old key and introduces the
  new one; "after" covers approving both keys at once. A verified rotation does
  not approve the successor; it is shown with the approval. An unverifiable
  record is dropped and reported, and the key can still be approved as an
  ordinary new key. `rotatedTo` in a bundle is ignored on its own.
- **Idempotent.** Importing a bundle twice with the same choices changes
  nothing the second time.

For a `--revoke-old` cutover, approve the successor in the same import that
brings the revocation. In a later import the old key is already revoked, so the
successor is pinned without its rotation record.

### Applying

- CLI: tightenings are written first, then new keys, then metadata, each entry
  atomically. An interrupted import can leave a part undone, never a grant
  without the distrust that came with it, and re-running completes it. A
  rewritten entry keeps its permission bits. Exit status is 0 when nothing is
  left to decide, 3 when tightenings applied (or would, with `--dry-run`) but
  some items still wait for `--trust`, `--extend` or `--rename`, 1 for a
  refused bundle or keyring error and 2 for usage.
- Browser: the panel lists every item first; cancel writes nothing. Apply runs
  in one IndexedDB transaction and fails if the store changed since the review.
  The loaded image's badge is re-evaluated. What `requireTrusted` then does to
  things already loaded or saved is described below.

## Trust withdrawn after a load

A suspended machine is the image's code, so resuming it is running it again.
With `requireTrusted` on:

- the loaded image is booted again (restart, or the reboot after **reset
  disk**, which is refused before the disk is cleared) only if its signer is
  still trusted;
- **resume** and **resume saved** are judged the same way, on the same page and
  after a reload, before the current machine is stopped. A refusal keeps the
  suspended machine and the stored snapshot, and turning the policy off
  resumes them.

A machine already running is left alone: the policy governs what gets started.

The image need not be loaded when a session is resumed, so the snapshot record
carries where the machine came from, captured when it booted:

```json
"origin": { "kind": "image", "name": "lab", "fingerprint": "<signer>" }
```

`{ "kind": "builtin" }` means a distro URL or the base shell; an image without
`fingerprint` was unsigned and never resumes under the policy. The field is
published with the chunk manifest in ADR-0015's single transaction, and a
machine resumed from a session keeps the session's origin.

The image's distro disk is not stored in the snapshot, so a session of an image
resumes only while that image (same name and signer) is loaded; after a reload
it has to be opened again. This is checked before the current machine is
stopped, with the policy on or off, so another image's disk is never attached
to the session.

Records written before the field existed:

- with a `distroUrl`, they are treated as `builtin`: an image boot did not
  record one (older builds could, if a file was opened while a boot was still
  in progress);
- without one, they may be the base shell or an image, so they are refused with
  an explanation and kept. Unticking **require trusted** resumes them; the next
  suspend still records no origin.

## No signature on the bundle

Considered and left out. To mean anything, a bundle signature needs a signer
key the importer already trusts, which is the problem the bundle is trying to
solve; signed by a key inside the bundle it proves nothing. The rules above
already assume the file is hostile: without approval it can only reduce trust.
A verified signature would mostly invite skipping the approval step, and would
add private key handling to the browser. Both sides print the bundle's
SHA-256 on the CLI (`bundle.sha256`), so two machines can compare a file out
of band, and any file signing tool can be layered on top. A later `version`
can add a signature if a distribution channel appears.

## What an attacker who controls a bundle can do

Can:

- revoke any key whose public key they know (it is public), or shorten its
  expiry: a denial of service, visible in the dry run or review, undone only by
  re-pinning (`wm key trust --force`, or the browser's pin form);
- add tombstones, which grant nothing but occupy names and space;
- propose new keys under any name, hoping the user approves without comparing
  the fingerprint; propose later expiries the same way.

Cannot, without that approval: add a trusted key, extend or remove an expiry,
undo a revocation, replace the key behind a name, record a rotation the old key
did not sign, inject markup or terminal control sequences, or carry a private
key into either store.

## Limitations

- Distribution is still manual. A revocation reaches another machine only when
  someone imports a bundle that carries it. There is no CRL or lookup.
- `untrust` / **remove** keep a hidden removal tombstone so the removal
  travels as a revocation; locally the key is still untrusted. A later live
  re-pin of the same key supersedes that stale tombstone. Reusing a removed
  key's name for a different key displaces the old hidden tombstone to
  `<name>.removed-<fp8>`, so its removal still exports; explicit `revoke`
  remains the durable, visible local tombstone.
- A bundle is a snapshot with no sequence number. An old bundle cannot undo
  anything, but it can offer a key that has since been removed locally.
- The origin in a snapshot record is as trustworthy as the page origin, like
  the trust store beside it: script that can edit IndexedDB can change both.
- The private-key check is a screen against accidents (PEM markers, the
  Ed25519 PKCS#8 base64 prefix, the exact SPKI shape), not a detector of
  arbitrary secrets typed into a revocation reason.

## Alternatives considered

- **Sync through the dev server or a URL**: needs a service and an
  authentication story; the format would be needed anyway.
- **Copy the keyring directory**: overwrites by file name, which silently
  undoes revocations and replaces keys.
- **Newest timestamp wins**: lets a bundle author, who picks the timestamps,
  decide what is trusted.

## Evidence

- `packages/core/test/trust-bundle.test.ts`: rejection cases and the merge
  table, including idempotence.
- `packages/cli/test/trust-bundle.test.ts`: `wm key export`/`import`, dry run,
  exit status, permissions, CLI-side boot with an imported key, and
  `untrust` exporting a revocation that a re-pin clears.
- `packages/core/test/trust-bundle.test.ts`: a `removedAt` entry exports as
  revoked (keeping explicit revocation metadata when present) and a live
  re-pin supersedes a stale removal tombstone.
- `tests/browser/trust-bundle.spec.ts`: CLI revocation imported in the browser
  refuses the image there; browser pin exported and imported lets `wm` accept
  it; cancel applies nothing; a revoked image's session is refused by both
  resume buttons and after a reload, and unaffected sessions still resume.
- `apps/web/test/snapshot-origin.test.ts`: which records name an origin and
  which may resume.
