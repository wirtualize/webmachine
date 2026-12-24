# x86-diff: v64's instructions against a real CPU

WebMachine's x86-64 backend is [v64](../../docs/decisions/0002-x86-backend.md),
pinned at `bc033e2`. This directory generates random instruction tests, runs
the same bytes on the host's x86-64 CPU, in v64's interpreter and in v64's JIT
(the "x64 page tier"), and compares the complete user-visible state.

```bash
pnpm setup:v64                     # once: the pinned v64 build
pnpm test:v64-diff                 # the gate: fixed seed, about half a minute
node tests/x86-diff/run.mjs --fuzz --seed 7 --count 1000000   # longer
node tests/x86-diff/run.mjs --case shift:0:145 --seed 1       # one case, in detail
node tests/x86-diff/run.mjs --minimise                        # rebuild known-divergences.json
node tests/x86-diff/check-variants.mjs                        # mutants and proposed fixes
```

The gate prints `SKIP` and passes when there is no v64 build, no gcc or no
x86-64 Linux host with AVX and XSAVE. `V64_DIR` and `V64_WASM` (or `--wasm`)
select another checkout or build. A checkout that is not the clean pin is
reported: the known list describes the pin.

## Method

1. **One set of bytes.** [native/common.S](native/common.S) is a small runner
   that loads a state, lets the tested bytes run, and stores the state. The
   assembled runner and the test slots are identical on both sides and sit at
   the same virtual addresses ([native/layout.h](native/layout.h)).
2. **The reference** is [native/harness.c](native/harness.c), an ordinary
   process. Exceptions come from the signal context: the hardware's vector,
   error code, RIP and CR2.
3. **v64** runs under Node. [guest/kernel.S](guest/kernel.S) enters long mode,
   maps the same addresses and runs the slots at CPL 3, the privilege of the
   reference process.
4. **State.** Sixteen GPRs including RSP, RFLAGS, YMM0-15, MXCSR, the x87
   registers, control, status and tags, a 256-byte window across a page
   boundary and the 64 bytes before an absent page. The window is mapped at a
   low and at a 47-bit address. Two whole pages are compared after each batch
   for stores that went elsewhere.
5. **Generator.** Each slot is one encoding with 8 inputs. A stream of random
   numbers is named by seed, group, batch and slot, so a case does not depend
   on the others. Operands prefer boundary values; addresses cover every
   ModRM/SIB form, RIP-relative, GS, 67h, unaligned, page-crossing, absent and
   non-canonical. Only features that both CPUIDs report are generated.
6. **JIT.** v64 compiles a page after 2000 interpreted instructions on it. A
   batch repeats until the interpreter's share of a round is below 5%, and only
   the last round is compared. v64's own mode ledger must then show compiled
   functions, most instructions retired natively, and at most 15% interpreted;
   with the JIT off it must show none. Instructions without a template are
   *stepped*: compiled code calls the interpreter's implementation. The results
   list them (`stepped_forms`), because for those the JIT column proves the
   surrounding compiled code, not a second implementation. `templated_share` is
   the share that did have a template: 63-100% in the integer groups, 35-85% in
   SSE, AVX and FMA, and none of x87 and MMX, which v64 always steps in 64-bit
   code.

## What upstream already tests

| v64 directory | What it does | Difference |
| --- | --- | --- |
| `tests/nasm` | hand-written 32-bit assembly; expected state from gdb on a host | 32-bit, fixed inputs |
| `tests/qemu`, `tests/kvm-unit-tests` | 32-bit QEMU and KVM test programs | 32-bit; whole programs |
| `tests/x64/*_oracle.mjs`, `avx`, `bmi`, `fma`, `sse4` | long mode, chosen inputs, against QEMU TCG or SDM models written in JS | the reference is another emulator or model; selected values |
| `tests/x64/page_fuzz.mjs`, `compat_fuzz.mjs`, `tests/ir` | random programs, JIT against interpreter | no outside reference: a bug both share passes |
| `tests/x64/opcode_matrix.mjs` | which encodings are #UD, and their length | not their results |
| `tests/x86tpl`, `tests/wasmgen`, `tests/decode` | generated code digests, the decoder | no execution |
| `tests/jit-paging` | self-modifying code and remapping | 32-bit; not covered here |

