import difflib
import json
import shutil
from pathlib import Path


def _load_journal(journal_dir):
    """Load journal.json, returning (data, error_flag)."""
    jpath = Path(journal_dir) / "journal.json"
    if not jpath.exists():
        return None, True
    try:
        with open(jpath, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return None, True
        if "entries" not in data or not isinstance(data["entries"], list):
            return None, True
        if "undone" not in data or not isinstance(data["undone"], bool):
            return None, True
        return data, False
    except (json.JSONDecodeError, OSError, ValueError):
        return None, True


def _save_journal(journal_dir, data):
    jpath = Path(journal_dir) / "journal.json"
    jpath.parent.mkdir(parents=True, exist_ok=True)
    with open(jpath, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


def record(journal_dir, path) -> bool:
    journal_dir = Path(journal_dir)
    resolved = Path(path).resolve()
    resolved_str = str(resolved)

    # Load existing journal
    data, err = _load_journal(journal_dir)
    if err or data is None:
        data = {"entries": [], "undone": False}

    # If already undone, start fresh
    if data.get("undone", False):
        data = {"entries": [], "undone": False}

    entries = data["entries"]

    # Check if already in journal
    for e in entries:
        if e.get("path") == resolved_str:
            return False

    # If path is an existing directory, do nothing
    if resolved.is_dir():
        return False

    # Determine index
    index = len(entries)

    # Ensure files/ directory exists
    files_dir = journal_dir / "files"
    files_dir.mkdir(parents=True, exist_ok=True)

    if resolved.is_file():
        # Copy file to backup
        backup_name = f"{index}_{resolved.name}"
        backup_path = files_dir / backup_name
        shutil.copy2(str(resolved), str(backup_path))
        entry = {"path": resolved_str, "existed": True, "backup": backup_name}
    else:
        entry = {"path": resolved_str, "existed": False, "backup": None}

    entries.append(entry)
    data["entries"] = entries
    data["undone"] = False

    _save_journal(journal_dir, data)
    return True


def entries(journal_dir) -> list:
    data, err = _load_journal(journal_dir)
    if err or data is None:
        return []
    return data.get("entries", [])


def is_undone(journal_dir) -> bool:
    data, err = _load_journal(journal_dir)
    if err or data is None:
        return False
    return data.get("undone", False) is True


def summary(journal_dir) -> dict:
    data, err = _load_journal(journal_dir)
    if err or data is None:
        return {"changed": 0, "created": 0}

    import filecmp
    changed = 0
    created = 0
    files_dir = Path(journal_dir) / "files"
    for e in data.get("entries", []):
        if e.get("existed") is True:   # only files that really differ now (a command may name a file without changing it)
            p, b = Path(e.get("path", "")), files_dir / str(e.get("backup") or "")
            try:
                same = p.is_file() and b.is_file() and filecmp.cmp(str(p), str(b), shallow=False)
            except OSError:
                same = False
            if not same:
                changed += 1
        elif e.get("existed") is False:
            p = Path(e.get("path", ""))
            if p.exists() and p.is_file():
                created += 1

    return {"changed": changed, "created": created}


def undo(journal_dir, trash=None) -> dict:
    journal_dir = Path(journal_dir)
    data, err = _load_journal(journal_dir)

    if err or data is None:
        return {"restored": [], "removed": [], "errors": [], "already": False}

    if data.get("undone", False) is True:
        return {"restored": [], "removed": [], "errors": [], "already": True}

    entries_list = data.get("entries", [])
    if not entries_list:
        return {"restored": [], "removed": [], "errors": [], "already": False}

    restored = []
    removed = []
    errors = []

    files_dir = journal_dir / "files"

    # Process in reverse order
    for i in range(len(entries_list) - 1, -1, -1):
        e = entries_list[i]
        path_str = e.get("path", "")
        existed = e.get("existed", False)
        backup = e.get("backup")

        try:
            if existed is True:
                # Restore from backup
                if backup is None:
                    raise ValueError("No backup file specified")
                backup_path = files_dir / backup
                if not backup_path.exists():
                    raise FileNotFoundError(f"Backup file not found: {backup_path}")
                target = Path(path_str)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(str(backup_path), str(target))
                restored.append(path_str)
            else:
                # existed is False: remove if file exists now
                p = Path(path_str)
                if p.exists() and p.is_file():
                    if trash is not None:
                        trash(p)
                    else:
                        # Default trash: move to journal_dir/removed/<index>_<filename>
                        removed_dir = journal_dir / "removed"
                        removed_dir.mkdir(parents=True, exist_ok=True)
                        dest = removed_dir / f"{i}_{p.name}"
                        shutil.move(str(p), str(dest))
                    removed.append(path_str)
                # If it doesn't exist, skip silently
        except Exception as ex:
            errors.append(f"{path_str}: {ex}")

    # Set undone to true
    data["undone"] = True
    _save_journal(journal_dir, data)

    return {"restored": restored, "removed": removed, "errors": errors, "already": False}


def _read_text(path, limit=400_000):
    """(lines, problem) - problem is "big" or "binary" when the file cannot be shown as text."""
    path = Path(path)
    if path.stat().st_size > limit:
        return [], "big"
    raw = path.read_bytes()
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16", "replace").splitlines(), ""
    if b"\0" in raw:
        return [], "binary"
    try:
        return raw.decode("utf-8-sig").splitlines(), ""
    except UnicodeDecodeError:
        return raw.decode("cp1252", "replace").splitlines(), ""


def changes(journal_dir, max_rows=200, max_files=12) -> list:
    """For each file this turn really changed: {"name", "path", "kind", "n", "rows", "more"}.
    kind: changed / new / removed / other (not text). rows are ["del" | "add" | "ctx" | "gap", text]."""
    out = []
    files_dir = Path(journal_dir) / "files"
    for e in entries(journal_dir):
        if len(out) >= max_files:
            break
        try:
            p = Path(e.get("path", ""))
            existed = e.get("existed") is True
            here = p.is_file()
            if not existed and not here:
                continue
            old, new, bad_old, bad_new = [], [], "", ""
            if existed:
                b = files_dir / str(e.get("backup") or "")
                if not b.is_file() or (here and b.read_bytes() == p.read_bytes()):
                    continue
                old, bad_old = _read_text(b)
            if here:
                new, bad_new = _read_text(p)
            kind = "new" if not existed else ("changed" if here else "removed")
            item = {"name": p.name, "path": str(p), "kind": kind, "n": 0, "rows": [], "more": 0}
            if bad_old or bad_new:
                item["kind"] = "other"
                item["was"] = kind
                out.append(item)
                continue
            rows = []
            for group in difflib.SequenceMatcher(None, old, new, autojunk=len(old) + len(new) > 6000).get_grouped_opcodes(1):
                if rows:
                    rows.append(["gap", ""])
                for tag, i1, i2, j1, j2 in group:
                    if tag == "equal":
                        rows += [["ctx", t] for t in old[i1:i2]]
                        continue
                    item["n"] += max(i2 - i1, j2 - j1)
                    rows += [["del", t] for t in old[i1:i2]]
                    rows += [["add", t] for t in new[j1:j2]]
            item["rows"] = [[k, t[:300]] for k, t in rows[:max_rows]]
            item["more"] = max(0, len(rows) - max_rows)
            out.append(item)
        except OSError:
            continue
    return out


def save_changes(journal_dir) -> list:
    """Keep the picture of this turn's changes (a later turn may change the same files again)."""
    found = changes(journal_dir)
    try:
        (Path(journal_dir) / "changes.json").write_text(json.dumps(found), encoding="utf-8")
    except OSError:
        pass
    return found


def load_changes(journal_dir) -> list:
    try:
        data = json.loads((Path(journal_dir) / "changes.json").read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def note_turn(chat_dir, n, turn) -> None:
    """Remember which of the chat's messages (the n-th one you sent) made this turn's changes."""
    path = Path(chat_dir) / "turns.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    data[str(turn)] = int(n)
    try:
        path.write_text(json.dumps(data), encoding="utf-8")
    except OSError:
        pass


def chat_turns(chat_dir) -> list:
    """[{"n", "turn", "files", "undone"}] for every turn of this chat that changed files, oldest first."""
    try:
        data = json.loads((Path(chat_dir) / "turns.json").read_text(encoding="utf-8"))
        rows = sorted(data.items())
    except (OSError, ValueError, AttributeError):
        return []
    out = []
    for turn, n in rows:
        jdir = Path(chat_dir) / turn
        files = load_changes(jdir)
        if files:
            out.append({"n": n, "turn": turn, "files": files, "undone": is_undone(jdir)})
    return out
