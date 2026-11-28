/*
 * Minimal EGL surfaceless + GLES2 renderer for WebMachine's guest GL proof.
 *
 * Loads libEGL/libGLESv2 with dlopen so it needs no GL headers or stub
 * libraries at build time; it only needs libc and the guest's Mesa.
 * Draws a coloured triangle, reads the framebuffer back, prints the renderer
 * string, one pixel and an FNV-1a hash of all pixels, and writes a PPM.
 *
 * Build: zig cc -target aarch64-linux-gnu -O2 -o glframe glframe.c -ldl
 */
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef void *EGLDisplay;
typedef void *EGLConfig;
typedef void *EGLSurface;
typedef void *EGLContext;
typedef int32_t EGLint;
typedef unsigned int GLenum;
typedef unsigned int GLuint;
typedef int GLint;
typedef int GLsizei;
typedef unsigned char GLubyte;

#define EGL_DEFAULT_DISPLAY ((void *)0)
#define EGL_NO_DISPLAY ((EGLDisplay)0)
#define EGL_NO_CONTEXT ((EGLContext)0)
#define EGL_NO_SURFACE ((EGLSurface)0)
#define EGL_PLATFORM_SURFACELESS_MESA 0x31DD
#define EGL_SURFACE_TYPE 0x3033
#define EGL_PBUFFER_BIT 0x0001
#define EGL_RENDERABLE_TYPE 0x3040
#define EGL_OPENGL_ES2_BIT 0x0004
#define EGL_RED_SIZE 0x3024
#define EGL_GREEN_SIZE 0x3023
#define EGL_BLUE_SIZE 0x3022
#define EGL_ALPHA_SIZE 0x3021
#define EGL_NONE 0x3038
#define EGL_WIDTH 0x3057
#define EGL_HEIGHT 0x3056
#define EGL_OPENGL_ES_API 0x30A0
#define GL_VENDOR 0x1F00
#define GL_RENDERER 0x1F01
#define GL_VERSION 0x1F02
#define GL_COLOR_BUFFER_BIT 0x00004000
#define GL_RGBA 0x1908
#define GL_UNSIGNED_BYTE 0x1401
#define GL_TRIANGLES 0x0004
#define GL_VERTEX_SHADER 0x8B31
#define GL_FRAGMENT_SHADER 0x8B30
#define GL_COMPILE_STATUS 0x8B81
#define GL_LINK_STATUS 0x8B82
#define GL_FLOAT 0x1406

static void *sym(void *lib, const char *name) {
	void *p = dlsym(lib, name);
	if (!p) {
		fprintf(stderr, "glframe: missing symbol %s: %s\n", name, dlerror());
		exit(3);
	}
	return p;
}

