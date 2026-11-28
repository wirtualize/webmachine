import assert from "node:assert/strict";
import test from "node:test";

import { ReplayBuffer } from "../dist/index.js";

test("keeps the newest characters within the bound", () => {
	const buffer = new ReplayBuffer(10);
	buffer.append("abcdefghijkl");
	assert.equal(buffer.toString(), "cdefghijkl");
	assert.equal(buffer.length, 10);

	buffer.append("");
	assert.equal(buffer.toString(), "cdefghijkl");

	buffer.append("mno");
	assert.equal(buffer.toString(), "fghijklmno");
});

test("starts empty, clears, and rejects invalid bounds", () => {
	const buffer = new ReplayBuffer(4);
	assert.equal(buffer.toString(), "");
	buffer.append("ok");
	buffer.clear();
	assert.equal(buffer.toString(), "");
	assert.equal(buffer.length, 0);

	assert.throws(() => new ReplayBuffer(0), RangeError);
	assert.throws(() => new ReplayBuffer(-1), RangeError);
	assert.throws(() => new ReplayBuffer(1.5), RangeError);
});
