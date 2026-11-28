/**
 * Serial-shell command protocol used by `V64Machine.exec`.
 *
 * The guest has no agent or vsock in this MVP, so a programmatic command is an
 * ordinary shell line typed on the serial console. Two random marker lines
 * delimit its output and carry the shell's exit status:
 *
 *   printf '\n__WM_BEGIN_<token>__\n'
 *   ( <quoted argv> ) 2>&1
 *   __wm_status=$?
 *   printf '\n__WM_END_<token>__:%s\n' "$__wm_status"
 *
 * The tokens make a stale or echoed marker harmless. This module is pure so
 * the framing and quoting can be tested without booting a VM.
 */

export interface ExecMarkers {
	begin: string;
	end: string;
}

export interface ParsedExecOutput {
	/** Command output, CRLF normalised to LF. */
	stdout: string;
	/** Exit status parsed from the end marker. */
	exitCode: number;
	beginIndex: number;
	endIndex: number;
}

/** Arguments matching this need no quoting. */
const SAFE_ARGUMENT = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote one argument for BusyBox ash. Single quotes are closed, escaped and
 * reopened (`it's` becomes `'it'\''s'`).
 */
export function shellQuote(value: string): string {
	if (value === "") return "''";
	if (SAFE_ARGUMENT.test(value)) return value;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Create a random marker token. Callers may supply the fill function so tests
 * are deterministic.
 */
export function createMarkerToken(fill?: (bytes: Uint8Array) => void): string {
	const bytes = new Uint8Array(8);
	if (fill) {
		fill(bytes);
	} else {
		const crypto = globalThis.crypto;
		if (!crypto || typeof crypto.getRandomValues !== "function") {
			throw new Error("crypto.getRandomValues is unavailable");
		}
		crypto.getRandomValues(bytes);
	}
	let hex = "";
	for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
	return "WM" + hex;
}

export function execMarkers(token: string): ExecMarkers {
	if (!/^[A-Za-z0-9]+$/.test(token)) {
		throw new Error("exec token must be alphanumeric");
	}
	return { begin: `__WM_BEGIN_${token}__`, end: `__WM_END_${token}__` };
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build the one-line shell command, without the trailing newline. */
export function buildExecCommand(file: string, args: string[] = [], token: string): string {
	if (!file) throw new Error("exec file must not be empty");
	const { begin, end } = execMarkers(token);
	const argv = [file, ...args].map(shellQuote).join(" ");
	return `printf '\\n${begin}\\n'; ( ${argv} ) 2>&1; __wm_status=$?; printf '\\n${end}:%s\\n' "$__wm_status"`;
}

function beginPattern(begin: string): RegExp {
	return new RegExp(`(?:^|\\r?\\n)${escapeRegExp(begin)}\\r?\\n`);
}

function endPattern(end: string): RegExp {
	return new RegExp(`(?:^|\\r?\\n)${escapeRegExp(end)}:(\\d+)(?:\\r?\\n|$)`);
}

/**
 * Extract one completed command result from accumulated serial text.
 *
 * Returns null until both marker lines have arrived. A marker printed inside
 * the echoed command line is not matched because the protocol requires the
 * marker to be alone on a line. The newline that `printf` puts before the end
 * marker is treated as the separator and is not part of `stdout`.
 */
export function parseExecOutput(text: string, token: string): ParsedExecOutput | null {
	const { begin, end } = execMarkers(token);
	const beginMatch = beginPattern(begin).exec(text);
	if (!beginMatch) return null;

	const outputStart = beginMatch.index + beginMatch[0].length;
	const tail = text.slice(outputStart);
	const endMatch = endPattern(end).exec(tail);
	if (!endMatch) return null;

	return {
		stdout: tail.slice(0, endMatch.index).replace(/\r\n/g, "\n"),
		exitCode: Number(endMatch[1]),
		beginIndex: beginMatch.index,
		endIndex: outputStart + endMatch.index,
	};
}
