/*
 * A static GLES2 picture on the guest's KMS scanout, for the page's
 * presentation gate.
 *
 *   glscanout [WIDTHxHEIGHT] [OUTPUT]
 *
 * Renders one frame through GBM/EGL on /dev/dri/card0, reads it back with
 * glReadPixels before presenting it, writes that readback to OUTPUT (RGB,
 * top row first) and sets it as the CRTC's framebuffer. It then holds the
 * display until a signal ends it. The guest's own readback is the reference
 * the page's canvas is compared with.
 *
 * Every pixel encodes its position: red is x mod 256, green is y mod 256
 * (from the bottom), blue tells the quadrant. A flip, a swapped channel, a
 * shift or a scale all change the picture. Alpha is 0.25: the scanout is XRGB,
 * so the page must not blend with it.
 *
 * Libraries are loaded with dlopen, so only libc is needed to build it:
 *   zig cc -target aarch64-linux-gnu -O2 -o glscanout glscanout.c -ldl
 */
#include <dlfcn.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* libdrm (xf86drmMode.h) */
typedef struct {
	uint32_t clock;
	uint16_t hdisplay, hsync_start, hsync_end, htotal, hskew;
	uint16_t vdisplay, vsync_start, vsync_end, vtotal, vscan;
	uint32_t vrefresh, flags, type;
	char name[32];
} drmModeModeInfo;
typedef struct {
	int count_fbs;
	uint32_t *fbs;
	int count_crtcs;
	uint32_t *crtcs;
	int count_connectors;
	uint32_t *connectors;
	int count_encoders;
	uint32_t *encoders;
	uint32_t min_width, max_width, min_height, max_height;
} drmModeRes;
typedef struct {
	uint32_t connector_id, encoder_id, connector_type, connector_type_id;
	int connection;
	uint32_t mmWidth, mmHeight;
	int subpixel;
	int count_modes;
	drmModeModeInfo *modes;
} drmModeConnector;

union gbm_handle {
	uint32_t u32;
	uint64_t u64;
};

#define FOURCC_XRGB8888 0x34325258u
#define GBM_BO_USE_SCANOUT 1u
#define GBM_BO_USE_RENDERING 4u
#define EGL_PLATFORM_GBM 0x31D7

static void fail(const char *what) {
	fprintf(stderr, "glscanout: %s\n", what);
	exit(1);
}

static void *load(const char *name) {
	void *lib = dlopen(name, RTLD_NOW);
	if (!lib) fail(dlerror());
	return lib;
}

static void *sym(void *lib, const char *name) {
	void *p = dlsym(lib, name);
	if (!p) fail(dlerror());
	return p;
}

#define FN(lib, ret, name, ...) ret (*name)(__VA_ARGS__) = (ret(*)(__VA_ARGS__))sym(lib, #name)

