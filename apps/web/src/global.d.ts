import type { WebMachine } from "@wirtualize/webmachine";
import type { V64Machine } from "@wirtualize/webmachine-v64";
import type { MemoryFs } from "unkernel";
import type {
	SharedFolderBackendKind,
	SharedFolderEntry,
	SharedFolderStatus,
	SharedFolderWriteResult,
} from "./shared-folder.js";
import type { CoordinationMode, PresenceMode } from "./shared-folder-sync.js";
import type { V64DemoManifest } from "./v64-manifest.js";
import type { WindowsLabDiagnostics } from "./windows-demo.js";
import type { MultiLabApi } from "./multi-demo.js";

declare global {
	interface Window {
		__webmachine?: {
			machine: WebMachine;
			WebMachine: typeof WebMachine;
			version: string;
			workFs: MemoryFs;
			/** The durable tree behind `/mnt/work`; paths are relative to the root. */
			sharedFolder?: {
				backend: SharedFolderBackendKind;
				notice?: string;
				coordination: CoordinationMode;
				presence: PresenceMode;
				tabs: number;
				otherTabs: boolean;
				peerBusy: boolean;
				status?: SharedFolderStatus;
				list(path?: string): Promise<SharedFolderEntry[]>;
				read(path: string): Promise<Uint8Array>;
				write(path: string, bytes: Uint8Array): Promise<SharedFolderWriteResult>;
				mkdir(path: string): Promise<SharedFolderWriteResult>;
				remove(path: string): Promise<SharedFolderWriteResult>;
				/** Reload the stored tree into `/mnt/work` now. */
				refresh(): Promise<boolean>;
				flush(): Promise<void>;
			};
			display: {
				info(): Record<string, unknown>;
				verify(): Promise<unknown>;
				verify2d(): Record<string, unknown>;
				bench(frames: number, variant?: "alloc" | "reuse" | "damage" | "offscreen"): Promise<unknown>;
				/** Synthetic moving-block scenario for rectangle damage. */
				benchDamage(frames: number, variant?: "partial" | "full"): Promise<unknown>;
				/** Synthetic moving-block scenario at any size, on either path. */
				benchSynthetic(
					frames: number,
					options: { path: "2d" | "webgpu"; width: number; height: number; variant?: "partial" | "full" },
				): Promise<unknown>;
				/** First-frame / 2x2-change / identical-frame damage probe. */
				damageProbe(): Promise<Record<string, unknown>>;
				presentSameFrame(): {
					before: import("./present-webgpu").WebGpuPresenterStats;
					after: import("./present-webgpu").WebGpuPresenterStats;
				} | undefined;
				loseDevice(): boolean;
			};
		};
		__wmTimings?: {
			bootStart?: number;
			running?: number;
		};
		/** Set only after the v64 demo reaches `running`. Used by the Playwright gate. */
		machine?: V64Machine;
		/** Demo-only diagnostics; not part of the v64 SDK contract. */
		v64Demo?: {
			machine: V64Machine;
			manifest: V64DemoManifest;
			sendScancodes(codes: number[]): void;
		};
		/** Windows lab diagnostics; not part of the v64 SDK contract. */
		windowsLab?: WindowsLabDiagnostics;
		/** Multi-machine lab API, used by the Playwright isolation/budget gate. */
		__multi?: MultiLabApi;
		/** Raw PS/2 scancode bridge used by experiments/windows/unattended/ctl.mjs. */
		sendKeys?(codes: number[]): void;
		/** Move the PS/2 mouse to (x, y) in guest pixels and click a button. */
		sendMouse?(x: number, y: number, button?: "left" | "right" | "middle"): void;
		/** Type text through the emulated PS/2 keyboard (US layout). */
		typeText?(text: string): void;
		/** Delete a persistent v64 IdbDisk by name (lab page helper). */
		deleteIdbDisk?(name: string): Promise<void>;
		__wmSuspend?: {
			/** Snapshot size stored (compressed container when supported). */
			bytes: number;
			/** Raw encoded snapshot size before gzip. */
			rawBytes: number;
			/** True when the stored bytes are the `KWZIP01` gzip container. */
			compressed: boolean;
			/** Suspend duration in ms: disk seal, gzip, hashing and storage together. */
			ms: number;
			persistence: boolean;
			/** True when the durable copy is a manifest plus chunk records. */
			chunked?: boolean;
			/** Number of chunk records written (see snapshot-store.ts for their keys). */
			chunks?: number;
			chunkBytes?: number;
			/** SHA-256 of the whole stored container. */
			sha256?: string;
			/** Time spent waiting for IndexedDB, within `ms`. */
			writeMs?: number;
			/** IndexedDB transactions used by the durable save (reads included). */
			transactions?: number;
			diskGen?: number;
			diskIdentity?: string;
		};
		/** Diagnostics of the latest streamed restore, boot excluded. */
		__wmSnapshotLoad?: {
			chunks: number;
			containerBytes: number;
			/** Time spent waiting for IndexedDB. */
			readMs: number;
			/** The rest of `totalMs`: hashing, decompressing, filling guest memory. */
			joinMs: number;
			totalMs: number;
			transactions: number;
		};
	}
}

export {};
