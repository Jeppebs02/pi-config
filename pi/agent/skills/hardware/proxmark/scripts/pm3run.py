#!/usr/bin/env python3
"""pm3run - agent-safe, cross-platform runner for the RRG/Iceman Proxmark client.

Works with Proxmark3 and Proxmark5 (same client). Stdlib only, Windows + Linux/WSL.

  pm3run.py "hf search"                    # read-class command
  pm3run.py --timeout 600 "hf mf autopwn"  # long-running
  pm3run.py --allow-write "hf mf wrbl --blk 4 -k FFFFFFFFFFFF -d 00..."   # human-approved only
  pm3run.py --classify "lf t55xx wipe"     # -> write
  pm3run.py --detect                       # show resolved client/port

Env:
  PM3_BIN      client path (proxmark3 / proxmark3.exe / pm3 wrapper). Default: search PATH.
  PM3_PORT     /dev/ttyACM0, COM5 ... Default: autodetect.
  PM3_CWD      working dir for the client (dumps land here). Default: current dir.
  PM3_PATH_PREPEND  dir(s) prepended to PATH for the client process only (e.g. ProxSpace
               msys2/mingw64/bin for the client's DLLs). Never changes this shell's PATH.
  PM3_MAX_OUT  max output chars returned (default 40000, head+tail kept).
"""
from __future__ import annotations

import argparse
import contextlib
import glob
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

IS_WIN = os.name == "nt"
PM3_VIDPID = "VID_9AC4&PID_4B8F"  # Proxmark3 USB CDC. PM5 may differ -> falls back to "only one port".

# ---------------------------------------------------------------- classification
# Anything not "read" needs --allow-write (i.e. a human said yes). Scans the whole
# string, so false positives just cost a confirmation. Order matters: first match wins.
CLASSES = [
    ("exec", r"\b(script|pyscript|lua)\b"),                     # runs code on the host
    ("raw", r"\b(raw|apdu|send)\b"),                            # arbitrary frames, can write
    ("emulate", r"\b(sim|eload|esetblk|ecfill|eclr|reader\s+--relay|relay)\b"),
    ("write", r"\b(wrbl|wrp|write|restore|clone|wipe|format\w*|c?setuid|setuid|csetblk|cload|cwipe|"
              r"gen[34]\w*|gdm\w*|gsetblk|gload|changekey|chpwd|setpwd|protect|lock|unlock|"
              r"personali[sz]e|create\w*|delete\w*|setconfig|setmod|burn|upload|load|deletefile|"
              r"tearoff|setmux|flash\w*)\b"),
]
_CLASS_RE = [(n, re.compile(p, re.I)) for n, p in CLASSES]


def classify(cmd: str) -> str:
    for name, rx in _CLASS_RE:
        if rx.search(cmd):
            return name
    return "read"


def validate(cmd: str) -> str | None:
    if not cmd.strip():
        return "empty command"
    if any(c in cmd for c in ";\n\r"):
        return "one command per call: ';' and newlines are not allowed"
    if len(cmd) > 2000:
        return "command too long"
    return None

# ---------------------------------------------------------------- resolution
def find_bin() -> str:
    env = os.environ.get("PM3_BIN")
    if env:
        return env
    names = ["proxmark3.exe", "proxmark3"] if IS_WIN else ["proxmark3", "pm3"]
    for n in names:
        p = shutil.which(n)
        if p:
            return p
    sys.exit("pm3run: client not found - set PM3_BIN to proxmark3(.exe)")


def is_wrapper(binpath: str) -> bool:
    base = os.path.basename(binpath).lower()
    return base.startswith("pm3") and not base.endswith(".exe")


def _win_ports() -> list[str]:
    import winreg
    present, pm3 = [], []
    try:
        k = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DEVICEMAP\SERIALCOMM")
        i = 0
        while True:
            try:
                present.append(winreg.EnumValue(k, i)[1]); i += 1
            except OSError:
                break
    except OSError:
        pass
    base = r"SYSTEM\CurrentControlSet\Enum\USB"
    try:
        usb = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, base)
        i = 0
        while True:
            try:
                dev = winreg.EnumKey(usb, i); i += 1
            except OSError:
                break
            if not dev.upper().startswith(PM3_VIDPID):
                continue
            dk = winreg.OpenKey(usb, dev)
            j = 0
            while True:
                try:
                    inst = winreg.EnumKey(dk, j); j += 1
                except OSError:
                    break
                try:
                    pk = winreg.OpenKey(dk, inst + r"\Device Parameters")
                    pm3.append(winreg.QueryValueEx(pk, "PortName")[0])
                except OSError:
                    pass
    except OSError:
        pass
    hits = [p for p in pm3 if p in present]
    return hits or present


def _linux_ports() -> list[str]:
    byid = [os.path.realpath(p) for p in sorted(glob.glob("/dev/serial/by-id/*"))
            if re.search(r"proxmark|iceman|rrg", p, re.I)]
    return byid or sorted(glob.glob("/dev/ttyACM*"))


