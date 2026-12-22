"""The model list shown in Atlas: your Claude account, this PC, and OpenRouter (free while building)."""
import json
import time
from pathlib import Path

CLAUDE_GROUP = "Anthropic"
LOCAL_GROUP = "Local"
OR_GROUP = "Other models"

# id = the mode string the app uses; model = what the Claude CLI is started with
CLAUDE_MODELS = [
    {"id": "atlas", "model": "claude-sonnet-5-6", "label": "Atlas", "group": "Atlas", "desc": "Sonnet 5.6 plus Qwen on this PC, the all-round helper"},
    {"id": "fable", "model": "claude-fable-5-2", "label": "Fable 5.2", "desc": "Strongest, for the hardest work"},
    {"id": "opus", "model": "claude-opus-5-6", "label": "Opus 5.6", "desc": "Deep and careful, for big jobs"},
    {"id": "claude", "model": "claude-sonnet-5-6", "label": "Sonnet 5.6", "desc": "Smart and quick, the everyday choice"},
    {"id": "auto", "model": "claude-haiku-5-5", "label": "Haiku 5.5", "desc": "Fastest, for light tasks (no thinking)"},
]
LOCAL_MODELS = [{"id": "qwen", "label": "Qwen 3.8", "desc": "Runs on this PC, free and private"}]

CACHE_SECONDS = 6 * 3600


def or_short_name(model: dict) -> str:
    """'Google: Gemma 4 26B (free)' -> 'Gemma 4 26B'; keeps it short for the picker."""
    name = str(model.get("name") or model.get("id") or "")
    if ":" in name:
        name = name.split(":", 1)[1]
    name = name.replace("(free)", "").strip()
    return name or str(model.get("id"))


PROVIDER_NAMES = {"z-ai": "Z.ai", "nvidia": "NVIDIA", "google": "Google", "meta": "Meta", "liquid": "Liquid AI", "scaledown": "ScaleDown",
                  "recursive": "Recursive", "openrouter": "OpenRouter", "qwen": "Qwen", "deepseek": "DeepSeek", "mistralai": "Mistral",
                  "x-ai": "xAI", "openai": "OpenAI", "anthropic": "Anthropic", "moonshotai": "Moonshot", "minimax": "MiniMax"}


def provider_label(slug: str) -> str:
    slug = str(slug or "").lstrip("~")
    return PROVIDER_NAMES.get(slug.lower()) or slug.replace("-", " ").title()


def or_provider(model: dict) -> str:
    mid = str(model.get("id") or "")
    return mid.split("/", 1)[0].lstrip("~") if "/" in mid else ""


def _ctx_text(n: int) -> str:
    if not n:
        return ""
    return "%dM" % round(n / 1_000_000) if n >= 1_000_000 else "%dk" % max(1, round(n / 1000))


def build_catalog(or_models: list, local_extra=None) -> list:
    """Flat, ordered list of picker entries: {id, label, desc, group, ...}.
    OpenRouter rows are compact: `meta` (context size, vision) is shown on the right of the row."""
    out = []
    for m in CLAUDE_MODELS:
        out.append({"id": m["id"], "label": m["label"], "desc": m["desc"], "group": m.get("group", CLAUDE_GROUP)})
    for m in LOCAL_MODELS:
        out.append({"id": m["id"], "label": m["label"], "desc": m["desc"], "group": LOCAL_GROUP})
    for m in (local_extra or []):   # other models installed on this PC (found through Ollama)
        out.append({"id": m["id"], "label": m["label"], "desc": "", "meta": m.get("meta", ""), "group": LOCAL_GROUP, "compact": True, "think": bool(m.get("think"))})
    usable = []
    for m in or_models or []:
        mid = str(m.get("id") or "")
        if not mid or mid.startswith("~") or m.get("chat") is False:   # "~...-latest" are aliases; music/image makers are not chat models
            continue
        usable.append(m)
    # the free router first (it picks a free model for you), then by provider and name
    usable.sort(key=lambda x: (x.get("id") != "openrouter/free", or_provider(x).lower(), or_short_name(x).lower()))
    seen = set()
    for m in usable:
        mid = m["id"]
        if mid in seen:
            continue
        seen.add(mid)
        router = mid == "openrouter/free"
        meta = [t for t in (_ctx_text(m.get("context") or 0), "vision" if m.get("vision") else "") if t]
        provider = provider_label(or_provider(m)) if not router else "Automatic"
        out.append({"id": "or:" + mid, "label": "Free router" if router else or_short_name(m),
                    "desc": "Picks a free model for you" if router else provider, "provider": provider,
                    "meta": " \u00b7 ".join(meta), "group": OR_GROUP, "compact": True,
                    "think": bool(m.get("reasoning")), "effort": bool(m.get("effort")), "tools": m.get("tools"),
                    "context": m.get("context") or 0, "vision": bool(m.get("vision"))})
    return out


def load_cached(path: Path, max_age=CACHE_SECONDS):
    try:
        d = json.loads(Path(path).read_text(encoding="utf-8"))
        if time.time() - float(d.get("t", 0)) <= max_age and isinstance(d.get("models"), list):
            return d["models"]
    except Exception:
        pass
    return None


def save_cached(path: Path, models: list) -> None:
    try:
        Path(path).write_text(json.dumps({"t": time.time(), "models": models}), encoding="utf-8")
    except Exception:
        pass
