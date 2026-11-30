#!/bin/busybox sh
# SPDX-License-Identifier: MIT
# Wirtualize WebMachine: Android-feature probe initramfs /init.
#
# Appended to unkernel's base.cpio (the later /init replaces the base one) and
# booted with `--initrd android-probe.cpio --append "console=hvc0 rdinit=/init"`.
# Everything runs inside the wasm kernel; nothing here needs the host beyond
# the attached ext4 disk (--disk).
export PATH=/bin
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t tmpfs tmpfs /tmp 2>/dev/null
mkdir -p /dev/binderfs /sys/fs/selinux /mnt/ext4 /tmp/l /tmp/u /tmp/w /mnt/ovl

echo "=== WM-ANDROID-PROBE BEGIN ==="
echo "--- uname -a"
uname -a
echo "--- /proc/version"
cat /proc/version
echo "--- /proc/cmdline"
cat /proc/cmdline
echo "--- /proc/filesystems"
cat /proc/filesystems
echo "--- /proc/devices (misc, block)"
grep -iE 'binder|device-mapper|misc|kwblk' /proc/devices
echo "--- legacy /dev/binder misc nodes (expected absent when BINDERFS=y)"
ls -l /dev/binder /dev/hwbinder /dev/vndbinder 2>&1
echo "--- module/builtin sysfs entries"
for m in binder_linux dm_verity dm_bufio fuse overlay ext4; do
	if [ -d "/sys/module/$m" ]; then echo "sys/module/$m: present"; else echo "sys/module/$m: absent"; fi
done

echo "--- /dev/mapper/control and /dev/fuse"
ls -l /dev/mapper/control /dev/fuse 2>&1

echo "--- binderfs"
if mount -t binder binder /dev/binderfs; then
	echo "binderfs: mounted"
	ls -la /dev/binderfs
	grep binder /proc/mounts
else
	echo "binderfs: MOUNT FAILED"
fi

echo "--- selinuxfs"
if mount -t selinuxfs selinuxfs /sys/fs/selinux; then
	echo "selinuxfs: mounted"
	echo "enforce=$(cat /sys/fs/selinux/enforce 2>&1)"
	echo "policy=$(cat /sys/fs/selinux/policy 2>&1 | head -c 32)"
	ls /sys/fs/selinux
else
	echo "selinuxfs: MOUNT FAILED"
fi

echo "--- overlay mount"
echo lower > /tmp/l/file
if mount -t overlay overlay -o lowerdir=/tmp/l,upperdir=/tmp/u,workdir=/tmp/w /mnt/ovl; then
	echo "overlay: mounted; lower file: $(cat /mnt/ovl/file)"
	echo upper > /mnt/ovl/file
	echo "overlay: upper write visible: $(cat /mnt/ovl/file), upper copy: $(cat /tmp/u/file)"
else
	echo "overlay: MOUNT FAILED"
fi

echo "--- ext4 on /dev/wda (attached --disk)"
if [ -b /dev/wda ]; then
	if mount -t ext4 /dev/wda /mnt/ext4; then
		echo "ext4: mounted; /hello: $(cat /mnt/ext4/hello 2>&1)"
		echo "ext4: /proc/mounts: $(grep wda /proc/mounts)"
	else
		echo "ext4: MOUNT FAILED"
	fi
else
	echo "ext4: no /dev/wda attached"
fi

echo "--- Android probe binary (aarch64, kwemu)"
/usr/bin/wm-android-probe
echo "probe-exit=$?"

echo "--- dmesg (binder/selinux/dm/ext4/fuse/overlay)"
dmesg | grep -iE 'selinux|binder|dm_verity|dm-verity|device-mapper|EXT4-fs|fuse|overlay' | head -40

echo "--- /proc/config.gz"
if [ -e /proc/config.gz ]; then
	zcat /proc/config.gz | grep -E 'ANDROID|BINDER|SELINUX|EXT4_FS=|FUSE_FS|OVERLAY_FS|DM_VERITY|TMPFS=|MEMFD'
else
	echo "no /proc/config.gz (IKCONFIG is off; the built .config is the evidence)"
fi
echo "=== WM-ANDROID-PROBE END ==="
sync
poweroff -f
# If poweroff did not stop the machine, keep PID 1 alive until the host
# timeout so the console output is never truncated by a panic.
while :; do sleep 3600; done
