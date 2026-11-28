#!/usr/bin/env node
/**
 * wm — the WebMachine CLI.
 *
 *   wm info
 *   wm boot [--mem 256] [--jit 0] [--distro ./alpine.erofs] [-- command args...]
 *
 * Without a command `wm boot` gives an interactive console on stdin/stdout.
 */
import { stat } from "node:fs/promises";
import process from "node:process";
import { WebMachine, VERSION } from "@wirtualize/webmachine";
import { checkSupport } from "unkernel";

const HELP = `wm ${VERSION} — Wirtualize WebMachine

Usage:
  wm info                     Show backend support and capabilities
  wm boot [options] [-- cmd]  Boot Linux; run a command or open a console
  wm --version                Print the version

Boot options:
  --mem <MiB>                 Guest RAM (default 256)
  --jit <0|1>                 aarch64 JIT tier (default 1)
  --distro <path>             Alpine/Debian erofs image (default base shell)
  --quiet                     Do not echo the guest console

Examples:
  wm boot -- uname -a
  wm boot --mem 512 -- sh -c 'cat /etc/os-release'
  wm boot --distro ./alpine.erofs
`;

interface Parsed {
	flags: Map<string, string>;
	command: string[];
}

function parse(args: string[]): Parsed {
	const flags = new Map<string, string>();
	const command: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--") {
			command.push(...args.slice(index + 1));
			break;
		}
		if (!arg.startsWith("--")) {
			command.push(arg);
			continue;
		}
		const [key, inline] = arg.slice(2).split("=", 2);
		if (inline !== undefined) {
			flags.set(key!, inline);
		} else {
			const next = args[index + 1];
			if (next !== undefined && !next.startsWith("--")) {
				flags.set(key!, next);
				index++;
			} else {
				flags.set(key!, "true");
			}
		}
	}
	return { flags, command };
}

async function info(): Promise<void> {
	const support = await checkSupport();
	console.log(
		JSON.stringify(
			{
				name: "Wirtualize WebMachine",
				version: VERSION,
				node: process.version,
				backend: "unkernel",
				guestArch: "aarch64",
				kernelExecution: "compiled-wasm",
				userExecution: "emulated-jit",
				support,
			},
			null,
			2,
		),
	);
}

async function boot(parsed: Parsed): Promise<number> {
	const memoryMiB = Number(parsed.flags.get("mem") ?? 256);
	const jit = parsed.flags.get("jit") !== "0";
	const distro = parsed.flags.get("distro");
	const quiet = parsed.flags.get("quiet") === "true";

	if (distro) {
		const exists = await stat(distro).catch(() => undefined);
		if (!exists?.isFile()) {
			console.error(`wm: distro image not found: ${distro}`);
			return 2;
		}
	}

	const machine = await WebMachine.boot({ memoryMiB, jit, distroUrl: distro });
	if (!quiet) machine.onOutput((text) => process.stdout.write(text));

	if (parsed.command.length > 0) {
		const [file, ...args] = parsed.command;
		const result = await machine.exec(file!, args);
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		await machine.stop().catch(() => undefined);
		return result.exitCode ?? 1;
	}

	const onData = (chunk: Buffer) => machine.write(chunk);
	process.stdin.on("data", onData);
	process.stdin.resume();
	const onSignal = () => void machine.shutdown().catch(() => machine.stop().catch(() => undefined));
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const exit = await machine.exited;
		return exit.code;
	} finally {
		process.stdin.off("data", onData);
		process.stdin.pause();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

async function main(): Promise<number> {
	const [command, ...rest] = process.argv.slice(2);
	switch (command) {
		case "info":
			await info();
			return 0;
		case "boot":
			return boot(parse(rest));
		case "--version":
		case "-v":
		case "version":
			console.log(VERSION);
			return 0;
		case "--help":
		case "-h":
		case "help":
		case undefined:
			console.log(HELP);
			return command === undefined ? 1 : 0;
		default:
			console.error(`wm: unknown command: ${command}\n`);
			console.log(HELP);
			return 2;
	}
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		console.error(`wm: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