int main(void) {
	const int W = 64, H = 64;
	void *egl = dlopen("libEGL.so.1", RTLD_NOW);
	if (!egl) egl = dlopen("libEGL.so", RTLD_NOW);
	if (!egl) {
		fprintf(stderr, "glframe: no libEGL: %s\n", dlerror());
		return 2;
	}
	void *gles = dlopen("libGLESv2.so.2", RTLD_NOW);
	if (!gles) gles = dlopen("libGLESv2.so", RTLD_NOW);
	if (!gles) {
		fprintf(stderr, "glframe: no libGLESv2: %s\n", dlerror());
		return 2;
	}

	EGLDisplay (*eglGetPlatformDisplay)(unsigned, void *, const EGLint *) =
		(EGLDisplay(*)(unsigned, void *, const EGLint *))dlsym(egl, "eglGetPlatformDisplay");
	EGLDisplay (*eglGetPlatformDisplayEXT)(unsigned, void *, const EGLint *) =
		(EGLDisplay(*)(unsigned, void *, const EGLint *))dlsym(egl, "eglGetPlatformDisplayEXT");
	EGLDisplay (*eglGetDisplay)(void *) = (EGLDisplay(*)(void *))sym(egl, "eglGetDisplay");
	unsigned (*eglInitialize)(EGLDisplay, EGLint *, EGLint *) =
		(unsigned(*)(EGLDisplay, EGLint *, EGLint *))sym(egl, "eglInitialize");
	unsigned (*eglChooseConfig)(EGLDisplay, const EGLint *, EGLConfig *, EGLint, EGLint *) =
		(unsigned(*)(EGLDisplay, const EGLint *, EGLConfig *, EGLint, EGLint *))sym(egl, "eglChooseConfig");
	EGLSurface (*eglCreatePbufferSurface)(EGLDisplay, EGLConfig, const EGLint *) =
		(EGLSurface(*)(EGLDisplay, EGLConfig, const EGLint *))sym(egl, "eglCreatePbufferSurface");
	unsigned (*eglBindAPI)(unsigned) = (unsigned(*)(unsigned))sym(egl, "eglBindAPI");
	EGLContext (*eglCreateContext)(EGLDisplay, EGLConfig, EGLContext, const EGLint *) =
		(EGLContext(*)(EGLDisplay, EGLConfig, EGLContext, const EGLint *))sym(egl, "eglCreateContext");
	unsigned (*eglMakeCurrent)(EGLDisplay, EGLSurface, EGLSurface, EGLContext) =
		(unsigned(*)(EGLDisplay, EGLSurface, EGLSurface, EGLContext))sym(egl, "eglMakeCurrent");
	EGLint (*eglGetError)(void) = (EGLint(*)(void))sym(egl, "eglGetError");
	const char *(*eglQueryString)(EGLDisplay, EGLint) = (const char *(*)(EGLDisplay, EGLint))sym(egl, "eglQueryString");

	EGLDisplay dpy = EGL_NO_DISPLAY;
	if (eglGetPlatformDisplay) dpy = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
	if (dpy == EGL_NO_DISPLAY && eglGetPlatformDisplayEXT)
		dpy = eglGetPlatformDisplayEXT(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
	printf("eglGetPlatformDisplay=%s eglGetPlatformDisplayEXT=%s\n", eglGetPlatformDisplay ? "yes" : "no",
		   eglGetPlatformDisplayEXT ? "yes" : "no");
	if (dpy == EGL_NO_DISPLAY) dpy = eglGetDisplay(EGL_DEFAULT_DISPLAY);
	EGLint major = 0, minor = 0;
	if (dpy == EGL_NO_DISPLAY || !eglInitialize(dpy, &major, &minor)) {
		fprintf(stderr, "glframe: eglInitialize on surfaceless failed: 0x%x\n", eglGetError());
		return 4;
	}
	printf("EGL %d.%d\n", major, minor);
	const char *client_apis = eglQueryString(dpy, 0x308D);
	printf("EGL client APIs: %s\n", client_apis ? client_apis : "(null)");

	const EGLint cfg_attr[] = {
		EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
		EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
		EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
		EGL_NONE,
	};
	EGLConfig cfg = NULL;
	EGLint n = 0;
	if (!eglChooseConfig(dpy, cfg_attr, &cfg, 1, &n) || n < 1) {
		fprintf(stderr, "glframe: eglChooseConfig failed: 0x%x (n=%d)\n", eglGetError(), n);
		return 5;
	}
	const EGLint pb_attr[] = {EGL_WIDTH, W, EGL_HEIGHT, H, EGL_NONE};
	EGLSurface surf = eglCreatePbufferSurface(dpy, cfg, pb_attr);
	if (surf == EGL_NO_SURFACE) {
		fprintf(stderr, "glframe: eglCreatePbufferSurface failed: 0x%x\n", eglGetError());
		return 5;
	}
	if (!eglBindAPI(EGL_OPENGL_ES_API)) {
		fprintf(stderr, "glframe: eglBindAPI failed: 0x%x\n", eglGetError());
		return 5;
	}
	const EGLint ctx_attr[] = {0x3098 /* EGL_CONTEXT_CLIENT_VERSION */, 2, EGL_NONE};
	EGLContext ctx = eglCreateContext(dpy, cfg, EGL_NO_CONTEXT, ctx_attr);
	if (ctx == EGL_NO_CONTEXT) {
		fprintf(stderr, "glframe: eglCreateContext failed: 0x%x\n", eglGetError());
		return 5;
	}
	if (!eglMakeCurrent(dpy, surf, surf, ctx)) {
		fprintf(stderr, "glframe: eglMakeCurrent failed: 0x%x\n", eglGetError());
		return 5;
	}

	const GLubyte *(*glGetString)(GLenum) = (const GLubyte *(*)(GLenum))sym(gles, "glGetString");
	void (*glViewport)(GLint, GLint, GLsizei, GLsizei) = (void (*)(GLint, GLint, GLsizei, GLsizei))sym(gles, "glViewport");
	void (*glClearColor)(float, float, float, float) = (void (*)(float, float, float, float))sym(gles, "glClearColor");
	void (*glClear)(GLenum) = (void (*)(GLenum))sym(gles, "glClear");
	void (*glFinish)(void) = (void (*)(void))sym(gles, "glFinish");
	void (*glReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *) =
		(void (*)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *))sym(gles, "glReadPixels");
	GLenum (*glGetError)(void) = (GLenum(*)(void))sym(gles, "glGetError");

	printf("GL_VENDOR: %s\n", glGetString(GL_VENDOR));
	printf("GL_RENDERER: %s\n", glGetString(GL_RENDERER));
	printf("GL_VERSION: %s\n", glGetString(GL_VERSION));

	glViewport(0, 0, W, H);
	glClearColor(0.05f, 0.10f, 0.20f, 1.0f);
	glClear(GL_COLOR_BUFFER_BIT);

	/* A real draw: two triangles covering the left and right halves with
	 * different solid colours, so a clear-only path cannot pass. */
	GLuint (*glCreateShader)(GLenum) = (GLuint(*)(GLenum))sym(gles, "glCreateShader");
	void (*glShaderSource)(GLuint, GLsizei, const char *const *, const GLint *) =
		(void (*)(GLuint, GLsizei, const char *const *, const GLint *))sym(gles, "glShaderSource");
	void (*glCompileShader)(GLuint) = (void (*)(GLuint))sym(gles, "glCompileShader");
	void (*glGetShaderiv)(GLuint, GLenum, GLint *) = (void (*)(GLuint, GLenum, GLint *))sym(gles, "glGetShaderiv");
	GLuint (*glCreateProgram)(void) = (GLuint(*)(void))sym(gles, "glCreateProgram");
	void (*glAttachShader)(GLuint, GLuint) = (void (*)(GLuint, GLuint))sym(gles, "glAttachShader");
	void (*glBindAttribLocation)(GLuint, GLuint, const char *) = (void (*)(GLuint, GLuint, const char *))sym(gles, "glBindAttribLocation");
	void (*glLinkProgram)(GLuint) = (void (*)(GLuint))sym(gles, "glLinkProgram");
	void (*glGetProgramiv)(GLuint, GLenum, GLint *) = (void (*)(GLuint, GLenum, GLint *))sym(gles, "glGetProgramiv");
	void (*glUseProgram)(GLuint) = (void (*)(GLuint))sym(gles, "glUseProgram");
	GLint (*glGetAttribLocation)(GLuint, const char *) = (GLint(*)(GLuint, const char *))sym(gles, "glGetAttribLocation");
	void (*glVertexAttribPointer)(GLuint, GLint, GLenum, unsigned char, GLsizei, const void *) =
		(void (*)(GLuint, GLint, GLenum, unsigned char, GLsizei, const void *))sym(gles, "glVertexAttribPointer");
	void (*glEnableVertexAttribArray)(GLuint) = (void (*)(GLuint))sym(gles, "glEnableVertexAttribArray");
	void (*glDrawArrays)(GLenum, GLint, GLsizei) = (void (*)(GLenum, GLint, GLsizei))sym(gles, "glDrawArrays");

	const char *vs_src =
		"attribute vec2 p;\n"
		"varying float side;\n"
		"void main(){ side = p.x; gl_Position = vec4(p, 0.0, 1.0); }\n";
	const char *fs_src =
		"precision mediump float;\n"
		"varying float side;\n"
		"void main(){ gl_FragColor = side < 0.0 ? vec4(0.9, 0.2, 0.2, 1.0) : vec4(0.2, 0.9, 0.3, 1.0); }\n";
	GLuint vs = glCreateShader(GL_VERTEX_SHADER);
	glShaderSource(vs, 1, &vs_src, NULL);
	glCompileShader(vs);
	GLuint fs = glCreateShader(GL_FRAGMENT_SHADER);
	glShaderSource(fs, 1, &fs_src, NULL);
	glCompileShader(fs);
	GLint ok = 0;
	glGetShaderiv(vs, GL_COMPILE_STATUS, &ok);
	if (!ok) { fprintf(stderr, "glframe: vertex shader failed to compile\n"); return 6; }
	glGetShaderiv(fs, GL_COMPILE_STATUS, &ok);
	if (!ok) { fprintf(stderr, "glframe: fragment shader failed to compile\n"); return 6; }
	GLuint prog = glCreateProgram();
	glAttachShader(prog, vs);
	glAttachShader(prog, fs);
	glBindAttribLocation(prog, 0, "p");
	glLinkProgram(prog);
	glGetProgramiv(prog, GL_LINK_STATUS, &ok);
	if (!ok) { fprintf(stderr, "glframe: program failed to link\n"); return 6; }
	glUseProgram(prog);
	GLint loc = glGetAttribLocation(prog, "p");
	if (loc < 0) loc = 0;
	/* Two triangles over the whole viewport: -1..0 and 0..1 in x. */
	const float verts[] = {
		-1.0f, -1.0f,  0.0f, -1.0f,  -1.0f, 1.0f,
		 0.0f, -1.0f,  0.0f,  1.0f,  -1.0f, 1.0f,
		 0.0f, -1.0f,  1.0f, -1.0f,   0.0f, 1.0f,
		 1.0f, -1.0f,  1.0f,  1.0f,   0.0f, 1.0f,
	};
	glEnableVertexAttribArray((GLuint)loc);
	glVertexAttribPointer((GLuint)loc, 2, GL_FLOAT, 0, 0, verts);
	glDrawArrays(GL_TRIANGLES, 0, 12);
	glFinish();

	unsigned char *pixels = malloc((size_t)W * H * 4);
	glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
	GLenum err = glGetError();
	if (err) {
		fprintf(stderr, "glframe: GL error 0x%x\n", err);
		return 7;
	}

	uint32_t hash = 2166136261u;
	int nonzero = 0;
	uint32_t colors[8] = {0};
	int ncolors = 0;
	for (int i = 0; i < W * H * 4; i += 4) {
		uint32_t c = ((uint32_t)pixels[i] << 16) | ((uint32_t)pixels[i + 1] << 8) | pixels[i + 2];
		if (c) nonzero++;
		int seen = 0;
		for (int k = 0; k < ncolors; k++) if (colors[k] == c) seen = 1;
		if (!seen && ncolors < 8) colors[ncolors++] = c;
	}
	for (int i = 0; i < W * H * 4; i++) {
		hash ^= pixels[i];
		hash *= 16777619u;
	}
	int left = (H / 2 * W + W / 4) * 4;
	int right = (H / 2 * W + 3 * W / 4) * 4;
	printf("readback %dx%d nonzero=%d colors=%d\n", W, H, nonzero, ncolors);
	printf("pixel left=%u,%u,%u right=%u,%u,%u\n", pixels[left], pixels[left + 1], pixels[left + 2],
		   pixels[right], pixels[right + 1], pixels[right + 2]);
	printf("fnv1a32=%08x\n", hash);

	FILE *ppm = fopen("/mnt/work/glframe.ppm", "wb");
	if (ppm) {
		fprintf(ppm, "P6\n%d %d\n255\n", W, H);
		for (int y = H - 1; y >= 0; y--)
			for (int x = 0; x < W; x++) {
				int i = (y * W + x) * 4;
				fwrite(&pixels[i], 1, 3, ppm);
			}
		fclose(ppm);
		printf("wrote /mnt/work/glframe.ppm\n");
	}
	free(pixels);
	return 0;
}
