/*
 * hash256.exe — SHA-256 of a file, for WinPE diagnostics.
 *
 * The trimmed tiny10 WinPE has no certutil/powershell, so a preloaded disk
 * cannot be checked from inside the guest. This tool is self-contained: its
 * own SHA-256 implementation and only kernel32 file APIs.
 *
 * Usage: hash256.exe <file>
 * Prints the lowercase hex digest and the byte count.
 *
 * Build (zig bundles the mingw target, no MSVC needed):
 *   zig cc -target x86_64-windows-gnu -O2 -o hash256.exe hash256.c
 */

#include <windows.h>
#include <stdint.h>
#include <stdio.h>

typedef struct
{
    uint32_t state[8];
    uint64_t bitlen;
    uint8_t data[64];
    uint32_t datalen;
} Sha256;

static const uint32_t K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

static uint32_t rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32 - n)); }

static void sha256_transform(Sha256 *ctx, const uint8_t *data)
{
    uint32_t a, b, c, d, e, f, g, h, t1, t2, m[64];
    int i, j;
    for (i = 0, j = 0; i < 16; i++, j += 4)
        m[i] = ((uint32_t)data[j] << 24) | ((uint32_t)data[j + 1] << 16) | ((uint32_t)data[j + 2] << 8) | data[j + 3];
    for (; i < 64; i++)
        m[i] = (rotr(m[i - 2], 17) ^ rotr(m[i - 2], 19) ^ (m[i - 2] >> 10)) + m[i - 7] +
               (rotr(m[i - 15], 7) ^ rotr(m[i - 15], 18) ^ (m[i - 15] >> 3)) + m[i - 16];
    a = ctx->state[0]; b = ctx->state[1]; c = ctx->state[2]; d = ctx->state[3];
    e = ctx->state[4]; f = ctx->state[5]; g = ctx->state[6]; h = ctx->state[7];
    for (i = 0; i < 64; i++)
    {
        t1 = h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + m[i];
        t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
        h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    ctx->state[0] += a; ctx->state[1] += b; ctx->state[2] += c; ctx->state[3] += d;
    ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

static void sha256_init(Sha256 *ctx)
{
    ctx->datalen = 0; ctx->bitlen = 0;
    ctx->state[0] = 0x6a09e667; ctx->state[1] = 0xbb67ae85; ctx->state[2] = 0x3c6ef372; ctx->state[3] = 0xa54ff53a;
    ctx->state[4] = 0x510e527f; ctx->state[5] = 0x9b05688c; ctx->state[6] = 0x1f83d9ab; ctx->state[7] = 0x5be0cd19;
}

static void sha256_update(Sha256 *ctx, const uint8_t *data, size_t len)
{
    size_t i;
    for (i = 0; i < len; i++)
    {
        ctx->data[ctx->datalen++] = data[i];
        if (ctx->datalen == 64)
        {
            sha256_transform(ctx, ctx->data);
            ctx->bitlen += 512;
            ctx->datalen = 0;
        }
    }
}

static void sha256_final(Sha256 *ctx, uint8_t *hash)
{
    uint32_t i = ctx->datalen;
    ctx->data[i++] = 0x80;
    if (i > 56)
    {
        while (i < 64) ctx->data[i++] = 0;
        sha256_transform(ctx, ctx->data);
        i = 0;
    }
    while (i < 56) ctx->data[i++] = 0;
    ctx->bitlen += (uint64_t)ctx->datalen * 8;
    for (i = 0; i < 8; i++)
        ctx->data[63 - i] = (uint8_t)(ctx->bitlen >> (i * 8));
    sha256_transform(ctx, ctx->data);
    for (i = 0; i < 4; i++)
    {
        int j;
        for (j = 0; j < 8; j++)
            hash[i + 4 * j] = (uint8_t)(ctx->state[j] >> (24 - i * 8));
    }
}

int main(int argc, char **argv)
{
    Sha256 ctx;
    uint8_t buf[65536];
    uint8_t hash[32];
    DWORD got;
    uint64_t total = 0;
    int i;

    if (argc != 2)
    {
        fprintf(stderr, "usage: hash256.exe <file>\n");
        return 2;
    }
    HANDLE file = CreateFileA(argv[1], GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    if (file == INVALID_HANDLE_VALUE)
    {
        fprintf(stderr, "cannot open %s (error %lu)\n", argv[1], (unsigned long)GetLastError());
        return 1;
    }
    sha256_init(&ctx);
    while (ReadFile(file, buf, sizeof(buf), &got, NULL) && got > 0)
    {
        sha256_update(&ctx, buf, got);
        total += got;
    }
    CloseHandle(file);
    sha256_final(&ctx, hash);
    for (i = 0; i < 32; i++) printf("%02x", hash[i]);
    printf("  %llu bytes  %s\n", (unsigned long long)total, argv[1]);
    return 0;
}
