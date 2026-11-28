import type { WebMachine } from "@wirtualize/webmachine";
import type { MemoryFs } from "unkernel";

declare global {
	interface Window {
		__webmachine?: {
			machine: WebMachine;
			WebMachine: typeof WebMachine;
			version: string;
			workFs: MemoryFs;
			display: {
				info(): Record<string, unknown>;
				verify(): Promise<unknown>;
				verify2d(): Record<string, unknown>;
				bench(frames: number, variant?: "alloc" | "reuse" | "offscreen"): Promise<unknown>;
				loseDevice(): boolean;
			};
		};
		__wmTimings?: {
			bootStart?: number;
			running?: number;
		};
		__wmSuspend?: {
			/** Encoded snapshot size in bytes. */
			bytes: number;
			/** snapshotBytes({ stop: true }) duration in ms, disk save included. */
			ms: number;
			persistence: boolean;
			diskGen?: number;
			diskIdentity?: string;
		};
	}
}

export {};
