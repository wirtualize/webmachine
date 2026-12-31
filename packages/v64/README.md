# @wirtualize/webmachine-v64

Experimental full-system x86-64 backend for Wirtualize WebMachine. It boots a
real Alpine Linux x86_64 live ISO in the browser through the pinned
[v64](https://github.com/speedyHKjournalist/v64) emulator and exposes the
package's own lifecycle, serial console, serial-shell `exec`, VGA text canvas
and stats. Nothing here is a mock: the proof boots SeaBIOS or OVMF and the
guest kernel, runs commands inside Alpine, reads the guest's own exit statuses
and captures the live VGA canvas.

A second, non-Alpine x86 image is gated at the installer screen:
`pnpm test:v64-debian` boots the official Debian 13 (trixie) x86_64 netinst ISO
and reaches the installer's language screen over serial. That is
installer-screen compatibility, **not** a Debian installation (see below).

Status: Stage 1 SDK MVP, 2026-11-30. It is not integrated into
`@wirtualize/webmachine` or the shared `Machine` contract. A separate browser
lab page, `/v64.html`, uses the package directly; `/windows.html` and the
measured Windows lab sit beside it.

## Install

```sh
npm install @wirtualize/webmachine-v64
```

This package is **browser-only** and ships no emulator or guest media. Load the
pinned v64 browser bundle as a classic script before the SDK module, and serve
the pinned `v86.wasm`, VGA adapter, BIOS/OVMF files and ISO yourself:

```html
<script src="/v64/build/libv86.js"></script>
<script type="module">
  import { V64Machine } from "@wirtualize/webmachine-v64";
  const machine = await V64Machine.boot({
    iso: {
      url: "/v64/alpine.iso",
      size: 69_206_016,
      sha256: "6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102",
      // verify: true downloads + hashes the 66 MiB image before boot.
    },
    artifacts: {
      wasmUrl: "/v64/build/v86.wasm",
      wasmSha256: "7021ea5928d8f33b11c8d3bd005807335ef2e08fccf7be5a144ebeb38e214367",
      graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
      graphicsAdapterSha256: "ce8415006ca38dc53bd807323fc01fcfc47e9d3c31b7aad3934636e4408d1984",
      biosUrl: "/v64/bios/seabios.bin",
      biosSha256: "73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98",
      vgaBiosUrl: "/v64/bios/vgabios.bin",
      vgaBiosSha256: "a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880",
      // Only needed for network: "wisp".
      netAdapterUrl: "/v64/build/v86-e1000.js",
      netAdapterSha256: "50d50c0bd88581b0f5c7d871e35c1703cfb1b18a47759d915c6740565f5bbdc4",
    },
    requireIntegrity: true, // refuse a boot without these pins
    memoryMiB: 512,
    network: "none", // "wisp" + wispUrl attaches the e1000
  });
</script>
```

The artifact URLs and their SHA-256 pins are listed below; `pnpm setup:v64`
builds and verifies them in this repository. No v64 source, wasm, firmware or
ISO is published in this npm package. Hosting headers, MIME types and caching
for these assets are in
[`docs/embedding.md`](https://github.com/wirtualize/webmachine/blob/main/docs/embedding.md).

## API

```ts
import { V64Machine } from "@wirtualize/webmachine-v64";

const machine = await V64Machine.boot({
  // Omit `iso` to use the experiment's cached /meta.json + /image/alpine.iso.
  iso: { url: "/image/alpine.iso", size: 69_206_016 },
  memoryMiB: 512,          // default 512
  cpus: 1,                 // 1-8; more than one forces ACPI (the lab boots 1)
  firmware: "bios",        // "uefi" swaps SeaBIOS for OVMF (q35 + ACPI)
  tpm: true,               // TPM 2.0; needs acpi: true
  secureBoot: true,        // OVMF Secure Boot + Microsoft keys; UEFI/q35 only
  display: { width: 1024, height: 768 },
  network: "none",         // "none" (default) or "wisp"
  // wispUrl: "wisp://127.0.0.1:6001/", // required with network: "wisp"
  // iso: "none",          // attach no CD at all (disk-only boot)
  // bootOrder: "hd",      // with disk: boot it first (0x312); default "cd" (0x123)
});

machine.onOutput((chunk) => process.stdout.write(chunk));
machine.write("echo CONSOLE-$((6*7))\n");

const uname = await machine.exec("uname", ["-m"]);
// uname.stdout.trim() === "x86_64", uname.exitCode === 0

const arithmetic = await machine.exec("sh", ["-c", "echo X86-$((6*7))"]);
// arithmetic.stdout.trim() === "X86-42"

const failed = await machine.exec("sh", ["-c", "exit 7"]);
// failed.exitCode === 7

console.log(machine.stats().boot.bootMs, machine.getSerial().length);
const png = machine.screenshot();       // data:image/png;base64,...
await machine.stop();
```

The constructor is public too:

```ts
const machine = new V64Machine({ memoryMiB: 512 });
await machine.start();
```

Lifecycle: `state` is `created → booting → running → stopping → stopped |
failed`; `booted` is true only while running; `stopped` covers a clean stop or
a failure; `start()` and `stop()` are idempotent only where documented.
`V64Machine.boot(spec)` is the convenience form.

| Method / property | Meaning |
| --- | --- |
| `onOutput(listener)` | Future serial chunks; returns an unsubscribe function |
| `write(data)` | Write to the guest's first serial port |
| `getSerial()` / `consoleText()` | Bounded 256 KiB replay buffer |
| `exec(file, args, {timeoutMs})` | Serial-shell command with marker framing |
| `stats()` | State, uptime, boot timings, serial/exec counters, ISO, canvas size |
| `canvasStats()` | Width, height, lit pixels and colour count of the live VGA canvas |
| `screenshot()` / `frame()` | PNG data URL / copied RGBA frame |
| `typeText()` / `sendScancodes()` | Raw pass-through to v64's PS/2 keyboard (not in the gate) |
| `snapshot()` / `snapshotBytes()` | Capture the running machine (see Snapshots below) |
| `V64Machine.restore(snapshot, spec?)` / `restoreBytes(bytes, spec?)` | Restore into a fresh machine with matching config and disk state |
| `capabilities` | Honest static capability report |

### `exec` is honest, with limits

There is no guest agent in this MVP. `exec` types one ordinary shell line on the
serial console:

```sh
printf '\n__WM_BEGIN_<token>__\n'
( <quoted argv> ) 2>&1
__wm_status=$?
printf '\n__WM_END_<token>__:%s\n' "$__wm_status"
```

It waits for the end marker, parses the status, rejects on timeout or emulator
failure, and serialises concurrent calls so two commands cannot interleave.
Tokens are random and must be alone on a line, so the echoed command cannot be
mistaken for output. Consequences:

- stderr is merged into `stdout` (`2>&1`); there is no separate stderr stream;
- there is no stdin, PTY, signal or binary-output API;
- a command that waits for input will hit the timeout; on timeout the SDK sends
  Ctrl-C best-effort, but a command that ignores it can still affect later
  calls;
- output larger than 4 MiB in one call is rejected;
- the guest must have a shell prompt (`autoLogin: true`, default `root`);
- one `V64Machine` instance boots once. `stop()` is final for that instance;
  create a new one to boot again. This prevents a stale replay buffer from
  looking like a fresh login.

The default login prompt is `localhost login:` and the default shell prompt is
`localhost:~#`, matching the Alpine virt ISO. Pass `loginPrompt`, `shellPrompt`,
`loginUser` or `autoLogin: false` for another image.

### Capabilities

```json
{
  "backend": "v64",
  "guestArch": "x86_64",
  "execution": "full-system-emulation",
  "smp": false,
  "cpus": 1,
  "display": ["text-vga"],
  "persistence": [],
  "acpi": false,
  "firmware": "bios",
  "secureBoot": false,
  "tpm": false,
  "network": [],
  "audio": false,
  "snapshots": true,
  "pty": false,
  "exec": true,
  "runtimeResize": false
}
```

`network` is `[]` unless the spec sets `network: "wisp"`, in which case it is
`["wisp"]` and `stats().network` describes the attached e1000, relay and
v64's fixed guest address.

## Guest networking (opt-in, Wisp)

`network: "wisp"` + `wispUrl` attach a real Intel 82540EM (e1000) PCI card and
send the guest's TCP through a Wisp relay. The default stays `network: "none"`:
no NIC is attached, so a guest that wants the network (Windows OOBE) must ask
for it.

```ts
const machine = await V64Machine.boot({
  iso: { url: "/v64/alpine.iso", size: 69_206_016 },
  network: "wisp",
  wispUrl: "wisp://127.0.0.1:6001/", // or wisps:// for TLS; ws/wss are aliases
  artifacts: {
    netAdapterUrl: "/v64/build/v86-e1000.js",
    netAdapterSha256: "50d50c0bd88581b0f5c7d871e35c1703cfb1b18a47759d915c6740565f5bbdc4",
  },
});
```

What the SDK passes to v64:

```js
net_device: {
  type: "e1000",
  relay_url: "wisp://127.0.0.1:6001/", // v64 selects its Wisp adapter on this scheme
  plugin_path: "blob:…",               // the verified v86-e1000.js bytes
}
```

v64's release bundle loads the e1000 from `build/v86-e1000.js`; the SDK fetches
and hashes that plugin first and hands v64 a blob URL of the verified bytes,
like the graphics adapter. `network: "wisp"` without `wispUrl`, a non-wisp
scheme, credentials or a fragment is rejected before boot. `wispUrl` without
`network: "wisp"` is also rejected rather than silently ignored.

Why e1000 rather than v64's built-in virtio-net: it is the card Windows
images most often carry a driver for (the Intel PRO/1000 MT driver), Linux's
virt kernel has both, and virtio-net on Windows would need guest driver media
this SDK does not ship. NE2000 is not the default because its Windows support
is not in-box for the images this lab targets. **A driver still has to exist in
the guest image.** The measured Windows 10 LTSC image in
`experiments/windows/media/results/2026-11-29T20-05-00Z-win-net-oobe.json`
enumerated the card as `PCI\VEN_8086&DEV_100E` but had no e1000 driver package,
so `ipconfig` showed no adapter; a pinned Intel PRO/1000 driver CD
(`experiments/windows/driver/`) later closed that gap and is the measured
Windows path; see the Windows note below.

What the guest gets (v64's Wisp adapter defaults, not SDK inventions):

| Item | Value |
| --- | --- |
| PCI device | Intel 82540EM, `8086:100e`; guest driver `/sys/bus/pci/drivers/e1000` |
| DHCP address | `192.168.86.100/24` (v64's adapter answers DHCP itself) |
| Router / gateway | `192.168.86.1` |
| DHCP DNS option | `192.168.86.1`; v64 answers UDP:53 with the **browser's DoH** (`cloudflare-dns.com`, then `dns.google`), not DNS over the relay |
| Lease | 134 217 728 s (the adapter's fixed offer) |

Measured with Alpine 3.24 virt and `pnpm test:v64-network` (2026-11-29,
headless Chromium 159.0.8154.6, `wisp-js-server` 0.5.3 on loopback):

| Metric | Result |
| --- | ---: |
| Boot → serial shell with the NIC attached | **54.6–54.7 s** (SDK), 54.7–54.8 s page → running |
| e1000 bind | `0x8086 0x100e`, driver `e1000` |
| `udhcpc -i eth0` → lease | `192.168.86.100` from `192.168.86.1`, exit 0 |
| `ip -4 addr show eth0` | `inet 192.168.86.100/24 scope global eth0` |
| `/proc/net/route` default | `eth0 00000000 0156A8C0 …`; `ip route` `default via 192.168.86.1` |
| `/etc/resolv.conf` | `nameserver 192.168.86.1` |
| `wget -T 30 -O - http://example.com` | exit 0, 278–371 ms, `Example Domain` (577-byte body, 740 bytes with wget's progress) |

Evidence: `packages/v64/results/network.json`, `network-serial.txt`,
`network-canvas.png`, `network-page.png`; the lab page writes
`apps/web/v64-results/network.json`.

### Windows OOBE measurement (NIC present; the driver gap was later closed)

The installed Windows 10 Enterprise LTSC 2021 `IdbDisk` was booted with
`network: "wisp"` (2 GiB, 1 CPU, q35, SeaBIOS; the probe used a temporary
HD-first boot order and did not reinstall). It reached OOBE and the
"Why did my PC restart?" network/update page:

- `capabilities.network` was `["wisp"]` and the e1000 plugin was verified;
- Windows PnP enumerated
  `PCI\VEN_8086&DEV_100E&SUBSYS_001E8086&REV_02` as **Ethernet Controller**;
- `pnputil /enum-drivers | findstr /i e1000` was empty, the guest had no e1000
  driver package, and `ipconfig /all` still showed **no adapter**;
- selecting Next advanced to "Just a moment..." (the update/download step),
  which cannot complete without a usable adapter; the probe stopped there.

So the NIC was not the blocker; that image's missing driver was. A follow-up
attached a pinned Intel PRO/1000 driver CD (`experiments/windows/driver/`) and
installed `oem2.inf`: `ipconfig` then showed the adapter at
`192.168.86.100/24` with gateway/DNS `192.168.86.1`, and `curl
http://example.com` returned the real page through the relay. OOBE itself was
completed with a local account (`experiments/windows/oobe/`), reaching an
Explorer desktop on the stripped tiny10 image; 2 vCPUs reached it in 16.3 min
with `smpJit` (`experiments/windows/smp/`). The driver media is a lab asset the
SDK does not ship. Evidence for the original driver-missing probe:
`experiments/windows/media/results/2026-11-29T20-05-00Z-win-net-oobe.json` and
its six PNGs. The Alpine gate above remains the proof that v64+Wisp itself
works.

Honest limits:

- **Public egress only.** `wisp-js-server` defaults to blocking loopback and
  private-IP destinations; `-L NONE` in the test command only silences its
  logs, it is not an egress switch. The relay also enforces its own policy.
  There is no inbound, UDP or IPv6 path: Wisp carries TCP streams; v64 turns
  the guest's UDP:53 into DoH in the browser. ICMP is not proxied.
- **The relay is a dependency.** No relay, no network; the adapter retries its
  WebSocket every 10 s but the guest keeps its lease and sees failures.
- **Fixed addresses.** v64's adapter always offers `192.168.86.100/24` with
  router `192.168.86.1`; this is not configurable through this SDK.
- **DHCP is manual on the Alpine live ISO.** The image has the e1000 driver but
  does not run a DHCP client on `eth0` by default; the gate runs
  `ip link set eth0 up` and `udhcpc`. Windows' own DHCP client runs at boot.
- **DNS via DoH needs public HTTPS** from the page's origin, independent of the
  Wisp relay. A guest that uses raw DNS fails there even if TCP works.
- **A fresh Windows OOBE needs both the NIC and a driver.** The e1000 is what
  Windows was missing at the hardware level, but the measured LTSC image had no
  in-box e1000 driver, so OOBE still had no adapter. A working relay is also
  required.

## Run the proof

Prerequisites: Node >= 24, pnpm, Chromium for Playwright, and a built/cached v64
tree. If `experiments/v64/.cache/` is absent, `pnpm setup:v64` clones the pinned
commit, builds the release Wasm/bundle and downloads + SHA-256 checks the ISO
(Rust `wasm32-unknown-unknown`, make, cc and Java are required). If the cache is
present, `-- --no-iso` only validates and records it.

```sh
pnpm install
pnpm setup:v64 -- --no-iso     # or: pnpm setup:v64
pnpm build
pnpm test:v64-sdk
pnpm test:v64-network
```

`pnpm test:v64-sdk` runs `packages/v64/test/x86-sdk.mjs`: a headless Chromium
Playwright proof against the package's harness and server. `pnpm test:v64-network`
runs `packages/v64/test/network-sdk.mjs`, which starts its own
`wisp-js-server` on an isolated loopback port, boots with the e1000 + Wisp and
proves DHCP/route/DNS/HTTP from inside the guest. Both skip with a printed
reason when the cache is absent. They write:

| Path | Contents |
| --- | --- |
| `packages/v64/results/latest.json` | gate, proof values, timings, capabilities, artifact hashes, serial tail |
| `packages/v64/results/canvas.png` | raw 1024×768 VGA canvas |
| `packages/v64/results/screenshot.png` | full page |
| `packages/v64/results/serial.txt` | complete serial transcript |
| `packages/v64/results/network.json` | NIC/relay, DHCP, address, `/proc/net/route`, DNS, HTTP, timings |
| `packages/v64/results/network-serial.txt` | complete networking run transcript |
| `packages/v64/results/network-canvas.png` / `network-page.png` | VGA canvas and page at the HTTP proof |

The gate fails if `uname -m` is not exactly `x86_64`, if
`echo X86-$((6*7))` is not exactly `X86-42`, if `exit 7` is not parsed as 7, if
the console API does not see a live command result, if the canvas is blank, if
the ISO is not Range-streamed, if the page reports an error, or if the measured
SDK boot exceeds the declared budget.

The networking gate fails if the guest does not bind `e1000` to `8086:100e`, if
`udhcpc` does not obtain `192.168.86.100` from `192.168.86.1`, if the kernel
route table has no default route through that gateway, if
`/etc/resolv.conf` omits it, if `wget http://example.com` does not return
`Example Domain`, or if the e1000 plugin was not fetched and hashed first.

### Boot budget and timeouts

| Variable | Default | Purpose |
| --- | ---: | --- |
| `V64_BOOT_BUDGET_MS` | 180 000 | Hard assertion on SDK boot (start → shell prompt) |
| `V64_BOOT_TIMEOUT_MS` | 300 000 | Emulator load and boot-to-login timeout |
| `V64_COMMAND_TIMEOUT_MS` | 120 000 | Default per-`exec` timeout |
| page timeout | budget + 60 000 | Playwright wait for `window.machine.state === "running"` |

The spike measured 52.2–52.4 s from emulator start to login on an idle host.
The SDK proof's latest committed run was 65.9 s; earlier runs measured
**69.1–77.0 s** across four runs on the same shared development host (Chromium
159.0.8154.6), so the 180 s budget is deliberately generous rather than a claim
that boot is always sub-minute. CI needs a declared machine class and this
budget; do not read the 52 s spike as a guarantee.

### Manual harness

```sh
pnpm build
node packages/v64/harness/server.mjs
# open the printed http://127.0.0.1:<port>/
# or /?boot=0 and call window.startV64() from the console
# network: /?net=wisp&wisp=wisp%3A%2F%2F127.0.0.1%3A6001%2F (`pnpm wisp`)
```

The package server reuses `experiments/v64/server.mjs`, which serves the pinned
build, BIOS, `/meta.json` and the ISO with HTTP Range support. `pnpm build` must
have produced `packages/v64/dist/` first.

## Measured run (committed `latest.json`, 2026-11-29)

Committed evidence: `packages/v64/results/latest.json`.

| Metric | Result |
| --- | ---: |
| SDK boot (emulator start → serial shell ready) | **65.9 s** |
| Page load → running | 66.0 s |
| v64 load (construct → `emulator-loaded`) | 0.08 s |
| Start → login prompt | 65.5 s |
| Login prompt → shell prompt | 0.40 s |
| `exec("uname", ["-m"])` | 0.48 s, exit 0, `x86_64` |
| `exec("sh", ["-c", "echo X86-$((6*7))"])` | 0.10 s, exit 0, `X86-42` |
| `exec("sh", ["-c", "exit 7"])` | 0.07 s, exit 7 |
| VGA canvas | 1024×768, 29 199 lit pixels, 4 colours |
| ISO streaming | 656 HTTP `206` responses, 51 628 032 bytes, 0 whole-file fetches |
| Networked boot (e1000 + Wisp, 2026-11-29) | **54.6–54.7 s** SDK boot; DHCP, route, DNS and HTTP proven (see above) |

Earlier four-run measurements gave 69.1–77.0 s; treat boot time as host-load
dependent. Boot is SeaBIOS + the Alpine kernel + initramfs + userspace. It is
not comparable to Unkernel's ~0.13 s unikernel boot. The proof asserts the
declared budget, not a fixed duration.

## Debian 13 installer screen (optional gate, not an installation)

`pnpm test:v64-debian` is the second non-Alpine x86-64 guest on this backend.
It boots the official Debian 13 (trixie) x86_64 **netinst** ISO with SeaBIOS,
i440fx, 1 CPU and 1024 MiB, edits the ISOLINUX entry to put the kernel on
`ttyS0`, and proves the guest reached the Debian installer's own debconf UI.

```sh
pnpm setup:v64-debian   # download + SHA-256 verify the netinst ISO (795 MB)
pnpm test:v64-debian    # skips with a clear message when the ISO is absent
```

`scripts/fetch-v64-debian.mjs` pins the release URL and the published digest
(taken from the mirror's `SHA256SUMS`), streams the image into the gitignored
`experiments/v64/.cache/debian/`, deletes a partial or mismatched download and
refuses to start below 5 GB free space. Rerunning reuses a hash-verified cache;
`-- --force` re-downloads. The server and harness gained an optional
`/image/debian.iso` route and `?iso=debian&login=0`; the Alpine paths are
unchanged.

| Item | Value |
| --- | --- |
| ISO | `debian-13.8.0-amd64-netinst.iso` |
| Size | 794 820 608 bytes (758 MiB) |
| SHA-256 | `3770c7a54890f7574a68a8b402e553806a81d6bccfb379554caad3a9a857931e` |
| Source | `https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/` (`SHA256SUMS`, checked 2026-11-29) |
| Firmware / machine | SeaBIOS, i440fx, no ACPI, no disk, no network |
| Guest | 1 CPU, 1024 MiB, 1024×768 VGA |

What the proof does (and what worked):

1. `V64Machine` starts the ISO with `waitForLogin: false`; `running` means the
   emulator started, not that a guest OS is up.
2. It sends **Tab** (PS/2 set-1 `0x0F`) at the ISOLINUX menu, types
   `" console=ttyS0,115200n8"` through v64's keyboard, and sends **Enter**
   (`0x1C`). Debian's default entry draws only on VGA; the added argument is
   what makes the kernel console and d-i use ttyS0. The first attempt at 8.0 s
   was too early; the attempt at 14.2 s booted.
3. It waits for the kernel to boot and for the installer's language screen on
   serial, and fails with the phase and both screenshots if that does not
   happen inside the budget (`V64_DEBIAN_BUDGET_MS`, default 240 000 ms).

Measured on 2026-11-29, shared development host, four passing runs:

| Metric | Result |
| --- | ---: |
| Emulator running → first serial byte (kernel) | 17.7–20.2 s |
| Emulator running → installer language screen | **76.6–78.9 s** (latest 76.9 s) |
| Page load → emulator running | 0.12–0.13 s |
| Installer serial transcript | 1 613 chars |
| ISO streaming | 1 460 HTTP `206`, 0 whole-file fetches, 90 144 768 bytes served |
| VGA at the marker | 1024×768, 16 lit pixels, 1 colour (blank console; UI is on ttyS0) |
| VGA boot menu (before the edit) | 640×480, `Debian GNU/Linux installer menu (BIOS mode)`, default `Graphical install` |

Exact serial evidence (ANSI box drawing preserved in
`results/debian-serial.txt`; this is the cleaned text):

```text
Starting system log daemon: syslogd, klogd.
Framebuffer not available; disabling graphical frontend
[!!] Select a language
Choose the language to be used for the installation process. The
selected language will also be the default language for the installed
system.
Language:
English
<Go Back>
<Tab> moves; <Space> selects; <Enter> activates buttons
```

That is the installer's *Select a language* step: the text frontend disabled
itself because no framebuffer was available, and debconf renders on the serial
console. The gate asserts those exact phrases (plus the kernel/syslog lines)
and the boot budget. Evidence written by the gate:

| Path | Contents |
| --- | --- |
| `results/debian.json` | gate, ISO/config, attempts, timings, capabilities, serial tail, exact screen text |
| `results/debian-serial.txt` | raw 1 613-char serial transcript |
| `results/debian-boot-menu.png` | VGA before the edit (the menu the keystrokes went to) |
| `results/debian-canvas.png` | VGA at the language-screen marker (blank text console) |
| `results/debian-screenshot.png` | full page at the marker |

Honest limits: **no installation is claimed.** No disk is attached, nothing is
partitioned or downloaded, there is no reboot/first boot, no desktop and no
network (the netinst installer would have nothing to fetch from). The serial
console is only reached because the proof edits the boot entry; booting the
untouched default entry was not measured as serial-visible. The graphical
installer and the `install`/`expert` text entries were not separately
exercised — the default `Graphical install` entry with the serial argument is
the configuration that reached the language screen. The ISO is cached and
gitignored, never committed.

## Pinned artifacts

`experiments/v64/.cache/` is gitignored. `pnpm setup:v64` checks out the exact
commit, applies `patches/v64/`, builds, and verifies the ISO digest. The digests
below are from one build with rustc 1.100.1 and the pinned Closure jar.
`v86.wasm` depends on the Rust toolchain (it is the same with and without
patch 0001, which is JavaScript only), so take your own build's pins from
`artifacts.json` or the manifest.

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `build/v86.wasm` | 2 941 858 | `7021ea5928d8f33b11c8d3bd005807335ef2e08fccf7be5a144ebeb38e214367` |
| `build/libv86.js` | 957 614 | `bdf4c7057340bb1be92134152111a5fa721192ab7296eb30a68cb176dc594831` |
| `build/v86-bochs-vga.js` | 44 376 | `ce8415006ca38dc53bd807323fc01fcfc47e9d3c31b7aad3934636e4408d1984` |
| `build/v86-e1000.js` | 29 319 | `50d50c0bd88581b0f5c7d871e35c1703cfb1b18a47759d915c6740565f5bbdc4` |
| `build/v86-tpm.js` | 10 071 | `1362cd21d22cc2097b34140ca45d0499cc5264e96b5285ad1ec54298fd61d1f1` |
| `build/libtpms.wasm` | 2 127 439 | `90be68ea3cb48371fa70bcbe52f06e482f9939165e20ac5dd5feacd8c2bc2f5f` |
| `bios/seabios.bin` | 131 072 | `73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98` |
| `bios/vgabios.bin` | 36 352 | `a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880` |
| `bios/ovmf-code.fd` | 3 653 632 | `33090cc07675baa5190d9f1e84bf5176b33bcbfa9bacac522961150cdb6dbb2a` |
| `bios/ovmf-vars.fd` | 540 672 | `5d2ac383371b408398accee7ec27c8c09ea5b74a0de0ceea6513388b15be5d1e` |
| `bios/ovmf-secure-code.fd` | 3 653 632 | `32807682a9e5c0e2d192ecb6077941d4be8bcfa6b9cd6e60830c3a9f48c0555a` |
| `bios/ovmf-vars-ms.fd` | 540 672 | `939b65c9cde1c802fa5fee66c76e83b9da3ad0bc27c17d03a9a6da9f710e6253` |
| `alpine-virt-3.24.0-x86_64.iso` | 69 206 016 | `6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102` |
| `alpine-standard-3.24.0-x86_64.iso` (TPM) | 369 098 752 | `9f8bf67c1604381bf056f907d77adaf301fad9cc7b9e1fb73660c1b66f3ebd9f` |
| `debian-13.8.0-amd64-netinst.iso` (Debian gate) | 794 820 608 | `3770c7a54890f7574a68a8b402e553806a81d6bccfb379554caad3a9a857931e` |

v64 commit: `bc033e209fe7add85f6f66a0b29d8c23ea896eeb`.

## The v64 patch set

The build is the pinned commit **plus** the committed series in
[`patches/v64/`](https://github.com/wirtualize/webmachine/tree/main/patches/v64).
The policy for carrying, dropping and upstreaming a patch is
[ADR-0014](https://github.com/wirtualize/webmachine/blob/main/docs/decisions/0014-v64-patch-set.md).

| Patch | Applied | Effect |
| --- | --- | --- |
| `0001-hpet-non-legacy.patch` | always | The Q35 HPET no longer advertises the legacy replacement route; needed for Windows 11 24H2/25H2 to pass clock initialisation |
| `diagnostics/0001-wm-watch.patch` | `--diagnostics` only | Guest-debugging hooks (RIP rings, fault and reset traces, serial capture); slower, not for release or benchmarks |

```sh
pnpm setup:v64                     # pin + default series
pnpm setup:v64 -- --diagnostics    # plus the diagnostics; rerun without to remove
pnpm test:v64-patches              # apply logic + the patched HPET, a few seconds
```

`setup:v64` compares the files in `experiments/v64/.cache/v64` with the tree
that pin + series produces. If they differ (dirty, half-patched, or another
series) it restores the pin, applies the series and rebuilds; changes it did
not make itself are first saved to `experiments/v64/.cache/discarded/` (`--force`
deletes the whole checkout instead). Develop
a patch in a separate checkout, not in the cache. A patch that no longer
applies stops the setup before anything is modified.

`artifacts.json` (`v64.patches`, `v64.tree`) and the staged
`/v64/manifest.json` (`v64.patches`) record each patch name and SHA-256;
`setup:v64-demo` refuses to stage a build made from a different series, or one
rebuilt or edited since `artifacts.json` was written. Build outputs are copied
into the app (only the ISOs are hardlinked), so a later build in the cache
cannot change a staged file under its recorded digest.

## Artifact integrity

The SDK fetches and hashes every small artifact the selected firmware/TPM path
uses **before** it constructs v64. A recorded digest that does not match throws
`V64IntegrityError` naming the artifact, and the guest never starts. An absent
digest is not a failure by default: it is reported as unverified. Set
`requireIntegrity: true` to refuse a boot unless every small artifact has a
matching pin.

| Artifact option | Pin | How the verified bytes reach v64 |
| --- | --- | --- |
| `wasmUrl` | `wasmSha256` | `blob:` URL from the hashed bytes (`wasm_path` is URL-only) |
| `graphicsAdapterUrl` | `graphicsAdapterSha256` | `blob:` URL |
| `biosUrl` / `vgaBiosUrl` | `biosSha256` / `vgaBiosSha256` | `{ buffer }` |
| `uefiCodeUrl` / `uefiVarsUrl` | `uefiCodeSha256` / `uefiVarsSha256` | `{ buffer }` (vars writable) |
| `uefiSecureCodeUrl` / `uefiSecureVarsUrl` | `uefiSecureCodeSha256` / `uefiSecureVarsSha256` | `{ buffer }` |
| `tpmPluginUrl` / `tpmWasmUrl` | `tpmPluginSha256` / `tpmWasmSha256` | `blob:` URL |
| `netAdapterUrl` (only with `network: "wisp"`) | `netAdapterSha256` | `blob:` URL |
| ISO (`iso.sha256`) | `iso.verify: true` | `{ buffer }`; size and SHA-256 checked |

Because v64 receives the hashed bytes (directly or through a blob URL), there is
no verify-then-refetch window for those artifacts. `libv86.js` is the exception:
the page executes it before the SDK runs, so the SDK cannot verify the
already-running bundle. A same-origin compromise that can rewrite JavaScript
can therefore also replace the emulator; the integrity pins catch asset-only
tampering, stale caches and partial deploys.

The ISO stays streamed with HTTP Range by default; its manifest digest is
**recorded, not verified**. `iso.verify: true` downloads the whole image,
checks its declared size and SHA-256, and boots the in-memory bytes. That path
holds the ISO in memory for the machine's lifetime and refuses an image over
`iso.verifyMaxMiB` (default 128 MiB; the Alpine virt ISO is 66 MiB). The
`/v64.html` page labels the default ISO digest "recorded, not verified" and
opts in with `?verifyiso=1`.

`stats().integrity` reports the distinction directly:

```ts
{
  verified: ["wasm", "graphicsAdapter", "bios", "vgaBios"],
  recordedOnly: ["iso"],
  unrecorded: [],
  assets: [{ name: "bios", sha256: "73e3…", verified: true, delivery: "buffer", ... }],
  iso: { sha256: null, recordedSha256: "6cd1…", verified: false, delivery: "streamed" },
  verificationMs: 21.4,
}
```

`stats().iso.sha256Verified` is false unless `iso.verify` actually hashed the
bytes. `/meta.json` and the setup script still record the pinned digest; they
are provenance, not a runtime check.

## UEFI (OVMF) firmware

`V64BootSpec.firmware: "uefi"` (or `?uefi=1` on the lab page) replaces
SeaBIOS with OVMF and forces q35 + ACPI; `capabilities.firmware` reports
which firmware is in use. `pnpm setup:v64` verifies the pflash images in
the pinned v64 checkout against their upstream SHA-256, and
`pnpm setup:v64-demo` copies them to `apps/web/public/v64/bios/` (gitignored
like the rest of the demo assets). Missing or modified firmware fails both
steps instead of falling back to SeaBIOS.

Alpine 3.24 boots through OVMF with an IDE disk and reports
`/sys/firmware/efi`; the Playwright gate asserts
`capabilities.firmware === "uefi"`, `EFI_OK` from the guest, and `/dev/sda`.
Windows 11 media needs this boot path in practice.

UEFI loads the ISO before boot instead of streaming it with HTTP Range.
OVMF's ATAPI driver deadlocks on v64's lazily loaded Range-backed CD (the
first 2048-byte read never completes and Bds stays at the TianoCore logo);
the SDK therefore passes `async: false` for the CD only when
`firmware === "uefi"`. SeaBIOS keeps the streaming path. The verified OVMF
code and vars bytes are passed as buffers, so `uefiCodeSha256` /
`uefiVarsSha256` (or the Secure Boot pair) close the firmware TOCTOU too. The
gate takes about 1.5–2.5 min depending on host load (OVMF's Bds plus the
ISO's GRUB loader dominate).

`secureBoot: true` requires `firmware: "uefi"` and q35 and selects
`bios/ovmf-secure-code.fd` + `bios/ovmf-vars-ms.fd` (Microsoft keys). It is
wired but not gated: no signed ESP is committed, so firmware enforcement is
not measured here.

## TPM 2.0

`V64BootSpec.tpm: true` attaches v64's TPM 2.0 behind the CRB interface at
`0xFED40000` and loads the plugin/module (`build/v86-tpm.js`,
`build/libtpms.wasm`). Both are fetched and hashed first and passed as
`blob:` URLs over the verified bytes. It requires `acpi: true`: Linux
binds `tpm_crb` to the ACPI `MSFT0101` device, and the firmware writes its
event log into the TPM2 table. The TPM's permanent state is in memory for the
life of the machine; there is no state image, persistence, or Physical
Presence Interface in this SDK.

`pnpm setup:v64` builds the plugin with the pinned Closure Compiler and copies
`bios/libtpms.wasm`; neither needs a new system package. The LTS ISO needed by
the probe is optional (352 MiB):

```sh
pnpm setup:v64 -- --tpm     # also fetch alpine-standard-3.24.0-x86_64.iso
pnpm setup:v64-demo
pnpm test:v64-tpm           # real boot + TPM probe (SeaBIOS)
pnpm test:v64-tpm-uefi      # the same probe on OVMF (q35)
```

The proof boots Alpine 3.24's **standard/LTS** image because the virt kernel
in the default ISO is built with `# CONFIG_TCG_TPM is not set`. It fails
unless the guest reports all of: `/dev/tpm0` present, driver `tpm_crb`,
`/sys/class/tpm/tpm0/tpm_version_major` = `2`, device HID `MSFT0101`,
`tpm-rng-0` in the hwrng list, a valid `TPM2_GetRandom` response through
`/dev/tpm0`, and a non-empty firmware event log plus a SHA-256 PCR 0.

Measured on 2026-11-29 (BIOS/SeaBIOS, i440FX, 1 CPU, 512 MiB, shared host):

| Probe | Result |
| --- | --- |
| Boot to serial shell | **106.3–228.9 s** over three boots; latest gate **117.4 s** |
| `DRIVER`, `VERSION`, `HID` | `tpm_crb`, `2`, `MSFT0101` |
| hwrng | `tpm-rng-0` |
| `TPM2_GetRandom` (`0x17b`, 16 bytes) | valid 28-byte response through `/dev/tpm0` |
| firmware event log | 992 bytes |
| PCR 0 | 64 hex chars, SHA-256 |

`pnpm test:v64-tpm-uefi` (`V64_TPM_FIRMWARE=uefi`) runs the same probe on
OVMF/q35. It passes: shell in **102.6 s**, same device and GetRandom results,
and a **2837-byte** firmware event log (OVMF measures more). The earlier
OVMF attempt stalled because the firmware's ATAPI driver deadlocked on the
asynchronous Range-backed CD; the UEFI path now loads the ISO synchronously,
which fixed both this boot and the repository's Alpine UEFI gate.

This is a software TPM for guests that require one, not a hardware root of
trust. The page, host and anyone with the memory image can read or change its
state; there is no endorsement certificate, tamper resistance or meaningful
remote attestation.

## Secure Boot

`V64BootSpec.secureBoot: true` uses OVMF's Secure Boot + SMM build
(`bios/ovmf-secure-code.fd`) with Microsoft's enrolled keys
(`bios/ovmf-vars-ms.fd`), both staged from the pinned v64 tree. It requires
`firmware: "uefi"` and q35 (the variable services run in SMM). The firmware
verifies every image it loads; unsigned media is refused.

This option is wired through v64's documented `firmware.secure_boot` contract
and the Microsoft-key variable store, but **no signed-media boot is gated in
this repository**. Alpine's ISO boot loader is not signed, so a Secure Boot
boot of it is expected to be refused. A real gate needs a signed ESP (v64's
upstream test uses a test key and an Authenticode-signed EFI application, and
needs mingw/openssl) or a signed Windows image, neither of which is committed.

## ACPI and CPU count

`V64BootSpec.acpi: true` (or `?acpi=1`) enables v64's ACPI tables; the
disk+ISO boot path works with it (Alpine reaches the login prompt in ~60 s).
One Enter is sent automatically when the ISO stops at ISOLINUX `boot:` or
Windows setup's "Press any key to boot from CD". `cpus` accepts 1–8 and forces
ACPI; with 2 cores the Alpine ISOLINUX path stalls after Enter, so the lab
boots Alpine with one CPU. Windows 11 expects at least 2 cores; the Windows
lab passes `?cpus=2`.

`smpJit: true` opts into v64's `experimental_smp_jit` for `cpus > 1`. Without
it v64 runs multicore through the cooperative interpreter (v64's documented
default); a 2-vCPU Windows boot executed both cores and exchanged IPIs but did
not reach a desktop in 63 minutes. With it the same installed Windows 10 disk
reached the `wm` desktop in 16.3 minutes, reported 2 processors in the guest
and kept its e1000/Wisp network (`experiments/windows/smp/`). `get_jit_info()`
reports `ir.enabled = 1`, so the SDK passes the option through. Upstream still
calls the multicore JIT experimental; this is one measured desktop, not a
stability matrix.

`cpuFeatures: "x86-64-v1" | "x86-64-v2" | "x86-64-v3"` pins v64's CPU feature
preset. Omitted means v64's `x86_64` default, which already has every released
extension (v3-class). Use it to pin the documented Windows 11 baseline
(`x86-64-v2`) or to compare presets; it is wired, not yet gated.

## Machine type and i440fx UEFI

`machineType: "i440fx"` (default) or `"q35"` selects the PC layout. UEFI
defaults to q35. On i440fx, OVMF needs QEMU's PIIX layout and v64 refuses to
start without `qemu_compatible`; `V64Machine` therefore enables it
automatically for i440fx + UEFI, rejects an explicit `false`, and rejects the
flag on q35 where it has no meaning.

That path is real: `/v64.html?uefi=1&machine=i440fx&disk=64&acpi=1` boots
Alpine through OVMF in **130.9 s**, and the guest reports `/sys/firmware/efi`
and `/dev/sda`. It is the configuration `docs/research/nano11-boot.md` used to
get past the q35/OVMF BDS stall. The default gate stays on q35; the i440fx gate
is opt-in:

```sh
WM_V64_I440FX=1 pnpm exec playwright test tests/browser/v64-demo.spec.ts -g i440fx
```

## Snapshots

`machine.snapshot()` captures a running machine with v64's own `save_state()`
and returns a self-describing `V64Snapshot`; `snapshotBytes()` serializes it
into one `WMV64SNP` byte array (magic, version, JSON header, and a CRC-32 over
the header and state bytes). `V64Machine.restore(snapshot, spec?)` (or `restoreBytes(bytes, spec?)`)
creates a fresh machine and restores the state before running the guest.

```ts
const snapshot = await machine.snapshot();      // or machine.snapshotBytes()
// later, in the same page or after a reload
const restored = await V64Machine.restore(snapshot); // or restoreBytes(bytes)
const out = await restored.exec("cat", ["/tmp/before-snapshot"]);
```

What is captured:

- v64 emulator state: CPU, guest RAM, devices, VGA, writable OVMF variables and
  the in-memory TPM store, exactly as `save_state()` returns it;
- the machine configuration (memory, CPUs, firmware, machine type, CPU
  features, ACPI/TPM/Secure Boot, ISO config, disk backend/name/size, cmdline,
  display, login prompts) plus the resolved ISO URL/size/SHA-256;
- SHA-256 digests of every artifact the boot used, so restoring against a
  different v64 wasm, VGA adapter, BIOS/OVMF or plugin fails before the guest
  starts;
- the bounded serial replay text, serial byte counter and whether the serial
  shell was ready;
- for an `IdbDisk`/`OpfsDisk`, only a v64 write-back reference: the image's
  identity UUID, size and monotonic generation. The disk's bytes stay in
  IndexedDB/OPFS and are not copied into the snapshot.

What is refused:

- `network: "wisp"` machines (v64's state holds NIC registers, not the host
  Wisp connection);
- `mediaDisks` (v64's single-buffer state copies every read-only `SyncBuffer`
  in full, which is huge for installer media);
- machines over 2048 MiB of RAM (extended RAM needs v64's `save_state_stream`,
  not implemented here);
- snapshotting while an `exec` is in flight, or a second snapshot while one is
  running;
- restoring a snapshot whose configuration, ISO provenance or artifact digests
  differ, or whose persistent disk was written after the snapshot (the
  generation check is persisted in a metadata record for IdbDisk and in
  `meta.json` for OpfsDisk, so it survives reloads; a streamed ISO is checked
  by URL, size and recorded SHA-256, not by rehashing its bytes);
- corrupt, truncated or wrong-version `WMV64SNP` bytes (the CRC-32 covers the
  header and state and is verified before the header is parsed or trusted).

Limits: the snapshot is v64's single-buffer state (no compression or chunked
storage, and `snapshot()`/`restore()` hold the full state in memory; `snapshot()`
stops the emulator briefly and resumes it). A memory disk and an
`iso.verify: true` CD are `SyncBuffer`s, so their full bytes are part of the
state; use `IdbDisk`/`OpfsDisk` for large disks and streamed ISO mode for large
ISOs. Host tools that write IdbDisk chunks directly (`preload-disk.mjs`,
`patch-idb-chunks.mjs`, `experiments/windows/nano11/idb-ntfs.mjs`) bypass the
metadata generation. Opening an existing IdbDisk/OpfsDisk with a different size
refuses instead of re-identifying its data. The VGA device state is
restored, but the page canvas may stay blank until the guest next updates the
display. Restoring a snapshot does not wait for a login prompt; `exec` works
when the snapshot recorded a ready serial shell. The browser proof has not yet
been extended to snapshot/restore; unit tests cover the container, config/disk
checks, IdbDisk persistence and the real OPFS worker protocol over a fake OPFS.

## In-memory disk

`V64BootSpec.disk: { sizeMiB }` attaches an ATA/IDE `hda` backed by a
`SyncBuffer` (an `ArrayBuffer`), with CD-first boot order. The guest sees
`/dev/sda` and writes persist for the session; nothing is saved yet. The demo
page exposes it as `?disk=<MiB>` (1–4096). Capabilities report
`persistence: ["memory-disk"]`.

## Limits (honest)

- **The Alpine lab boots one guest CPU.** `cpus` accepts 1–8 and is passed to
  v64 as `cpu_cores` (more than one forces ACPI and `capabilities.smp`), but
  the 2-CPU Alpine ISO path is not gated here: it stalls after ISOLINUX.
  Windows 11 media expects at least 2.
- **Text-mode VGA only.** The `bochs_vga` adapter draws the Alpine console. No
  X server, Wayland, framebuffer app, GPU, WebGPU or audio. `runtimeResize` is
  false; the canvas can be scaled with CSS but the guest video mode is fixed.
- **No audio or PTY.** The ISO is a read-only live image; a memory or
  IndexedDB `IdbDisk` survives the session. Snapshots exist with the limits
  above (no Wisp connection, media disks, >2048 MiB RAM, streaming or
  compression); the TPM's permanent state lives in memory unless captured in a
  snapshot.
- **Networking is opt-in** (`network: "wisp"` + `wispUrl`): public TCP egress
  only, no inbound, UDP or IPv6, fixed `192.168.86.100/24`, and a relay
  dependency. The default is still no NIC.
- **TPM is gated on BIOS + ACPI and on OVMF/q35 with Alpine's LTS kernel.**
  The default Alpine virt kernel has no TPM driver. Secure Boot is wired but
  no signed-media boot is gated.
- **No TPM 1.2, PPI, state image or attestation.** The CRB is v64's software
  TPM, not a root of trust.
- **`exec` is the serial shell**, with the limits above. It is not a guest
  agent, does not carry binary I/O, and cannot survive a command that consumes
  its own stdin.
- **Keyboard helpers are pass-through only.** `typeText`/`sendScancodes` call
  v64's PS/2 controller. The SDK gate does not prove guest keyboard input; the
  `/v64.html` demo gate additionally proves delivery to the guest's
  `/dev/input/event0` for six mapped keys.
- **No Windows, DOS or 32-bit guest gate in this package.** The Alpine gate is
  x86_64 long mode, text VGA and a serial shell; the Debian gate reaches the
  netinst installer's language screen over serial. The separate Windows lab
  (`docs/windows-install.md`, `experiments/windows/`) installs and first-boots
  a stripped Windows 10 LTSC image and reaches a local-account Explorer desktop;
  it is not a general Windows, DOS, 32-bit or application claim.
- **Not integrated** into `packages/core` or the shared `Machine` contract. The
  separate `/v64.html` lab page uses this package directly.
- **Not a security review.** v64 is a young fork with one visible maintainer;
  one commit and one ISO are pinned. Untrusted images are a large device-model
  attack surface. Artifact hashes catch asset-only tampering, not a
  same-origin attacker who can rewrite the JavaScript that already executes.
- Boot cost is 54–77 s on the shared development host across the committed
  runs. That is full-system emulation, not a Unkernel-style boot. Fetching and
  hashing the small artifacts adds tens of milliseconds locally; opt-in ISO
  verification adds the 66 MiB download and hash.
- Blob URLs are used for URL-only options (wasm and JS plugins). A page with a
  strict CSP must allow `blob:` in `script-src`/`worker-src` and `connect-src`;
  the default lab has no CSP.

## Tests

```sh
pnpm --filter @wirtualize/webmachine-v64 test   # Node unit tests, no VM
pnpm test:v64-sdk                              # real Alpine proof, ~70-90 s
pnpm test:v64-network                          # e1000 + Wisp DHCP/DNS/HTTP proof, ~60-90 s
pnpm setup:v64-debian                          # optional Debian netinst ISO (~795 MB)
pnpm test:v64-debian                           # Debian installer language screen, ~80 s
pnpm test:v64-tpm                              # real TPM 2.0 proof, ~2-4 min (needs --tpm assets)
pnpm test:v64-tpm-uefi                         # the same proof on OVMF/q35, ~2 min
pnpm test:v64-demo                             # /v64.html gates, ~6-8 min
WM_V64_VERIFY_ISO=1 pnpm test:v64-demo         # adds the opt-in whole-ISO verify boot
pnpm exec playwright test tests/browser/v64-demo.spec.ts -g "OVMF UEFI" --project=chromium
                                               # OVMF + EFI_OK + /dev/sda, ~1.5-2.5 min
```

`pnpm test:v64-tpm` skips with a clear message when the TPM plugin, module or
LTS ISO is not staged. It writes `results/tpm.json` and `results/tpm-serial.txt`.
`pnpm test:v64-debian` skips the same way without the Debian ISO and writes
`results/debian.json`, screenshots and the serial transcript.

Unit tests cover shell quoting, marker generation, command framing, output and
exit-status parsing, chunk/boundary handling, CRLF normalisation, the bounded
replay buffer, capability reporting, spec validation, the snapshot container and
its config/artifact/ISO/disk checks, IdbDisk's persisted generation and the
real OPFS worker's metadata protocol over a fake OPFS directory. They do not
need a browser or a VM. The browser proof is the only compatibility claim.

## Licences and provenance

- v64: BSD-2-Clause, copyright the v86/v64 contributors. It is downloaded and
  built from the pinned commit; its source, Wasm and browser bundle are not
  committed. `patches/v64/` holds WebMachine's modifications (diffs with
  upstream context lines, BSD-2-Clause; upstream's licence text is
  `patches/v64/LICENSE.v64`).
- SeaBIOS / SeaVGABIOS: LGPLv3, from the v64 `bios/` tree; not committed.
- OVMF / edk2: BSD-2-Clause-Patent, from the v64 `bios/` tree. The Microsoft
  Secure Boot objects in `ovmf-vars-ms.fd` are BSD-2-Clause-Patent. Not
  committed here.
- libtpms 0.10.2 and OpenSSL 3.5.9: compiled into `bios/libtpms.wasm` by
  v64's `tools/libtpms/build.sh`; their licence texts are in v64's
  `bios/LIBTPMS-LICENSES.txt`. Not committed here.
- Alpine Linux 3.24.0 virt and standard x86_64 ISOs: downloaded from the
  official mirror and SHA-256 verified; not redistributed here. Alpine's
  package licences apply.
- The adapter, SDK, harness, server wrapper and tests in this package are
  WebMachine code (MIT).
- See `THIRD_PARTY_NOTICES.md` in the repository root.
