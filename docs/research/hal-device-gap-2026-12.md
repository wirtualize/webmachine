# The Windows 11 24H2+ HAL timer gap in v64

Status 2026-12-04. Research branch `research/hal-device-gap` (docs only).

This report replaces the earlier hypothesis that the 24H2/25H2 deadlock is
caused by a missing HAL device of type `0xb` (flags `0x220`). The missing
`0xb` entry is real, but it is an **optional platform clock source** that the
code has a complete non-Hyper-V fallback for. The measured bugcheck is
produced later, when the **HPET clock timer's phase-0 interrupt is not
acknowledged**. The actionable gap is the HPET timer interrupt (device model
and/or routing), not an ACPI namespace object.

The conclusions below separate what was **measured** from what is **read from
the code** and what is still **inferred**.

## TL;DR

- The 25H2 `0x5C` bugcheck is `HalpTimerInitializeClock`
  (`nt!HalpTimerInitializeClock`, 25H2 RVA `0x544404`, 24H2 RVA `0x504254`).
  The clock source is selected earlier by `HalpTimerSelectRoles` (25H2
  `0x539098`, 24H2 `0x4f8cc8`) through `HalpTimerFindIdealClockSource` (25H2
  `0x53829c`, 24H2 `0x4f7ecc`), which selects the HPET timer: id `3`, flags
  `0x170` — exactly the id-3 entry present in the measured v64 list.
- In 25H2 `HalpTimerInitializeClock`, a successful phase-0 timer interrupt
  returns success immediately (`0x544572: xor r10d,r10d; jmp 0x5445df`) and
  **skips** the `[timer+0xb8] & 0x10` state check. The state check is only
  reached on timeout (`0x54456e → 0x544577`). The measured
  `P3 = 0x19 (HalpTimerLastProblem = 25)` and `P4 = 0xC0000001` therefore
  mean: **the phase-0 interrupt did not arrive and the timer was not
  marked configured**.
- The HAL's preferred clock source, timer type `0xb` (11), is only selected
  when `HalpHvPresent && HalpHvCpuManager` or when the platform clock source
  is forced (`USEPLATFORMCLOCK`/`USEPLATFORMTICK`). It is not created by any
  built-in `HalpTimerRegister` call site on x64, and the code has a complete
  HPET fallback for machines without it. v64's list lacking `0xb` is not by
  itself a boot blocker.
- Proposed minimal change: make v64's Q35 HPET honor comparator-0 arming
  (`[timer+0x80]` = `HalpHpetArmTimer`) and raise the HPET timer interrupt to
  the CPU on the legacy IRQ (2/8) the HAL programs, or expose the HPET as
  non-legacy so the HAL routes a dedicated GSI through the IOAPIC. Expected
  list effect: **none** (the id-3/0x170 entry stays); the boot proceeds past
  `HalpTimerInitializeClock` and the `0x5C` disappears.

## Images and tooling

| Image | Source | Version | SHA-256 |
| --- | --- | --- | --- |
| 24H2 `ntoskrnl.exe` | `/home/agent/.t3/tmp/win24/ntos24.exe` (host-applied 24H2 WIM) | 10.0.26100.1742 | `93db7078…645fdd0` |
| 25H2 `ntoskrnl.exe` | `/home/agent/.t3/tmp/nano11.esd` index 1, `Windows/System32/ntoskrnl.exe` | 10.0.26100.5074 (ESD reports build 26200) | `6975ad86…303ebf` |
| Win10 22H2 `ntoskrnl.exe` | `/home/agent/assets/win10-22h2.iso` → `sources/install.wim` index 1 | 10.0.19041.2965 | `eace65a0…0d4f4b` |

The 25H2 image has no downloadable public PDB (`ntkrnlmp.pdb` GUID
`B465ABB47B47954A2F537F8F741EC02E1` returns 404 from
`msdl.microsoft.com`). The 24H2 and Win10 PDBs are public and were used to
name the functions; 25H2 addresses were matched to 24H2 by identical code
(byte-for-byte or pdata/function-size match).

Extraction:

