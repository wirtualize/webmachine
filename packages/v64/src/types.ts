/**
 * Public types for the experimental v64 full-system x86-64 backend.
 *
 * The surface is deliberately smaller than `@wirtualize/webmachine`: this MVP
 * covers boot, a serial console, honest serial-shell `exec`, stats and the VGA
 * text canvas. Unsupported capabilities are reported as unsupported rather
 * than hidden behind placeholders.
 */

export type V64BackendId = "v64";

/**
 * Guest networking. `"none"` attaches no NIC (the default); `"wisp"` attaches
 * an Intel e1000 and carries the guest's TCP through a Wisp relay.
 */
export type V64NetworkMode = "none" | "wisp";

export type V64State =
	| "created"
	| "booting"
	| "running"
	| "stopping"
	| "stopped"
	| "failed";

/**
 * Where the CD image comes from. `"cached"` is the Alpine ISO recorded by
 * `pnpm setup:v64`; `"none"` attaches no CD at all, for a disk-only boot.
 */
export type V64IsoSpec = "cached" | "none" | string | V64IsoSource;

export interface V64IsoSource {
	/** URL served with HTTP Range support (v64 reads the ISO lazily). */
	url: string;
	/** ISO size in bytes. Probed with HEAD/Range when omitted. */
	size?: number;
	/**
	 * Recorded SHA-256. With `verify: false` (the default) this is provenance
	 * only: `stats().iso.sha256Verified` stays false and the page must label it
	 * "recorded, not verified".
	 */
	sha256?: string;
	/**
	 * Opt in to downloading the whole ISO and checking its size and SHA-256
	 * before boot. The verified bytes are handed to v64 as a buffer, so there
	 * is no verify-then-refetch window. Requires `sha256`. Off by default
	 * because the SeaBIOS path streams the image with HTTP Range instead of
	 * holding 69 MiB in memory.
	 */
	verify?: boolean;
	/**
	 * Memory budget for `verify: true`, in MiB. Default 128 (the Alpine virt
	 * ISO is 66 MiB). A larger ISO is refused unless the caller raises this
	 * explicitly; the whole ISO is held in memory for the machine's lifetime.
	 */
	verifyMaxMiB?: number;
	/** Display name, e.g. `alpine-virt-3.24.0-x86_64.iso`. */
	name?: string;
}

/**
 * A read-only disk image attached to the machine as boot/install media. The
 * bytes are the whole image (MBR/FAT, ESP, or any raw filesystem v64's block
 * layer can serve); `name` is only used in progress and stats.
 */
export interface V64MediaDisk {
	/** Whole image bytes, e.g. a FAT32 disk built from an install tree. */
	image: ArrayBuffer | Uint8Array;
	/** Display name, e.g. `nano11-fat.img`. */
	name?: string;
}

/** What a media disk was attached as, reported by `stats()`. */
export interface V64MediaDiskInfo {
	name: string | null;
	bytes: number;
	/** v64 drive name: `hda` (port 0) or `hdb` (port 1). */
	port: "hda" | "hdb";
}

/** Overrides for the pinned v64 build served beside the page. */
export interface V64ArtifactUrls {
	wasmUrl?: string;
	uefiCodeUrl?: string;
	uefiVarsUrl?: string;
	/** OVMF build with Secure Boot and SMM (`firmware.secure_boot`). */
	uefiSecureCodeUrl?: string;
	/** OVMF variable store with Microsoft's Secure Boot keys enrolled. */
	uefiSecureVarsUrl?: string;
	graphicsAdapterUrl?: string;
	biosUrl?: string;
	vgaBiosUrl?: string;
	/** v64's TPM 2.0 device plugin (`build/v86-tpm.js`). */
	tpmPluginUrl?: string;
	/** libtpms 0.10.2 compiled to WebAssembly (`build/libtpms.wasm`). */
	tpmWasmUrl?: string;
	/**
	 * v64's Intel e1000 NIC plugin (`build/v86-e1000.js`), loaded only when
	 * `network: "wisp"`. Built by `pnpm setup:v64` from the pinned checkout.
	 */
	netAdapterUrl?: string;
}

