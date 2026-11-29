/**
 * Best-effort request for persistent browser storage.
 *
 * IndexedDB is evictable by default: a browser under storage pressure can
 * discard an origin's databases, which is exactly how a long Windows install
 * lost its 4.2 GB disk at 97% of the apply phase. `navigator.storage.persist()`
 * asks the browser to keep this origin's data; it is a request, not a
 * guarantee, and support/policy differ per browser and user settings.
 *
 * The SDK cannot make storage durable on its own. Pages that create a
 * persistent disk should call this before boot, show the answer, and never
 * claim durability when `persisted` is false.
 */

/** What the page learned about persistent storage. */
export interface PersistentStorageState {
	/** `navigator.storage.persist` exists. */
	supported: boolean;
	/** The origin's storage is persistent (before or after the request). */
	persisted: boolean;
	/** Result of `persist()` this call, or null when it was already persisted or unsupported. */
	granted: boolean | null;
	/** `persist()` did not answer in time; the browser is waiting for a user decision. */
	timedOut?: boolean;
	/** `estimate().quota`, when available. */
	quotaBytes?: number;
	/** `estimate().usage`, when available. */
	usageBytes?: number;
	/** Why the request failed, when it did. */
	error?: string;
}

type StorageLike = Pick<StorageManager, "persist" | "persisted" | "estimate">;

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Request persistent storage and report it honestly.
 *
 * Never throws: a denied or unsupported request is data, not a boot failure.
 *
 * `persist()` can wait indefinitely for a permission prompt. Firefox answers
 * `permissions.query({name: "persistent-storage"})` with `prompt` and then
 * never resolves `persist()` when no UI is available (headless, embedded
 * WebViews); Chromium resolves it immediately. Waiting forever blocks boot,
 * so the request is bounded and a timeout is reported as data. The page keeps
 * a best-effort disk either way; it just does not claim durability.
 */
export async function requestPersistentStorage(
	storage: StorageLike | undefined = typeof navigator === "undefined" ? undefined : navigator.storage,
	timeoutMs = 2_000,
): Promise<PersistentStorageState> {
	if (!storage || typeof storage.persist !== "function" || typeof storage.persisted !== "function") {
		return { supported: false, persisted: false, granted: null, error: "navigator.storage.persist is unavailable" };
	}
	let persisted = false;
	let granted: boolean | null = null;
	let timedOut = false;
	let pending: Promise<boolean> | undefined;
	try {
		persisted = await storage.persisted();
		if (!persisted) {
			if (timeoutMs <= 0) {
				timedOut = true;
			} else {
				pending = storage.persist();
				const answer = await Promise.race([
					pending.then((value) => ({ value })),
					new Promise<"timeout">((resolve) => {
						const timer = setTimeout(() => resolve("timeout"), timeoutMs);
						// Do not keep a Node/browser process alive for the race.
						(timer as { unref?: () => void }).unref?.();
					}),
				]);
				if (answer === "timeout") timedOut = true;
				else {
					granted = answer.value;
					persisted = answer.value;
				}
			}
		}
	} catch (error) {
		return { supported: true, persisted: false, granted: null, error: message(error) };
	}
	const state: PersistentStorageState = { supported: true, persisted, granted };
	if (timedOut) {
		state.timedOut = true;
		state.error = `persist() did not answer within ${timeoutMs} ms (the browser is waiting for a permission decision)`;
		// A real user can still answer the prompt after boot. Reflect that
		// later answer in the same object diagnostics reads instead of
		// leaving a stale "best-effort" forever.
		void pending
			?.then((value) => {
				state.persisted = value;
				state.granted = value;
				state.timedOut = false;
				delete state.error;
			})
			.catch((error: unknown) => {
				state.error = message(error);
			});
	}
	if (typeof storage.estimate === "function") {
		try {
			const estimate = await storage.estimate();
			if (typeof estimate.quota === "number") state.quotaBytes = estimate.quota;
			if (typeof estimate.usage === "number") state.usageBytes = estimate.usage;
		} catch {
			// Quota reporting is informational; persistence already answered.
		}
	}
	return state;
}

/** One-line label for a status bar or diagnostics row. */
export function persistentStorageLabel(state: PersistentStorageState): string {
	if (!state.supported) return "unavailable";
	return state.persisted ? "persistent" : "best-effort";
}
