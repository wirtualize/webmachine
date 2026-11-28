/* Minimal 32-bit Windows console program: writes "X86-32\n" via kernel32 only.
   Built for i686 with zig cc -target x86-windows-gnu -nostdlib. */
typedef void *HANDLE;
__declspec(dllimport) HANDLE __stdcall GetStdHandle(unsigned long);
__declspec(dllimport) int __stdcall WriteFile(HANDLE, const void *, unsigned long, unsigned long *, void *);
__declspec(dllimport) void __stdcall ExitProcess(unsigned long);

static const char msg[] = "X86-32\n";

void entry(void) {
	unsigned long written = 0;
	HANDLE out = GetStdHandle((unsigned long)-11);
	WriteFile(out, msg, 7, &written, 0);
	ExitProcess(0);
}