```sh
LD_LIBRARY_PATH=/home/agent/.cache/wm-tools/wimtools/root/usr/lib/x86_64-linux-gnu \
  /home/agent/.cache/wm-tools/wimtools/root/usr/bin/wimlib-imagex extract \
  /home/agent/.t3/tmp/nano11.esd 1 \
  'Windows/System32/ntoskrnl.exe' --dest-dir=/home/agent/.t3/tmp/win24/mnt-25

TMPDIR=/home/agent/tmp uv venv --python 3.11 /home/agent/tmp/sym/.venv311
/home/agent/tmp/sym/.venv311/bin/pip install pdbparse
# 24H2 GUID/age from the PE debug directory:
#   953A8DE880B0818C32DA2DEC1D79C2D91
curl -sSL -o /home/agent/tmp/sym/ntkrnlmp-24.pdb \
  https://msdl.microsoft.com/download/symbols/ntkrnlmp.pdb/953A8DE880B0818C32DA2DEC1D79C2D91/ntkrnlmp.pdb
llvm-pdbutil-21 dump -publics /home/agent/tmp/sym/ntkrnlmp-24.pdb > publics24.txt
```

A minimal PE helper used for every disassembly (`winimg.py`, outside the
repo) maps RVAs and disassembles with capstone:

```python
import capstone, pefile
class Img:
    def __init__(self, path):
        self.pe = pefile.PE(path, fast_load=True)
        self.data = open(path, "rb").read()
        self.base = self.pe.OPTIONAL_HEADER.ImageBase
        self.secs = [(s.VirtualAddress, s.Misc_VirtualSize, s.PointerToRawData)
                     for s in self.pe.sections]
        self.md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
        self.md.detail = True
    def off(self, rva):
        for va, vs, raw in self.secs:
            if va <= rva < va + vs:
                return raw + rva - va
    def read(self, rva, n): return self.data[self.off(rva):self.off(rva)+n]
    def show(self, rva, n=64):
        for ins in self.md.disasm(self.read(rva, n), self.base + rva):
            print(f"{ins.address-self.base:08x}: {ins.mnemonic} {ins.op_str}")
```

```sh
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x544404 400
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x504254 400
```

Function bounds come from `.pdata` (`func.py`), and call/xref scans disassemble
`.text`/`PAGE`/`INIT` and resolve `E8 rel32` and RIP-relative operands
(`xref.py`). Scripts are kept in `/home/agent/tmp/hal/` during the research.

## The HAL timer object

`HalpTimerRegister` (`nt!HalpTimerRegister`, 24H2 RVA `0x51b9bc`, 25H2 RVA
`0x55d78c`) is the only function that inserts a device into the HAL timer
list (head: 24H2 `0xfc2260`, 25H2 `0xfc2a80`, Win10 `0xc2bfc0`). It accepts a
144-byte (`0x90`) `TIMER_INITIALIZATION_BLOCK`:

- `+0x00` must be `1` (version), `+0x04` must be `0x90`.
- `+0x74` = capability flags, copied to `device+0xe0` (`0x55d99a`/`0x55d9a6`).
- `+0x88` = `KnownType`, copied to `device+0xe4` (`0x55d9c1`/`0x55d9c7`).
- `+0x68` = per-timer frequency in Hz, copied to `device+0xc0`.
- `+0x08..+0x48` = function table: initialize/query/ack/arm/stop.
- The object is zeroed, so `device+0xb8` (state) starts at 0.

`HalpFindTimer` (`nt!HalpFindTimer`, 24H2 `0x504700`, 25H2 `0x5448b0`)
walks that list and matches:

```
if (type != 0 && type != device->KnownType) skip;
if ((device->Capabilities & required) != required) skip;
if ((device->Capabilities & forbidden) != 0) skip;
if (any && (device->Capabilities & any) == 0) skip;
```

The built-in `HalpTimerRegister` call sites and their `KnownType` values
(24H2 RVAs; 25H2 is shifted but the code is identical):