int main(int argc, char **argv) {
	int want_w = 0, want_h = 0;
	if (argc > 1 && sscanf(argv[1], "%dx%d", &want_w, &want_h) != 2) fail("usage: glscanout [WxH] [OUTPUT]");
	const char *output = argc > 2 ? argv[2] : NULL;

	void *drm = load("libdrm.so.2"), *gbm = load("libgbm.so.1");
	void *egl = load("libEGL.so.1"), *gl = load("libGLESv2.so.2");
	FN(drm, drmModeRes *, drmModeGetResources, int);
	FN(drm, drmModeConnector *, drmModeGetConnector, int, uint32_t);
	FN(drm, int, drmModeAddFB, int, uint32_t, uint32_t, uint8_t, uint8_t, uint32_t, uint32_t, uint32_t *);
	FN(drm, int, drmModeSetCrtc, int, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t *, int, drmModeModeInfo *);
	FN(gbm, void *, gbm_create_device, int);
	FN(gbm, void *, gbm_surface_create, void *, uint32_t, uint32_t, uint32_t, uint32_t);
	FN(gbm, void *, gbm_surface_lock_front_buffer, void *);
	FN(gbm, union gbm_handle, gbm_bo_get_handle, void *);
	FN(gbm, uint32_t, gbm_bo_get_stride, void *);
	FN(egl, void *, eglGetPlatformDisplay, unsigned, void *, const intptr_t *);
	FN(egl, unsigned, eglInitialize, void *, int *, int *);
	FN(egl, unsigned, eglBindAPI, unsigned);
	FN(egl, unsigned, eglChooseConfig, void *, const int *, void **, int, int *);
	FN(egl, unsigned, eglGetConfigAttrib, void *, void *, int, int *);
	FN(egl, void *, eglCreateContext, void *, void *, void *, const int *);
	FN(egl, void *, eglCreateWindowSurface, void *, void *, void *, const int *);
	FN(egl, unsigned, eglMakeCurrent, void *, void *, void *, void *);
	FN(egl, unsigned, eglSwapBuffers, void *, void *);
	FN(gl, const char *, glGetString, unsigned);
	FN(gl, unsigned, glCreateShader, unsigned);
	FN(gl, void, glShaderSource, unsigned, int, const char *const *, const int *);
	FN(gl, void, glCompileShader, unsigned);
	FN(gl, unsigned, glCreateProgram, void);
	FN(gl, void, glAttachShader, unsigned, unsigned);
	FN(gl, void, glBindAttribLocation, unsigned, unsigned, const char *);
	FN(gl, void, glLinkProgram, unsigned);
	FN(gl, void, glGetProgramiv, unsigned, unsigned, int *);
	FN(gl, void, glUseProgram, unsigned);
	FN(gl, int, glGetUniformLocation, unsigned, const char *);
	FN(gl, void, glUniform2f, int, float, float);
	FN(gl, void, glViewport, int, int, int, int);
	FN(gl, void, glVertexAttribPointer, unsigned, int, unsigned, unsigned char, int, const void *);
	FN(gl, void, glEnableVertexAttribArray, unsigned);
	FN(gl, void, glDrawArrays, unsigned, int, int);
	FN(gl, void, glPixelStorei, unsigned, int);
	FN(gl, void, glReadPixels, int, int, int, int, unsigned, unsigned, void *);
	FN(gl, unsigned, glGetError, void);

	int fd = open("/dev/dri/card0", O_RDWR | O_CLOEXEC);
	if (fd < 0) fail("cannot open /dev/dri/card0");
	drmModeRes *res = drmModeGetResources(fd);
	if (!res || res->count_connectors < 1 || res->count_crtcs < 1) fail("no KMS resources");
	drmModeConnector *conn = drmModeGetConnector(fd, res->connectors[0]);
	if (!conn || conn->count_modes < 1) fail("no connected display");
	drmModeModeInfo *mode = want_w ? NULL : &conn->modes[0];
	for (int i = 0; !mode && i < conn->count_modes; i++)
		if (conn->modes[i].hdisplay == want_w && conn->modes[i].vdisplay == want_h) mode = &conn->modes[i];
	if (!mode) {
		for (int i = 0; i < conn->count_modes; i++)
			fprintf(stderr, "mode %ux%u\n", conn->modes[i].hdisplay, conn->modes[i].vdisplay);
		fail("the display does not offer that mode");
	}
	const int w = mode->hdisplay, h = mode->vdisplay;

	void *device = gbm_create_device(fd);
	if (!device) fail("gbm_create_device");
	void *surface = gbm_surface_create(device, w, h, FOURCC_XRGB8888, GBM_BO_USE_SCANOUT | GBM_BO_USE_RENDERING);
	if (!surface) fail("gbm_surface_create");
	void *dpy = eglGetPlatformDisplay(EGL_PLATFORM_GBM, device, NULL);
	if (!dpy || !eglInitialize(dpy, NULL, NULL)) fail("eglInitialize on GBM");
	if (!eglBindAPI(0x30A0)) fail("eglBindAPI(EGL_OPENGL_ES_API)");
	const int attr[] = {0x3033, 0x0004, 0x3040, 0x0004, 0x3024, 8, 0x3023, 8, 0x3022, 8, 0x3038};
	void *configs[128], *config = NULL;
	int count = 0;
	eglChooseConfig(dpy, attr, configs, 128, &count);
	for (int i = 0, visual; i < count && !config; i++)
		if (eglGetConfigAttrib(dpy, configs[i], 0x302E, &visual) && (uint32_t)visual == FOURCC_XRGB8888) config = configs[i];
	if (!config) fail("no XRGB8888 EGL config");
	const int ctx_attr[] = {0x3098, 2, 0x3038};
	void *ctx = eglCreateContext(dpy, config, NULL, ctx_attr);
	void *win = eglCreateWindowSurface(dpy, config, surface, NULL);
	if (!ctx || !win || !eglMakeCurrent(dpy, win, win, ctx)) fail("EGL context on GBM");
	printf("GL_RENDERER: %s\n", glGetString(0x1F01));

	const char *vs = "attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }";
	const char *fs =
		"precision highp float; uniform vec2 size;\n"
		"void main(){\n"
		"  vec2 p = floor(gl_FragCoord.xy);\n"
		"  float quadrant = (p.x < size.x / 2.0 ? 0.0 : 1.0) + (p.y < size.y / 2.0 ? 0.0 : 2.0);\n"
		"  gl_FragColor = vec4(mod(p, 256.0) / 255.0, quadrant * 80.0 / 255.0, 0.25);\n"
		"}";
	const unsigned program = glCreateProgram();
	const char *sources[] = {vs, fs};
	const unsigned kinds[] = {0x8B31, 0x8B30};
	for (int i = 0; i < 2; i++) {
		const unsigned shader = glCreateShader(kinds[i]);
		glShaderSource(shader, 1, &sources[i], NULL);
		glCompileShader(shader);
		glAttachShader(program, shader);
	}
	glBindAttribLocation(program, 0, "p");
	glLinkProgram(program);
	int linked = 0;
	glGetProgramiv(program, 0x8B82, &linked);
	if (!linked) fail("the shader program did not link");
	glUseProgram(program);
	glUniform2f(glGetUniformLocation(program, "size"), (float)w, (float)h);
	glViewport(0, 0, w, h);
	const float corners[] = {-1, -1, 3, -1, -1, 3};
	glEnableVertexAttribArray(0);
	glVertexAttribPointer(0, 2, 0x1406, 0, 0, corners);
	glDrawArrays(4, 0, 3);

	unsigned char *rgba = malloc((size_t)w * h * 4), *rgb = malloc((size_t)w * h * 3);
	if (!rgba || !rgb) fail("out of memory");
	glPixelStorei(0x0D05, 1);
	glReadPixels(0, 0, w, h, 0x1908, 0x1401, rgba);
	if (glGetError()) fail("GL error");
	for (int y = 0; y < h; y++)
		for (int x = 0; x < w; x++) memcpy(rgb + ((size_t)y * w + x) * 3, rgba + ((size_t)(h - 1 - y) * w + x) * 4, 3);
	if (output) {
		FILE *file = fopen(output, "wb");
		if (!file || fwrite(rgb, 3, (size_t)w * h, file) != (size_t)w * h || fclose(file)) fail("cannot write the readback");
	}

	if (!eglSwapBuffers(dpy, win)) fail("eglSwapBuffers failed: the frame was not presented");
	void *bo = gbm_surface_lock_front_buffer(surface);
	uint32_t fb = 0;
	if (!bo || drmModeAddFB(fd, w, h, 24, 32, gbm_bo_get_stride(bo), gbm_bo_get_handle(bo).u32, &fb)) fail("drmModeAddFB");
	if (drmModeSetCrtc(fd, res->crtcs[0], fb, 0, 0, &conn->connector_id, 1, mode)) fail("drmModeSetCrtc");
	printf("scanout %dx%d\n", w, h);
	fflush(stdout);
	pause();
	return 0;
}
