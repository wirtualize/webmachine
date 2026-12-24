# The kernel under the tests inside v64: a multiboot image that enters long
# mode, maps the addresses of native/layout.h for CPL3, records exceptions and
# runs the slots once per pass, for as many rounds as the host asks.
#include "../native/layout.h"
#define PML4        0x200000
#define PDPT_LOW    0x201000
#define PD_LOW      0x202000
#define PT_USER     0x203000   /* 0x01000000-0x011fffff in 4 KiB pages */
#define PDPT_HIGH   0x204000
#define PD_HIGH     0x205000
#define PT_HIGH     0x206000
#define TABLES_END  0x207000
#define KERNEL_STACK 0x3f0000
    .intel_syntax noprefix
    .text
    .globl start
    .code32
image_start:
    .long 0x1BADB002, 0x10000, -(0x1BADB002 + 0x10000)
    .long image_start, image_start, image_end, image_end, start
start:
    cli
    cld
    lgdt [gdtr]
    ljmp 0x08, offset protected
protected:
    mov ax, 0x10
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov esp, KERNEL_STACK
    # no interrupt source: RFLAGS.IF is set in the tests, as in a process
    mov al, 0xff
    out 0x21, al
    out 0xa1, al
    mov edi, PML4
    mov ecx, (TABLES_END - PML4) / 4
    xor eax, eax
    rep stosd
    mov dword ptr [PML4], PDPT_LOW + 7
    mov dword ptr [PDPT_LOW], PD_LOW + 7
    # 0-16 MiB supervisor, 16-18 MiB in 4 KiB pages, 32-96 MiB user (2 MiB pages)
    mov edi, PD_LOW
    mov eax, 0x83
    mov ecx, 8
1:  mov [edi], eax
    add eax, 0x200000
    add edi, 8
    loop 1b
    mov dword ptr [PD_LOW + 8 * 8], PT_USER + 7
    mov edi, PD_LOW + 16 * 8
    mov eax, INPUT_BASE + 0x87
    mov ecx, 32
1:  mov [edi], eax
    add eax, 0x200000
    add edi, 8
    loop 1b
#define PTE(address) (PT_USER + (((address) - 0x01000000) >> 12) * 8)
    mov dword ptr [PTE(COMMON_BASE)], COMMON_BASE + 5
    mov edi, PTE(SCRATCH_BASE)
    mov eax, SCRATCH_BASE + 7
    mov ecx, SCRATCH_SIZE / 4096
1:  mov [edi], eax
    add eax, 0x1000
    add edi, 8
    loop 1b
    mov dword ptr [PTE(WINDOW_LOW)], WINDOW_LOW + 7
    mov dword ptr [PTE(WINDOW_LOW + 4096)], WINDOW_LOW + 4096 + 7
    mov edi, PTE(CODE_BASE)
    mov eax, CODE_BASE + 5
    mov ecx, CODE_SIZE / 4096
1:  mov [edi], eax
    add eax, 0x1000
    add edi, 8
    loop 1b
    # the high alias of the window
    mov dword ptr [PML4 + ((WINDOW_HIGH >> 39) & 511) * 8], PDPT_HIGH + 7
    mov dword ptr [PDPT_HIGH + ((WINDOW_HIGH >> 30) & 511) * 8], PD_HIGH + 7
    mov dword ptr [PD_HIGH + ((WINDOW_HIGH >> 21) & 511) * 8], PT_HIGH + 7
    mov dword ptr [PT_HIGH + ((WINDOW_HIGH >> 12) & 511) * 8], WINDOW_LOW + 7
    mov dword ptr [PT_HIGH + (((WINDOW_HIGH >> 12) & 511) + 1) * 8], WINDOW_LOW + 4096 + 7

    mov eax, cr4
    or eax, (1 << 5) | (1 << 9) | (1 << 10) | (1 << 18)   # PAE OSFXSR OSXMMEXCPT OSXSAVE
    mov cr4, eax
    mov eax, PML4
    mov cr3, eax
    mov ecx, 0xC0000080
    rdmsr
    or eax, 0x900                                          # LME NXE
    wrmsr
    mov eax, cr0
    and eax, ~((1 << 2) | (1 << 3))                        # EM TS
    or eax, 0x80010023 | (1 << 18)                         # PG WP NE MP PE, AM as Linux
    mov cr0, eax
    ljmp 0x18, offset long_mode

    .code64
long_mode:
    mov ax, 0x10
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov esp, KERNEL_STACK
    xor ecx, ecx
    xor edx, edx
    mov eax, 7
    xsetbv
    # IDT: 32 exceptions and INT 0x81 (DPL 3)
    lea rsi, [rip + stubs]
    lea rdi, [rip + idt]
    xor ecx, ecx
