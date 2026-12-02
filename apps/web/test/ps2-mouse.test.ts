import assert from "node:assert/strict";
import test from "node:test";

import { Ps2Mouse } from "../src/ps2-mouse.ts";

/**
 * The PS/2 mouse is relative, so the helper walks a virtual guest cursor to a
 * target in small steps and forwards button state. These tests pin the wire
 * behaviour the lab page relies on (`mouse-delta`/`mouse-click` through the
 * v64 bus): the steps sum to the requested delta, the cursor never leaves the
 * display, and the button order/bit meaning reaches `sendMouseClick`.
 */

interface Recorded {
	deltas: Array<[number, number]>;
	clicks: Array<{ right: boolean; middle: boolean; left: boolean }>;
}

function makeMouse(width = 1024, height = 768, start?: { x: number; y: number }): { mouse: Ps2Mouse; log: Recorded } {
	const log: Recorded = { deltas: [], clicks: [] };
	const mouse = new Ps2Mouse(
		(dx, dy) => log.deltas.push([dx, dy]),
		(right, middle, left) => log.clicks.push({ right, middle, left }),
		width,
		height,
	);
	if (start) {
		// Walk from the constructor's centre to the requested start, then forget it.
		mouse.moveTo(start.x, start.y);
		log.deltas.length = 0;
		log.clicks.length = 0;
	}
	return { mouse, log };
}

test("the cursor starts at the display centre and moveTo lands on the target", () => {
	const { mouse, log } = makeMouse();
	assert.deepEqual(mouse.position, { x: 512, y: 384 });

	mouse.moveTo(100, 20);
	assert.deepEqual(mouse.position, { x: 100, y: 20 });
	// Steps are bounded and sum to the requested delta.
	assert.ok(log.deltas.length > 1);
	for (const [dx, dy] of log.deltas) {
		assert.ok(Math.abs(dx) <= 16 && Math.abs(dy) <= 16, `step ${dx},${dy} exceeds 16 px`);
	}
	const sumX = log.deltas.reduce((total, [dx]) => total + dx, 0);
	const sumY = log.deltas.reduce((total, [, dy]) => total + dy, 0);
	assert.equal(sumX, 100 - 512);
	assert.equal(sumY, 20 - 384);
});

test("moveTo clamps to the display bounds", () => {
	const { mouse } = makeMouse();
	mouse.moveTo(-50, 5000);
	assert.deepEqual(mouse.position, { x: 0, y: 767 });
});

test("clickAt presses and releases exactly one button", () => {
	const { mouse, log } = makeMouse();
	mouse.clickAt(10, 10, "right");
	assert.deepEqual(log.clicks, [
		{ right: true, middle: false, left: false },
		{ right: false, middle: false, left: false },
	]);
	mouse.clickAt(10, 10);
	assert.deepEqual(log.clicks.at(-2), { right: false, middle: false, left: true });
});

test("moveBy sends a bounded relative step and keeps the cursor on screen", () => {
	const { mouse, log } = makeMouse();
	mouse.moveBy(100, -1000);
	assert.deepEqual(log.deltas, [[16, -16]]);
	assert.deepEqual(mouse.position, { x: 528, y: 368 });
});
