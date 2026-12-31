/**
 * Trust bundle export and reviewed import inside the signer panel (ADR-0017).
 *
 * Everything from a bundle is untrusted text and is only ever assigned to
 * `textContent`. Nothing is written until "apply", and apply writes exactly the
 * reviewed plan or nothing.
 */
import {
	createTrustBundle,
	parseTrustBundle,
	planTrustImport,
	TRUST_BUNDLE_MAX_BYTES,
	type TrustImportDecisions,
	type TrustImportItem,
	type TrustRecord,
} from "@wirtualize/webmachine";
import type { TrustStore } from "./trust-store.ts";

export interface TrustPanelHost {
	openStore(): Promise<TrustStore | undefined>;
	/** Refresh everything that shows or enforces trust. */
	trustChanged(): Promise<void>;
	openPanel(): void;
	toast(message: string): void;
}

const BUNDLE_FILE_NAME = "wm-trust-bundle.json";

const $ = <T extends HTMLElement>(selector: string): T => {
	const element = document.querySelector<T>(selector);
	if (!element) throw new Error(`missing element: ${selector}`);
	return element;
};

interface Review {
	store: TrustStore;
	token: string;
	local: TrustRecord[];
	bundle: TrustRecord[];
	/** Read back the user's choices from the rendered controls. */
	approvals: Map<string, HTMLInputElement>;
	extensions: Map<string, HTMLInputElement>;
	names: Map<string, HTMLInputElement>;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text) node.textContent = text;
	if (className) node.className = className;
	return node;
}

function until(expiresAt: string | undefined): string {
	return expiresAt ? `until ${expiresAt}` : "with no expiry";
}

const ROTATION_TEXT = {
	verified: "rotation signature verified against a key this browser trusts",
	"invalid-signature": "rotation signature is INVALID; it will not be recorded",
	"old-key-unknown": "claims a rotation from a key this browser does not know",
	"old-key-not-trusted": "claims a rotation from a key this browser no longer trusts",
} as const;

function describe(item: TrustImportItem): { title: string; detail: string[] } {
	const detail: string[] = [];
	if (item.bundleName) detail.push(`the bundle calls it "${item.bundleName}"`);
	if (item.rotation) detail.push(ROTATION_TEXT[item.rotation]);
	const reason = item.revokedReason ? `: ${item.revokedReason}` : "";
	switch (item.action) {
		case "add":
			detail.unshift(`would be trusted ${until(item.expiresAt)}`);
			if (item.conflictsWith) {
				detail.push(`the name "${item.name}" belongs to another key (${item.conflictsWith.fingerprint.slice(0, 16)}…)`);
			}
			return { title: `new signer ${item.name}`, detail };
		case "add-revoked":
			detail.unshift(`recorded as revoked at ${item.revokedAt}${reason}`);
			return { title: `revoked signer ${item.name}`, detail };
		case "revoke":
			detail.unshift(`revoked at ${item.revokedAt}${reason}`);
			return { title: `revoke ${item.name}`, detail };
		case "shorten-expiry":
		case "extend-expiry":
			detail.unshift(`now trusted ${until(item.previousExpiresAt)}, bundle says ${until(item.expiresAt)}`);
			return { title: `${item.action === "shorten-expiry" ? "shorten" : "extend"} expiry of ${item.name}`, detail };
		case "record-rotation":
			return { title: `record rotation of ${item.name}`, detail };
	}
}

