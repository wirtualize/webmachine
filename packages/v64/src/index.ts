/**
 * @wirtualize/webmachine-v64 — experimental full-system x86-64 backend.
 *
 * v64 supplies the emulator; this package supplies the WebMachine SDK surface.
 * See README.md for the pinned artifacts, boot budget, proof command and the
 * honest MVP limits (one CPU, text-mode VGA, serial-shell exec, no disk).
 */

export { V64Machine } from "./machine.js";
export { IdbDisk, deleteIdbDisk } from "./idb-disk.js";
export { checkV64Support } from "./support.js";
export { ReplayBuffer } from "./serial.js";
export {
	buildExecCommand,
	createMarkerToken,
	execMarkers,
	parseExecOutput,
	shellQuote,
	type ExecMarkers,
	type ParsedExecOutput,
} from "./exec.js";
export {
	V64Error,
	V64StateError,
	V64TimeoutError,
	V64UnsupportedError,
} from "./errors.js";
export type {
	V64ArtifactUrls,
	V64BackendId,
	V64BootProgress,
	V64BootSpec,
	V64BootStage,
	V64BootTimings,
	V64CanvasStats,
	V64Capabilities,
	V64DisplaySpec,
	V64ExecOptions,
	V64ExecResult,
	V64Frame,
	V64IsoInfo,
	V64IsoSource,
	V64IsoSpec,
	V64State,
	V64Stats,
	V64SupportReport,
} from "./types.js";

export const VERSION = "0.1.0";
