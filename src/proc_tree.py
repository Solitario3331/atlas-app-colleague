"""The processes a program started (its whole tree), with name and start time. Windows only, no extra packages.

descendants(pid) -> [{"pid", "ppid", "name", "start"}]   (start = Windows FILETIME-based seconds, comparable)
alive(pid) -> bool
kill_tree(pid) -> bool   (the process and everything it started)
"""
import ctypes
import os
import subprocess
import time
from ctypes import wintypes as W

_TH32CS_SNAPPROCESS = 0x2
_PROCESS_QUERY_LIMITED = 0x1000
_EPOCH_DIFF = 11644473600   # seconds between 1601-01-01 and 1970-01-01


class _PE(ctypes.Structure):
    _fields_ = [("dwSize", W.DWORD), ("cntUsage", W.DWORD), ("th32ProcessID", W.DWORD), ("th32DefaultHeapID", ctypes.c_void_p),
                ("th32ModuleID", W.DWORD), ("cntThreads", W.DWORD), ("th32ParentProcessID", W.DWORD), ("pcPriClassBase", ctypes.c_long),
                ("dwFlags", W.DWORD), ("szExeFile", W.WCHAR * 260)]


def _all():
    """[(pid, ppid, name)] of every process right now."""
    if os.name != "nt":
        return []
    k = ctypes.windll.kernel32
    k.CreateToolhelp32Snapshot.restype = W.HANDLE
    snap = k.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snap or snap == W.HANDLE(-1).value:
        return []
    out = []
    try:
        pe = _PE()
        pe.dwSize = ctypes.sizeof(_PE)
        ok = k.Process32FirstW(snap, ctypes.byref(pe))
        while ok:
            out.append((pe.th32ProcessID, pe.th32ParentProcessID, pe.szExeFile))
            ok = k.Process32NextW(snap, ctypes.byref(pe))
    finally:
        k.CloseHandle(snap)
    return out


def _start(pid):
    """When the process started (unix seconds), or 0."""
    k = ctypes.windll.kernel32
    h = k.OpenProcess(_PROCESS_QUERY_LIMITED, False, pid)
    if not h:
        return 0.0
    try:
        c, e, kt, ut = W.FILETIME(), W.FILETIME(), W.FILETIME(), W.FILETIME()
        if not k.GetProcessTimes(h, ctypes.byref(c), ctypes.byref(e), ctypes.byref(kt), ctypes.byref(ut)):
            return 0.0
        return ((c.dwHighDateTime << 32) | c.dwLowDateTime) / 1e7 - _EPOCH_DIFF
    finally:
        k.CloseHandle(h)


def descendants(pid):
    procs = _all()
    kids = {}
    for p, pp, name in procs:
        kids.setdefault(pp, []).append((p, name))
    out, todo, seen = [], [int(pid)], {int(pid)}
    while todo:
        cur = todo.pop()
        for p, name in kids.get(cur, []):
            if p in seen:
                continue
            seen.add(p)
            out.append({"pid": p, "ppid": cur, "name": name, "start": _start(p)})
            todo.append(p)
    return out


def alive(pid):
    return any(p == int(pid) for p, _pp, _n in _all())


def kill_tree(pid):
    try:
        r = subprocess.run(["taskkill", "/PID", str(int(pid)), "/T", "/F"], capture_output=True, timeout=10,
                           stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        time.sleep(0.2)
        return r.returncode == 0 or not alive(pid)
    except Exception:
        return False
