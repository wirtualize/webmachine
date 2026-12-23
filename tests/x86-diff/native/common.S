# The user-mode runner. The same assembled bytes run natively and in v64.
#
# A slot (lib/batch.mjs) is
#     mov r15d, record offset ; call common_load
#     mov rsp, [r15+32] ; mov r15, [r15+120]
#     <tested bytes>
#     mov [SAVE_RSP], rsp ; mov esp, STACK_TOP ; call common_save
#     jmp next slot
# so every register, including RSP and R15, holds a generated value and no
# instruction between the load and the save changes a flag.
#include "layout.h"
    .intel_syntax noprefix
    .text
    .globl common_start
common_start:
    jmp common_load             # +0
    .balign 16
    jmp common_save             # +16
    .balign 16
    jmp common_fault            # +32
    .balign 16
    int 0x81                    # +48: where EXIT_PTR points inside v64
    .balign 16

common_load:
    add r15, [PASS_BASE]
    mov [CUR], r15
    lea rsi, [r15 + REC_WIN_A]
    mov edi, WINDOW_LOW + WIN_A_OFFSET
    mov ecx, WIN_A_SIZE / 8
    rep movsq
    mov edi, WINDOW_LOW + WIN_B_OFFSET
    mov ecx, WIN_B_SIZE / 8
    rep movsq
    mov eax, 7
    xor edx, edx
    xrstor64 [r15 + REC_XSAVE]
    push qword ptr [r15 + REC_RFLAGS]
    popfq
    mov rax, [r15 + 0]
    mov rcx, [r15 + 8]
    mov rdx, [r15 + 16]
    mov rbx, [r15 + 24]
    mov rbp, [r15 + 40]
    mov rsi, [r15 + 48]
    mov rdi, [r15 + 56]
    mov r8,  [r15 + 64]
    mov r9,  [r15 + 72]
    mov r10, [r15 + 80]
    mov r11, [r15 + 88]
    mov r12, [r15 + 96]
    mov r13, [r15 + 104]
    mov r14, [r15 + 112]
    ret

common_save:
    pushfq
    mov [SAVE_R15], r15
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
    mov rax, [SAVE_RSP]
    mov [r15 + 32], rax
    mov rax, [SAVE_R15]
    mov [r15 + 120], rax
    pop qword ptr [r15 + REC_RFLAGS]
    mov dword ptr [r15 + REC_VECTOR], -1
    call save_tail
    ret

# Entered from the exception handler with the faulting FP state intact; the
# handler has already stored the registers, RFLAGS and the fault itself.
common_fault:
    mov r15, [CUR]
    lea r15, [r15 + OUTPUT_DELTA]
    call save_tail
    mov r15, [CUR]
    jmp qword ptr [r15 + REC_NEXT]

save_tail:
    cld
    mov eax, 7
    xor edx, edx
    xsave64 [r15 + REC_XSAVE]
    mov esi, WINDOW_LOW + WIN_A_OFFSET
    lea rdi, [r15 + REC_WIN_A]
    mov ecx, WIN_A_SIZE / 8
    rep movsq
    mov esi, WINDOW_LOW + WIN_B_OFFSET
    mov ecx, WIN_B_SIZE / 8
    rep movsq
    ret
    .section .note.GNU-stack,"",@progbits
