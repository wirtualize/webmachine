/* Runs a batch of instruction tests on the host CPU.
 *
 *     harness common.bin batch.in batch.out
 *
 * batch.in:  u32 magic, slots, passes, code bytes; the code; then
 *            slots * passes input records.
 * batch.out: slots * passes output records; then the two window pages, so a
 *            store outside the recorded windows is seen too.
 *
 * Exceptions are taken from the signal's machine context: the hardware's own
 * vector, error code, RIP and CR2. */
#define _GNU_SOURCE
#include <asm/prctl.h>
#include <errno.h>
#include <fcntl.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <ucontext.h>
#include <unistd.h>
#include "layout.h"

#define BATCH_MAGIC 0x46464944u
#define U64(address) (*(volatile uint64_t *)(uintptr_t)(address))

static sigjmp_buf done;
static uint8_t signal_stack[65536] __attribute__((aligned(64)));

static void fail(const char *what)
{
    fprintf(stderr, "harness: %s: %s\n", what, strerror(errno));
    exit(1);
}

static void *map(uint64_t address, size_t size, int protection, int fd)
{
    int flags = MAP_FIXED_NOREPLACE | (fd < 0 ? MAP_PRIVATE | MAP_ANONYMOUS : MAP_SHARED);
    void *result = mmap((void *)address, size, protection, flags, fd, 0);
    if(result != (void *)address) fail("mmap");
    return result;
}

static void read_all(int fd, void *to, size_t size)
{
    for(size_t at = 0; at < size;)
    {
        ssize_t n = read(fd, (char *)to + at, size - at);
        if(n <= 0) fail("read");
        at += n;
    }
}
static void write_all(int fd, const void *from, size_t size)
{
    for(size_t at = 0; at < size;)
    {
        ssize_t n = write(fd, (const char *)from + at, size - at);
        if(n <= 0) fail("write");
        at += n;
    }
}

static void on_signal(int number, siginfo_t *info, void *context)
{
    (void)info;
    greg_t *g = ((ucontext_t *)context)->uc_mcontext.gregs;
    uint64_t rip = g[REG_RIP];
    if(rip < CODE_BASE || rip >= CODE_BASE + CODE_SIZE)
    {
        char text[128];
        int n = snprintf(text, sizeof text, "harness: signal %d outside the test code, rip %lx cr2 %lx\n",
            number, (long)rip, (long)g[REG_CR2]);
        if(write(2, text, n) < 0) {}
        _exit(3);
    }
    static const int order[16] = { REG_RAX, REG_RCX, REG_RDX, REG_RBX, REG_RSP, REG_RBP, REG_RSI, REG_RDI,
        REG_R8, REG_R9, REG_R10, REG_R11, REG_R12, REG_R13, REG_R14, REG_R15 };
    uint8_t *out = (uint8_t *)(U64(CUR) + OUTPUT_DELTA);
    for(int i = 0; i < 16; i++) ((uint64_t *)out)[i] = g[order[i]];
    *(uint64_t *)(out + REC_RFLAGS) = g[REG_EFL];
    *(uint32_t *)(out + REC_VECTOR) = g[REG_TRAPNO];
    *(uint32_t *)(out + REC_ERROR) = g[REG_ERR];
    *(uint64_t *)(out + REC_RIP) = rip;
    *(uint64_t *)(out + REC_CR2) = g[REG_TRAPNO] == 14 ? g[REG_CR2] : 0;
    g[REG_RIP] = COMMON_BASE + 32;
    g[REG_RSP] = STACK_TOP;
    g[REG_EFL] = 0x202;
}

static void pass_done(void) { siglongjmp(done, 1); }