/**
 * Optional SHA-256 pins for the small artifacts. The SDK always fetches and
 * hashes the artifacts the selected firmware/TPM path uses; a pin makes the
 * boot fail before v64 starts when the bytes differ. Omitting a pin means the
 * artifact is loaded and its actual digest reported, but it is not "verified".
 */
export interface V64ArtifactHashes {
	wasmSha256?: string;
	graphicsAdapterSha256?: string;
	biosSha256?: string;
	vgaBiosSha256?: string;
	uefiCodeSha256?: string;
	uefiVarsSha256?: string;
	uefiSecureCodeSha256?: string;
	uefiSecureVarsSha256?: string;
	tpmPluginSha256?: string;
	tpmWasmSha256?: string;
	netAdapterSha256?: string;
}

/** Artifact URLs plus their optional SHA-256 pins. */
export type V64Artifacts = V64ArtifactUrls & V64ArtifactHashes;

/**
 * Host canvas box in CSS pixels. The guest still boots in VGA text mode; the
 * `bochs_vga` adapter chooses the actual canvas resolution.
 */
export interface V64DisplaySpec {
	width: number;
	height: number;
}

export type V64BootStage =
	| "validate"
	| "resolve-iso"
	| "verify"
	| "load"
	| "start"
	| "login"
	| "shell"
	| "running"
	| "stopping"
	| "stopped"
	| "failed";

export interface V64BootProgress {
	stage: V64BootStage;
	message?: string;
	elapsedMs: number;
}

