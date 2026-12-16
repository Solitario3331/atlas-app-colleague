"""Claude PreToolUse hook (Atlas mode): saves a file's old version before Write/Edit changes it, so the
chat turn can be undone. The app points AURA_UNDO_PTR at a small file holding the current turn's journal
folder. Never blocks the tool: any problem is ignored and the hook exits 0 without output."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))


import re

_ABS = re.compile(r'"([A-Za-z]:[\\/][^"\r\n]+)"|\'([A-Za-z]:[\\/][^\'\r\n]+)\'|([A-Za-z]:[\\/][^\s"\'<>|;&()]+)|(?<![\w])/([a-zA-Z])/([^\s"\'<>|;&()]+)')
_REL = re.compile(r'(?<![\w:/\\.$-])((?:[\w.-]+[\\/])*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/\\])')


def command_paths(cmd, cwd, limit=25):
    """Files a shell command names (absolute, /c/... or relative with an extension), inside the user folder,
    that exist or whose folder exists (so a file the command creates can be removed on undo)."""
    home = Path.home().resolve()
    found = []
    for m in _ABS.finditer(cmd):
        if m.group(4):
            found.append(m.group(4).upper() + ":/" + m.group(5))
        else:
            found.append(m.group(1) or m.group(2) or m.group(3))
    found += [m.group(1) for m in _REL.finditer(cmd) if not re.match(r"^\d+(\.\d+)+$", m.group(1))]
    out = []
    for raw in found:
        try:
            p = Path(raw.rstrip(".,")) if re.match(r"^[A-Za-z]:", raw) else Path(cwd) / raw
            p = p.resolve()
            if home not in p.parents or p.is_dir() or str(p) in out:
                continue
            if (p.is_file() and p.stat().st_size <= 25 * 1024 * 1024) or (not p.exists() and p.parent.is_dir()):
                out.append(str(p))
        except (OSError, ValueError):
            continue
        if len(out) >= limit:
            break
    return out


def main() -> None:
    try:
        ptr = os.environ.get("AURA_UNDO_PTR")
        if not ptr:
            return
        journal = Path(ptr).read_text(encoding="utf-8").strip()
        if not journal:
            return
        data = json.loads(sys.stdin.read() or "{}")
        tin = data.get("tool_input") or {}
        path = tin.get("file_path") or tin.get("notebook_path")
        import undo_journal
        if path:
            undo_journal.record(journal, path)
        elif isinstance(tin.get("command"), str):   # a shell command: save every file it names first
            for p in command_paths(tin["command"], data.get("cwd") or os.getcwd()):
                undo_journal.record(journal, p)
    except Exception:
        pass


if __name__ == "__main__":
    main()
