# ADR-0011: v64 guest networking: Intel e1000 over a Wisp relay

- Status: accepted
- Date: 2026-11-29

## Context

The experimental v64 backend hard-coded `net_device: { type: "none" }`. Every
x86-64 guest therefore had no NIC. That is not a neutral default: a freshly
installed Windows 10 LTSC reaches OOBE and reports no adapters, and no x86
guest can fetch anything. The aarch64 Unkernel backend already has a real Wisp
path, so the platform supports the transport; only this backend was unplugged.

The pinned v64 build (`bc033e2`) accepts `network_relay_url` or
`net_device.relay_url`. It selects its Wisp adapter only when that string
starts with `wisp://` or `wisps://`; any other string selects its older raw
Ethernet WebSocket relay, a different protocol. Its built-in virtio-net needs
no plugin, while `ne2k` and `e1000` are lazy device plugins
(`build/v86-ne2k.js`, `build/v86-e1000.js`). The Wisp adapter itself is the
DHCP server and NAT for a fixed `192.168.86.100/24` guest address.

## Decision

1. Add `V64BootSpec.network?: "none" | "wisp"` (default `"none"`) and
   `wispUrl?: string`. `"wisp"` requires a `wisp://`/`wisps://` URL; `ws://`
   and `wss://` are accepted as aliases and normalized to the wisp scheme,
   because that is the scheme v64 dispatches on. Other schemes, credentials
   and fragments are rejected. Supplying `wispUrl` without `network: "wisp"`
   is rejected instead of ignored.
2. Attach an **Intel 82540EM e1000**, not virtio-net or NE2000. It is the card
   Windows images most often carry a driver for, Linux's virt kernel has both,
   and virtio-net on Windows would require guest driver media this SDK does not
   ship. The e1000 plugin is fetched and SHA-256-pinned like the display
   adapter; its verified bytes reach v64 through a blob URL in
   `net_device.plugin_path`. A driver must still exist in the guest image: the
   measured Windows 10 LTSC profile enumerated `8086:100e` but had no e1000
   driver package, so its `ipconfig` showed no adapter (see Evidence).
3. Pass `net_device: { type: "e1000", relay_url: wispUrl, plugin_path }` and
   report `capabilities.network = ["wisp"]` plus `stats().network` with the
   relay, NIC and v64's fixed guest/router/DNS values. With `"none"` the SDK
   keeps `{ type: "none" }` and reports `[]`.
4. `pnpm test:v64-network` starts its own `wisp-js-server` on an isolated
   loopback port and proves e1000 binding, DHCP, `/proc/net/route`, DNS and an
   HTTP fetch inside Alpine. It skips with a printed reason when the pinned
   cache is absent.

## Consequences

- The default stays offline; enabling the network is an explicit opt-in.
- Guest TCP is real and measured (`Example Domain` via `wget`), but egress is
  public TCP only. `wisp-js-server` blocks loopback/private destinations by
  default (`-L NONE` only turns off logging), Wisp does not carry UDP or ICMP,
  and there is no inbound or IPv6 path. v64 answers the guest's UDP:53 through
  the browser's DoH clients, so DNS needs public HTTPS independently.
- The relay is an availability dependency; the adapter retries its WebSocket
  every 10 s but the guest sees failures while it is gone.
- The guest address, router and DNS are v64's fixed adapter values, not SDK
  configuration.
- The lab pages gain `?net=wisp&wisp=<relay>` and form controls; `none` remains
  the default. A fresh Windows OOBE sees the e1000 hardware, but this rebuilt
  LTSC image has no e1000 driver: `ipconfig` still showed no adapter and the
  OOBE update step stalled. Follow-up (2026-11-29/30): the pinned Intel
  PRO/1000 driver CD (`experiments/windows/driver/`) binds `oem2.inf` to
  `8086:100E`, DHCPs `192.168.86.100/24` and `curl http://example.com` returns
  the real page through the relay; Windows TCP is now measured, gated by
  driver media the SDK itself does not ship.

## Evidence

`pnpm test:v64-network` (2026-11-29, Chromium 159.0.8154.6,
`wisp-js-server` 0.5.3): Alpine 3.24 booted in 54.6–54.7 s with the NIC; the guest
bound `8086:100e` to `e1000`, obtained `192.168.86.100` from `192.168.86.1`,
had a default route (`/proc/net/route` `0156A8C0`), `nameserver 192.168.86.1`,
and `wget http://example.com` returned `Example Domain` in 278–371 ms. See
`packages/v64/results/network.json`.

The Windows OOBE probe (`experiments/windows/media/results/
2026-11-29T20-05-00Z-win-net-oobe.json`) booted the installed LTSC disk with the
same `network: "wisp"` path: PnP listed `PCI\VEN_8086&DEV_100E` as "Ethernet
Controller", but the driver store had no e1000 package and `ipconfig` showed no
adapter. The OOBE network page advanced to "Just a moment..." and stalled.
