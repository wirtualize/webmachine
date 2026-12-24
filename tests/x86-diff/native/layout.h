/* Addresses shared by the native harness, the guest kernel and the user-mode
 * runner. lib/layout.mjs parses this file, so there is one definition. */
#define COMMON_BASE   0x01000000  /* runner code (common.S), user RX */
#define SCRATCH_BASE  0x01010000  /* runner data and stack, user RW */
#define SCRATCH_SIZE  0x00004000
#define PASS_BASE     0x01010000  /* address of the first input record of this pass */
#define CUR           0x01010008  /* the running case's input record */
#define SAVE_RSP      0x01010010
#define SAVE_R15      0x01010018
#define EXIT_PTR      0x01010020  /* where the last slot jumps */
#define GS_BASE_VALUE 0x01010028  /* the GS base both sides load */
#define STACK_TOP     0x01013f00
#define WINDOW_LOW    0x01021000  /* two RW pages; the pages around them are absent */
#define WINDOW_HIGH   0x7a5adead1000  /* the same two physical pages again */
#define WINDOW_SIZE   0x2000
#define WIN_A_OFFSET  0x0f80      /* 256 bytes across the page boundary */
#define WIN_A_SIZE    256
#define WIN_B_OFFSET  0x1fc0      /* the last 64 bytes before the absent page */
#define WIN_B_SIZE    64
#define CODE_BASE     0x01100000  /* test slots, user RX */
#define CODE_SIZE     0x00040000
#define SLOT_SIZE     128
#define TEST_OFFSET   19          /* of the tested bytes in a slot */
#define INPUT_BASE    0x02000000
#define OUTPUT_DELTA  0x02000000
#define OUTPUT_BASE   0x04000000
#define AREA_SIZE     0x02000000
#define RECORD_SIZE   1344
#define REC_RFLAGS    128
#define REC_NEXT      136         /* input: where a fault continues */
#define REC_VECTOR    136         /* output: exception vector, or ~0 */
#define REC_ERROR     140
#define REC_RIP       144
#define REC_CR2       152
#define REC_XSAVE     192
#define REC_WIN_A     1024
#define REC_WIN_B     1280
#define CONTROL_BASE  0x00300000  /* guest only */
#define CTL_STATUS    0x00300000
#define CTL_GO        0x00300004
#define CTL_PASSES    0x00300008
#define CTL_PASS_SIZE 0x0030000c
#define CTL_LEFT      0x00300010
#define STATUS_READY  0x52454459
#define STATUS_DONE   0x444f4e45