None uses real 64-bit hardware, and nasm and QEMU are needed for most. This
suite adds the processor as the reference, random operands and complete state;
it does not repeat the decoder, paging or self-modifying code tests.

## Coverage

Single instructions, each at every operand size, register and addressing form
that the encoding has:

| Group | Contents |
| --- | --- |
| `alu` | ADD OR ADC SBB AND SUB XOR CMP TEST NOT NEG INC DEC; LOCK; redundant REX and 66h |
| `shift` | ROL ROR RCL RCR SHL SHR SAL SAR by 1, CL, imm8; SHLD SHRD |
| `muldiv` | MUL IMUL (1, 2, 3 operands) DIV IDIV with #DE |
| `bits` | BT BTS BTR BTC with offsets outside the operand; BSF BSR TZCNT LZCNT POPCNT CRC32 |
| `bmi` | BMI1, BMI2 |
| `moves` | MOV LEA MOVSX MOVZX MOVSXD CMOVcc SETcc XCHG BSWAP MOVBE CBW CWD LAHF SAHF CMC CLC STC MOVNTI |
| `atomic` | XADD CMPXCHG CMPXCHG8B CMPXCHG16B, with and without LOCK |
| `strings` | MOVS CMPS STOS LODS SCAS, REP/REPE/REPNE, DF, 67h, overlaps, faults in the middle |
| `control` | PUSH POP PUSHF POPF ENTER LEAVE Jcc LOOPcc JRCXZ CALL RET JMP |
| `sse-*`, `mmx` | SSE to SSE4.2 and MMX; NaNs, denormals, infinities, zeros, all rounding modes, FTZ, DAZ, unmasked exceptions |
| `avx-*`, `fma` | the VEX forms, AVX, AVX2 (gathers), FMA, F16C |
| `x87-*` | arithmetic at the three precisions, loads and stores of all formats, compares, stack faults, control; the transcendental functions |
| `flag-use` | an instruction that writes flags and one that consumes them in the same block (SETcc, CMOVcc, Jcc, ADC, SBB, RCL, RCR): the JIT's inline flag templates |
| `sequence-*` | 3 to 9 dependent integer instructions with branches and loops; 2 to 7 SSE or VEX ones |

**How strong the result check is.** For everything but the following, the
result must equal the processor's in every bit the SDM defines.

| Instructions | What the gate accepts |
| --- | --- |
| RCPPS/SS, RSQRTPS/SS | the SDM's error bound |
| FSIN FCOS FSINCOS FPTAN FPATAN | within 2^-50 of the result, sign included: double precision, not the 1 ulp the SDM promises. No argument needs reduction by pi |
| F2XM1, FYL2X, FYL2XP1 | the processor's result, or that of v64's own steps repeated in double precision (to 2^-50; for F2XM1, a power one unit of binary64 either way) |
| FPREM, FPREM1, FSCALE, FXTRACT, FLDPI and the other constants | the processor's result, or exactly the wrong one that v64's algorithm gives ([lib/f80.mjs](lib/f80.mjs) computes it) |
| other x87 | exact; where an operand is a NaN or a register is empty, also another NaN operand or the default NaN |
| x87 with unsupported operands (unnormals, pseudo-infinities, pseudo-NaNs) or pseudo-denormals | **no result check.** v64's results are not predictable, so such operands are not generated for computations; one recorded case of each is replayed. Moves, FXCH, FCHS, FABS and FXAM do get them |
| x87 with #D unmasked | **not generated**: v64 never detects #D |
| FPREM(1), FSCALE, FXTRACT, constants with unmasked exceptions | not generated |

Status flags have only one wrong value each. Where an entry of the known list
excuses a flag (C1 and DE of every x87 instruction, for example), that flag has
no check.

Numbers per group and mode are in [results/gate.json](results/gate.json) and
[results/fuzz.json](results/fuzz.json).