int main(int argc, char **argv)
{
    if(argc != 4) { fprintf(stderr, "usage: harness common.bin batch.in batch.out\n"); return 2; }
    uint8_t *common = map(COMMON_BASE, 4096, PROT_READ | PROT_WRITE, -1);
    int fd = open(argv[1], O_RDONLY);
    if(fd < 0) fail(argv[1]);
    if(read(fd, common, 4096) <= 0) fail("common.bin");
    close(fd);
    map(SCRATCH_BASE, SCRATCH_SIZE, PROT_READ | PROT_WRITE, -1);
    int window = memfd_create("window", 0);
    if(window < 0 || ftruncate(window, WINDOW_SIZE)) fail("memfd");
    /* reserve the pages around the windows, so nothing else is mapped there */
    map(WINDOW_LOW - 4096, 4096, PROT_NONE, -1);
    uint8_t *low = map(WINDOW_LOW, WINDOW_SIZE, PROT_READ | PROT_WRITE, window);
    map(WINDOW_LOW + WINDOW_SIZE, 4096, PROT_NONE, -1);
    map(WINDOW_HIGH - 4096, 4096, PROT_NONE, -1);
    map(WINDOW_HIGH, WINDOW_SIZE, PROT_READ | PROT_WRITE, window);
    map(WINDOW_HIGH + WINDOW_SIZE, 4096, PROT_NONE, -1);
    uint8_t *code = map(CODE_BASE, CODE_SIZE, PROT_READ | PROT_WRITE, -1);
    uint8_t *input = map(INPUT_BASE, AREA_SIZE, PROT_READ | PROT_WRITE, -1);
    uint8_t *output = map(OUTPUT_BASE, AREA_SIZE, PROT_READ | PROT_WRITE, -1);

    fd = open(argv[2], O_RDONLY);
    if(fd < 0) fail(argv[2]);
    uint32_t header[4];
    read_all(fd, header, sizeof header);
    uint64_t size = (uint64_t)header[1] * header[2] * RECORD_SIZE;
    if(header[0] != BATCH_MAGIC || header[3] > CODE_SIZE || size > AREA_SIZE) { fprintf(stderr, "harness: bad batch\n"); return 2; }
    read_all(fd, code, header[3]);
    read_all(fd, input, size);
    close(fd);
    memset(low, 0x5A, WINDOW_SIZE);
    if(mprotect(common, 4096, PROT_READ | PROT_EXEC) || mprotect(code, CODE_SIZE, PROT_READ | PROT_EXEC)) fail("mprotect");

    stack_t alternate = { .ss_sp = signal_stack, .ss_size = sizeof signal_stack };
    if(sigaltstack(&alternate, 0)) fail("sigaltstack");
    struct sigaction action = { .sa_sigaction = on_signal, .sa_flags = SA_SIGINFO | SA_ONSTACK };
    static const int signals[] = { SIGFPE, SIGSEGV, SIGILL, SIGBUS, SIGTRAP };
    for(unsigned i = 0; i < sizeof signals / sizeof *signals; i++) if(sigaction(signals[i], &action, 0)) fail("sigaction");
    if(syscall(SYS_arch_prctl, ARCH_SET_GS, (unsigned long)WINDOW_HIGH)) fail("arch_prctl");
    U64(EXIT_PTR) = (uintptr_t)pass_done;
    alarm(60);

    for(volatile uint32_t pass = 0; pass < header[2]; pass++)
    {
        U64(PASS_BASE) = INPUT_BASE + (uint64_t)pass * header[1] * RECORD_SIZE;
        if(!sigsetjmp(done, 1))
        {
            __asm__ volatile("mov %0, %%rsp; jmp *%1" :: "r"((uint64_t)STACK_TOP), "r"((uint64_t)CODE_BASE));
        }
        __asm__ volatile("fninit; ldmxcsr %0; vzeroupper" :: "m"((uint32_t){ 0x1F80 }));
    }

    fd = open(argv[3], O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if(fd < 0) fail(argv[3]);
    write_all(fd, output, size);
    write_all(fd, low, WINDOW_SIZE);
    if(close(fd)) fail("close");
    return 0;
}