1:  mov rax, rsi
    mov [rdi], ax
    mov word ptr [rdi + 2], 0x18
    mov word ptr [rdi + 4], 0x8E00
    shr rax, 16
    mov [rdi + 6], ax
    add rsi, 16
    add rdi, 16
    inc ecx
    cmp ecx, 32
    jne 1b
    lea rax, [rip + pass_done]
    lea rdi, [rip + idt + 0x81 * 16]
    mov [rdi], ax
    mov word ptr [rdi + 2], 0x18
    mov word ptr [rdi + 4], 0xEE00
    shr rax, 16
    mov [rdi + 6], ax
    lidt [rip + idtr]
    lea rax, [rip + tss]
    lea rdi, [rip + gdt + 0x30]
    mov [rdi + 2], ax
    shr rax, 16
    mov [rdi + 4], al
    mov [rdi + 7], ah
    mov ax, 0x30
    ltr ax
    mov ecx, 0xC0000101                                    # GS base
    mov rax, WINDOW_HIGH
    mov rdx, rax
    shr rdx, 32
    wrmsr
    mov qword ptr [EXIT_PTR], COMMON_BASE + 48
    mov dword ptr [CTL_STATUS], STATUS_READY
    xor ebx, ebx
wait_go:
    out 0xf4, al                                           # the host stops this slice (lib/v64.mjs)
    cmp [CTL_GO], ebx
    je wait_go
    mov ebx, [CTL_GO]
    mov [rip + round], ebx
    mov eax, [CTL_PASSES]
    mov [CTL_LEFT], eax
    mov qword ptr [PASS_BASE], INPUT_BASE
enter_user:
    mov rsp, KERNEL_STACK
    push 0x2b                                              # SS
    push STACK_TOP
    push 0x202
    push 0x23                                              # CS
    push CODE_BASE
    iretq

pass_done:
    mov eax, [CTL_PASS_SIZE]
    add [PASS_BASE], rax
    dec dword ptr [CTL_LEFT]
    jnz enter_user
    mov dword ptr [CTL_STATUS], STATUS_DONE
    mov ebx, [rip + round]
    jmp wait_go

    .balign 16
stubs:
    .set vector, 0
    .rept 32
    .balign 16
    .if (vector == 8) || ((vector >= 10) && (vector <= 14)) || (vector == 17) || (vector == 21)
    .else
    push 0
    .endif
    push vector
    jmp exception
    .set vector, vector + 1
    .endr

# [rsp]: vector, error code, RIP, CS, RFLAGS, RSP, SS
exception:
    push r15
    mov r15, [CUR]
    lea r15, [r15 + OUTPUT_DELTA]
    mov [r15 + 0], rax
    mov [r15 + 8], rcx
    mov [r15 + 16], rdx
    mov [r15 + 24], rbx
    mov [r15 + 40], rbp
    mov [r15 + 48], rsi
    mov [r15 + 56], rdi
    mov [r15 + 64], r8
    mov [r15 + 72], r9
    mov [r15 + 80], r10
    mov [r15 + 88], r11
    mov [r15 + 96], r12
    mov [r15 + 104], r13
    mov [r15 + 112], r14
    pop rax
    mov [r15 + 120], rax
    pop rax
    mov [r15 + REC_VECTOR], eax
    mov rdx, cr2
    cmp eax, 14
    mov ecx, 0
    cmovne rdx, rcx
    mov [r15 + REC_CR2], rdx
    pop rax
    mov [r15 + REC_ERROR], eax
    mov rax, [rsp]
    mov [r15 + REC_RIP], rax
    mov rax, [rsp + 16]
    mov [r15 + REC_RFLAGS], rax
    mov rax, [rsp + 24]
    mov [r15 + 32], rax
    test byte ptr [rsp + 8], 3
    jz kernel_fault
    mov rsp, KERNEL_STACK
    push 0x2b
    push STACK_TOP
    push 0x202
    push 0x23
    push COMMON_BASE + 32
    iretq
kernel_fault:
    mov dword ptr [CTL_STATUS], 0x4b464c54
    hlt
    jmp kernel_fault

    .balign 16
gdt:
    .quad 0
    .quad 0x00CF9A000000FFFF    # 08 32-bit code
    .quad 0x00CF92000000FFFF    # 10 data
    .quad 0x00AF9A000000FFFF    # 18 64-bit code
    .quad 0x00AFFA000000FFFF    # 20 user 64-bit code
    .quad 0x00CFF2000000FFFF    # 28 user data
    .quad 0x0000890000000067    # 30 TSS
    .quad 0
gdtr:
    .word . - gdt - 1
    .long gdt
    .balign 8
idtr:
    .word 256 * 16 - 1
    .quad idt
round: .long 0
    .balign 16
tss:
    .long 0
    .quad KERNEL_STACK
    .fill 92, 1, 0
    .balign 16
idt:
    .fill 256 * 16, 1, 0
image_end:
    .section .note.GNU-stack,"",@progbits
