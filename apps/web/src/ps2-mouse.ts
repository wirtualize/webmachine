/**
 * PS/2 mouse for the v64 lab pages.
 *
 * v64's keyboard controller implements a relative PS/2 mouse and accepts two
 * bus messages: `mouse-delta` with `[dx, dy]` and `mouse-click` with
 * `[right, middle, left]`. A relative device cannot be positioned absolutely,
 * so this helper keeps a virtual guest cursor, walks to a target in small
 * steps (Windows' pointer acceleration is ~1:1 for small deltas, but scales
 * large jumps), and forwards real pointer events from the screen element.
 *
 * The page also exposes `window.sendMouse(x, y, left)` so a driver can click a
 * known control without pointer lock or a real pointer.
 */

/** Largest delta sent in one packet; small steps keep Windows' acceleration 1:1. */
const STEP = 16;

export class Ps2Mouse {
	/** Windows places the cursor at the display centre when the driver loads. */
	private x: number;
	private y: number;
	private left = false;

	private readonly send: (dx: number, dy: number) => void;
	private readonly click: (right: boolean, middle: boolean, left: boolean) => void;
	private readonly width: number;
	private readonly height: number;

	constructor(
		send: (dx: number, dy: number) => void,
		click: (right: boolean, middle: boolean, left: boolean) => void,
		width: number,
		height: number,
	) {
		this.send = send;
		this.click = click;
		this.width = width;
		this.height = height;
		this.x = Math.floor(width / 2);
		this.y = Math.floor(height / 2);
	}

	/** Move the guest cursor to (x, y) in guest pixels, in small steps. */
	moveTo(x: number, y: number): void {
		const targetX = Math.max(0, Math.min(this.width - 1, Math.round(x)));
		const targetY = Math.max(0, Math.min(this.height - 1, Math.round(y)));
		let guard = 0;
		while ((this.x !== targetX || this.y !== targetY) && guard++ < 4096) {
			const dx = Math.max(-STEP, Math.min(STEP, targetX - this.x));
			const dy = Math.max(-STEP, Math.min(STEP, targetY - this.y));
			this.x += dx;
			this.y += dy;
			this.send(dx, dy);
		}
	}

	/** Move by a relative delta (pointer-lock style input). */
	moveBy(dx: number, dy: number): void {
		const stepX = Math.max(-STEP, Math.min(STEP, Math.round(dx)));
		const stepY = Math.max(-STEP, Math.min(STEP, Math.round(dy)));
		this.x = Math.max(0, Math.min(this.width - 1, this.x + stepX));
		this.y = Math.max(0, Math.min(this.height - 1, this.y + stepY));
		this.send(stepX, stepY);
	}

	setButtons(buttons: { left?: boolean; middle?: boolean; right?: boolean }): void {
		this.left = Boolean(buttons.left);
		this.click(Boolean(buttons.right), Boolean(buttons.middle), Boolean(buttons.left));
	}

	/** Move to (x, y), press one button, and release it. */
	clickAt(x: number, y: number, button: "left" | "right" | "middle" = "left"): void {
		this.moveTo(x, y);
		this.setButtons({ [button]: true });
		this.setButtons({});
	}

	get position(): { x: number; y: number } {
		return { x: this.x, y: this.y };
	}
}

/** Forward real pointer events from `target` to the guest mouse. */
export function attachPs2Mouse(target: HTMLElement, mouse: Ps2Mouse, guestWidth: number, guestHeight: number): () => void {
	let last: { x: number; y: number } | null = null;
	let scaleX = 1;
	let scaleY = 1;

	const measure = (): void => {
		const rect = target.getBoundingClientRect();
		scaleX = rect.width > 0 ? guestWidth / rect.width : 1;
		scaleY = rect.height > 0 ? guestHeight / rect.height : 1;
	};

	const onPointerMove = (event: PointerEvent): void => {
		measure();
		const x = event.clientX;
		const y = event.clientY;
		if (last) mouse.moveBy((x - last.x) * scaleX, (y - last.y) * scaleY);
		last = { x, y };
	};
	const onPointerDown = (event: PointerEvent): void => {
		measure();
		last = { x: event.clientX, y: event.clientY };
		target.setPointerCapture?.(event.pointerId);
		mouse.setButtons({
			left: (event.buttons & 1) !== 0,
			middle: (event.buttons & 4) !== 0,
			right: (event.buttons & 2) !== 0,
		});
	};
	const onPointerUp = (event: PointerEvent): void => {
		mouse.setButtons({
			left: (event.buttons & 1) !== 0,
			middle: (event.buttons & 4) !== 0,
			right: (event.buttons & 2) !== 0,
		});
		last = null;
		target.releasePointerCapture?.(event.pointerId);
	};
	const onPointerLeave = (): void => {
		last = null;
	};

	target.addEventListener("pointermove", onPointerMove);
	target.addEventListener("pointerdown", onPointerDown);
	target.addEventListener("pointerup", onPointerUp);
	target.addEventListener("pointercancel", onPointerUp);
	target.addEventListener("pointerleave", onPointerLeave);

	return () => {
		target.removeEventListener("pointermove", onPointerMove);
		target.removeEventListener("pointerdown", onPointerDown);
		target.removeEventListener("pointerup", onPointerUp);
		target.removeEventListener("pointercancel", onPointerUp);
		target.removeEventListener("pointerleave", onPointerLeave);
	};
}
