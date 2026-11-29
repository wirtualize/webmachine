/**
 * Physical-key PS/2 keyboard forwarding shared by the v64 and Windows lab
 * pages.
 *
 * PS/2 set-1 make codes for physical keys. Extended keys carry their 0xE0
 * prefix, matching what v64's keyboard_send_scancodes() expects (see its
 * src/app/keys.js). Release codes are derived by setting 0x80 on the final
 * byte, e.g. ArrowUp [0xE0, 0x48] -> [0xE0, 0xC8].
 *
 * This is a physical-key map for the emulated US layout: Shift is sent as its
 * own key, so the guest decides that Shift+a is "A". It is deliberately not a
 * character-level translation table.
 */
export const PS2_KEYMAP: Readonly<Record<string, readonly number[]>> = Object.freeze({
	Escape: [0x01],
	Digit1: [0x02],
	Digit2: [0x03],
	Digit3: [0x04],
	Digit4: [0x05],
	Digit5: [0x06],
	Digit6: [0x07],
	Digit7: [0x08],
	Digit8: [0x09],
	Digit9: [0x0a],
	Digit0: [0x0b],
	Minus: [0x0c],
	Equal: [0x0d],
	Backspace: [0x0e],
	Tab: [0x0f],
	KeyQ: [0x10],
	KeyW: [0x11],
	KeyE: [0x12],
	KeyR: [0x13],
	KeyT: [0x14],
	KeyY: [0x15],
	KeyU: [0x16],
	KeyI: [0x17],
	KeyO: [0x18],
	KeyP: [0x19],
	BracketLeft: [0x1a],
	BracketRight: [0x1b],
	Enter: [0x1c],
	ControlLeft: [0x1d],
	KeyA: [0x1e],
	KeyS: [0x1f],
	KeyD: [0x20],
	KeyF: [0x21],
	KeyG: [0x22],
	KeyH: [0x23],
	KeyJ: [0x24],
	KeyK: [0x25],
	KeyL: [0x26],
	Semicolon: [0x27],
	Quote: [0x28],
	Backquote: [0x29],
	ShiftLeft: [0x2a],
	Backslash: [0x2b],
	KeyZ: [0x2c],
	KeyX: [0x2d],
	KeyC: [0x2e],
	KeyV: [0x2f],
	KeyB: [0x30],
	KeyN: [0x31],
	KeyM: [0x32],
	Comma: [0x33],
	Period: [0x34],
	Slash: [0x35],
	ShiftRight: [0x36],
	NumpadMultiply: [0x37],
	AltLeft: [0x38],
	Space: [0x39],
	CapsLock: [0x3a],
	F1: [0x3b],
	F2: [0x3c],
	F3: [0x3d],
	F4: [0x3e],
	F5: [0x3f],
	F6: [0x40],
	F7: [0x41],
	F8: [0x42],
	F9: [0x43],
	F10: [0x44],
	NumLock: [0x45],
	ScrollLock: [0x46],
	Numpad7: [0x47],
	Numpad8: [0x48],
	Numpad9: [0x49],
	NumpadSubtract: [0x4a],
	Numpad4: [0x4b],
	Numpad5: [0x4c],
	Numpad6: [0x4d],
	NumpadAdd: [0x4e],
	Numpad1: [0x4f],
	Numpad2: [0x50],
	Numpad3: [0x51],
	Numpad0: [0x52],
	NumpadDecimal: [0x53],
	IntlBackslash: [0x56],
	F11: [0x57],
	F12: [0x58],
	NumpadEnter: [0xe0, 0x1c],
	ControlRight: [0xe0, 0x1d],
	NumpadDivide: [0xe0, 0x35],
	PrintScreen: [0xe0, 0x37],
	AltRight: [0xe0, 0x38],
	Home: [0xe0, 0x47],
	ArrowUp: [0xe0, 0x48],
	PageUp: [0xe0, 0x49],
	ArrowLeft: [0xe0, 0x4b],
	ArrowRight: [0xe0, 0x4d],
	End: [0xe0, 0x4f],
	ArrowDown: [0xe0, 0x50],
	PageDown: [0xe0, 0x51],
	Insert: [0xe0, 0x52],
	Delete: [0xe0, 0x53],
	MetaLeft: [0xe0, 0x5b],
	MetaRight: [0xe0, 0x5c],
	ContextMenu: [0xe0, 0x5d],
});

/** The release sequence for a make sequence: 0x80 on the final byte only. */
export function releaseSequence(sequence: readonly number[]): number[] {
	return sequence.map((code, index) => (index === sequence.length - 1 ? code | 0x80 : code));
}

