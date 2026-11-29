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

Host monitor samples every 60 s in `/tmp/win-final-monitor.tsv` (not committed).
Keeper log: `/tmp/win-final-keeper.log`. Preview server log:
`/tmp/win-final-preview.log`.