v64 does not report AES, PCLMULQDQ, SHA or ADX, so they are not tested.

## What is not compared, and why

[lib/masks.mjs](lib/masks.mjs) holds every mask with the SDM's reason: flags the
SDM lists as undefined, by instruction and count; destinations of BSF/BSR with a
zero source and of SHLD/SHRD with a count above the operand size; estimates
(RCPPS, RSQRTPS), which are checked against the SDM's error bound; and x87 last
instruction pointers. Masked fields that do differ are counted in the results
(`masked`), because software may rely on what processors do there.

The hardware is not always the SDM. These were found by triage and are left out
on that ground, not because they differed:

- DPPS/DPPD: which NaN is returned ("implementation dependent").
- A faulting gather: elements above the faulting one, and upper halves.
- A faulting MMX instruction: this CPU delivers the fault with TOP already 0.
- FCOMI/FUCOMI with #IA unmasked: this CPU writes EFLAGS; the SDM says it does not.
- FSTP m80 and FBSTP that fault: partial stores are allowed for more than 8 bytes.

Some inputs are not generated: REP MOVS with overlapping operands through two
virtual aliases of a page (this CPU's fast strings miss the overlap; v64 keeps
the element order), two faults in one instruction (no defined order), and
MOVBE with both 66h and REX.W (not a listed form).

## Known divergences

[known-divergences.mjs](known-divergences.mjs) is the expected-failure list. An
entry does not excuse an instruction. It claims the fields that v64's mistake
changes in the case at hand and predicts the wrong value of each: the exact one
where it follows from the input, else a bound the mechanism gives. Any other
value, and any other field, fails the gate.

[known-divergences.json](known-divergences.json) has one minimal case for each
entry. The gate replays them in both modes and requires exactly the recorded
wrong values, so a fix has to remove its entry.

Entries with `verdict: "v64"` contradict the SDM. Those with `"hardware"`
differ from the processor where the SDM is silent.

[proposed/](proposed) has candidate fixes against the pin (`patch -p1`):

| Patch | Fixes |
| --- | --- |
| `0001-integer.patch` | CF of SHRD r/m16 by 16; ENTER's nested reads |
| `0002-mmx-sse.patch` | MOVNTQ's #GP for unaligned operands; TOP after EMMS |
| `0003-x87.patch` | constants, default NaN, FPREM/FPREM1, FXTRACT, FRNDINT #P, FTST, FIST m16, tags of empty destinations, results with #P unmasked, F2XM1/FYL2XP1 near zero |

They are not applied anywhere. `check-variants.mjs` builds v64 with all of them
and runs the gate's cases without the entries they claim to fix.

## Does a pass mean anything?

- The gate first flips single bits of v64's results, one per kind of field, in
  both modes: each must be reported, alone. A flip of an undefined flag must not.
- The gate then corrupts the known cases themselves: every excused value (wrong
  sign, far off) and registers, vector registers and memory the entry has no
  business with. Each must be reported, for every entry and in both modes.
  Entries whose only fields are flags have no other wrong value to inject.
- `check-variants.mjs` breaks one handler at a time in v64 itself
  ([mutations/](mutations)): SBB's carry, the ADC/SBB carry template of the JIT
  only, and PMULHRSW's rounding. [results/variants.json](results/variants.json).

## Limits

- One reference CPU, a Skylake derivative. Another host may show other undefined
  or model-specific behaviour; the entries with verdict `hardware` may differ.
- 64-bit code at CPL 3 only. Compatibility, protected and real mode, where v64
  uses other code (and `x87_fast_math` applies), are not covered.
- No privileged or system instructions, paging changes, self-modifying code,
  interrupts, debug or trap flags, alignment checks (#AC), or XSAVE family
  instructions as test subjects.
- `atomic` compares results on one core. Atomicity and memory ordering between
  cores are not tested.
- FSAVE, FSTENV, FXSAVE and the last-instruction pointers are not compared.
- The JIT is tested with its default switches, not with other settings, span
  or chaining combinations.
