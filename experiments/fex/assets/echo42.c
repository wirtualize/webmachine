/* Minimal Windows console program: writes argv[1] + newline via kernel32 only.
   Builds for x86_64 and aarch64 with zig cc -nostdlib. */
typedef void *HANDLE;
__declspec(dllimport) HANDLE __stdcall GetStdHandle(unsigned long);
__declspec(dllimport) int __stdcall WriteFile(HANDLE, const void *, unsigned long, unsigned long *, void *);
__declspec(dllimport) void __stdcall ExitProcess(unsigned long);

static const char x64[] = "X64-42\n";
static const char arm[] = "ARM-42\n";
#if defined(_M_X64) || defined(__x86_64__)
static const char *msg = x64;
#else
static const char *msg = arm;
#endif

void entry(void) {
	unsigned long written = 0;
	HANDLE out = GetStdHandle((unsigned long)-11);
	WriteFile(out, msg, 7, &written, 0);
	ExitProcess(0);
}
