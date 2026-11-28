/*
 * d3d9probe.c — smallest byte-checked Direct3D 9 device proof for Wine.
 *
 * Creates an IDirect3D9 object and a HAL device on a 64x64 window, clears to a
 * known colour, draws one fixed-function triangle, presents, then reads the
 * backbuffer back through GetRenderTargetData/LockRect and prints the RGB
 * values of an inside and an outside pixel plus a hash of the whole frame.
 * With D3D9_LOCKABLE=1 it instead creates a lockable backbuffer and locks it
 * directly, which skips wined3d's GPU-to-sysmem blit (useful when that blit
 * applies an unwanted sRGB conversion).
 *
 * Built with mingw-w64 headers (zig cc -target x86_64-windows-gnu -ld3d9).
 * Console subsystem; imports KERNEL32.dll, msvcrt.dll and d3d9.dll.
 *
 * Exit code 0 only when every step succeeds and the readback matches the
 * expected clear colour outside the triangle. "D3D9-OK" is printed last.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d9.h>
#include <stdio.h>
#include <stdlib.h>

#define W 64
#define H 64
/* Clear colour: RGB(0, 0, 64) -> readback bytes B=64, G=0, R=0. */
#define CLEAR_R 0
#define CLEAR_G 0
#define CLEAR_B 64

static LRESULT CALLBACK wndproc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
	return DefWindowProcA(hwnd, msg, wp, lp);
}

