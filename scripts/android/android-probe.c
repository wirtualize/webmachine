// SPDX-License-Identifier: MIT
// Wirtualize WebMachine: Android kernel feature probe.
//
// A static aarch64 Linux binary that runs inside the wasm kernel (kwemu) and
// exercises the Android surface built by scripts/android/kw_android.config:
//   - /dev/binder, /dev/hwbinder, /dev/vndbinder (built-in binder, devtmpfs)
//   - BINDER_VERSION ioctl (the driver is alive, not just a device node)
//   - binderfs: mount + BINDER_CTL_ADD + open of the new device
//   - memfd_create() (ASHMEM's replacement since Linux 5.18)
//   - SELinux selinuxfs /sys/fs/selinux/enforce
//
// Build (host, no guest toolchain needed):
//   zig cc -target aarch64-linux-musl -mcpu=generic -static -O2 \
//       -o wm-android-probe android-probe.c
//
// Exit 0 only when every probe passed. Output lines start with "probe:".

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <linux/android/binder.h>
#include <linux/android/binderfs.h>

static int failures;

static void ok(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void ok(const char *fmt, ...)
{
	va_list ap;

	va_start(ap, fmt);
	fputs("probe: ok: ", stdout);
	vprintf(fmt, ap);
	putchar('\n');
	va_end(ap);
}

static void fail(const char *what)
{
	printf("probe: FAIL: %s: %s\n", what, strerror(errno));
	failures++;
}

static int open_binder(const char *path)
{
	int fd = open(path, O_RDWR | O_CLOEXEC);

	if (fd < 0) {
		fail(path);
		return -1;
	}
	ok("open %s", path);
	return fd;
}

static void probe_version(const char *path)
{
	struct binder_version ver = { 0 };
	int fd = open_binder(path);

	if (fd < 0)
		return;
	if (ioctl(fd, BINDER_VERSION, &ver) < 0)
		fail("BINDER_VERSION");
	else
		ok("BINDER_VERSION on %s: %d", path, ver.protocol_version);
	close(fd);
}

static void probe_binderfs(void)
{
	struct binderfs_device dev;
	char path[64];
	int ctl, fd;

	if (mount("binder", "/dev/binderfs", "binder", 0, NULL) < 0 &&
	    errno != EBUSY) {
		fail("mount -t binder /dev/binderfs");
		return;
	}
	ok("binderfs mounted on /dev/binderfs");

	ctl = open("/dev/binderfs/binder-control", O_RDONLY | O_CLOEXEC);
	if (ctl < 0) {
		fail("open /dev/binderfs/binder-control");
		return;
	}
	memset(&dev, 0, sizeof(dev));
	strcpy(dev.name, "wmprobe");
	if (ioctl(ctl, BINDER_CTL_ADD, &dev) < 0) {
		fail("BINDER_CTL_ADD");
		close(ctl);
		return;
	}
	close(ctl);
	ok("BINDER_CTL_ADD wmprobe: major %u minor %u", dev.major, dev.minor);

	snprintf(path, sizeof(path), "/dev/binderfs/%s", dev.name);
	fd = open_binder(path);
	if (fd >= 0)
		close(fd);
}

static void probe_memfd(void)
{
	char buf[16];
	int fd = syscall(SYS_memfd_create, "wm-android-probe", 0);

	if (fd < 0) {
		fail("memfd_create");
		return;
	}
	if (write(fd, "memfd", 5) != 5) {
		fail("memfd write");
		close(fd);
		return;
	}
	lseek(fd, 0, SEEK_SET);
	if (read(fd, buf, 5) != 5) {
		fail("memfd read");
		close(fd);
		return;
	}
	ok("memfd_create + read/write (%s)", buf);
	close(fd);
}

static void probe_selinux(void)
{
	char buf[32] = { 0 };
	int fd, n;

	fd = open("/sys/fs/selinux/enforce", O_RDONLY | O_CLOEXEC);
	if (fd < 0) {
		fail("open /sys/fs/selinux/enforce");
		return;
	}
	n = read(fd, buf, sizeof(buf) - 1);
	if (n < 0)
		fail("read /sys/fs/selinux/enforce");
	else
		ok("SELinux enforce=%s", buf[0] ? (buf[0] == '1' ? "1 (enforcing)" : "0 (permissive)") : "?");
	close(fd);
}

int main(void)
{
	setvbuf(stdout, NULL, _IONBF, 0);
	puts("probe: begin");

	probe_memfd();
	probe_version("/dev/binder");
	probe_version("/dev/hwbinder");
	probe_version("/dev/vndbinder");
	probe_binderfs();
	probe_selinux();

	printf("probe: %s (%d failure%s)\n", failures ? "FAILED" : "PASSED",
	       failures, failures == 1 ? "" : "s");
	return failures ? 1 : 0;
}
