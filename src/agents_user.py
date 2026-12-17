import json
import os
import re
import time
from pathlib import Path

_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_ICON_RE = re.compile(r"^[a-z0-9-]{1,20}$")


def _slug(name: str) -> str:
    s = name.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = s.strip("-")
    if len(s) > 30:
        s = s[:30].rstrip("-")
    return s or "agent"


def _validate(data, is_create: bool):
    if not isinstance(data, dict):
        raise ValueError("Agent data must be a dict.")
    out = {}
    if is_create:
        if "name" not in data:
            raise ValueError("Give your agent a name.")
        name = data["name"]
        if not isinstance(name, str):
            raise ValueError("Name must be a string.")
        name = name.strip()
        if not (1 <= len(name) <= 40):
            raise ValueError("Name must be 1-40 characters.")
        out["name"] = name
    else:
        if "name" in data:
            name = data["name"]
            if not isinstance(name, str):
                raise ValueError("Name must be a string.")
            name = name.strip()
            if not (1 <= len(name) <= 40):
                raise ValueError("Name must be 1-40 characters.")
            out["name"] = name

    if "desc" in data:
        d = data["desc"]
        if not isinstance(d, str):
            raise ValueError("Description must be a string.")
        d = d.strip()
        if len(d) > 200:
            raise ValueError("Description too long.")
        out["desc"] = d
    else:
        out["desc"] = ""

    if "instructions" in data:
        i = data["instructions"]
        if not isinstance(i, str):
            raise ValueError("Instructions must be a string.")
        i = i.strip()
        if len(i) > 4000:
            raise ValueError("Instructions too long.")
        out["instructions"] = i
    else:
        out["instructions"] = ""

    if "model" in data:
        m = data["model"]
        if not isinstance(m, str):
            raise ValueError("Model must be a string.")
        m = m.strip()
        if len(m) > 80:
            raise ValueError("Model too long.")
        out["model"] = m
    else:
        out["model"] = "claude"

    if "color" in data:
        c = data["color"]
        if not isinstance(c, str) or not _COLOR_RE.match(c):
            raise ValueError("Invalid color.")
        out["color"] = c.lower()
    else:
        out["color"] = "#7c8cff"

    if "color2" in data:
        c2 = data["color2"]
        if not isinstance(c2, str) or not _COLOR_RE.match(c2):
            raise ValueError("Invalid color2.")
        out["color2"] = c2.lower()
    else:
        out["color2"] = "#c86bff"

    if "icon" in data:
        ic = data["icon"]
        if not isinstance(ic, str) or not _ICON_RE.match(ic):
            raise ValueError("Invalid icon.")
        out["icon"] = ic
    else:
        out["icon"] = "spark"

    if "starters" in data:
        st = data["starters"]
        if not isinstance(st, list):
            raise ValueError("Starters must be a list.")
        cleaned = []
        for s in st:
            if not isinstance(s, str):
                continue
            s = s.strip()
            if not s:
                continue
            if len(s) > 200:
                raise ValueError("Starter too long.")
            cleaned.append(s)
        out["starters"] = cleaned[:4]
    else:
        out["starters"] = []

    if "image" in data:   # your own picture: a small data URL made by the page (or "" for none)
        im = data["image"]
        if im is None or im == "":
            out["image"] = ""
        elif (not isinstance(im, str) or len(im) > 400000
              or not re.match(r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$", im)):
            raise ValueError("That picture cannot be used. Try a PNG or JPG.")
        else:
            out["image"] = im
    else:
        out["image"] = ""

    if not is_create:   # an edit changes only the fields it was given
        out = {k: v for k, v in out.items() if k in data}
    return out


def load(path) -> list:
    p = Path(path)
    try:
        text = p.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return []
    if not text.strip():
        return []
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    result = []
    for entry in data:
        if not isinstance(entry, dict):
            continue
        aid = entry.get("id")
        if not isinstance(aid, str) or not aid:
            continue
        result.append(entry)
    return result


def _save(path, agents: list):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.parent / (p.name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(agents, f, ensure_ascii=False)
    os.replace(str(tmp), str(p))


def create(path, data, taken=()) -> dict:
    validated = _validate(data, is_create=True)
    name = validated["name"]
    base_slug = _slug(name)
    existing = {a["id"] for a in load(path)}
    taken_set = set(taken)
    candidate = base_slug
    if candidate in existing or candidate in taken_set:
        n = 2
        while True:
            candidate = f"{base_slug}-{n}"
            if candidate not in existing and candidate not in taken_set:
                break
            n += 1
    agent = {
        "id": candidate,
        "name": name,
        "desc": validated["desc"],
        "instructions": validated["instructions"],
        "model": validated["model"],
        "color": validated["color"],
        "color2": validated["color2"],
        "icon": validated["icon"],
        "starters": validated["starters"],
        "image": validated["image"],
        "created": int(time.time()),
    }
    agents = load(path)
    agents.append(agent)
    _save(path, agents)
    return agent


def update(path, agent_id, data) -> dict:
    if not isinstance(data, dict):
        raise ValueError("Agent data must be a dict.")
    validated = _validate(data, is_create=False)
    agents = load(path)
    for i, a in enumerate(agents):
        if a.get("id") == agent_id:
            for k, v in validated.items():
                a[k] = v
            agents[i] = a
            _save(path, agents)
            return a
    return None


def delete(path, agent_id) -> bool:
    agents = load(path)
    new_agents = [a for a in agents if a.get("id") != agent_id]
    if len(new_agents) == len(agents):
        return False
    _save(path, new_agents)
    return True
