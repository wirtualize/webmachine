import type { WebMachine } from "@wirtualize/webmachine";
import type { MemoryFs } from "unkernel";

declare global {
	interface Window {
		__webmachine?: {
			machine: WebMachine;
			WebMachine: typeof WebMachine;
			version: string;
			workFs: MemoryFs;
		};
		__wmTimings?: {
			bootStart?: number;
			running?: number;
		};
	}
}

export {};