def find_port() -> str | None:
    env = os.environ.get("PM3_PORT")
    if env:
        return env
    ports = _win_ports() if IS_WIN else _linux_ports()
    if len(ports) == 1:
        return ports[0]
    if not ports:
        sys.exit("pm3run: no serial port found (WSL: usbipd attach --wsl --busid <id>). Set PM3_PORT.")
    sys.exit(f"pm3run: several ports {ports} - set PM3_PORT")

# ---------------------------------------------------------------- lock
@contextlib.contextmanager
def device_lock(wait_s: float = 30.0):
    path = os.path.join(tempfile.gettempdir(), "pm3run.lock")
    f = open(path, "a+")
    deadline = time.monotonic() + wait_s
    while True:
        try:
            if IS_WIN:
                import msvcrt
                f.seek(0); msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if time.monotonic() > deadline:
                f.close()
                sys.exit("pm3run: device busy (another pm3 session holds the lock)")
            time.sleep(0.5)
    try:
        yield
    finally:
        try:
            if IS_WIN:
                import msvcrt
                f.seek(0); msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(f, fcntl.LOCK_UN)
        finally:
            f.close()

# ---------------------------------------------------------------- output
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
BANNER = re.compile(r"[█╗╔╚╝═║]")


def clean(text: str) -> str:
    lines = [l.rstrip() for l in ANSI.sub("", text).replace("\r", "").split("\n")]
    lines = [l for l in lines if not BANNER.search(l)]
    out, blank = [], 0
    for l in lines:
        blank = blank + 1 if not l else 0
        if blank <= 1:
            out.append(l)
    s = "\n".join(out).strip()
    cap = int(os.environ.get("PM3_MAX_OUT", "40000"))
    if len(s) > cap:
        h = cap * 2 // 3
        s = s[:h] + f"\n\n[... {len(s) - cap} chars truncated ...]\n\n" + s[-(cap - h):]
    return s

# ---------------------------------------------------------------- run
def run(cmd: str, timeout: int) -> int:
    binpath = find_bin()
    argv = [binpath]
    if not is_wrapper(binpath):          # real client: pass the port positionally
        argv.append(find_port())
    elif os.environ.get("PM3_PORT"):     # wrapper autodetects; explicit port goes to the client
        argv += ["-p", os.environ["PM3_PORT"]]
    argv += ["-c", cmd]

    env = os.environ.copy()              # child-only environment
    pre = os.environ.get("PM3_PATH_PREPEND")
    if pre:
        env["PATH"] = pre + os.pathsep + env.get("PATH", "")
    kw: dict = dict(stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                    cwd=os.environ.get("PM3_CWD") or None, env=env)
    if IS_WIN:
        kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    else:
        kw["start_new_session"] = True   # so the wrapper + client die together

    with device_lock():
        p = subprocess.Popen(argv, **kw)
        try:
            out, _ = p.communicate(timeout=timeout)
            timed_out = False
        except subprocess.TimeoutExpired:
            timed_out = True
            if IS_WIN:
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True)
            else:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(p.pid, signal.SIGKILL)
            out, _ = p.communicate()

    text = clean(out.decode("utf-8", "replace"))
    print(text or "(no output)")
    if timed_out:
        print(f"\n[pm3run] TIMEOUT after {timeout}s - process killed. Re-run with a larger --timeout.")
        return 124
    return p.returncode or 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Agent-safe Proxmark client runner")
    ap.add_argument("command", nargs="*", help="one client command, e.g. hf search")
    ap.add_argument("--timeout", type=int, default=120, help="seconds (max 1800)")
    ap.add_argument("--allow-write", action="store_true", help="permit non-read commands (human-approved)")
    ap.add_argument("--classify", action="store_true", help="print command class and exit")
    ap.add_argument("--detect", action="store_true", help="print resolved client/port and exit")
    a = ap.parse_args()
    cmd = " ".join(a.command).strip()

    if a.detect:
        b = find_bin()
        print(f"client: {b}{' (pm3 wrapper)' if is_wrapper(b) else ''}")
        print(f"port:   {os.environ.get('PM3_PORT') or ('wrapper autodetect' if is_wrapper(b) else find_port())}")
        print(f"cwd:    {os.environ.get('PM3_CWD') or os.getcwd()}")
        print(f"path+:  {os.environ.get('PM3_PATH_PREPEND') or '(none)'}")
        return 0

    err = validate(cmd)
    if err:
        print(f"pm3run: {err}", file=sys.stderr); return 2
    cls = classify(cmd)
    if a.classify:
        print(cls); return 0
    if cls != "read" and not a.allow_write:
        print(f"pm3run: refused - '{cmd}' is class '{cls}'. It needs explicit human approval "
              f"and --allow-write.", file=sys.stderr)
        return 3
    return run(cmd, max(1, min(a.timeout, 1800)))


if __name__ == "__main__":
    sys.exit(main())