export interface V64BootSpec {
	/** Guest RAM in MiB. Default 512. */
	memoryMiB?: number;
	/** Guest CPUs (1-8 with ACPI). One core is the default Linux lab; Windows 11 needs at least 2. */
	cpus?: number;
	/**
	 * Opt into v64's JIT for multicore (`experimental_smp_jit`). v64 keeps the
	 * multicore JIT off by default, so `cpus > 1` otherwise runs the
	 * cooperative interpreter, which was too slow for a 2-vCPU Windows boot.
	 * Requires `cpus > 1`; experimental upstream. Default false.
	 */
	smpJit?: boolean;
	/** Enable ACPI (required by Windows and by more than one CPU). Default false. */
	acpi?: boolean;
	/**
	 * v64 CPU feature preset. Omitted means v64's `x86_64` default, which
	 * already carries every released extension (v3-class: SSSE3/SSE4.x/XSAVE/
	 * AVX/AVX2/FMA/BMI/LZCNT/MOVBE). Select `"x86-64-v2"` to pin a Windows
	 * 11-era baseline or to compare presets; `"x86-64-v1"` is the bare
	 * x86-64 baseline. Wired, not gated.
	 */
	cpuFeatures?: "x86-64-v1" | "x86-64-v2" | "x86-64-v3";
	/**
	 * Run the x86-64 core in its interpreter instead of the JIT (`?jit=0` in
	 * the lab). Diagnostics only: it is much slower, but every instruction
	 * updates the architectural RIP, so a wedged guest can be located by
	 * sampling `cpu.instruction_pointer`. Default false (JIT compiled).
	 */
	disableJit?: boolean;
	/**
	 * PC machine type: "i440fx" (default, IDE) or "q35" (ICH9 AHCI, PCIe).
	 * Windows 8.1+ installs on q35/AHCI; ACPI is required with q35.
	 */
	machineType?: "i440fx" | "q35";
	/**
	 * Pass v64's `qemu_compatible` layout. i440fx + OVMF needs it: OVMF expects
	 * QEMU's PC layout, and without it BDS stalls at the TianoCore logo (v64's
	 * `docs/uefi.md`). Defaults to true for `firmware: "uefi"` on i440fx and is
	 * rejected on q35, which already uses the QEMU-compatible layout. Wired,
	 * not gated.
	 */
	qemuCompatible?: boolean;
	/**
	 * Firmware: "bios" (SeaBIOS, default) or "uefi" (OVMF). UEFI needs
	 * q35 + ACPI and is required by Windows 11's boot path in practice.
	 */
	firmware?: "bios" | "uefi";
	/**
	 * Boot OVMF's Secure Boot + SMM build with Microsoft's keys enrolled.
	 * Requires `firmware: "uefi"` and q35 (SMM). The guest still decides what
	 * it trusts: unsigned media is refused by the firmware, so only signed
	 * boot loaders (Windows, a signed shim/GRUB/ESP) reach userspace.
	 */
	secureBoot?: boolean;
	/**
	 * Attach v64's TPM 2.0 behind the CRB interface at 0xFED40000. Requires
	 * `acpi: true` (the TPM2 table and the `MSFT0101` device). v64 supports
	 * SeaBIOS and OVMF; this SDK's gate is BIOS + ACPI. The TPM's permanent
	 * state is in memory for the life of the machine.
	 */
	tpm?: boolean;
	/**
	 * Guest networking. `"none"` (default) attaches no NIC, so the guest has
	 * no adapter at all. `"wisp"` attaches an Intel e1000 and routes the
	 * guest's TCP through a Wisp relay; it requires `wispUrl`.
	 *
	 * The e1000 is chosen over v64's built-in virtio-net because Windows
	 * ships an in-box e1000 driver while virtio needs guest drivers. Linux
	 * (Alpine's virt kernel) has both.
	 */
	network?: V64NetworkMode;
	/**
	 * Wisp relay endpoint for `network: "wisp"`.
	 *
	 * Accepts `wisp://host[:port][/path]` (plain WebSocket) or
	 * `wisps://...` (TLS). `ws://` and `wss://` are accepted as aliases and
	 * normalized to `wisp://`/`wisps://`, which is the scheme v64's network
	 * adapter requires to select its Wisp transport. Other schemes,
	 * credentials and fragments are rejected.
	 */
	wispUrl?: string;
	/**
	 * ISO source. Default `"cached"`, which reads `/meta.json` written by
	 * `pnpm setup:v64` and uses `/image/alpine.iso` from the experiment server.
	 */
	iso?: V64IsoSpec;
	/**
	 * Boot order when a disk is attached. `"cd"` (the default) keeps v64's
	 * CD-first order (`0x123`), which is what the installer runs use.
	 * `"hd"` boots the installed hard disk first (`0x312`) while the ISO (for
	 * example driver media) stays attached; it requires `disk`.
	 */
	bootOrder?: "cd" | "hd";
	display?: V64DisplaySpec;
	/**
	 * Refuse the boot unless every small artifact used by the selected
	 * firmware/TPM path has a recorded SHA-256 that matches. Default false:
	 * an absent pin is reported as unverified, not silently accepted as
	 * verified. The ISO is governed by `iso.verify`.
	 */
	requireIntegrity?: boolean;
	/** Element that receives v64's canvas. One is created when omitted. */
	screenContainer?: HTMLElement | null;
	/**
	 * Optional IDE disk (`hda`). `memory` (default) is a non-persistent
	 * ArrayBuffer (1-4096 MiB); `idb` is a sparse IndexedDB write-back disk
	 * that survives stops and reloads (1-65536 MiB), for real installs.
	 */
	disk?: {
		sizeMiB?: number;
		backend?: "memory" | "idb" | "opfs";
		/** IndexedDB disk name; defaults to "v64-hda". */
		name?: string;
	};
	/**
	 * Read-only media disks attached ahead of `disk`, for media Windows Setup
	 * can read: a fixed FAT/ESP volume rather than the CD path.
	 *
	 * The first image is `hda` and the second is `hdb`; with media attached the
	 * target `disk` moves to the next free port (`hdb` for one media disk, SATA
	 * port 3 for two, which needs `machineType: "q35"`). The bytes are held in
	 * memory for the machine's lifetime, so keep each image below the
	 * browser's ArrayBuffer limit and the host's free RAM. Images are attached
	 * read-only; writes go to the target `disk`.
	 */
	mediaDisks?: V64MediaDisk[];
	artifacts?: V64Artifacts;
	/** Guest kernel command line. Defaults to the spike's serial console line. */
	cmdline?: string;
	/** Log in as `loginUser` over the serial console. Default true. */
	autoLogin?: boolean;
	/**
	 * Wait for `loginPrompt`/`shellPrompt` before entering `running`. Default
	 * true (Linux with a serial console). Set false for an ISO that has no
	 * shell prompt (e.g. a Windows installer); `running` then starts with the
	 * emulator, and callers read the serial/canvas directly.
	 */
	waitForLogin?: boolean;
	/** Account used for the automatic serial login. Default `root`. */
	loginUser?: string;
	/** Substring that marks the login prompt. Default `localhost login:`. */
	loginPrompt?: string;
	/** Substring that marks the shell prompt. Default `localhost:~#`. */
	shellPrompt?: string;
	/** Emulator load + boot-to-login timeout. Default 300 000 ms. */
	bootTimeoutMs?: number;
	/** Login-to-shell timeout. Default 60 000 ms. */
	shellTimeoutMs?: number;
	/** Default timeout for one `exec`, unless overridden per call. Default 120 000 ms. */
	commandTimeoutMs?: number;
	onProgress?: (progress: V64BootProgress) => void;
}