| `KnownType` | Creator | Descriptor flags | Meaning |
| ---: | --- | --- | --- |
| 1 | `HalpPmTimerDiscover` `0x51bdd0` | `0x2` | ACPI PM timer |
| 3 | `HalpHpetDiscover` `0x51c198` | `0x30`/`0x70` base; `+0x100` legacy IRQ; `+0x200` GSI (measured `0x170`) | HPET |
| 5 | `HalpTscDiscover` `0x51ca28` | — | TSC |
| 7 | `HalpApicTimerDiscover` `0x51c6d0` | `0x6863` | local APIC timer |
| 8 | `HalpHvDiscover` `0x51a950` | `0x2`, `0x8861` | Hyper-V reference timer |
| 8 | `HalpHvWatchdogDiscover` `0x51bf60` | `0x28020` | Hyper-V watchdog |
| 12 (`0xc`) | `HalpVpptTimerRegister` `0x50630c` | — | VPPT virtual timer |
| 13 (`0xd`) | `HalpWdatDiscover` `0x51ac58` | `0x68020` | WDAT/WDRT watchdog |
| 15 (`0xf`) | `HalpArtDiscover` `0x51c0b4` | `0x108003` | Always Running Timer (ART) |

No built-in discover creates type `0xb` (11). A scan for a static
`TIMER_INITIALIZATION_BLOCK` with `+0x00 == 1`, `+0x04 == 0x90`,
`+0x88 == 0xb` over `.rdata`/`.text`/`PAGE` found none in 24H2, 25H2 or
Win10, and `HalpTimerRegister` has exactly 11 direct callers (all of the
table above). Type 11 is therefore not "missing from v64"; it is a timer
class that no x64 built-in plugin registers.

### What type 0xb is

