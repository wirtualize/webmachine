/*
 * verifytrust.exe — run Windows' own Authenticode verifier on a file.
 *
 * bootmgr rejects partition-loaded OS loaders with 0xc0000428 under v64 while
 * the same 19044 winload boots from a ramdisk. If WinVerifyTrust also fails
 * on stock Microsoft files here, the emulator's trust/crypto path is the
 * problem; if it succeeds, bootmgr is applying a policy the emulator cannot
 * satisfy.
 *
 * Usage: verifytrust.exe <file>
 * Prints the WinVerifyTrust status as 0x%08lx (0 = trusted) and the path.
 *
 * Build:
 *   zig cc -target x86_64-windows-gnu -O2 -o verifytrust.exe verifytrust.c \
 *       -lwintrust -lcrypt32
 */

#include <windows.h>
#include <wintrust.h>
#include <softpub.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv)
{
    WCHAR path[MAX_PATH];
    WINTRUST_FILE_INFO fileInfo;
    WINTRUST_DATA data;
    GUID policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    LONG status;

    if (argc != 2)
    {
        fprintf(stderr, "usage: verifytrust.exe <file>\n");
        return 2;
    }
    if (!MultiByteToWideChar(CP_ACP, 0, argv[1], -1, path, MAX_PATH))
    {
        fprintf(stderr, "cannot convert path\n");
        return 1;
    }
    memset(&fileInfo, 0, sizeof(fileInfo));
    fileInfo.cbStruct = sizeof(fileInfo);
    fileInfo.pcwszFilePath = path;

    memset(&data, 0, sizeof(data));
    data.cbStruct = sizeof(data);
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_NONE;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.pFile = &fileInfo;
    data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    status = WinVerifyTrust(NULL, &policy, &data);
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(NULL, &policy, &data);

    printf("0x%08lx  %s\n", (unsigned long)status, argv[1]);
    return status == ERROR_SUCCESS ? 0 : 1;
}