/** The subset of a KeyboardEvent the forwarding needs (kept DOM-free for tests). */
export interface Ps2KeyEvent {
	readonly code: string;
	readonly repeat?: boolean;
	readonly shiftKey?: boolean;
	preventDefault(): void;
	stopPropagation(): void;
}

export interface Ps2ForwardedKey {
	code: string;
	down: boolean;
	scancodes: number[];
}

export interface Ps2KeyboardOptions {
	/** Send raw PS/2 set-1 scancodes to the guest. */
	send(codes: number[]): void;
	/** Whether the guest can accept input right now (usually machine.booted). */
	isActive(): boolean;
	/** Diagnostic hook; never required for forwarding. */
	onForward?(key: Ps2ForwardedKey): void;
}

/**
 * Tracks pressed keys and forwards them as make/break scancode sequences.
 * `handle()` returns true when the event was a mapped key (and was consumed),
 * matching the previous page-level behaviour.
 */
export class Ps2Keyboard {
	private readonly options: Ps2KeyboardOptions;
	private readonly pressedKeys = new Set<string>();
	private readonly syntheticShift = new Set<string>();

	constructor(options: Ps2KeyboardOptions) {
		this.options = options;
	}

	handle(event: Ps2KeyEvent, down: boolean): boolean {
		const sequence = PS2_KEYMAP[event.code];
		if (!sequence) return false;
		event.preventDefault();
		event.stopPropagation();
		if (!this.options.isActive()) return true;

		if (down) {
			if (event.repeat) return true;
			// Synthetic events (and some browser automation) set shiftKey
			// without a separate Shift keydown. A real keyboard sends
			// ShiftLeft/ShiftRight first, so this only fills the gap. The
			// Shift key itself is never synthesised: its own make code is
			// the sequence below.
			const shiftAlreadyDown = this.pressedKeys.has("ShiftLeft") || this.pressedKeys.has("ShiftRight");
			const isShiftKey = event.code === "ShiftLeft" || event.code === "ShiftRight";
			if (event.shiftKey && !isShiftKey && !shiftAlreadyDown && !this.syntheticShift.has(event.code)) {
				this.send([0x2a]);
				this.syntheticShift.add(event.code);
			}
			this.pressedKeys.add(event.code);
			this.send(sequence);
			this.options.onForward?.({ code: event.code, down: true, scancodes: [...sequence] });
		} else {
			if (!this.pressedKeys.delete(event.code)) return true;
			this.send(releaseSequence(sequence));
			if (this.syntheticShift.delete(event.code)) this.send([0xaa]);
			this.options.onForward?.({
				code: event.code,
				down: false,
				scancodes: releaseSequence(sequence),
			});
		}
		return true;
	}

	/** Release every key the host still considers down. */
	releaseAll(): void {
		for (const code of this.pressedKeys) {
			const sequence = PS2_KEYMAP[code];
			if (sequence) this.send(releaseSequence(sequence));
		}
		this.pressedKeys.clear();
		if (this.syntheticShift.size > 0) {
			this.send([0xaa]);
			this.syntheticShift.clear();
		}
	}

	/** Keys currently held on the host side; exposed for diagnostics. */
	get heldKeys(): readonly string[] {
		return [...this.pressedKeys];
	}

	private send(codes: readonly number[]): void {
		try {
			this.options.send([...codes]);
		} catch {
			// A machine that stopped between keydown and send must not break
			// the page (or the shared helper).
		}
	}
}

/**
 * Attach focus-on-click plus keydown/keyup/blur forwarding. Listeners live on
 * the console element only, so typing in the serial command input is untouched.
 * Returns a detach function.
 */
export function attachPs2Keyboard(target: HTMLElement, keyboard: Ps2Keyboard): () => void {
	const focus = (): void => target.focus();
	const onKeyDown = (event: KeyboardEvent): void => {
		keyboard.handle(event, true);
	};
	const onKeyUp = (event: KeyboardEvent): void => {
		keyboard.handle(event, false);
	};
	const onBlur = (): void => keyboard.releaseAll();
	const onWindowBlur = (): void => keyboard.releaseAll();

	target.addEventListener("pointerdown", focus);
	target.addEventListener("keydown", onKeyDown);
	target.addEventListener("keyup", onKeyUp);
	target.addEventListener("blur", onBlur);
	window.addEventListener("blur", onWindowBlur);

	return () => {
		target.removeEventListener("pointerdown", focus);
		target.removeEventListener("keydown", onKeyDown);
		target.removeEventListener("keyup", onKeyUp);
		target.removeEventListener("blur", onBlur);
		window.removeEventListener("blur", onWindowBlur);
	};
}