export interface V64Capabilities {
	backend: V64BackendId;
	/** Instruction set seen by the guest. */
	guestArch: "x86_64";
	/** Full-system PC emulation: SeaBIOS, VGA, PS/2, a real Linux kernel. */
	execution: "full-system-emulation";
	/** True when more than one guest CPU is configured. */
	smp: boolean;
	cpus: number;
	/** Text-mode VGA through v64's `bochs_vga` adapter. */
	display: readonly ["text-vga"];
	/** `memory-disk` or `idb-disk` when an `hda` is attached. */
	persistence: readonly string[];
	/** ACPI tables are enabled (`acpi: true`), required by Windows. */
	acpi: boolean;
	/** Firmware in use: SeaBIOS (`"bios"`) or OVMF (`"uefi"`). */
	firmware: "bios" | "uefi";
	/** OVMF's Secure Boot + SMM build is active (`secureBoot: true`). */
	secureBoot: boolean;
	/** A TPM 2.0 (CRB) is attached (`tpm: true`). */
	tpm: boolean;
	/** A NIC is attached and guest TCP is relayed: `["wisp"]`, else `[]`. */
	network: readonly string[];
	audio: false;
	/** `snapshot()`/`snapshotBytes()`/`restore()` are available with the limits documented in README. */
	snapshots: true;
	pty: false;
	exec: true;
	/** The VGA text mode is fixed; the canvas can be scaled, not re-moded. */
	runtimeResize: false;
}

export interface V64ExecOptions {
	/** Per-call timeout in milliseconds. */
	timeoutMs?: number;
}

export interface V64ExecResult {
	file: string;
	args: string[];
	/** The exact shell line sent to the serial console. */
	command: string;
	/**
	 * Combined stdout and stderr. The serial shell runs the command with
	 * `2>&1`; there is no separate stderr stream in this MVP.
	 */
	stdout: string;
	/** Exit status reported by the guest shell, or a non-zero value on failure. */
	exitCode: number;
	/** Host wall time from the serial write to the end marker. */
	durationMs: number;
}

export interface V64BootTimings {
	/** v64 object construction to `emulator-loaded` (wasm compile + init). */
	loadMs: number | null;
	/** Emulator start to the login prompt. */
	startToLoginMs: number | null;
	/** Login prompt to the shell prompt. */
	loginToShellMs: number | null;
	/** Emulator start to the point where `exec` is usable. */
	bootMs: number | null;
}

export interface V64IsoInfo {
	url: string;
	size: number;
	/** Recorded digest, or null when none was supplied. */
	sha256: string | null;
	/**
	 * True only when this boot downloaded the whole ISO, checked its size and
	 * matched its SHA-256 (`iso.verify: true`). A recorded hash alone is not
	 * verification.
	 */
	sha256Verified: boolean;
	name: string | null;
}

