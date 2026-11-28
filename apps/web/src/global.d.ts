import type { WebMachine } from "@wirtualize/webmachine";

declare global {
	interface Window {
		__webmachine?: {
			machine: WebMachine;
			WebMachine: typeof WebMachine;
			version: string;
		};
		__wmTimings?: {
			bootStart?: number;
			running?: number;
		};
	}
}

export {};
