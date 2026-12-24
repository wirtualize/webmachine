// Runs batches inside v64, in 64-bit mode at CPL3 under guest/kernel.S.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { L, V64_DIR, V64_WASM } from "./layout.mjs";
import { common_image, kernel_image } from "./native.mjs";

// The mode ledger's row of 64-bit code and its columns (src/rust/cpu/execution.rs)
const LONG64 = 6;
const WAY = { interpreted: 0, native: 4, stepped: 5, retried: 6 };

/** The share of retired instructions the interpreter ran outside compiled code */
export const interpreted_share = (l) => l.interpreted / (l.interpreted + l.native + l.stepped + l.retried);

export class Guest {
	/** `x87_fast`: v64's x87_fast_math; `jit`: the page tier with its default thresholds, or the interpreter alone */
	static async boot({ jit, wasm = V64_WASM, x87_fast } = {}) {
		const { V86 } = await import(pathToFileURL(path.join(V64_DIR, "src/main.js")).href);
		const image = kernel_image();
		const guest = new Guest();
		guest.jit = jit;
		guest.emulator = new V86({
			wasm_path: wasm,
			multiboot: { buffer: image.buffer.slice(image.byteOffset, image.byteOffset + image.length) },
			memory_size: 112 << 20,
			vram_size: 2 << 20,
			graphics_adapter: "bochs_vga",
			cpu_type: "x86_64",
			acpi: true,
			autostart: false,
			log_level: 0,
			disable_jit: !jit,
			ir_sync_publication: true,          // a page is compiled when it gets hot, not later
			jit_switches: { mode_ledger: 1, step_profile: 1 },
			...(x87_fast === undefined ? {} : { x87_fast_math: x87_fast }),
		});
		await new Promise((resolve, reject) => {
			guest.emulator.add_listener("emulator-loaded", resolve);
			guest.emulator.add_listener("emulator-error", reject);
		});
		guest.cpu = guest.emulator.v86.cpu;
		guest.exports = guest.cpu.wm.exports;
		guest.go = 0;
		// the guest's idle loop writes this port: return to the host at once
		guest.cpu.io.register_write(0xf4, guest, () => guest.exports["request_core_yield"]());
		guest.write(common_image(), L.COMMON_BASE);
		guest.wait(L.STATUS_READY);
		return guest;
	}
	get view() { return new DataView(this.cpu.mem8.buffer, this.cpu.mem8.byteOffset); }
	/** (write_blob also invalidates compiled code of those pages) */
	write(bytes, address) { this.cpu.write_blob(bytes, address); }
	read(address, length) { return Buffer.from(this.cpu.mem8.slice(address, address + length)); }

	wait(status) {
		const deadline = performance.now() + 60_000;
		for (;;) {
			const now = this.view.getUint32(L.CTL_STATUS, true);
			if (now === status) return;
			if (now === 0x4b464c54 || performance.now() > deadline) {
				const why = now === 0x4b464c54 ? "a fault in the test kernel" : "timeout";
				const at = new Uint32Array(this.cpu.wasm_memory.buffer, 1584, 1)[0];
				throw new Error(`v64 guest: ${why}, rip ${at.toString(16)}:${(this.cpu.instruction_pointer[0] >>> 0).toString(16)}, record ` +
					`${this.view.getUint32(L.CUR, true).toString(16)}, vector ${this.view.getInt32(this.view.getUint32(L.CUR, true) + L.OUTPUT_DELTA + L.REC_VECTOR, true)}`);
			}
			this.cpu.run_cores();
		}
	}
	ledger() {
		const get = (way) => this.exports["mode_ledger_get"](LONG64, 0, way) + this.exports["mode_ledger_get"](LONG64, 1, way);
		return Object.fromEntries(Object.entries(WAY).map(([name, way]) => [name, get(way)]));
	}
	/** The instructions compiled code left to the interpreter: { StepKey: count } */
	steps() {
		const result = new Map();
		const n = this.exports["step_profile_snapshot"]();
		for (let i = 0; i < n; i++) {
			const key = this.exports["step_profile_key"](i) >>> 0;
			if (((key >>> 28) & 3) === 1) result.set(key, this.exports["step_profile_count"](i) >>> 0);
		}
		return result;
	}
	compiled() { return this.exports["jit_stat"](0, 0); }

	/** One run over all passes */
	round() {
		this.view.setUint32(L.CTL_STATUS, 0, true);
		this.view.setUint32(L.CTL_GO, ++this.go, true);
		this.wait(L.STATUS_DONE);
	}
	/**
	 * The output records of `batch`. With the JIT, rounds repeat until the
	 * ledger shows that compiled code retired the round's instructions (at
	 * least 3 and at most 12 times); the records and the counters are the last
	 * round's. Compile a second batch in a new guest: a page that is written
	 * and compiled again waits longer each time (jitrt/heat.rs).
	 */
	run(batch) {
		const size = batch.input.length;
		const compiled = this.compiled();
		this.write(batch.code, L.CODE_BASE);
		this.write(batch.input, L.INPUT_BASE);
		this.view.setUint32(L.CTL_PASSES, batch.passes, true);
		this.view.setUint32(L.CTL_PASS_SIZE, batch.pass_size, true);
		let ledger, rounds = 0;
		do {
			this.cpu.mem8.fill(0xaa, L.OUTPUT_BASE, L.OUTPUT_BASE + size);
			this.cpu.mem8.fill(0x5a, L.WINDOW_LOW, L.WINDOW_LOW + L.WINDOW_SIZE);
			this.exports["mode_ledger_reset"]();
			this.exports["step_profile_reset"]();
			this.round();
			ledger = this.ledger();
		} while (this.jit && ++rounds < 12 && (rounds < 3 || interpreted_share(ledger) > 0.05));
		return {
			output: this.read(L.OUTPUT_BASE, size),
			window: this.read(L.WINDOW_LOW, L.WINDOW_SIZE),
			ledger,
			rounds,
			steps: this.steps(),
			compiled: this.compiled() - compiled,
		};
	}
	cpuid(leaf, subleaf = 0) {
		return [0, 1, 2, 3].map((r) => this.exports["cpuid_query"](leaf, subleaf, r) >>> 0);
	}
	async close() { await this.emulator.destroy(); }
}
