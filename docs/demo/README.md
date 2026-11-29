# Demo recording

Committed artifact:

| File | What it is |
| --- | --- |
| `webmachine-demo.webm` | 39.9 s, VP9, 1280×800, 20 fps, 1.2 MB |
| `webmachine-demo.png` | Poster frame (1280×800) taken from the same run |

Recorded 2026-11-29 with `pnpm demo:record` on the development host (Chromium
159, headless, 256 MiB guest). It is the bundled Unkernel base shell: no
Alpine, SMP kernel or v64 assets are involved.

## What the recording shows

1. The page boots Linux 7.3 aarch64 (compiled to wasm) to the base shell in
   about a second.
2. `uname -a`, `cat /proc/version`, `free`, `nproc`, `cat /proc/fb` and
   `ps | head -4` report the guest's own kernel, RAM, CPU, framebuffer device
   and processes.
3. A 20 000-iteration shell loop runs in the guest and prints `loop=20000`.
4. A file is written to `/tmp` and read back.
5. The machine is suspended with the **suspend** control, resumed, and the
   file is read again — the in-memory snapshot restored it.
6. `df` and `uptime` close the session; a cleared final screen restates
   `aarch64` and the restored `snapshot.txt`.

Every command is typed into the page's terminal. The recorder asserts each
expected output **after** the command, so a boot-log line cannot satisfy a
check by accident. It fails if the page throws, the console logs an error, the
machine leaves `running`, the video is empty, or the result exceeds 120 s or
8 MiB.

## Reproduce

```bash
pnpm install
pnpm exec playwright install chromium   # once
pnpm demo:record                        # writes the two files above
```

Prerequisites:

- Node 24+ and `pnpm install` in this repository.
- Playwright's Chromium (`pnpm exec playwright install chromium`).
- `ffmpeg` and `ffprobe` on `PATH`; the script re-encodes the raw Playwright
  capture with libvpx-vp9 to stay inside the size budget.
- Port 5199 free, or `WM_DEMO_PORT=... pnpm demo:record`.

The script starts and stops Vite itself (dev server, `apps/web`). It writes to
a temporary directory, then copies only the encoded WebM and the poster into
this folder. Nothing under `node_modules` or `test-results` is committed.

If ffmpeg is unavailable the script exits non-zero instead of committing a
larger or unverified file.

## What it does not show

- **No framebuffer graphics.** The base shell has no guest program that opens
  `/dev/fb0` for presentation, so the display tab stays hidden. `cat /proc/fb`
  does show the `kwfb` device and `fbset` its 640×480 mode. A real framebuffer
  recording needs `glimmer`, which ships with the optional Alpine image.
- No networking, audio or v64/x86-64 path. Those have their own gates in
  `STATUS.md` and are not implied by this clip.
- The 40 s length is deliberate: it stays small and covers one honest flow. A
  longer walkthrough is tracked separately in `ROADMAP.md`.
