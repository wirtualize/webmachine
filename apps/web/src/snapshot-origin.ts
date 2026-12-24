/**
 * What a suspended machine was booted from, so that `requireTrusted` still
 * applies when it is resumed (ADR-0017). Stored in the snapshot record.
 *
 * A snapshot is the running guest, so resuming it runs the image's code again
 * even when the image itself is not loaded.
 */

/** A distro URL or the base shell, or an uploaded `.wmi` image. */
export type MachineOrigin =
	| { kind: "builtin" }
	/** `fingerprint` is the image's verified signer; absent for an unsigned image. */
	| { kind: "image"; name: string; fingerprint?: string };

export type SignerStatus = "trusted" | "expired" | "revoked";

const FINGERPRINT = /^[0-9a-f]{64}$/;

/**
 * The origin of a stored snapshot record, or `undefined` when it cannot be told.
 *
 * Records written before the field existed are trusted to be image-free only
 * when they name a distro URL, which an image boot did not record. Without one
 * the record could be the base shell or an image, so it stays unknown. A field
 * that is present but not understood is unknown too.
 */
export function recordedOrigin(record: unknown): MachineOrigin | undefined {
	if (typeof record !== "object" || record === null) return undefined;
	const { origin, distroUrl } = record as { origin?: unknown; distroUrl?: unknown };
	if (origin === undefined) return typeof distroUrl === "string" ? { kind: "builtin" } : undefined;
	if (typeof origin !== "object" || origin === null) return undefined;
	const { kind, name, fingerprint } = origin as { kind?: unknown; name?: unknown; fingerprint?: unknown };
	if (kind === "builtin") return { kind };
	if (kind !== "image" || typeof name !== "string") return undefined;
	if (fingerprint === undefined) return { kind, name };
	if (typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint)) return undefined;
	return { kind, name, fingerprint };
}

/**
 * An image's disk is not part of the snapshot, so its session needs the same
 * image loaded again. Another image's disk must not be attached in its place.
 * Returns why it cannot be resumed with `loaded`, or `undefined`.
 */
export function missingImage(origin: MachineOrigin | undefined, loaded: MachineOrigin): string | undefined {
	if (origin?.kind !== "image") return undefined;
	if (loaded.kind === "image" && loaded.name === origin.name && loaded.fingerprint === origin.fingerprint) return undefined;
	return `this session runs ${origin.name}; open that image again to resume it. The session is kept.`;
}

/**
 * Why a session with this origin may not be resumed while trusted signers are
 * required, or `undefined` when it may. `signerStatus` reads the live trust
 * store; `undefined` from it means the key is not trusted here.
 */
export async function resumeRefusal(
	origin: MachineOrigin | undefined,
	signerStatus: (fingerprint: string) => Promise<SignerStatus | undefined>,
): Promise<string | undefined> {
	const keep = 'It is kept: untick "require trusted" to resume it.';
	if (!origin) {
		return `this saved session does not record what it was booted from, so its signer cannot be checked. ${keep}`;
	}
	if (origin.kind === "builtin") return undefined;
	if (!origin.fingerprint) return `this session runs ${origin.name}, which is unsigned. ${keep}`;
	const status = await signerStatus(origin.fingerprint);
	if (status === "trusted") return undefined;
	const why = status === "revoked" ? "its key is revoked" : status === "expired" ? "its key has expired" : "its key is not trusted";
	return `this session runs ${origin.name}, which is no longer signed by a trusted key (${why}). Trust the signer again, or untick "require trusted"; the session is kept.`;
}
