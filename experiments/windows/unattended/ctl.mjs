#!/usr/bin/env node
/**
 * Drive the live Windows lab page through a CDP connection.
 *
 * The page exposes `window.machine`, `window.typeText` and `window.sendKeys`
 * (apps/web/src/windows-demo.ts). This script only sends input and reads the
 * VGA canvas; it does not fake guest state.
 *
 * Commands:
 *   open <url>                 navigate the tab (or create it)
 *   status                     machine state, canvas stats, serial tail length
 *   shot [path]                save the guest VGA canvas as PNG
 *   keys <hex,hex,...>         raw PS/2 scancodes (e.g. 2A,44,AA,C4 = Shift+F10)
 *   key <name>                 enter|esc|f10|shift+f10|up|down
 *   type <text>                type text through the emulated PS/2 keyboard
 *   line <text>                type one console line and press Enter
 *   eof                        send Ctrl+Z then Enter (ends `copy con`)
 *   typefile <path> [chunk] [delayMs]
 *                              type a file's contents in paced chunks
 *   serial [chars]             print the serial replay tail (default 2000)
 *   eval <js>                  evaluate JS in the page (async allowed)
 *   click <x> <y>              click a point in guest VGA coordinates
 *   shots <dir> <count> <ms>   spaced screenshots, for unattended monitoring
 *
 * Env: WM_CDP_PORT (default 9333), WM_URL (page to reuse).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const port = Number(process.env.WM_CDP_PORT ?? 9333);
const url = process.env.WM_URL ?? "http://127.0.0.1:4173/windows.html";

const [command, ...args] = process.argv.slice(2);
if (!command) {
	console.error("usage: ctl.mjs <command> [args]");
	process.exit(2);
}

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
if (!context) throw new Error("the CDP browser has no context");

async function pageFor(create = false) {
	const pages = context.pages().filter((page) => !page.isClosed());
	const existing = pages.find((page) => page.url().includes("windows.html"));
	if (existing) return existing;
	if (!create) throw new Error("no windows.html tab (run `open <url>` first)");
	const page = await context.newPage();
	return page;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Type through the page's keyboard bridge, paced so the guest's console can
// drain the PS/2 queue. Chunk/delay are deliberately conservative.
async function typeInPage(page, text, chunk = 24, delayMs = 160) {
	return page.evaluate(
		async ({ text, chunk, delayMs }) => {
			const machine = window.machine;
			if (!machine) throw new Error("window.machine is not ready");
			let typed = 0;
			for (let index = 0; index < text.length; index += chunk) {
				machine.typeText(text.slice(index, index + chunk));
				typed += Math.min(chunk, text.length - index);
				await new Promise((resolve) => setTimeout(resolve, delayMs));
			}
			return typed;
		},
		{ text, chunk, delayMs },
	);
}

switch (command) {
	case "open": {
		const target = args[0] ?? url;
		const page = (await pageFor(true));
		await page.goto(target, { waitUntil: "domcontentloaded" });
		console.log(JSON.stringify({ opened: target }));
		break;
	}
	case "status": {
		const page = await pageFor();
		const status = await page.evaluate(() => {
			const machine = window.machine;
			const stats = machine?.canvasStats?.() ?? null;
			const serial = machine?.getSerial?.() ?? "";
			return {
				url: location.href,
				state: machine?.state ?? null,
				error: machine?.error ?? null,
				canvas: stats,
				serialBytes: serial.length,
				serialTail: serial.slice(-600),
				iso: machine?.iso ?? null,
			};
		});
		console.log(JSON.stringify(status, null, 2));
		break;
	}
	case "shot": {
		const page = await pageFor();
		const out = args[0];
		const dataUrl = await page.evaluate(() => {
			const machine = window.machine;
			if (!machine) throw new Error("window.machine is not ready");
			return machine.screenshot();
		});
		const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
		if (out) {
			mkdirSync(new URL(".", `file://${out}`).pathname, { recursive: true });
			writeFileSync(out, Buffer.from(base64, "base64"));
			console.log(JSON.stringify({ shot: out, bytes: Buffer.byteLength(base64, "base64") }));
		} else {
			console.log(dataUrl);
		}
		break;
	}
	case "keys": {
		const page = await pageFor();
		const codes = args[0].split(",").map((hex) => Number.parseInt(hex.trim(), 16));
		await page.evaluate((codes) => window.sendKeys(codes), codes);
		console.log(JSON.stringify({ sent: codes }));
		await sleep(300);
		break;
	}
	case "key": {
		const page = await pageFor();
		const map = {
			enter: [0x1c, 0x9c],
			esc: [0x01, 0x81],
			escape: [0x01, 0x81],
			f10: [0x44, 0xc4],
			"shift+f10": [0x2a, 0x44, 0xaa, 0xc4],
			up: [0xe0, 0x48, 0xe0, 0xc8],
			down: [0xe0, 0x50, 0xe0, 0xd0],
			tab: [0x0f, 0x8f],
			space: [0x39, 0xb9],
		};
		const codes = map[args[0]];
		if (!codes) throw new Error(`unknown key ${args[0]}`);
		await page.evaluate((codes) => window.sendKeys(codes), codes);
		console.log(JSON.stringify({ sent: args[0], codes }));
		await sleep(300);
		break;
	}
	case "type": {
		const page = await pageFor();
		const typed = await typeInPage(page, args.join(" "));
		console.log(JSON.stringify({ typed }));
		break;
	}
	case "line": {
		const page = await pageFor();
		const text = args.join(" ");
		// The emulated console can swallow the first character typed right
		// after a previous Enter. A short lead-in delay avoids it; callers
		// additionally prefix a space so a lost character only eats padding.
		await sleep(250);
		if (text) await typeInPage(page, text);
		await page.evaluate(() => window.sendKeys([0x1c, 0x9c]));
		await sleep(250);
		console.log(JSON.stringify({ line: text.length }));
		break;
	}
	case "eof": {
		const page = await pageFor();
		// ^Z ends copy con input; Enter returns to the prompt.
		await page.evaluate(() => window.sendKeys([0x1d, 0x2c, 0xac, 0x9d]));
		await sleep(500);
		await page.evaluate(() => window.sendKeys([0x1c, 0x9c]));
		console.log(JSON.stringify({ sent: "ctrl+z" }));
		break;
	}
	case "typefile": {
		const { readFileSync } = await import("node:fs");
		const page = await pageFor();
		const content = readFileSync(args[0], "utf8").replace(/\r?\n/g, "\r\n");
		const chunk = Number(args[1] ?? 24);
		const delayMs = Number(args[2] ?? 160);
		const started = Date.now();
		const typed = await typeInPage(page, content, chunk, delayMs);
		console.log(JSON.stringify({ file: args[0], typed, durationMs: Date.now() - started }));
		break;
	}
	case "serial": {
		const page = await pageFor();
		const count = Number(args[0] ?? 2000);
		const tail = await page.evaluate(
			(count) => (window.machine?.getSerial?.() ?? "").slice(-count),
			count,
		);
		console.log(tail);
		break;
	}
	case "eval": {
		const page = await pageFor();
		const source = args.join(" ");
		const value = await page.evaluate(source);
		console.log(JSON.stringify(value, null, 2));
		break;
	}
	case "click": {
		const page = await pageFor();
		const guestX = Number(args[0]);
		const guestY = Number(args[1]);
		const box = await page.evaluate(() => {
			const canvas = document.querySelector("#screen_container canvas");
			if (!canvas) return null;
			const rect = canvas.getBoundingClientRect();
			return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, cw: canvas.width, ch: canvas.height };
		});
		if (!box) throw new Error("no canvas");
		const x = box.x + (guestX / box.cw) * box.width;
		const y = box.y + (guestY / box.ch) * box.height;
		await page.mouse.click(x, y);
		console.log(JSON.stringify({ clicked: { guestX, guestY, x, y } }));
		await sleep(300);
		break;
	}
	case "shots": {
		const page = await pageFor();
		const dir = args[0];
		const count = Number(args[1] ?? 1);
		const interval = Number(args[2] ?? 60_000);
		mkdirSync(dir, { recursive: true });
		for (let index = 0; index < count; index++) {
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			const file = `${dir}/${String(index).padStart(3, "0")}-${stamp}.png`;
			const dataUrl = await page.evaluate(() => window.machine.screenshot());
			writeFileSync(file, Buffer.from(dataUrl.split(",")[1], "base64"));
			console.log(JSON.stringify({ shot: file }));
			if (index + 1 < count) await sleep(interval);
		}
		break;
	}
	default:
		console.error(`unknown command ${command}`);
		process.exit(2);
}

await browser.close().catch(() => undefined); // detaches; the browser keeps running
