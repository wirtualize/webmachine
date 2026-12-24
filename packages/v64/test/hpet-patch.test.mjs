// Drives the patched v64 HPET (patches/v64/0001) through its MMIO registers.
// No VM and no browser: the device module is loaded from the cached checkout
// with a recording CPU. Skipped when `pnpm setup:v64` has not run.
// WM_V64_DIR points it at another checkout (an unpatched one must fail).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const V64_DIR = process.env.WM_V64_DIR ?? path.join(ROOT, "experiments/v64/.cache/v64");
const HPET_SOURCE = path.join(V64_DIR, "src/hpet.js");
const skip = fs.existsSync(HPET_SOURCE)
	? false
	: `no v64 checkout at ${path.relative(ROOT, V64_DIR) || V64_DIR}; run \`pnpm setup:v64\``;

const GCAP_ID = 0x000;
const GEN_CONF = 0x010;
const MAIN_CNT = 0x0f0;
const T0_CONF = 0x100;
const T0_ROUTE_CAP = 0x104;
const T0_COMPARATOR = 0x108;
const ENABLE_CNF = 1 << 0;
const LEG_RT_CNF = 1 << 1;
const LEG_RT_CAP = 1 << 15;
const TN_INT_ENB = 1 << 2;
const TN_32MODE = 1 << 8;

async function machine() {
	const { HPET, HPET_ADDRESS, HPET_BLOCK_ID } = await import(pathToFileURL(HPET_SOURCE).href);
	const interrupts = [];
	let now = 0;
	let mmio;
	const cpu = {
		clock: { now: () => now },
		io: {
			mmap_register_range: (address, size, _device, read8, write8, read32, write32) => {
				assert.equal(address, HPET_ADDRESS);
				mmio = { read8, write8, read32, write32 };
			},
		},
		device_raise_irq: (irq) => interrupts.push(["raise irq", irq]),
		device_lower_irq: (irq) => interrupts.push(["lower irq", irq]),
		set_shared_gsi_level: (gsi, _source, level) => interrupts.push([level ? "raise gsi" : "lower gsi", gsi]),
		apic_msi: (address_, value) => interrupts.push(["msi", address_, value]),
	};
	const hpet = new HPET(cpu);
	return {
		hpet,
		blockId: HPET_BLOCK_ID,
		interrupts,
		advance: (ms) => {
			now += ms;
			hpet.timer(now);
		},
		read: (offset) => mmio.read32(HPET_ADDRESS + offset) >>> 0,
		write: (offset, value) => mmio.write32(HPET_ADDRESS + offset, value),
		readByte: (offset) => mmio.read8(HPET_ADDRESS + offset),
		writeByte: (offset, value) => mmio.write8(HPET_ADDRESS + offset, value),
	};
}

test("HPET does not advertise the legacy replacement route", { skip }, async () => {
	const m = await machine();
	const id = m.read(GCAP_ID);
	assert.equal(id & LEG_RT_CAP, 0, `GCAP_ID ${id.toString(16)} has LEG_RT_CAP set`);
	assert.equal(m.readByte(GCAP_ID + 1) & (LEG_RT_CAP >> 8), 0, "byte read of GCAP_ID");
	// (the rest of the ID stays: vendor 8086, 64-bit counter, three timers, revision 1)
	assert.equal(id, 0x80862201);
	// the ACPI HPET table is built from this export; it must agree
	assert.equal(m.blockId >>> 0, id);
});

test("LEG_RT_CNF does not stick", { skip }, async () => {
	const m = await machine();
	m.write(GEN_CONF, ENABLE_CNF | LEG_RT_CNF);
	assert.equal(m.read(GEN_CONF), ENABLE_CNF);
	m.writeByte(GEN_CONF, ENABLE_CNF | LEG_RT_CNF);
	assert.equal(m.read(GEN_CONF), ENABLE_CNF);
	// (the PIT and the RTC consult this before driving IRQ 0 and IRQ 8)
	assert.equal(m.hpet.legacy_replacement(), false);
});

test("an armed timer 0 raises its routed GSI, not legacy IRQ 0", { skip }, async () => {
	const m = await machine();
	const capabilities = m.read(T0_ROUTE_CAP);
	const gsi = 31 - Math.clz32(capabilities & -capabilities);
	assert.ok(gsi >= 16 && gsi <= 23, `Tn_INT_ROUTE_CAP ${capabilities.toString(16)} offers no I/O APIC-only input`);

	// as a guest that asks for the legacy route anyway
	m.write(GEN_CONF, ENABLE_CNF | LEG_RT_CNF);
	m.write(T0_CONF, TN_INT_ENB | TN_32MODE | (gsi << 9));
	m.write(T0_COMPARATOR, m.read(MAIN_CNT) + 1000);
	assert.deepEqual(m.interrupts.filter(([kind]) => kind.startsWith("raise")), []);
	m.advance(1);

	assert.deepEqual(
		m.interrupts.filter(([kind]) => kind.startsWith("raise") || kind === "msi"),
		[["raise gsi", gsi]],
	);
});