int main(void) {
	WNDCLASSA wc;
	HWND hwnd;
	IDirect3D9 *d3d = NULL;
	IDirect3DDevice9 *dev = NULL;
	IDirect3DSurface9 *back = NULL, *sys = NULL;
	D3DPRESENT_PARAMETERS pp;
	D3DADAPTER_IDENTIFIER9 ident;
	D3DLOCKED_RECT locked;
	D3DCOLOR clear = D3DCOLOR_XRGB(CLEAR_R, CLEAR_G, CLEAR_B);
	const int lockable = getenv("D3D9_LOCKABLE") != NULL;
	HRESULT hr;
	int shown = 0;

	memset(&wc, 0, sizeof(wc));
	wc.lpfnWndProc = wndproc;
	wc.hInstance = GetModuleHandleA(NULL);
	wc.lpszClassName = "d3d9probe";
	if (!RegisterClassA(&wc)) {
		printf("FAIL RegisterClass %lu\n", (unsigned long)GetLastError());
		return 2;
	}
	hwnd = CreateWindowExA(0, "d3d9probe", "d3d9probe", WS_OVERLAPPEDWINDOW,
			       0, 0, W, H, NULL, NULL, wc.hInstance, NULL);
	if (!hwnd) {
		printf("FAIL CreateWindow %lu\n", (unsigned long)GetLastError());
		return 2;
	}

	d3d = Direct3DCreate9(D3D_SDK_VERSION);
	if (!d3d) {
		printf("FAIL Direct3DCreate9\n");
		return 3;
	}

	memset(&pp, 0, sizeof(pp));
	pp.Windowed = TRUE;
	/* COPY keeps the backbuffer contents readable after Present. DISCARD
	   makes them undefined, which showed up as an all-zero readback. */
	pp.SwapEffect = D3DSWAPEFFECT_COPY;
	pp.BackBufferFormat = D3DFMT_X8R8G8B8;
	pp.BackBufferWidth = W;
	pp.BackBufferHeight = H;
	pp.BackBufferCount = 1;
	pp.hDeviceWindow = hwnd;
	pp.PresentationInterval = D3DPRESENT_INTERVAL_IMMEDIATE;
	if (lockable) pp.Flags |= D3DPRESENTFLAG_LOCKABLE_BACKBUFFER;

	hr = IDirect3D9_CreateDevice(d3d, D3DADAPTER_DEFAULT, D3DDEVTYPE_HAL, hwnd,
				     D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &dev);
	if (FAILED(hr)) {
		printf("CreateDevice HAL swvp failed hr=0x%08lx; showing window and retrying\n",
		       (unsigned long)hr);
		ShowWindow(hwnd, SW_SHOW);
		shown = 1;
		hr = IDirect3D9_CreateDevice(d3d, D3DADAPTER_DEFAULT, D3DDEVTYPE_HAL, hwnd,
					     D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &dev);
	}
	if (FAILED(hr)) {
		printf("FAIL CreateDevice HAL hr=0x%08lx\n", (unsigned long)hr);
		IDirect3D9_Release(d3d);
		return 4;
	}
	printf("device=HAL swvp window=%s\n", shown ? "shown" : "hidden");

	memset(&ident, 0, sizeof(ident));
	hr = IDirect3D9_GetAdapterIdentifier(d3d, D3DADAPTER_DEFAULT, 0, &ident);
	if (SUCCEEDED(hr)) {
		printf("adapter=%s\n", ident.Description);
		printf("vendor=0x%04x device=0x%04x driver=%lu.%lu.%lu.%lu\n",
		       (unsigned)ident.VendorId, (unsigned)ident.DeviceId,
		       (unsigned long)HIWORD(ident.DriverVersion.HighPart),
		       (unsigned long)LOWORD(ident.DriverVersion.HighPart),
		       (unsigned long)HIWORD(ident.DriverVersion.LowPart),
		       (unsigned long)LOWORD(ident.DriverVersion.LowPart));
	} else {
		printf("adapter query failed hr=0x%08lx\n", (unsigned long)hr);
	}

	hr = IDirect3DDevice9_Clear(dev, 0, NULL, D3DCLEAR_TARGET, clear, 1.0f, 0);
	if (FAILED(hr)) {
		printf("FAIL Clear hr=0x%08lx\n", (unsigned long)hr);
		return 5;
	}
	if (FAILED(IDirect3DDevice9_BeginScene(dev))) {
		printf("FAIL BeginScene\n");
		return 5;
	}
	{
		struct { float x, y, z, rhw; D3DCOLOR color; } tri[3] = {
			{ 0.0f,  0.0f, 0.0f, 1.0f, D3DCOLOR_XRGB(255, 0, 0) },
			{ (float)W, 0.0f, 0.0f, 1.0f, D3DCOLOR_XRGB(0, 255, 0) },
			{ 0.0f, (float)H, 0.0f, 1.0f, D3DCOLOR_XRGB(0, 0, 255) },
		};
		hr = IDirect3DDevice9_SetFVF(dev, D3DFVF_XYZRHW | D3DFVF_DIFFUSE);
		if (SUCCEEDED(hr))
			hr = IDirect3DDevice9_DrawPrimitiveUP(dev, D3DPT_TRIANGLELIST, 1, tri,
							      sizeof(tri[0]));
	}
	IDirect3DDevice9_EndScene(dev);
	if (FAILED(hr)) {
		printf("FAIL DrawPrimitiveUP hr=0x%08lx\n", (unsigned long)hr);
		return 6;
	}

	hr = IDirect3DDevice9_Present(dev, NULL, NULL, NULL, NULL);
	printf("present hr=0x%08lx\n", (unsigned long)hr);
	if (FAILED(hr)) return 7;

	if (lockable) {
		printf("readback=backbuffer\n");
		hr = IDirect3DDevice9_GetBackBuffer(dev, 0, 0, D3DBACKBUFFER_TYPE_MONO, &back);
		if (FAILED(hr)) {
			printf("FAIL GetBackBuffer hr=0x%08lx\n", (unsigned long)hr);
			return 8;
		}
		memset(&locked, 0, sizeof(locked));
		hr = IDirect3DSurface9_LockRect(back, &locked, NULL, D3DLOCK_READONLY);
		if (FAILED(hr)) {
			printf("FAIL LockRect backbuffer hr=0x%08lx\n", (unsigned long)hr);
			return 10;
		}
	} else {
		printf("readback=sysmem-blit\n");
		hr = IDirect3DDevice9_GetRenderTarget(dev, 0, &back);
		if (FAILED(hr)) {
			printf("FAIL GetRenderTarget hr=0x%08lx\n", (unsigned long)hr);
			return 8;
		}
		hr = IDirect3DDevice9_CreateOffscreenPlainSurface(dev, W, H, D3DFMT_X8R8G8B8,
								  D3DPOOL_SYSTEMMEM, &sys, NULL);
		if (FAILED(hr)) {
			printf("FAIL CreateOffscreenPlainSurface hr=0x%08lx\n", (unsigned long)hr);
			return 8;
		}
		hr = IDirect3DDevice9_GetRenderTargetData(dev, back, sys);
		if (FAILED(hr)) {
			printf("FAIL GetRenderTargetData hr=0x%08lx\n", (unsigned long)hr);
			return 9;
		}
		memset(&locked, 0, sizeof(locked));
		hr = IDirect3DSurface9_LockRect(sys, &locked, NULL, D3DLOCK_READONLY);
		if (FAILED(hr)) {
			printf("FAIL LockRect hr=0x%08lx\n", (unsigned long)hr);
			return 10;
		}
	}

	{
		const unsigned char *base = (const unsigned char *)locked.pBits;
		unsigned int hash = 2166136261u;
		/* Inside the triangle (upper-left) and clearly outside it. */
		const int ix = 8, iy = 8, ox = 60, oy = 60;
		const unsigned char *pi = base + iy * locked.Pitch + ix * 4;
		const unsigned char *po = base + oy * locked.Pitch + ox * 4;
		unsigned int nonzero = 0;
		for (int y = 0; y < H; y++) {
			const unsigned char *row = base + y * locked.Pitch;
			for (int x = 0; x < W; x++) {
				const unsigned char *p = row + x * 4;
				if (p[0] || p[1] || p[2]) nonzero++;
				hash ^= p[0]; hash *= 16777619u;
				hash ^= p[1]; hash *= 16777619u;
				hash ^= p[2]; hash *= 16777619u;
			}
		}
		printf("inside=%u,%u,%u outside=%u,%u,%u\n",
		       pi[2], pi[1], pi[0], po[2], po[1], po[0]);
		printf("nonzero=%u/%u pitch=%ld fnv1a32=%08x\n",
		       nonzero, (unsigned)(W * H), (long)locked.Pitch, hash);

		/* Copy the verdict before UnlockRect invalidates the mapped pointer. */
		{
			const int outside_ok = po[0] == CLEAR_B && po[1] == CLEAR_G && po[2] == CLEAR_R;
			const int inside_differs = !(pi[0] == po[0] && pi[1] == po[1] && pi[2] == po[2]);

			IDirect3DSurface9_UnlockRect(lockable ? back : sys);
			if (sys) IDirect3DSurface9_Release(sys);
			IDirect3DSurface9_Release(back);
			IDirect3DDevice9_Release(dev);
			IDirect3D9_Release(d3d);
			DestroyWindow(hwnd);
			UnregisterClassA("d3d9probe", wc.hInstance);

			if (!outside_ok) {
				printf("FAIL outside pixel is not the clear colour\n");
				return 11;
			}
			if (!inside_differs) {
				printf("FAIL inside pixel equals clear colour (triangle missing)\n");
				return 12;
			}
			if (nonzero == 0) {
				printf("FAIL frame is blank\n");
				return 13;
			}
			printf("D3D9-OK\n");
			return 0;
		}
	}
}