Public decompilation of the same functions
([HalpTimerFindIdealClockSource](https://likeagod.revers.engineering/nt/0a03290f2a81e013d9362e3b1baaae0e.html),
[HalpTimerSelectRoles](https://likeagod.revers.engineering/nt/0a03290f2a81e013d9362e3b1baaae0e.html),
[HalpTimerInitializeClock](https://likeagod.revers.engineering/nt/2a3c995cc1489731763a4c2f5b85ea97.html))
shows the type-11 branch:

```c
if ( !HalpTimerPlatformClockSourceForced ) {
    Timer = HalpFindTimer(8, 0x60, 0x6000, 0xF00, 0);   /* Hyper-V */
    if ( Timer ) return Timer;
}
Timer = HalpFindTimer(11, 0x220, 0, 0x50, 0);          /* platform clock */
if ( Timer ) return Timer;
...
Timer = HalpFindTimer(3, 0x160, 0, 0, 0);              /* HPET fallback */
```

The 25H2 instructions match: `0x5382e1 lea ecx,[rbx+0xb]`,
`0x5382e4 mov edx,0x220`, `0x5382e9 call nt!HalpFindTimer`; after the id-8
lookup at `0x538303`–`0x538318`, the HPET fallback is
`0x538390 mov edx,0x160`, `0x538399 mov ecx,edi` (3), `0x53839b call
HalpFindTimer`. The final `Capabilities & 0x50` / `& 0x20` check is
`0x5384cb`–`0x5384de`.

and the type check is `HalpHvPresent && HalpHvCpuManager` or
`HalpTimerPlatformClockSourceForced`. A retail Windows 11 22H2 machine
debugged with `useplatformtick yes` ended up with `HalpClockTimer` of type 12
(VPPT), which is the VPPT wrapper of whatever source was selected (type 11 if
present, otherwise the HPET). That does not prove the source was type 11, but
it confirms the final clock source is not required to be type `0xb` on the
systems the public research covered. Type 11 is an optional platform/HV
source, and the code below it is the complete non-HV fallback.

This is why every ACPI experiment so far (ACPI0007 processors, PWRB,
SeaBIOS-built tables, HPET table) left the HAL list unchanged: the built-in
timer plugins do not register type 11 from the DSDT. Only a HAL platform
source (SoC/Hyper-V) would.

### The measured list is sufficient

The measured v64 list after the HPET fix contains an id-3 entry with flags
`0x170` (`FAT-MEDIA.md`, 2026-12-02). That entry satisfies
`HalpFindTimer(3, 0x160, 0, 0, 0)` (`0x170 & 0x160 == 0x160`) and the final
`Capabilities & 0x50` / `& 0x20` check. So `HalpTimerFindIdealClockSource`
returns it without needing type `0xb`. `HalpTimerSelectRoles` then calls
`HalpTimerInitialize` on it, sets state bit 4, and stores it as
`HalpClockTimer`.

## The failing path

`HalpTimerInitializeClock` (25H2 `0x544404`; 24H2 `0x504254`; Win10
`0x3ae4a4`) does:

1. `HalpTimerConfigureInterrupt(HalpClockTimer, 0xD1, …, HalpTimerClockInterruptStub)`
   (25H2 `0x544499`, 24H2 `0x504299`).
2. If `HalpAlwaysOnTimer`: the same with `0xD3` (25H2 `0x5444dc`).
3. Require `HalpClockTimer[0xe0] & 0x50` (25H2 `0x5444e8`).
4. `HalpSetTimer(timer, 2, 0x2625a, 1, &out)` (25H2 `0x544535`).
5. `HalpTimerWaitForPhase0Interrupt(timer)` — the inlined 30 ms poll of
   `timer[0x40]` (25H2 `0x544550`–`0x54456c`).
6. If the poll saw a non-zero ack: success
   (`0x544572: xor r10d,r10d; jmp 0x5445df`) — **no state check**.
7. If the poll timed out (`0x54456e`, `eax == 0`): require
   `timer[0xb8] & 0x10` (`0x54457d`); otherwise
   `r10d = 0xC0000001` (`0x5445b2`), `HalpTimerLastProblem = 25`
   (`0x5445bb`), and bugcheck `0x5C(0x110, timer, 25, 0xC0000001)` at
   `0x544514`.

The measured bugcheck is exactly `[0x5c, 0x110, <timer>, 0x19,
0xc0000001]`, so the poll timed out and the timer was not marked configured.
The earlier report's "state bit `0x10` is the root cause" is therefore only
half right: it is the **timeout fallback**, not the normal success path.

### Where state 0x10 comes from (and why it is clear)

`HalpTimerConfigureInterrupt` (24H2 `0x5048e0`, 25H2 `0x544a90`) sets
`timer[0xb8] |= 0x10` in two places:

- The MSI path, gated by capability bit `0x400` (25H2 `0x544b96`), after
  `HalpTimerSetupMessageInterruptRouting` succeeds.
- The request path at `0x544cf2`, after the timer's `[timer+0x98]` handler
  succeeds (25H2 `0x544c74`), which is also inside the `0x400` branch.

The HPET id-3 entry has flags `0x170`: bit `0x800` clear, `0x400` clear,
`0x200` clear, `0x100` set. It takes the **legacy IRQ path** (IDT vector
`0xD1` plus a legacy line such as IRQ 2/8) and never sets state `0x10`.
If the phase-0 interrupt had fired, that would not matter; on v64 it does
not fire (or its ack is not observed), so the fallback check fails.

This also explains why the bit-`0x10` pageable setters watched in the
earlier experiments never ran: they are not on the HAL timer path. The 24H2
function containing `0x7c1438` (the counterpart of 25H2 `0x7d7cd8`) is
reached from `MiConstructLoaderEntry` in the image loader, and the
`0xa7b36e` function is the PnP/ACPI device-configuration path; their `+0xb8`
is not the timer state field. The timer-specific setter is
`HalpTimerConfigureInterrupt` itself.

### Windows 10 control

Win10 22H2 has the same id-11 preference
(`HalpTimerFindIdealClockSource` 0x3b0474, `HalpFindTimer(11, 0x220, …)` at
`0x3b04c7`), the same HPET fallback, and the same state-`0x10` fallback:
`HalpTimerInitializeClock` (0x3ae4a4) waits for `timer[0x40]` through
`HalpTimerWaitForPhase0Interrupt` (0x3ae5b0), then branches to `0x4a6654`
which tests `timer[0xb8] & 0x10` and otherwise returns `0xC0000001`
(`0x4a668c`). `HalpTimerConfigureInterrupt` (0x3a1cc4, body at `0x4a0e96`)
also has the MSI-only `or [timer+0xb8],0x10` at `0x4a0f76`. So the state
check is **not** new in 24H2.

The useful control is therefore weaker than "Win10 has no check": Win10's
LTSC desktop boot was measured on the pre-HPET-fix machine, where the HAL
could select a different timer/platform, so it does not prove that the q35
HPET interrupt path works under v64. The 24H2 failure is specifically on the
HPET path that the HPET fix enabled.

## Root cause

**The Q35 HPET timer's phase-0 interrupt is not acknowledged in v64.** The
HAL arms the HPET comparator through the timer's `[+0x80]`
(`HalpHpetArmTimer`) and waits 30 ms for the phase-0 interrupt; the vector
`0xD1` handler (`HalpTimerClockInterruptStub` → `HalpTimerClockInterrupt`)
should make `timer[0x40]` non-zero. Without that ack, 24H2/25H2 takes the
timeout fallback, sees state `0x10` clear, and bugchecks.

Two sub-cases remain to be distinguished:

1. **HPET comparator emulation**: v64's HPET implements the MMIO counter but
   not timer-0 comparator match/interrupt (upstream v86 has no HPET device;
   v64 enables a fork-specific `hpet: true`). `HalpHpetArmTimer` writes would
   then be stored but never raise an interrupt.
2. **Routing**: the comparator raises an interrupt but it is not delivered
   through the legacy IRQ (the measured `0x170` flags mean the HAL chose the
   legacy path, `LegacyIrq = 2` when the firmware selector is 0) or the
   IOAPIC/PIC line is masked.

The measured HPET start/map callback firing only proves the MMIO mapping; it
does not prove comparator interrupts.

## Proposed change (minimal)

Make the HPET clock timer complete its phase-0 interrupt in v64. Concretely:

1. In v64's HPET device model, implement timer 0's comparator and interrupt:
   - honor the timer-0 configuration write (`T0_CONFIG`, interrupt enable);
   - compare the main counter against `T0_COMPARATOR`;
   - on match, set the timer-0 interrupt status bit and assert the HPET IRQ;
   - clear the status bit when the HAL acknowledges (the HPET ack callback
     runs through `HalpHpetAcknowledgeInterrupt`, 24H2 `0x47fab0`).
2. Deliver the IRQ the HAL programs. With the current `0x170` flags the HAL
   uses the legacy path and selects IRQ 2 (or 8 for the second timer). Route
   that line through v64's PIC/IOAPIC and make sure it is unmasked. If legacy
   IRQ 2 is unreliable in v64 (it is the PIC cascade line), the alternative is
   to make the HPET description select the non-legacy path (HPET
   general-capabilities legacy-capable bit clear and the ACPI HPET legacy
   flag clear) so `HalpHpetDiscover` assigns a dedicated GSI
   (`Capabilities |= 0x200`); the HAL then programs
   `HalpInterruptSetLineState` through the IOAPIC, which v64 already
   implements.
3. Do **not** try to synthesize timer type `0xb`: no ACPI object registers it,
   and the HPET fallback is the intended non-Hyper-V path.

Expected effect:

- HAL list: unchanged (the id-3 HPET entry remains; if the non-legacy branch
  is chosen its flags gain bit `0x200`, e.g. `0x370`, and the HAL uses the
  GSI). No id-`0xb` entry is expected or needed.
- `HalpTimerWaitForPhase0Interrupt` sees `timer[0x40] != 0`, so
  `HalpTimerInitializeClock` returns success at `0x544572` and never evaluates
  the state-`0x10` fallback.
- The `0x5C(0x110, …)` bugcheck disappears and the boot continues into the
  next HAL/PNP phase. This does not by itself prove the desktop is reached;
  the next blocker must be measured.

## Confidence and open questions

- **Very high**: the observed bugcheck parameters are produced by the
  timeout-plus-state-clear branch of `HalpTimerInitializeClock`. This is
  established from the 25H2 instructions (`0x54456e`/`0x544572`/`0x54457d`/
  `0x5445b2`) and the measured `P3 = 25`, `P4 = 0xC0000001`.
- **High**: a successful phase-0 interrupt bypasses the state check, so
  "make the timer interrupt work" is the correct class of fix, and the
  id-`0xb` entry is not required for the non-Hyper-V fallback (the code has
  an explicit HPET path). The Win10 control is weaker: the LTSC boot was
  measured before the HPET fix, so it does not prove the q35 HPET interrupt
  path works under v64.
- **Medium**: whether v64's HPET lacks comparator emulation, or has it but
  mis-routes legacy IRQ 2. The next experiment distinguishes the two.
- **Unknown**: whether, after this fix, the next HAL/PNP phase needs another
  platform object. The earlier "device-configuration" and "signature table"
  observations were made after this failure and may be downstream effects.

## Next experiment (exact)

Use the existing nano11 25H2 FAT/LTSC disk and `run-fat.mjs` (HPET enabled,
q35). Add these probes:

1. Watch `HalpHpetArmTimer` (24H2 RVA `0x47a0f0`; find the 25H2 equivalent by
   matching its code to the 24H2 image) — it must be reached after
   `HalpSetTimer`.
2. Watch `HalpTimerClockInterrupt` (24H2 RVA `0x2ade10`) and
   `HalpTimerClockInterruptStub` (24H2 `0x51a770`). If this hypothesis is
   right, `HalpHpetArmTimer` fires but the two interrupt functions do not.
3. At the hang, read the selected timer object (`[0xfc2a50]` on 25H2):
   `+0x40` (phase-0 ack), `+0x80`/`+0x98`/`+0xa8` (arm/ack/dispatch),
   `+0xb8` (state), `+0xe0` (capabilities).
4. Read the HPET MMIO at `0xfed00000`: `GCAP_ID` (bit 15 legacy capable),
   `GENERAL_CONFIG` (legacy enable), `T0_CONFIG` (interrupt enable),
   `T0_COMPARATOR`, `MAIN_COUNTER`, and the interrupt status register. This
   shows whether the comparator was armed and whether the counter passed it.
5. If the comparator is armed but no interrupt: implement the comparator
   interrupt in the v64 HPET and re-run. If the comparator is not armed:
   inspect `HalpHpetArmTimer`'s writes (the HAL may be programming a timer
   index other than 0).

A successful run should show `[0xfc2a50]+0x40` becoming non-zero within the
30 ms poll and no `KeBugCheckEx(0x5C, 0x110, …)` hit.

## Reproducibility summary

```sh
# 24H2 / 25H2 function names
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x504254 400  # HalpTimerInitializeClock
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x544404 400
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x4f7ecc 400  # HalpTimerFindIdealClockSource
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x53829c 400
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x4f8cc8 400  # HalpTimerSelectRoles
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x539098 400
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x5048e0 400  # HalpTimerConfigureInterrupt
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x544a90 400
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x51b9bc 400  # HalpTimerRegister
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x55d78c 400
python3 winimg.py /home/agent/.t3/tmp/win24/ntos24.exe       0x504700 200  # HalpFindTimer
python3 winimg.py /home/agent/.t3/tmp/win24/mnt-25/ntoskrnl.exe 0x5448b0 200

# Win10 control
python3 winimg.py /home/agent/tmp/win10/ntoskrnl.exe 0x3ae4a4 300   # HalpTimerInitializeClock
python3 winimg.py /home/agent/tmp/win10/ntoskrnl.exe 0x3b0474 300   # HalpTimerFindIdealClockSource
python3 winimg.py /home/agent/tmp/win10/ntoskrnl.exe 0x3ae5b0 200   # HalpTimerWaitForPhase0Interrupt
```

Symbol lookup by RVA (24H2 PDB, decimal `section:offset` fields):

```python
# publics24.txt is `llvm-pdbutil dump -publics`
# 24H2 PE sections: 8=.text, 9=PAGE, 10=PAGELK, 12=PAGEKD, 24=INIT
```

## References

- `experiments/windows/nano11/FAT-MEDIA.md` measured list/bugchecks and the
  earlier (now corrected) id-`0xb` hypothesis.
- Public decompilation used to cross-check the 24H2/25H2 disassembly:
  <https://likeagod.revers.engineering/nt/2a3c995cc1489731763a4c2f5b85ea97.html>
  (`HalpTimerInitializeClock`),
  <https://likeagod.revers.engineering/nt/360e8e96a293cba5b6cc30c977510ef4.html>
  (`HalpTimerConfigureInterrupt`),
  <https://likeagod.revers.engineering/nt/0a03290f2a81e013d9362e3b1baaae0e.html>
  (`HalpTimerSelectRoles`),
  <https://likeagod.revers.engineering/nt/4846fb79f9f177f349ef5ebd6957886d.html>
  (`HalpHpetDiscover`).
- `eskezje/useplatformtick-research`: retail Win11 22H2 `HalpClockTimer`
  type/registry and the type-11/type-12/VPPT behavior.
- Microsoft symbol server for the 24H2 PDB; 25H2 PDB is not published for
  this build.
