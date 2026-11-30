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
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <linux/android/binder.h>
#include <linux/android/binderfs.h>
#include <linux/dm-ioctl.h>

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

static void probe_binder_ipc(const char *path)
{
	struct binder_write_read bwr;
	unsigned int cmd;
	void *map;
	int fd = open(path, O_RDWR | O_CLOEXEC | O_NONBLOCK);

	if (fd < 0) {
		fail(path);
		return;
	}
	map = mmap(NULL, 128 * 1024, PROT_READ, MAP_PRIVATE, fd, 0);
	if (map == MAP_FAILED) {
		fail("binder mmap");
		close(fd);
		return;
	}
	ok("%s: 128 KiB binder mmap", path);

	cmd = BC_ENTER_LOOPER;
	memset(&bwr, 0, sizeof(bwr));
	bwr.write_size = sizeof(cmd);
	bwr.write_buffer = (binder_uintptr_t)&cmd;
	if (ioctl(fd, BINDER_WRITE_READ, &bwr) < 0) {
		fail("BINDER_WRITE_READ BC_ENTER_LOOPER");
	} else {
		ok("%s: BINDER_WRITE_READ BC_ENTER_LOOPER (%lld written)",
		   path, (long long)bwr.write_consumed);
	}
	cmd = BC_EXIT_LOOPER;
	memset(&bwr, 0, sizeof(bwr));
	bwr.write_size = sizeof(cmd);
	bwr.write_buffer = (binder_uintptr_t)&cmd;
	if (ioctl(fd, BINDER_WRITE_READ, &bwr) < 0)
		fail("BINDER_WRITE_READ BC_EXIT_LOOPER");
	munmap(map, 128 * 1024);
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

	/*
	 * With CONFIG_ANDROID_BINDERFS=y the driver does not create the
	 * legacy /dev/binder, /dev/hwbinder and /dev/vndbinder misc devices
	 * (binder.c: `if (!IS_ENABLED(CONFIG_ANDROID_BINDERFS) && ...)`);
	 * binderfs creates them at mount time instead.
	 */
	probe_version("/dev/binderfs/binder");
	probe_version("/dev/binderfs/hwbinder");
	probe_version("/dev/binderfs/vndbinder");
	probe_binder_ipc("/dev/binderfs/binder");

	ctl = open("/dev/binderfs/binder-control", O_RDONLY | O_CLOEXEC);
	if (ctl < 0) {
		fail("open /dev/binderfs/binder-control");
		return;
	}
	ok("open /dev/binderfs/binder-control");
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
	fd = open(path, O_RDWR | O_CLOEXEC);
	if (fd < 0) {
		fail(path);
		return;
	}
	ok("open %s (device allocated through binderfs)", path);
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

	if (mount("selinuxfs", "/sys/fs/selinux", "selinuxfs", 0, NULL) < 0 &&
	    errno != EBUSY) {
		fail("mount -t selinuxfs /sys/fs/selinux");
		return;
	}
	ok("selinuxfs mounted on /sys/fs/selinux");
	fd = open("/sys/fs/selinux/enforce", O_RDONLY | O_CLOEXEC);
	if (fd < 0) {
		fail("open /sys/fs/selinux/enforce");
		return;
	}
	n = read(fd, buf, sizeof(buf) - 1);
	if (n < 0)
		fail("read /sys/fs/selinux/enforce");
	else
		ok("SELinux enforce=%s",
		   buf[0] == '1' ? "1 (enforcing)" : "0 (permissive)");
	close(fd);
}

static void probe_dm_verity(void)
{
	char buf[sizeof(struct dm_ioctl) + 4096];
	struct dm_ioctl *io = (struct dm_ioctl *)buf;
	struct dm_target_versions *v;
	char *end;
	int fd, found = 0;

	fd = open("/dev/mapper/control", O_RDWR | O_CLOEXEC);
	if (fd < 0) {
		fail("open /dev/mapper/control");
		return;
	}
	memset(buf, 0, sizeof(buf));
	io->version[0] = DM_VERSION_MAJOR;
	io->version[1] = DM_VERSION_MINOR;
	io->version[2] = DM_VERSION_PATCHLEVEL;
	io->data_size = sizeof(buf) - sizeof(*io);
	io->data_start = sizeof(*io);
	if (ioctl(fd, DM_LIST_VERSIONS, io) < 0) {
		fail("DM_LIST_VERSIONS");
		close(fd);
		return;
	}
	close(fd);

	v = (struct dm_target_versions *)(buf + io->data_start);
	end = buf + io->data_start + io->data_size;
	while ((char *)v + sizeof(*v) <= end) {
		printf("probe: ok: device-mapper target %s %u.%u.%u\n",
		       v->name, v->version[0], v->version[1], v->version[2]);
		if (!strcmp(v->name, "verity"))
			found = 1;
		if (!v->next)
			break;
		v = (struct dm_target_versions *)((char *)v + v->next);
	}
	if (found)
		ok("dm-verity target registered (DM_LIST_VERSIONS)");
	else
		fail("dm-verity target not in DM_LIST_VERSIONS");
}

int main(void)
{
	setvbuf(stdout, NULL, _IONBF, 0);
	puts("probe: begin");

	probe_memfd();
	probe_binderfs();
	probe_selinux();
	probe_dm_verity();

	printf("probe: %s (%d failure%s)\n", failures ? "FAILED" : "PASSED",
	       failures, failures == 1 ? "" : "s");
	return failures ? 1 : 0;
}
