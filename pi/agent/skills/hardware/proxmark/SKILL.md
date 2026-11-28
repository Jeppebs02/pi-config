---
name: proxmark
description: Drive a Proxmark3 or Proxmark5 (RRG/Iceman client) to identify, read, dump, crack and, with approval, write or emulate LF/HF RFID/NFC cards. Use for any pm3, Proxmark, MIFARE, T5577, iCLASS, DESFire, EM410x or HID card task.
---

# Proxmark (PM3 / PM5)

## How to call the device
- Pi: use the `pm3` tool, one client command per call, e.g. pm3({command: "hf search"}). Bash access to pm3/proxmark3/pm3run.py is blocked on purpose.
- Claude Code / other agents: run `python3 scripts/pm3run.py "<command>"` (Windows: `python`). The path is relative to this skill folder.
- Read commands run directly. Write, emulate, raw and script commands are refused unless the user approved that exact command; only then add `--allow-write`. Never add it on your own.
- Long operations need a timeout: hf mf autopwn / nested / hardnested take 300-900 s (`--timeout 600`).
- Only one client can hold the port. "device busy" means wait, or ask the user to close their session.

## Workflow
1. Start every session with `hw version`. If the client and firmware don't match, tell the user (PM5 firmware is pre-release). Run `hw status` / `hw tune` if reads are flaky.
2. Identify the card: `lf search`, then `hf search`. Use `auto` only if both are inconclusive.
3. Commands by card type:
   - MIFARE Classic: `hf 14a info`, `hf mf info`, `hf mf autopwn`, `hf mf dump`, `hf mf view -f <dump>`
   - Ultralight/NTAG: `hf mfu info`, `hf mfu dump`
   - DESFire: `hf mfdes info`, `hf mfdes lsapp`
   - iCLASS: `hf iclass info`, `hf iclass dump`
   - LF: `lf t55xx detect`, `lf t55xx dump`, `lf em 410x reader`, `lf hid reader`
4. If you're unsure of a command's flags, run `<command> -h` (a read command) instead of guessing.
5. Report the card type, UID, SAK/ATQA, how many keys were found (not the keys themselves unless asked), and the dump filenames the client printed.

## Rules
- Only use cards and systems the user owns or is authorized to test. Ask if the scope is unclear.
- Before any write: dump the card first, say what will change and get approval for the exact command. Point out the brick risk before touching MIFARE sector trailers or T5577 block 0 / password config. Never chain writes.
- Never flash firmware and never run `pm3-flash*`; flashing is done by hand.
- Keep key dictionaries and dumps out of the chat; refer to file paths instead.
- CLIENT_VERSION.md records the client commit the user's PM5 firmware was built with.

## Setup notes
- Env vars: PM3_BIN (path to the real client binary, not the pm3 wrapper), PM3_PORT (COM5 or /dev/ttyACM0; auto-detected if unset), PM3_CWD (where dumps go). `scripts/pm3run.py --detect` shows what it resolved.
- Windows ProxSpace builds: set PM3_PATH_PREPEND to ProxSpace\msys2\mingw64\bin (the client's DLLs). It is prepended to PATH for the client process only.
- Windows: native COM port. WSL2: run `usbipd bind --busid <id>` and `usbipd attach --wsl --busid <id>` (admin PowerShell).
- Linux: the user must be in the serial group (Arch: `uucp`, Debian/Kali: `dialout`); stop or mask ModemManager; install the repo's udev rules.