export function initTrustPanel(host: TrustPanelHost): void {
	const dialog = $<HTMLDialogElement>("#trust-panel");
	const exportButton = $<HTMLButtonElement>("#trust-export");
	const importButton = $<HTMLButtonElement>("#trust-import");
	const importInput = $<HTMLInputElement>("#trust-import-input");
	const message = $<HTMLParagraphElement>("#trust-bundle-status");
	const reviewSection = $<HTMLDivElement>("#trust-review");
	const reviewList = $<HTMLUListElement>("#trust-review-list");
	const applyButton = $<HTMLButtonElement>("#trust-review-apply");
	const cancelButton = $<HTMLButtonElement>("#trust-review-cancel");

	let review: Review | undefined;
	/** Bumped on every new review or cancel so a slow read cannot reappear. */
	let generation = 0;

	const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

	function discard(status = ""): void {
		generation++;
		review = undefined;
		reviewSection.hidden = true;
		reviewList.replaceChildren();
		message.textContent = status;
	}

	async function requireStore(): Promise<TrustStore> {
		const store = await host.openStore();
		if (!store) throw new Error("this browser has no IndexedDB trust store");
		return store;
	}

	async function exportBundle(): Promise<void> {
		const store = await requireStore();
		const { text, entries, warnings } = await createTrustBundle(await store.exportRecords());
		const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
		const link = element("a");
		link.href = url;
		link.download = BUNDLE_FILE_NAME;
		link.click();
		// Revoking synchronously can cancel the download in some engines.
		setTimeout(() => URL.revokeObjectURL(url), 10_000);
		message.textContent = [`exported ${entries.length} key(s); public keys only`, ...warnings].join(". ");
	}

	function render(item: TrustImportItem, current: Review): HTMLLIElement {
		const row = element("li");
		row.dataset.testid = "trust-review-item";
		row.dataset.action = item.action;
		row.dataset.status = item.status;
		row.dataset.fingerprint = item.fingerprint;

		const { title, detail } = describe(item);
		row.append(element("strong", title), element("code", item.fingerprint, "trust-review-fp"));
		for (const line of detail) row.append(element("span", line, "trust-review-detail"));

		if (item.action !== "add" && item.action !== "extend-expiry") return row;
		if (item.status === "needs-name") {
			const input = element("input");
			input.type = "text";
			input.maxLength = 64;
			input.placeholder = "another local name";
			input.setAttribute("aria-label", `Local name for ${item.fingerprint}`);
			input.dataset.testid = "trust-review-name";
			current.names.set(item.fingerprint, input);
			row.append(input);
		}
		const label = element("label", "", "trust-review-choice");
		const box = element("input");
		box.type = "checkbox";
		box.dataset.testid = "trust-review-approve";
		(item.action === "add" ? current.approvals : current.extensions).set(item.fingerprint, box);
		label.append(box, element("span", item.action === "add" ? "trust this key" : "extend the expiry"));
		row.append(label);
		return row;
	}

	async function startReview(file: File): Promise<void> {
		discard(`reading ${file.name}…`);
		const token = generation;
		if (file.size > TRUST_BUNDLE_MAX_BYTES) {
			throw new Error(`invalid trust bundle: larger than ${TRUST_BUNDLE_MAX_BYTES} bytes`);
		}
		const bundle = await parseTrustBundle(new Uint8Array(await file.arrayBuffer()));
		const store = await requireStore();
		const { keys, token: stored } = await store.snapshot();
		const plan = await planTrustImport(keys, bundle);
		if (token !== generation) return;
		const current: Review = {
			store,
			token: stored,
			local: keys,
			bundle,
			approvals: new Map(),
			extensions: new Map(),
			names: new Map(),
		};
		review = current;
		reviewList.replaceChildren(...plan.items.map((item) => render(item, current)));
		for (const note of plan.notes) {
			const row = element("li");
			row.dataset.testid = "trust-review-note";
			row.append(element("strong", note.name), element("span", note.note, "trust-review-detail"));
			reviewList.append(row);
		}
		reviewSection.hidden = false;
		applyButton.disabled = plan.items.length === 0;
		message.textContent =
			plan.items.length === 0
				? "this bundle changes nothing"
				: "nothing has changed yet. Revocations and earlier expiries apply with the import; new keys and later expiries only if ticked.";
	}

	async function applyReview(): Promise<void> {
		const current = review;
		if (!current) return;
		const chosen = (boxes: Map<string, HTMLInputElement>) =>
			[...boxes].filter(([, box]) => box.checked).map(([fingerprint]) => fingerprint);
		const decisions: TrustImportDecisions = {
			trust: chosen(current.approvals),
			extend: chosen(current.extensions),
			rename: new Map(
				[...current.names]
					.map(([fingerprint, input]) => [fingerprint, input.value.trim()] as const)
					.filter(([, name]) => name !== ""),
			),
		};
		const plan = await planTrustImport(current.local, current.bundle, decisions);
		const approved = new Set(decisions.trust);
		const unnamed = plan.items.find((item) => item.status === "needs-name" && approved.has(item.fingerprint));
		if (unnamed) {
			message.textContent = `"${unnamed.name}" is already used by another key; give the ticked key a different name. Nothing was applied.`;
			return;
		}
		await current.store.applyImport(plan.writes, current.token);
		const applied = plan.items.filter((item) => item.status === "apply").length;
		const summary = `imported: ${applied} change(s) applied, ${plan.pending} left out`;
		discard(summary);
		host.toast(summary);
		await host.trustChanged();
	}

	function guard(action: () => Promise<void>, what: string): void {
		action().catch((error: unknown) => {
			message.textContent = `${what} failed: ${errorText(error)}`;
		});
	}

	$<HTMLButtonElement>("#btn-trust").addEventListener("click", () => host.openPanel());
	exportButton.addEventListener("click", () => guard(exportBundle, "export"));
	importButton.addEventListener("click", () => importInput.click());
	importInput.addEventListener("change", () => {
		const file = importInput.files?.[0];
		importInput.value = "";
		if (file) guard(() => startReview(file), "import");
	});
	applyButton.addEventListener("click", () => {
		applyButton.disabled = true;
		guard(async () => {
			try {
				await applyReview();
			} finally {
				applyButton.disabled = false;
			}
		}, "import");
	});
	cancelButton.addEventListener("click", () => discard("import cancelled; nothing changed"));
	dialog.addEventListener("close", () => discard());
}
