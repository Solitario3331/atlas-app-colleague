import contextlib
import functools
import json
import os
import time
import uuid
from pathlib import Path


def _clean(text: str) -> str:
    s = " ".join(text.split())
    s = s[:300]
    return s.strip()


def _new_id(existing_ids: set) -> str:
    while True:
        i = uuid.uuid4().hex[:8]
        if i not in existing_ids:
            return i


@contextlib.contextmanager
def _locked(path):
    """One writer at a time, across chats AND programs (Windows frees the lock when a program ends)."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        import msvcrt
    except ImportError:
        yield
        return
    with open(p.with_name(p.name + ".lock"), "a+b") as lk:
        end = time.time() + 10
        while True:
            try:
                lk.seek(0)
                msvcrt.locking(lk.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.time() > end:
                    raise
                time.sleep(0.02)
        try:
            yield
        finally:
            lk.seek(0)
            msvcrt.locking(lk.fileno(), msvcrt.LK_UNLCK, 1)


def _writer(fn):
    @functools.wraps(fn)
    def run(path, *a, **kw):
        with _locked(path):
            _keep_broken(path)
            return fn(path, *a, **kw)
    return run


def _keep_broken(path):
    """An unreadable file is set aside instead of being overwritten."""
    p = Path(path)
    try:
        if p.exists() and p.stat().st_size:
            json.loads(p.read_text(encoding="utf-8"))
    except ValueError:
        os.replace(p, p.with_name(p.name + ".broken-" + time.strftime("%Y%m%d-%H%M%S")))


def _save(path, items):
    """Whole file or nothing: written next to it first, then swapped in."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + "." + uuid.uuid4().hex[:8] + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"items": items}, f, ensure_ascii=False)
    for attempt in range(40):
        try:
            os.replace(tmp, p)
            return
        except PermissionError:  # someone is reading it right now
            if attempt == 39:
                raise
            time.sleep(0.02)


def load(path) -> list:
    p = Path(path)
    if not p.exists():
        return []
    try:
        with open(p, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return []
    if not isinstance(data, dict):
        return []
    items = data.get("items")
    if not isinstance(items, list):
        return []
    out = []
    for it in items:
        if not isinstance(it, dict):
            continue
        if not isinstance(it.get("id"), str):
            continue
        if not isinstance(it.get("text"), str):
            continue
        out.append({"id": it["id"], "text": it["text"], "t": it.get("t")})
    return out


@_writer
def add(path, text, max_items=100, now=None) -> str | None:
    cleaned = _clean(text)
    if not cleaned:
        return None
    items = load(path)
    ts = now if now is not None else time.time()

    # check duplicate ignoring case
    for it in items:
        if it["text"].lower() == cleaned.lower():
            items.remove(it)
            it["t"] = ts
            items.append(it)
            if len(items) > max_items:
                items = items[-max_items:]
            _save(path, items)
            return it["id"]

    existing_ids = {it["id"] for it in items}
    new_id = _new_id(existing_ids)
    items.append({"id": new_id, "text": cleaned, "t": ts})
    if len(items) > max_items:
        items = items[-max_items:]
    _save(path, items)
    return new_id


@_writer
def remove(path, item_id) -> bool:
    items = load(path)
    new_items = [it for it in items if it["id"] != item_id]
    if len(new_items) == len(items):
        return False
    _save(path, new_items)
    return True


@_writer
def clear(path) -> int:
    p = Path(path)
    if not p.exists():
        return 0
    items = load(path)
    n = len(items)
    _save(path, [])
    return n


def as_prompt(path, max_chars=2000) -> str:
    items = load(path)
    if not items:
        return ""
    # newest first
    lines = [f"- {it['text']}" for it in reversed(items)]
    result = []
    total = 0
    for line in lines:
        if not result:
            if len(line) <= max_chars:
                result.append(line)
                total = len(line)
            else:
                return ""
        else:
            new_total = total + 1 + len(line)
            if new_total <= max_chars:
                result.append(line)
                total = new_total
            else:
                break
    return "\n".join(result)
