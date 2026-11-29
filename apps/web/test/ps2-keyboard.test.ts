import assert from "node:assert/strict";
import test from "node:test";

import {
	attachPs2Keyboard,
	PS2_KEYMAP,
	Ps2Keyboard,
	releaseSequence,
	type Ps2KeyEvent,
} from "../src/ps2-keyboard.ts";

interface FakeEvent extends Ps2KeyEvent {
	prevented: number;
	stopped: number;
}

function key(code: string, options: { repeat?: boolean; shiftKey?: boolean } = {}): FakeEvent {
	const event: FakeEvent = {
		code,
		repeat: options.repeat ?? false,
		shiftKey: options.shiftKey ?? false,
		prevented: 0,
		stopped: 0,
		preventDefault() {
			event.prevented += 1;
		},
		stopPropagation() {
			event.stopped += 1;
		},
	};
	return event;
}

function recorder(active = true) {
	const sent: number[][] = [];
	const keyboard = new Ps2Keyboard({
		send: (codes) => sent.push(codes),
		isActive: () => active,
	});
	return { keyboard, sent };
}

test("release codes set 0x80 on the final byte only", () => {
	assert.deepEqual(releaseSequence([0x44]), [0xc4]);
	assert.deepEqual(releaseSequence([0xe0, 0x48]), [0xe0, 0xc8]);
	assert.deepEqual(releaseSequence([0xe0, 0x1c]), [0xe0, 0x9c]);
});

test("Shift+F10 opens the WinPE console as separate physical keys", () => {
	const { keyboard, sent } = recorder();
	const shiftDown = key("ShiftLeft", { shiftKey: true });
	const f10Down = key("F10", { shiftKey: true });
	const f10Up = key("F10", { shiftKey: true });
	const shiftUp = key("ShiftLeft");

	assert.equal(keyboard.handle(shiftDown, true), true);
	assert.equal(keyboard.handle(f10Down, true), true);
	assert.equal(keyboard.handle(f10Up, false), true);
	assert.equal(keyboard.handle(shiftUp, false), true);

	// 2A,44,AA,C4 is the sequence experiments/windows/unattended/ctl.mjs
	// sends for Shift+F10; the page must produce the same physical events.
	assert.deepEqual(sent, [[0x2a], [0x44], [0xc4], [0xaa]]);
	assert.equal(shiftDown.prevented, 1);
	assert.equal(f10Down.stopped, 1);
});

test("arrows and F-keys keep their 0xE0 prefix on press and release", () => {
	const { keyboard, sent } = recorder();
	keyboard.handle(key("ArrowUp"), true);
	keyboard.handle(key("ArrowUp"), false);
	keyboard.handle(key("ArrowLeft"), true);
	keyboard.handle(key("ArrowLeft"), false);
	assert.deepEqual(sent, [
		[0xe0, 0x48],
		[0xe0, 0xc8],
		[0xe0, 0x4b],
		[0xe0, 0xcb],
	]);
	assert.deepEqual(PS2_KEYMAP.Enter, [0x1c]);
	assert.deepEqual(PS2_KEYMAP.Space, [0x39]);
});

test("a synthetic shiftKey fills the missing Shift make/break", () => {
	const { keyboard, sent } = recorder();
	keyboard.handle(key("KeyF", { shiftKey: true }), true);
	keyboard.handle(key("KeyF", { shiftKey: true }), false);
	// Shift make before F, Shift break after F's break.
	assert.deepEqual(sent, [[0x2a], [0x21], [0xa1], [0xaa]]);
});

test("auto-repeat does not resend a make code", () => {
	const { keyboard, sent } = recorder();
	keyboard.handle(key("KeyA"), true);
	keyboard.handle(key("KeyA", { repeat: true }), true);
	keyboard.handle(key("KeyA"), false);
	assert.deepEqual(sent, [[0x1e], [0x9e]]);
});

test("unmapped keys are not consumed and inactive guests receive nothing", () => {
	const { keyboard, sent } = recorder(false);
	const mediaKey = key("AudioVolumeUp");
	assert.equal(keyboard.handle(mediaKey, true), false);
	assert.equal(mediaKey.prevented, 0);
	assert.equal(mediaKey.stopped, 0);

	const letter = key("KeyA");
	assert.equal(keyboard.handle(letter, true), true);
	assert.equal(letter.prevented, 1);
	assert.deepEqual(sent, []);
});

test("releaseAll breaks held keys and any synthetic shift", () => {
	const { keyboard, sent } = recorder();
	keyboard.handle(key("ShiftLeft", { shiftKey: true }), true);
	keyboard.handle(key("ArrowDown", { shiftKey: true }), true);
	keyboard.releaseAll();
	assert.deepEqual(sent, [[0x2a], [0xe0, 0x50], [0xaa], [0xe0, 0xd0]]);
	assert.deepEqual(keyboard.heldKeys, []);

	// Releasing again is a no-op.
	keyboard.releaseAll();
	assert.equal(sent.length, 4);
});

function fakeTarget() {
	const listeners = new Map<string, Array<(event: unknown) => void>>();
	const target = {
		focused: 0,
		focus() {
			target.focused += 1;
		},
		addEventListener(type: string, listener: (event: unknown) => void) {
			const list = listeners.get(type) ?? [];
			list.push(listener);
			listeners.set(type, list);
		},
		removeEventListener(type: string, listener: (event: unknown) => void) {
			listeners.set(
				type,
				(listeners.get(type) ?? []).filter((entry) => entry !== listener),
			);
		},
		dispatch(type: string, event: unknown) {
			for (const listener of listeners.get(type) ?? []) listener(event);
		},
	};
	return target;
}

test("attachPs2Keyboard focuses on pointerdown and detaches cleanly", () => {
	const { keyboard, sent } = recorder();
	const previousWindow = (globalThis as { window?: unknown }).window;
	const windowListeners = new Map<string, Array<(event: unknown) => void>>();
	(globalThis as { window?: unknown }).window = {
		addEventListener(type: string, listener: (event: unknown) => void) {
			const list = windowListeners.get(type) ?? [];
			list.push(listener);
			windowListeners.set(type, list);
		},
		removeEventListener(type: string, listener: (event: unknown) => void) {
			windowListeners.set(
				type,
				(windowListeners.get(type) ?? []).filter((entry) => entry !== listener),
			);
		},
	};
	try {
		const target = fakeTarget();
		const detach = attachPs2Keyboard(target as unknown as HTMLElement, keyboard);

		target.dispatch("pointerdown", {});
		assert.equal(target.focused, 1);

		target.dispatch("keydown", key("Enter"));
		target.dispatch("keyup", key("Enter"));
		assert.deepEqual(sent, [[0x1c], [0x9c]]);

		// Window blur releases a key the page still thinks is held.
		keyboard.handle(key("KeyQ"), true);
		for (const listener of windowListeners.get("blur") ?? []) listener({});
		assert.equal(sent.at(-1)?.[0], 0x90);

		detach();
		target.dispatch("keydown", key("KeyZ"));
		assert.equal(sent.length, 4, "listeners are gone after detach");
	} finally {
		(globalThis as { window?: unknown }).window = previousWindow;
	}
});
