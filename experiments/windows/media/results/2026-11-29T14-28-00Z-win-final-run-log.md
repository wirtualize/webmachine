# Windows install retry: run log (persistent storage)

Live log for the plan in `2026-11-29T14-05-00Z-win-final-plan.md`. Entries are
appended as checkpoints complete; the result JSON is written at the end.

| UTC | Phase / event | Host free | IDB store | Notes |
| --- | --- | ---: | ---: | --- |
| 14:03:20 | storage probe (icon.svg, before boot) | 10.0 GB | 0 | `persisted()` false; page `persist()` **denied**; `estimate().quota` 10 GiB |
| 14:03:50 | CDP `Browser.grantPermissions durableStorage` | 10.0 GB | 0 | `persisted()` true while the CDP connection lives; dropped on disconnect |
| 14:04:27 | storage keeper connected | 10.0 GB | 0 | verifies `persisted: true`, re-grants every 30 s |
| 14:08:30 | page open, machine running | 10.0 GB | 32 KiB | status bar `storage: persistent`, `navigator.storage.persisted()` true |
| 14:17:00 | Setup language screen (8.5 min after open) | 10.0 GB | 1 MiB | `win-final-setup-language.png` |
| 14:17:20 | Shift+F10 WinPE console | 10.0 GB | 1 MiB | `win-final-winpe-console.png` |
| 14:17:45 | `X:\sources\setup.exe /unattend:D:\unattend.xml` | 10.0 GB | 1 MiB | "Setup is starting" at 14:18:31 |
| 14:28:20 | Copying Windows files done; Getting files ready 0% | 9.8 GB | 11 MiB | `win-final-checkpoint-01.png`; disk partitioned/formatted by the answer file |
| 14:38 | apply 9% (running) | 9.7 GB | 139 MiB | store grows ~13 MiB/min |
| 14:48 | apply 9% | 8.4 GB | 493 MiB | `win-final-checkpoint-02.png`; ~55 MiB of store per percentage point |
| 14:49 | freed stale Chromium 1.64 builds | 9.0 GB | 493 MiB | `chromium-1254`, `chromium_headless_shell-1254` (696 MB); repo pins Playwright 1.65.1 |
| 14:59 | apply 18% | 9.6 GB | 1.0 GiB | `win-final-checkpoint-03.png`; 18 points in 31 min (~0.58/min) |
| 15:00 | freed npm cache + gradle zip | 11 GB | — | `npm cache clean --force` (850 MB), `gradle-dist/*.zip` (129 MB); host headroom for the final store |
| 15:18 | apply 39% | 9.6 GB | 2.0 GB | `win-final-checkpoint-04.png`; 18→39 in 19 min |
| 15:37 | apply 62% | 8.7 GB | 2.8 GB | `win-final-checkpoint-05.png` |
| 15:56 | apply 73% | 8.3 GB | 3.3 GB | `win-final-checkpoint-06.png` |
| 16:15 | apply 86% | 7.7 GB | 3.9 GB | `win-final-checkpoint-07.png` |
| 16:30 | apply **97%** — the point the previous run stalled | 6.7 GB | 4.9 GB | origin directory present, `persisted: true`, quota 15.9 GB |
| 16:34 | apply **100%** | 6.6 GB | 5.1 GB | `win-final-apply-97-a.png`; "Getting files ready" complete |
| 16:38 | "Installing features" done, **Installing updates** | 6.5 GB | 5.1 GB | `win-final-apply-97-b.png`; the previous run never reached this phase |
| 16:44 | Setup UI gone; installed OS booting (Windows logo) | 6.5 GB | 5.1 GB | `win-final-updates-b.png` |
| 16:57 | first boot: "Getting devices ready 14%" | 6.5 GB | 5.1 GB | `win-final-firstboot-7.png`; `ver` later reads 10.0.19044.3324 |
| 17:05 | "Getting ready" | 6.5 GB | 5.1 GB | `win-final-firstboot-11.png` |
| 17:44 | OOBE "Just a moment..." | 6.5 GB | 5.1 GB | `win-final-firstboot-21.png` |
| 18:15 | OOBE "Why did my PC restart?" (update-required page) | 6.5 GB | 5.2 GB | `win-final-firstboot-28.png`; installed-system cmd + `ipconfig` show no adapter (`win-final-oobe-installed-ver.png`) |
| 18:17 | BypassNRO set in the installed registry, reboot | 6.5 GB | 5.2 GB | `win-final-oobe-bypassnro.png`; the same OOBE page returned |
| 18:30 | Ctrl+Shift+F3 audit mode | 6.5 GB | 5.2 GB | `win-final-audit-attempt-1.png` |
| 18:41 | logon screen "Administrator — Welcome" | 6.5 GB | 5.2 GB | `win-final-audit-logon-3.png`; still "Welcome" at 18:52, no desktop |

Run stopped at 18:52Z after 4 h 44 min. Peak IndexedDB store **5.1 GiB**
(5,181 MiB at 16:34); minimum host free **6.43 GiB**; the origin directory was
present at every checkpoint. No desktop or user session is claimed; the blockers
are OOBE's update page (no NIC) and the audit-mode logon stall.

Host monitor samples every 60 s in `/tmp/win-final-monitor.tsv` (not committed).
Keeper log: `/tmp/win-final-keeper.log`. Preview server log:
`/tmp/win-final-preview.log`.
