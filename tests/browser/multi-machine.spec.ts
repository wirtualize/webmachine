import { existsSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

type CardState = "idle" | "booting" | "running" | "stopping" | "stopped" | "failed" | "refused";

interface MultiMachine {
	readonly id: string;
	readonly state: CardState;
	readonly memoryMiB: number;
	readonly backend: "unkernel" | "v64" | null;
	readonly arch?: string;
	readonly marker: string;
	readonly consoleText: string;
	readonly refused?: string;
	exec(file: string, args?: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
	write(data: string): void;
	start(): Promise<boolean>;
	stop(): Promise<boolean>;
	restart(): Promise<boolean>;
}

interface IsolationReport {
	ok: boolean;
	passed: number;
	total: number;
	ms: number;
	results: Array<{ id: string; marker: string; stdout: string; exitCode: number | null; foreign: string[]; pass: boolean }>;
	skipped: string[];
}

declare global {
	interface Window {
		__multi?: {
			version: 1;
			machine(id: string): MultiMachine | undefined;
			machines(): MultiMachine[];
			runInAll(): Promise<IsolationReport>;
			budget(): {
				totalMiB: number;
				usedMiB: number;
				perMachineMiB: number;
				machineCount: number;
				backend: "unkernel" | "v64";
				distro: "base" | "alpine";
			};
			lastIsolation(): IsolationReport | null;
			errors(): string[];
		};
	}
}

const alpineImage = "apps/web/public/distros/alpine.erofs";

async function waitForStates(
	page: Page,
	expected: Record<string, CardState>,
	timeout = 120_000,
): Promise<void> {
	await page.waitForFunction(
		(entries) => entries.every(([id, state]) => window.__multi?.machine(id)?.state === state),
		Object.entries(expected),
		{ timeout },
	);
}

test("defaults to two idle machines with a 512 MiB guest-memory budget", async ({ page }) => {
	await page.goto("/multi.html?autostart=0");

	await expect(page.locator('[data-machine="A"]')).toBeVisible();
	await expect(page.locator('[data-machine="B"]')).toBeVisible();
	expect(await page.locator('[data-machine]').count()).toBe(2);
	await expect(page.getByTestId("memory-budget")).toContainText("0 / 512 MiB");
	await expect(page.getByTestId("memory-A")).toHaveText("128 MiB");
	await expect(page.getByTestId("memory-B")).toHaveText("128 MiB");
	await expect(page.getByTestId("cpu-A")).toHaveText("1 cpu");
	await expect(page.getByTestId("cpu-B")).toHaveText("1 cpu");
	expect(await page.evaluate(() => window.__multi!.budget())).toMatchObject({
		totalMiB: 512,
		usedMiB: 0,
		perMachineMiB: 128,
		machineCount: 2,
	});

	// Nothing booted: the cards are idle and the API refuses to exec.
	await expect(page.getByTestId("state-A")).toHaveAttribute("data-state", "idle");
	const exec = await page.evaluate(async () => {
		try {
			await window.__multi!.machine("A")!.exec("uname", ["-m"]);
			return "resolved";
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	});
	expect(exec).toContain("machine A is idle");
});

test("runs two isolated machines, execs in each, and stops one without touching the other", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/multi.html?machines=2&mem=128&budget=512");
	await waitForStates(page, { A: "running", B: "running" });

	// Each card shows its own state, RAM reservation and backend label, and
	// its own `uname -m` result from the guest it booted.
	for (const id of ["A", "B"] as const) {
		const card = page.locator(`[data-machine="${id}"]`);
		await expect(card).toBeVisible();
		await expect(card.getByTestId(`state-${id}`)).toHaveAttribute("data-state", "running");
		await expect(card.getByTestId(`memory-${id}`)).toHaveText("128 MiB");
		await expect(card.getByTestId(`backend-${id}`)).toHaveText("unkernel");
		await expect(card.getByTestId(`arch-${id}`)).toContainText("aarch64");
	}
	await expect(page.getByTestId("memory-budget")).toContainText("256 / 512 MiB");

	// Distinct commands through the page API, in parallel.
	const outputs = await page.evaluate(async () => {
		const a = window.__multi!.machine("A")!;
		const b = window.__multi!.machine("B")!;
		const [ra, rb] = await Promise.all([
			a.exec("sh", ["-c", "echo A-$((6*7))"]),
			b.exec("sh", ["-c", "echo B-$((6*7))"]),
		]);
		return { a: ra.stdout.trim(), b: rb.stdout.trim(), exits: [ra.exitCode, rb.exitCode] };
	});
	expect(outputs).toEqual({ a: "A-42", b: "B-42", exits: [0, 0] });

	// Keyboard input goes only to the focused card's terminal.
	await page.getByTestId("terminal-A").click();
	await page.keyboard.type("echo FOCUS-$((6*7))");
	await page.keyboard.press("Enter");
	await expect
		.poll(() => page.evaluate(() => window.__multi!.machine("A")!.consoleText), { timeout: 20_000 })
		.toContain("FOCUS-42");
	expect(await page.evaluate(() => window.__multi!.machine("B")!.consoleText)).not.toContain("FOCUS-42");
	expect(await page.evaluate(() => document.querySelector('[data-machine="A"]')?.getAttribute("data-focused"))).toBe(
		"true",
	);

	// "run in all" passes only when each machine returns its own marker.
	await page.getByTestId("run-in-all").click();
	await expect(page.getByTestId("isolation-result")).toHaveAttribute("data-result", "pass");
	await expect(page.getByTestId("isolation-result")).toContainText("A-42");
	await expect(page.getByTestId("isolation-result")).toContainText("B-42");
	await expect(page.getByTestId("isolation-A")).toHaveAttribute("data-result", "pass");
	await expect(page.getByTestId("isolation-B")).toHaveAttribute("data-result", "pass");
	const report = await page.evaluate(() => window.__multi!.lastIsolation());
	expect(report).toMatchObject({ ok: true, passed: 2, total: 2, skipped: [] });
	expect(report!.results.map((entry) => entry.stdout)).toEqual(["A-42", "B-42"]);

	// Stopping A frees only A's reservation; B is still running and executes.
	await page.getByTestId("stop-A").click();
	await expect(page.getByTestId("state-A")).toHaveAttribute("data-state", "stopped");
	await expect(page.getByTestId("state-B")).toHaveAttribute("data-state", "running");
	await expect(page.getByTestId("memory-budget")).toContainText("128 / 512 MiB");
	const stillWorks = await page.evaluate(() =>
		window.__multi!.machine("B")!.exec("sh", ["-c", "echo B-STILL-$((6*7))"]),
	);
	expect(stillWorks.stdout.trim()).toBe("B-STILL-42");

	// Restarting A does not disturb B, and both are real machines afterwards.
	await page.getByTestId("restart-A").click();
	await waitForStates(page, { A: "running", B: "running" });
	const bothAlive = await page.evaluate(async () => {
		const a = window.__multi!.machine("A")!;
		const b = window.__multi!.machine("B")!;
		const [ra, rb] = await Promise.all([
			a.exec("sh", ["-c", "echo A-42"]),
			b.exec("sh", ["-c", "echo B-42"]),
		]);
		return [ra.stdout.trim(), rb.stdout.trim()];
	});
	expect(bothAlive).toEqual(["A-42", "B-42"]);

	expect(await page.evaluate(() => window.__multi!.errors())).toEqual([]);
	expect(pageErrors).toEqual([]);
});

test("refuses a machine that would exceed the guest-memory budget", async ({ page }) => {
	await page.goto("/multi.html?machines=3&mem=256&budget=512");
	await waitForStates(page, { A: "running", B: "running", C: "refused" });

	await expect(page.getByTestId("state-C")).toHaveAttribute("data-state", "refused");
	await expect(page.getByTestId("notice-C")).toContainText("exceeds the 512 MiB guest-memory budget");
	await expect(page.getByTestId("memory-budget")).toContainText("512 / 512 MiB");
	await expect(page.getByTestId("backend-C")).toHaveText("unkernel");

	const budget = await page.evaluate(() => window.__multi!.budget());
	expect(budget).toMatchObject({
		totalMiB: 512,
		usedMiB: 512,
		perMachineMiB: 256,
		machineCount: 3,
		backend: "unkernel",
	});
	// The refused card never booted: no handle, no guest arch.
	expect(await page.evaluate(() => window.__multi!.machine("C")!.backend)).toBeNull();
	expect(await page.evaluate(() => window.__multi!.machine("C")!.arch)).toBeUndefined();
	expect(await page.evaluate(() => window.__multi!.machine("C")!.start())).toBe(false);

	// Freeing one machine's memory lets C start inside the same budget.
	await page.getByTestId("stop-A").click();
	await expect(page.getByTestId("state-A")).toHaveAttribute("data-state", "stopped");
	expect(await page.evaluate(() => window.__multi!.machine("C")!.start())).toBe(true);
	await page.waitForFunction(() => window.__multi?.machine("C")?.state === "running", undefined, { timeout: 60_000 });
	await expect(page.getByTestId("memory-budget")).toContainText("512 / 512 MiB");
	await expect(page.getByTestId("arch-C")).toContainText("aarch64");
});

test("boots two Alpine machines when the distro image is staged", async ({ page }) => {
	test.skip(!existsSync(alpineImage), "Alpine image absent; run `pnpm setup`");

	await page.goto("/multi.html?machines=2&mem=256&budget=512&distro=alpine");
	await waitForStates(page, { A: "running", B: "running" });

	const releases = await page.evaluate(async () => {
		const a = window.__multi!.machine("A")!;
		const b = window.__multi!.machine("B")!;
		const [ra, rb] = await Promise.all([
			a.exec("cat", ["/etc/alpine-release"]),
			b.exec("cat", ["/etc/alpine-release"]),
		]);
		return [ra.stdout.trim(), rb.stdout.trim()];
	});
	expect(releases[0]).toMatch(/^3\.\d+/);
	expect(releases[1]).toMatch(/^3\.\d+/);
	await expect(page.getByTestId("arch-A")).toContainText("aarch64");
	await expect(page.getByTestId("arch-B")).toContainText("aarch64");
});
