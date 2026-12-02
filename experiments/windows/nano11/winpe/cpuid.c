/*
 * cpuid.exe — dump the CPUID leaves the Windows kernel checks during early
 * init, as the guest sees them.
 *
 * The 25H2 kernel resets before the driver phase under v64 while a 19044 kernel
 * boots on the same chain, so the difference must be in an early kernel path
 * (CPU feature detection, XSAVE state, or an instruction the emulator
 * mis-implements). This prints the raw registers for the leaves that matter
 * plus a named summary, so the emulated CPU can be compared with what
 * Windows 11 24H2/25H2 requires:
 *
 *   leaf 1      PCID (ECX 17), XSAVE/OSXSAVE/AVX (26/27/28), SSE4.2 (20),
 *               POPCNT (23), RDRAND (30), CMPXCHG16B (13), LAHF/SAHF (EDX 0)
 *   leaf 7/0    FSGSBASE (EBX 0), SMEP (7), INVPCID (10), SMAP (20),
 *               SHA (29), CET_SS (ECX 7), PKU (11/3), LA57 (ECX 16),
 *               IBT (EDX 20)
 *   leaf D      XSAVE state components (EAX/EDX) and the per-component sizes
 *   80000001    NX (EDX 20), long mode (EDX 29), PREFETCHW/3DNowPrefetch
 *               (ECX 8)
 *   80000008    physical/virtual address sizes
 *
 * Build: zig cc -target x86_64-windows-gnu -O2 -o cpuid.exe cpuid.c
 */

#include <stdio.h>
#include <stdint.h>

static void cpuid(uint32_t leaf, uint32_t sub, uint32_t *a, uint32_t *b, uint32_t *c, uint32_t *d)
{
	__asm__ __volatile__("cpuid" : "=a"(*a), "=b"(*b), "=c"(*c), "=d"(*d) : "a"(leaf), "c"(sub));
}

static void show(uint32_t leaf, uint32_t sub)
{
	uint32_t a, b, c, d;
	cpuid(leaf, sub, &a, &b, &c, &d);
	if (sub == 0)
		printf("%08lx          : %08lx %08lx %08lx %08lx\n", (unsigned long)leaf,
		       (unsigned long)a, (unsigned long)b, (unsigned long)c, (unsigned long)d);
	else
		printf("%08lx/%08lx    : %08lx %08lx %08lx %08lx\n", (unsigned long)leaf, (unsigned long)sub,
		       (unsigned long)a, (unsigned long)b, (unsigned long)c, (unsigned long)d);
}

static int bit(uint32_t value, int index)
{
	return (value >> index) & 1u;
}

int main(void)
{
	uint32_t a, b, c, d;
	uint32_t maxBasic, maxExt;

	cpuid(0, 0, &maxBasic, &b, &c, &d);
	printf("CPU: %.4s%.4s%.4s\n", (char *)&b, (char *)&d, (char *)&c);
	printf("max basic leaf %08lx\n", (unsigned long)maxBasic);

	show(1, 0);
	cpuid(1, 0, &a, &b, &c, &d);
	printf("  leaf1 ECX: sse4_2=%d popcnt=%d cx16=%d pcid=%d xsave=%d osxsave=%d avx=%d fma=%d "
	       "aes=%d rdrand=%d movbe=%d tsc_deadline=%d x2apic=%d\n",
	       bit(c, 20), bit(c, 23), bit(c, 13), bit(c, 17), bit(c, 26), bit(c, 27), bit(c, 28), bit(c, 12),
	       bit(c, 25), bit(c, 30), bit(c, 22), bit(c, 24), bit(c, 21));
	printf("  leaf1 EDX: fpu=%d tsc=%d msr=%d pae=%d apic=%d sep=%d mtrr=%d pge=%d mca=%d cmov=%d "
	       "pat=%d pse36=%d clflush=%d mmx=%d fxsr=%d sse=%d sse2=%d htt=%d\n",
	       bit(d, 0), bit(d, 4), bit(d, 5), bit(d, 6), bit(d, 9), bit(d, 11), bit(d, 12), bit(d, 13),
	       bit(d, 14), bit(d, 15), bit(d, 16), bit(d, 17), bit(d, 19), bit(d, 23), bit(d, 24), bit(d, 25),
	       bit(d, 26), bit(d, 28));

	show(7, 0);
	cpuid(7, 0, &a, &b, &c, &d);
	printf("  leaf7/0 EBX: fsgsbase=%d tsc_adjust=%d bmi1=%d hle=%d avx2=%d smep=%d bmi2=%d erms=%d "
	       "invpcid=%d rtm=%d rdtm=%d rdta=%d smap=%d rdseed=%d adx=%d clflushopt=%d clwb=%d sha=%d\n",
	       bit(b, 0), bit(b, 1), bit(b, 3), bit(b, 4), bit(b, 5), bit(b, 7), bit(b, 8), bit(b, 9),
	       bit(b, 10), bit(b, 11), bit(b, 12), bit(b, 15), bit(b, 20), bit(b, 18), bit(b, 19), bit(b, 23),
	       bit(b, 24), bit(b, 29));
	printf("  leaf7/0 ECX: prefetchwt1=%d umip=%d pku=%d ospke=%d waitpkg=%d cet_ss=%d gfni=%d vaes=%d "
	       "la57=%d rdpid=%d movdiri=%d movdir64b=%d\n",
	       bit(c, 0), bit(c, 2), bit(c, 3), bit(c, 4), bit(c, 5), bit(c, 7), bit(c, 8), bit(c, 9),
	       bit(c, 16), bit(c, 22), bit(c, 27), bit(c, 28));
	printf("  leaf7/0 EDX: md_clear=%d ibt=%d avx512_4vnniw=%d avx512_4fmaps=%d\n",
	       bit(d, 10), bit(d, 20), bit(d, 2), bit(d, 3));
	show(7, 1);

	show(0xD, 0);
	show(0xD, 1);

	cpuid(0x80000000u, 0, &maxExt, &b, &c, &d);
	printf("max ext leaf  %08lx\n", (unsigned long)maxExt);
	if (maxExt >= 0x80000001u) {
		show(0x80000001u, 0);
		cpuid(0x80000001u, 0, &a, &b, &c, &d);
		printf("  80000001 ECX: lahf_sahf=%d prefetchw=%d\n", bit(c, 0), bit(c, 8));
		printf("  80000001 EDX: nx=%d mmxext=%d ffxsr=%d 1gpages=%d rdtscp=%d lm=%d 3dnowext=%d 3dnow=%d\n",
		       bit(d, 20), bit(d, 22), bit(d, 25), bit(d, 26), bit(d, 27), bit(d, 29), bit(d, 30), bit(d, 31));
	}
	if (maxExt >= 0x80000007u) {
		show(0x80000007u, 0);
	}
	if (maxExt >= 0x80000008u) {
		show(0x80000008u, 0);
	}
	return 0;
}
