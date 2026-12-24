/**
 * Loading and validation for the v64 demo manifest written by
 * `pnpm setup:v64-demo`. The manifest is gitignored like the artifacts it
 * describes; a missing manifest means the local cache has not been staged.
 */

export interface V64DemoArtifact {
	size: number;
	sha256: string;
}

export interface V64DemoManifest {
	schema: number;
	generatedAt: string;
	v64: {
		commit: string;
		repo: string | null;
		license: string | null;
		/** patches/v64 series the build was made from; absent in older manifests */
		patches?: Array<{ name: string; sha256: string }>;
		/** Present only for an opt-in `--diagnostics` build */
		diagnostics?: boolean;
	};
	iso: {
		name: string;
		url: string;
		size: number;
		sha256: string;
		sourceUrl: string | null;
	};
	files: Record<string, V64DemoArtifact>;
}

const SETUP_HINT =
	"The v64 demo artifacts are missing. Run `pnpm setup:v64` once (pinned v64 build + verified Alpine ISO), then `pnpm setup:v64-demo`, and reload this page.";

function isArtifact(value: unknown): value is V64DemoArtifact {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return Number.isSafeInteger(record.size) && (record.size as number) > 0 && typeof record.sha256 === "string";
}

export async function loadV64DemoManifest(): Promise<V64DemoManifest> {
	let response: Response;
	try {
		response = await fetch("/v64/manifest.json", { cache: "no-store" });
	} catch (error) {
		throw new Error(`${SETUP_HINT} (manifest fetch failed: ${error instanceof Error ? error.message : String(error)})`);
	}
	if (!response.ok) {
		throw new Error(`${SETUP_HINT} (/v64/manifest.json returned HTTP ${response.status})`);
	}

	let value: unknown;
	try {
		value = await response.json();
	} catch {
		throw new Error("The v64 demo manifest is not valid JSON. Re-run `pnpm setup:v64-demo`.");
	}
	const manifest = value as Partial<V64DemoManifest>;
	if (manifest.schema !== 1 || !manifest.v64?.commit || !manifest.iso || typeof manifest.iso !== "object") {
		throw new Error("The v64 demo manifest is incomplete. Re-run `pnpm setup:v64-demo`.");
	}
	const iso = manifest.iso;
	if (
		typeof iso.name !== "string" ||
		typeof iso.url !== "string" ||
		typeof iso.sha256 !== "string" ||
		!Number.isSafeInteger(iso.size) ||
		iso.size <= 0
	) {
		throw new Error("The v64 demo manifest has an invalid ISO record. Re-run `pnpm setup:v64-demo`.");
	}
	if (!isArtifact(manifest.files?.["build/libv86.js"])) {
		throw new Error("The v64 demo manifest does not list build/libv86.js. Re-run `pnpm setup:v64-demo`.");
	}
	return manifest as V64DemoManifest;
}