/** One small artifact whose bytes the SDK fetched and hashed before use. */
export interface V64ArtifactIntegrity {
	/** Stable name: `wasm`, `graphicsAdapter`, `bios`, `vgaBios`, `uefiCode`, ... */
	name: string;
	/** Human label used in errors and progress, e.g. "SeaBIOS". */
	label: string;
	/** Digest of the bytes actually passed to v64. */
	sha256: string;
	/** Digest recorded in the spec, or null. */
	recordedSha256: string | null;
	/** True only when `recordedSha256` is present and equal to `sha256`. */
	verified: boolean;
	bytes: number;
	/**
	 * How v64 received the verified bytes: a buffer for BIOS/firmware, or a
	 * `blob:` URL for options v64 only accepts as URLs (wasm, JS plugins,
	 * libtpms.wasm). Both avoid a verify-then-refetch window.
	 */
	delivery: "buffer" | "blob-url";
}

export interface V64IsoIntegrity {
	name: string | null;
	size: number;
	/** Digest recorded in the spec or `/meta.json`; not proof by itself. */
	recordedSha256: string | null;
	/** Digest computed from the bytes used, or null when the ISO was streamed. */
	sha256: string | null;
	/** True only when the whole ISO was downloaded and matched its size/hash. */
	verified: boolean;
	delivery: "streamed" | "buffer";
	/** Fetch + hash time in ms when verified, else null. */
	verificationMs: number | null;
}

/**
 * Honest per-boot integrity state. `recordedOnly` is for artifacts whose hash
 * is known but was not checked (today: the default streamed ISO);
 * `unrecorded` means bytes were hashed but no pin was supplied.
 */
export interface V64IntegrityReport {
	verified: string[];
	recordedOnly: string[];
	unrecorded: string[];
	assets: V64ArtifactIntegrity[];
	iso: V64IsoIntegrity | null;
	/** Fetch + hash time for the small artifacts, in ms. */
	verificationMs: number | null;
}

/**
 * What the attached network path actually is. These are v64's Wisp adapter
 * defaults, not configuration this SDK invents: its DHCP server hands the
 * guest `guestAddress/24`, a router and DNS of `router`, and answers UDP:53
 * through the browser's DoH clients rather than sending DNS over the relay.
 * The adapter's guest TCP then becomes Wisp streams to the relay.
 */
export interface V64NetworkInfo {
	mode: "wisp";
	/** Relay URL normalized to `wisp://` or `wisps://`. */
	relay: string;
	/** NIC model passed to v64's `net_device`. */
	nic: "e1000";
	guestAddress: string;
	router: string;
	dns: string;
	dnsMethod: "doh";
}

export interface V64CanvasStats {
	width: number;
	height: number;
	/** Pixels with a non-zero R, G or B channel. */
	lit: number;
	colours: number;
}

/** One copy of the current canvas, ready for `ImageData`/`putImageData`. */
export interface V64Frame {
	width: number;
	height: number;
	/** RGBA, copied out of the live canvas. */
	data: Uint8ClampedArray;
}

export interface V64Stats {
	backend: V64BackendId;
	state: V64State;
	guestArch: "x86_64";
	memoryMiB: number;
	cpus: number;
	smp: boolean;
	/**
	 * Read-only media disks in attachment order (`hda`, then `hdb`), or `[]`
	 * when none are attached. The target `disk` is not listed here.
	 */
	mediaDisks: V64MediaDiskInfo[];
	/** Emulator start to now (or to stop), including boot time; null before start. */
	uptimeMs: number | null;
	boot: V64BootTimings;
	serial: {
		bytes: number;
		bufferedChars: number;
	};
	exec: {
		calls: number;
		failures: number;
		lastDurationMs: number | null;
	};
	iso: V64IsoInfo | null;
	/** Which artifacts were verified against a recorded hash, and which were not. */
	integrity: V64IntegrityReport;
	/** Attached guest network, or null when no NIC is configured. */
	network: V64NetworkInfo | null;
	display: {
		mode: "text-vga";
		canvasWidth: number;
		canvasHeight: number;
	} | null;
}

export interface V64SupportReport {
	supported: boolean;
	reasons: string[];
}
