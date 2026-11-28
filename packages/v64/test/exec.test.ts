import assert from "node:assert/strict";
import test from "node:test";

import {
	buildExecCommand,
	createMarkerToken,
	execMarkers,
	parseExecOutput,
	shellQuote,
} from "../dist/index.js";

const TOKEN = "TESTTOKEN";

/** Build serial text as the guest tty would deliver it (CRLF line endings). */
function transcript(body: string, exitCode = 0, command = ""): string {
	return (
		`localhost:~# ${command}\r\n` +
		`__WM_BEGIN_${TOKEN}__\r\n` +
		body +
		`__WM_END_${TOKEN}__:${exitCode}\r\n` +
		"localhost:~# "
	);
}

test("quotes shell arguments without changing them", () => {
	assert.equal(shellQuote("uname"), "uname");
	assert.equal(shellQuote("-m"), "-m");
	assert.equal(shellQuote("/bin/sh"), "/bin/sh");
	assert.equal(shellQuote(""), "''");
	assert.equal(shellQuote("a b"), "'a b'");
	assert.equal(shellQuote("echo X86-$((6*7))"), "'echo X86-$((6*7))'");
	assert.equal(shellQuote("it's"), "'it'\\''s'");
	assert.equal(shellQuote("a;rm -rf /"), "'a;rm -rf /'");
});

test("creates unique marker tokens and validates them", () => {
	const token = createMarkerToken((bytes) => {
		for (let index = 0; index < bytes.length; index++) bytes[index] = index;
	});
	assert.equal(token, "WM0001020304050607");
	assert.deepEqual(execMarkers(token), {
		begin: `__WM_BEGIN_${token}__`,
		end: `__WM_END_${token}__`,
	});
	assert.throws(() => execMarkers("bad-token"), /alphanumeric/);
});

test("builds one shell line with markers, quoting and an exit status", () => {
	const command = buildExecCommand("sh", ["-c", "echo X86-$((6*7))"], TOKEN);
	assert.ok(command.includes(`__WM_BEGIN_${TOKEN}__`));
	assert.ok(command.includes(`__WM_END_${TOKEN}__`));
	assert.ok(command.includes("( sh -c 'echo X86-$((6*7))' ) 2>&1"));
	assert.ok(command.includes("__wm_status=$?"));
	assert.ok(!command.includes("\n"), "the command must stay on one serial line");

	const simple = buildExecCommand("uname", ["-m"], TOKEN);
	assert.ok(simple.includes("( uname -m ) 2>&1"));
});

test("parses command output and exit status", () => {
	const command = buildExecCommand("uname", ["-m"], TOKEN);
	// `uname` writes one line; the protocol's leading newline before the end
	// marker is a separator and is not part of stdout.
	const parsed = parseExecOutput(transcript("x86_64\r\n\r\n", 0, command), TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, "x86_64\n");
	assert.equal(parsed.exitCode, 0);
});

test("parses arithmetic output exactly", () => {
	const parsed = parseExecOutput(transcript("X86-42\r\n\r\n", 0), TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, "X86-42\n");
});

test("preserves multi-line output and normalises CRLF", () => {
	const parsed = parseExecOutput(transcript("one\r\ntwo\r\nthree\r\n\r\n", 0), TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, "one\ntwo\nthree\n");
});

test("does not invent a newline for output without one", () => {
	const parsed = parseExecOutput(transcript("no-newline\r\n", 0), TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, "no-newline");
});

test("parses a non-zero exit status", () => {
	const parsed = parseExecOutput(transcript("\r\n", 7), TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, "");
	assert.equal(parsed.exitCode, 7);
});

test("ignores marker text inside the echoed command line", () => {
	const command = buildExecCommand("echo", [TOKEN], TOKEN);
	const text =
		`localhost:~# ${command}\r\n` +
		`__WM_BEGIN_${TOKEN}__\r\n` +
		`${TOKEN}\r\n\r\n` +
		`__WM_END_${TOKEN}__:0\r\n`;
	const parsed = parseExecOutput(text, TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, `${TOKEN}\n`);
	assert.equal(parsed.exitCode, 0);
});

test("waits for a complete end marker across chunks", () => {
	const text = transcript("x86_64\r\n\r\n", 0);
	const cut = text.indexOf(`__WM_END_${TOKEN}__`) + 5;
	assert.equal(parseExecOutput(text.slice(0, cut), TOKEN), null);
	const parsed = parseExecOutput(text.slice(0, cut) + text.slice(cut), TOKEN);
	assert.ok(parsed);
	assert.equal(parsed.stdout, "x86_64\n");
});

test("returns null when the end marker is missing or malformed", () => {
	assert.equal(parseExecOutput(`__WM_BEGIN_${TOKEN}__\r\nx86_64\r\n`, TOKEN), null);
	assert.equal(
		parseExecOutput(`__WM_BEGIN_${TOKEN}__\r\nx86_64\r\n__WM_END_${TOKEN}__:nope\r\n`, TOKEN),
		null,
	);
	assert.equal(parseExecOutput("no markers here", TOKEN), null);
});
