import assert from "node:assert/strict";
import test from "node:test";

import { persistentStorageLabel, requestPersistentStorage } from "../src/storage.ts";

function fakeStorage(options: {
	persisted?: boolean;
	grant?: boolean;
	fail?: string;
	estimate?: { quota?: number; usage?: number } | Error;
}) {
	const calls = { persisted: 0, persist: 0, estimate: 0 };
	return {
		calls,
		storage: {
			async persisted() {
				calls.persisted++;
				if (options.fail === "persisted") throw new Error("blocked");
				return options.persisted ?? false;
			},
			async persist() {
				calls.persist++;
				if (options.fail === "persist") throw new Error("denied by policy");
				return options.grant ?? false;
			},
			async estimate() {
				calls.estimate++;
				if (options.estimate instanceof Error) throw options.estimate;
				return options.estimate ?? {};
			},
		},
	};
}

test("requests persistence once and reports the grant with quota", async () => {
	const { calls, storage } = fakeStorage({ grant: true, estimate: { quota: 10_000, usage: 2_000 } });
	const state = await requestPersistentStorage(storage as never);
	assert.equal(state.supported, true);
	assert.equal(state.persisted, true);
	assert.equal(state.granted, true);
	assert.equal(state.quotaBytes, 10_000);
	assert.equal(state.usageBytes, 2_000);
	assert.equal(calls.persist, 1);
	assert.equal(persistentStorageLabel(state), "persistent");
});

test("does not re-request storage that is already persistent", async () => {
	const { calls, storage } = fakeStorage({ persisted: true });
	const state = await requestPersistentStorage(storage as never);
	assert.equal(state.persisted, true);
	assert.equal(state.granted, null);
	assert.equal(calls.persist, 0, "persist() must not be called when persisted() is already true");
});

test("a denied request is reported as best-effort, not an error", async () => {
	const { storage } = fakeStorage({ grant: false });
	const state = await requestPersistentStorage(storage as never);
	assert.equal(state.supported, true);
	assert.equal(state.persisted, false);
	assert.equal(state.granted, false);
	assert.equal(state.error, undefined);
	assert.equal(persistentStorageLabel(state), "best-effort");
});

test("unsupported storage never throws and says so", async () => {
	const state = await requestPersistentStorage(undefined);
	assert.equal(state.supported, false);
	assert.equal(state.persisted, false);
	assert.match(state.error ?? "", /unavailable/);
	assert.equal(persistentStorageLabel(state), "unavailable");
});

test("a thrown persist request is captured", async () => {
	const { storage } = fakeStorage({ fail: "persist" });
	const state = await requestPersistentStorage(storage as never);
	assert.equal(state.supported, true);
	assert.equal(state.persisted, false);
	assert.match(state.error ?? "", /denied by policy/);
});

test("a persist() that waits for a permission prompt times out instead of blocking boot", async () => {
	const storage = {
		async persisted() {
			return false;
		},
		persist() {
			return new Promise<boolean>(() => undefined);
		},
		async estimate() {
			return {};
		},
	};
	const started = performance.now();
	const state = await requestPersistentStorage(storage as never, 25);
	assert.ok(performance.now() - started < 1_000);
	assert.equal(state.supported, true);
	assert.equal(state.persisted, false);
	assert.equal(state.granted, null);
	assert.equal(state.timedOut, true);
	assert.match(state.error ?? "", /did not answer within 25 ms/);
	assert.equal(persistentStorageLabel(state), "best-effort");
});

test("a late permission answer updates the returned state", async () => {
	let answer!: (value: boolean) => void;
	const storage = {
		async persisted() {
			return false;
		},
		persist() {
			return new Promise<boolean>((resolve) => {
				answer = resolve;
			});
		},
		async estimate() {
			return {};
		},
	};
	const state = await requestPersistentStorage(storage as never, 10);
	assert.equal(state.timedOut, true);
	assert.equal(state.persisted, false);
	answer(true);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(state.timedOut, false);
	assert.equal(state.persisted, true);
	assert.equal(state.granted, true);
	assert.equal(state.error, undefined);
	assert.equal(persistentStorageLabel(state), "persistent");
});

test("a failing estimate does not invalidate the persistence answer", async () => {
	const { storage } = fakeStorage({ grant: true, estimate: new Error("no estimate") });
	const state = await requestPersistentStorage(storage as never);
	assert.equal(state.persisted, true);
	assert.equal(state.quotaBytes, undefined);
});
