"""Atlas's own engine for models that run on this PC (no Ollama needed).

It runs llama.cpp's llama-server and answers on a local address in the same form as Ollama (/api/chat, /api/tags,
/api/show, /api/ps), so agent.py, the video tools and app.py work with either one.
- Models: every .gguf in Atlas's models folder, plus the ones the user already downloaded with Ollama (only read).
- One model is loaded at a time; it is unloaded after some idle minutes, and always when Atlas ends.
- Engine files and suggested models are downloaded from fixed addresses and checked against a fixed SHA-256.
Standard library only (Pillow is used for odd picture types when it is there).
"""
import base64
import ctypes
import errno
import hashlib
import http.client
import io
import json
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

NO_WINDOW = 0x08000000 if os.name == "nt" else 0
HOME = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "Atlas"
IDLE_SECONDS = 5 * 60          # a model nobody uses gives the graphics card back
LOAD_SECONDS = 10 * 60
GB = 1e9
PORT = 42031

BUILD = "b13584"
_REL = "https://github.com/ggml-org/llama.cpp/releases/download/%s/" % BUILD
PACKS = {   # kind -> files (address, sha256, bytes)
    "vulkan": [("llama-b13584-bin-win-vulkan-x64.zip", "7d4e626f47b5e200819ab21745386cd745dbcf0e8fc5015418ee30740eb5cf0f", 31_100_000)],
    "cuda": [("llama-b13584-bin-win-cuda-13.5-x64.zip", "3517d60026fdd97df5e972770d32ac14096fe00934a475dadf09d3ad52d573cd", 239_800_000),
             ("cudart-llama-bin-win-cuda-13.5-x64.zip", "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba", 426_300_000)],
}
_HF = "https://huggingface.co/%s/resolve/%s/%s"
CATALOG = [   # suggested models: (file, sha256, bytes), the first is the model, the second its eyes
    {"id": "gemma-4-e2b", "label": "Gemma 4 E2B", "note": "Small and quick, for any PC",
     "repo": "unsloth/gemma-4-E2B-it-GGUF", "rev": "0314792d7f1f7e229411f620751375812bb9faf2",
     "files": [("gemma-4-E2B-it-Q4_K_M.gguf", "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8", 3106738272),
               ("mmproj-F16.gguf", "140be8d7849741f88c50757d529b84373ee8e27052cc2236855b537f4a8215fa", 985654080)]},
    {"id": "gemma-4-e4b", "label": "Gemma 4 E4B", "note": "Good for everyday questions",
     "repo": "unsloth/gemma-4-E4B-it-GGUF", "rev": "bfc15c382204943c3a8fff0c750b94ae2364d7a3",
     "files": [("gemma-4-E4B-it-Q4_K_M.gguf", "85a896a047553e842f25297ee5b031d64ff30147d9c4af17b1e4b394cd1fab87", 4977171584),
               ("mmproj-F16.gguf", "ddf46c21d7078e95338cfc22306b19b276a29a5ad089023449dd54d4b6170a51", 990372672)]},
    {"id": "gemma-4-12b", "label": "Gemma 4 12B", "note": "Smarter, for a good graphics card",
     "repo": "unsloth/gemma-4-12b-it-GGUF", "rev": "fc034cfff751157913579611efad8462ac1be606",
     "files": [("gemma-4-12b-it-Q4_K_M.gguf", "0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42", 7121861440),
               ("mmproj-F16.gguf", "91f086971e56d7a7d8d39e271873fccdb49541bd259d6e02c401a4f1cb7a219e", 175115840)]},
    {"id": "qwen3.8:27b", "label": "Qwen 3.8 27B", "note": "The best one, for a very strong graphics card",
     "repo": "unsloth/Qwen3.8-27B-GGUF", "rev": "4af51b3542f775b0a8e4b310bfb3f17e01c306c9",
     "files": [("Qwen3.8-27B-UD-Q4_K_M.gguf", "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529", 16564259744),
               ("mmproj-F16.gguf", "cbb841a9ee0636b2ec172f5bb8df2ea8dfeb01e90fe7c6126581d662a0b4e43e", 927607488)]},
]


class EngineError(Exception):
    def __init__(self, text, code=500):
        super().__init__(text)
        self.code = code


# ---------- what a model file says about itself ----------
_SIZES = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
_NUMS = {4: "<I", 5: "<i", 10: "<Q", 11: "<q"}


def read_gguf(path) -> dict:
    """The header facts of a .gguf file: architecture, name, template, layers... (long lists are skipped)."""
    out = {}
    with open(path, "rb") as f:
        def num(fmt):
            return struct.unpack(fmt, f.read(struct.calcsize(fmt)))[0]

        def text():
            n = num("<Q")
            if n > 50_000_000:
                raise ValueError("bad gguf")
            return f.read(n).decode("utf-8", "replace")

        if f.read(4) != b"GGUF":
            raise ValueError("not a gguf file")
        num("<I")
        num("<Q")
        for _ in range(min(num("<Q"), 100_000)):
            key, kind = text(), num("<I")
            if kind == 8:
                out[key] = text()
            elif kind == 9:
                inner, count = num("<I"), num("<Q")
                if inner == 8:
                    for _i in range(count):
                        f.seek(num("<Q"), 1)
                else:
                    f.seek(_SIZES[inner] * count, 1)
            elif kind in _NUMS:
                out[key] = num(_NUMS[kind])
            else:
                f.seek(_SIZES[kind], 1)
    return out


_FACTS = {}
LEVELS = ["low", "medium", "high", "xhigh", "max"]


def level_for(want, known) -> str:
    """The thinking level this model knows that is closest to the wanted one ('' = it knows no levels)."""
    if want not in LEVELS or not known:
        return ""
    at = LEVELS.index(want)
    return min(known, key=lambda k: (abs(LEVELS.index(k) - at), -LEVELS.index(k)))


def facts(path) -> dict:
    """{caps..., context, mtp} of a model file (remembered until the file changes)."""
    st = os.stat(path)
    key = (str(path), st.st_mtime_ns, st.st_size)
    if key not in _FACTS:
        g = read_gguf(path)
        arch = str(g.get("general.architecture") or "")
        tpl = str(g.get("tokenizer.chat_template") or "")
        _FACTS[key] = {
            "arch": arch, "width": int(g.get(arch + ".embedding_length") or g.get("clip.vision.projection_dim") or 0), "context": int(g.get(arch + ".context_length") or 0),
            "mtp": int(g.get(arch + ".nextn_predict_layers") or 0) > 0,
            "embed": (arch + ".pooling_type") in g or "bert" in arch,
            "tools": "tools" in tpl, "think": "enable_thinking" in tpl or "<think>" in tpl,
            "levels": [x for x in LEVELS if re.search("['\"]%s['\"]" % x, tpl)] if "reasoning_effort" in tpl else [],
            "projector": arch == "clip" or str(g.get("general.type") or "") == "mmproj"}
    return _FACTS[key]


# ---------- which models are on this PC ----------
def ollama_dir() -> Path:
    return Path(os.environ.get("OLLAMA_MODELS") or Path.home() / ".ollama" / "models")


def ollama_models(folder) -> list:
    """Models the user downloaded with Ollama (both list styles it uses). Only read, never changed."""
    folder, out, seen = Path(folder), [], set()
    for base in ("manifests-v2", "manifests"):
        for f in sorted((folder / base).glob("*/*/*/*")) if (folder / base).is_dir() else []:
            try:
                raw = f.read_bytes()
                layers = json.loads(raw)["layers"]
                host, space, name, tag = f.relative_to(folder / base).parts
                full = (name if space == "library" else host + "/" + space + "/" + name) + ":" + tag
                if full in seen:
                    continue

                def blob(kind):
                    d = next((x["digest"] for x in layers if x["mediaType"].endswith("." + kind)), None)
                    p = folder / "blobs" / d.replace(":", "-") if d else None
                    return p if p and p.is_file() else None
                model = blob("model")
                if not model:
                    continue
                seen.add(full)
                eyes = blob("projector")
                out.append({"name": full, "path": str(model), "eyes": str(eyes) if eyes else "", "source": "ollama",
                            "size": model.stat().st_size + (eyes.stat().st_size if eyes else 0), "digest": model.name})
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue
    return out


def own_models(folder) -> list:
    """Every .gguf in Atlas's models folder. A folder with one model is called like the folder ('=' stands for ':')."""
    folder, out = Path(folder), []
    files = [f for f in sorted(folder.rglob("*.gguf"))] if folder.is_dir() else []
    main = [f for f in files if "mmproj" not in f.name.lower() and not re.search(r"-0000[2-9]-of-|-000[1-9]\d-of-", f.name)]
    for f in main:
        eyes = next((e for e in files if e.parent == f.parent and "mmproj" in e.name.lower()), None)
        alone = f.parent != folder and sum(1 for x in main if x.parent == f.parent) == 1
        name = f.parent.name.replace("=", ":") if alone else re.sub(r"-00001-of-\d+$", "", f.stem)
        parts = [x for x in files if re.sub(r"-\d{5}-of-\d+$", "", x.stem) == re.sub(r"-\d{5}-of-\d+$", "", f.stem) and x.parent == f.parent]
        out.append({"name": name, "path": str(f), "eyes": str(eyes) if eyes else "", "source": "atlas",
                    "size": sum(x.stat().st_size for x in parts) + (eyes.stat().st_size if eyes else 0),
                    "digest": hashlib.sha256((str(f) + str(f.stat().st_mtime_ns)).encode()).hexdigest()})
    return out


def split_parts(f):
    """(all files of this model, is one missing?) for the first file of a model."""
    f = Path(f)
    m = re.search(r"-00001-of-(\d{5})$", f.stem)
    want = [f.with_name("%s-%05d-of-%s%s" % (f.stem[:m.start()], i, m.group(1), f.suffix)) for i in range(1, int(m.group(1)) + 1)] if m else [f]
    return want, not all(x.is_file() for x in want)


# ---------- this PC ----------
def _run(cmd, timeout=15) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout,
                              stdin=subprocess.DEVNULL, creationflags=NO_WINDOW).stdout or ""
    except (OSError, subprocess.SubprocessError):
        return ""


def nvidia() -> dict:
    line = _run(["nvidia-smi", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"]).strip().split("\n")[0]
    p = [x.strip() for x in line.split(",")]
    try:
        return {"name": p[0], "total": int(p[1]) * 1048576, "free": int(p[2]) * 1048576}
    except (IndexError, ValueError):
        return {}


def ram_bytes() -> int:
    class _Mem(ctypes.Structure):
        _fields_ = [("n", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [(k, ctypes.c_ulonglong) for k in "abcdefg"]
    try:
        m = _Mem()
        m.n = ctypes.sizeof(_Mem)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return int(m.a)
    except (AttributeError, OSError):
        return 0


def parse_devices(text) -> list:
    """The graphics cards in `llama-server --list-devices`."""
    return [{"id": m[0], "name": m[1].strip(), "total": int(m[2]) * 1048576}
            for m in re.findall(r"^\s*(\w+\d+): (.+?) \((\d+) MiB", text or "", re.M)]


def built_in(d) -> bool:
    return bool(re.search(r"radeon\(tm\) graphics|radeon graphics|uhd|iris|vega \d+ graphics|hd graphics", d["name"], re.I))


def registry_cards() -> list:
    """Graphics cards as Windows knows them (before the engine is there to ask)."""
    out = []
    try:
        import winreg
        base = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
        for i in range(20):
            try:
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, base + "\\%04d" % i) as k:
                    out.append({"name": str(winreg.QueryValueEx(k, "DriverDesc")[0]),
                                "total": int(winreg.QueryValueEx(k, "HardwareInformation.qwMemorySize")[0])})
            except (OSError, ValueError, TypeError):
                continue
    except ImportError:
        pass
    return sorted(out, key=lambda d: -d["total"])


def best_device(devices) -> dict:
    """The real graphics card, not the small one built into the processor (it reports the PC's own memory)."""
    real = [d for d in devices if not built_in(d)]
    return (real or devices or [{}])[0]


def fit_note(size, vram, ram) -> str:
    """How a model of this size will run here: good, slow, or no."""
    need = size * 1.1 + 1.5 * GB
    if vram and need <= vram:
        return "good"
    return "slow" if need <= ram * 0.7 else "no"


def _tie_to_us(proc) -> object:
    """Windows ends the model server together with Atlas, even when Atlas is killed (it would keep 20 GB of the card)."""
    if os.name != "nt":
        return None
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = ctypes.c_void_p

    class _Basic(ctypes.Structure):
        _fields_ = [("t1", ctypes.c_int64), ("t2", ctypes.c_int64), ("flags", ctypes.c_uint32), ("mi", ctypes.c_size_t),
                    ("ma", ctypes.c_size_t), ("ap", ctypes.c_uint32), ("af", ctypes.c_size_t), ("pc", ctypes.c_uint32), ("sc", ctypes.c_uint32)]

    class _Ext(ctypes.Structure):
        _fields_ = [("b", _Basic), ("io", ctypes.c_uint64 * 6), ("m", ctypes.c_size_t * 4)]
    job = k.CreateJobObjectW(None, None)
    info = _Ext()
    info.b.flags = 0x2000   # kill on close
    k.SetInformationJobObject(ctypes.c_void_p(job), 9, ctypes.byref(info), ctypes.sizeof(info))
    k.AssignProcessToJobObject(ctypes.c_void_p(job), ctypes.c_void_p(int(proc._handle)))
    return job


def _close_job(job) -> None:
    if job:
        ctypes.WinDLL("kernel32").CloseHandle(ctypes.c_void_p(job))


# ---------- Ollama's form <-> the server's form ----------
def _picture_url(b64) -> str:
    kinds = {"/9j/": "jpeg", "iVBO": "png"}
    kind = kinds.get(b64[:4])
    if not kind:   # webp, gif...: the engine only knows jpg and png
        try:
            from PIL import Image
            buf = io.BytesIO()
            Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB").save(buf, "JPEG", quality=92)
            b64, kind = base64.b64encode(buf.getvalue()).decode("ascii"), "jpeg"
        except Exception:
            kind = "png"
    return "data:image/%s;base64,%s" % (kind, b64)


def to_server(body, can_see=True, levels=()) -> dict:
    """An Ollama /api/chat request as a llama-server request."""
    msgs, ids = [], []
    for i, m in enumerate(body.get("messages") or []):
        role, text = m.get("role"), m.get("content") or ""
        if role == "tool":
            msgs.append({"role": "tool", "tool_call_id": ids.pop(0) if ids else "call_0", "content": text})
        elif role == "assistant":
            one = {"role": role, "content": text}
            if m.get("thinking"):
                one["reasoning_content"] = m["thinking"]
            if m.get("tool_calls"):
                ids, one["tool_calls"] = [], []
                for n, c in enumerate(m["tool_calls"]):
                    f = c.get("function") or {}
                    a = f.get("arguments")
                    ids.append("call_%d_%d" % (i, n))
                    one["tool_calls"].append({"id": ids[-1], "type": "function", "function": {
                        "name": f.get("name", ""), "arguments": a if isinstance(a, str) else json.dumps(a or {})}})
            msgs.append(one)
        elif m.get("images") and can_see:
            msgs.append({"role": role, "content": ([{"type": "text", "text": text}] if text else []) + [
                {"type": "image_url", "image_url": {"url": _picture_url(p)}} for p in m["images"]]})
        else:
            msgs.append({"role": role, "content": text})
    out = {"messages": msgs, "stream": True, "stream_options": {"include_usage": True}}
    opt = body.get("options") or {}
    for theirs, ours in (("temperature", "temperature"), ("top_p", "top_p"), ("top_k", "top_k"), ("seed", "seed"),
                         ("num_predict", "max_tokens"), ("stop", "stop"), ("repeat_penalty", "repeat_penalty")):
        if opt.get(theirs) is not None:
            out[ours] = opt[theirs]
    if body.get("tools"):
        out["tools"] = body["tools"]
    if body.get("format") == "json":
        out["response_format"] = {"type": "json_object"}
    think = body.get("think")
    if think is not None:
        out["chat_template_kwargs"] = {"enable_thinking": bool(think)}
        level = level_for(think, levels) if isinstance(think, str) else ""
        if level:
            out["chat_template_kwargs"]["reasoning_effort"] = level
    return out


def _args(text) -> dict:
    try:
        d = json.loads(text or "{}")
        return d if isinstance(d, dict) else {}
    except ValueError:
        return {}


def from_server(lines, model):
    """The server's event stream as Ollama lines (dicts)."""
    calls, used = {}, {}

    def line(done=False, **msg):
        return {"model": model, "message": dict({"role": "assistant", "content": ""}, **msg), "done": done}
    ended = False
    for raw in lines:
        raw = raw.strip()
        if raw == b"data: [DONE]":
            ended = True
            break
        if not raw.startswith(b"data:") and not raw.startswith(b"error:"):
            continue
        try:
            ev = json.loads(raw.split(b":", 1)[1])
        except ValueError:
            continue
        if ev.get("error") or raw.startswith(b"error:"):
            e = ev.get("error") or ev
            raise EngineError(str(e.get("message") if isinstance(e, dict) else e))
        used = ev.get("usage") or used
        for ch in ev.get("choices") or []:
            d = ch.get("delta") or {}
            if d.get("reasoning_content"):
                yield line(thinking=d["reasoning_content"])
            if d.get("content"):
                yield line(content=d["content"])
            for c in d.get("tool_calls") or []:
                one = calls.setdefault(c.get("index", 0), {"name": "", "arguments": ""})
                f = c.get("function") or {}
                one["name"] += f.get("name") or ""
                one["arguments"] += f.get("arguments") or ""
    if not ended:
        raise EngineError("The model stopped unexpectedly.")
    if calls:
        yield line(tool_calls=[{"function": {"name": c["name"], "arguments": _args(c["arguments"])}} for _i, c in sorted(calls.items())])
    yield dict(line(done=True), done_reason="stop", prompt_eval_count=used.get("prompt_tokens", 0), eval_count=used.get("completion_tokens", 0))


# ---------- finding models on Hugging Face ----------
_API = "https://huggingface.co/api/models"
_QUANT = re.compile(r"(?:^|[-._/])(IQ\d_[A-Z]+|Q\d_K_[A-Z]+|Q\d_K|Q\d_\d)(?=\.gguf$|-\d{5}-of-|/)", re.I)
BEST = ["Q4_K_M", "Q4_K_S", "Q4_K_L", "Q5_K_M", "IQ4_XS", "IQ4_NL", "Q4_0", "Q5_K_S", "Q6_K", "Q8_0", "Q3_K_L", "Q3_K_M", "IQ3_M"]   # normal choice
SMALLER = ["IQ4_XS", "Q3_K_L", "Q3_K_M", "IQ3_M"]   # still good, for when the normal choice does not fit the card


def pick_files(siblings, vram, ram, weights=0) -> list:
    """From the 10-20 versions of a model: the best one for this PC as [(file, sha256, bytes)], its eyes last. [] = none.
    weights = how many numbers the whole model has: files far too small for that are only helper parts."""
    sets, eyes = {}, []
    for s in siblings or []:
        name, sha, size = str(s.get("rfilename") or ""), (s.get("lfs") or {}).get("sha256"), s.get("size") or 0
        low = name.lower()
        if not low.endswith(".gguf") or not sha or not size or not re.fullmatch(r"[\w.\-/ ()+]+", name) or ".." in name:
            continue
        if "mmproj" in low:
            eyes.append((name, sha, size))
        elif not re.search(r"imatrix|draft|dflash|dspark|n-?gram|(^|[/\-_])mtp[/\-_]", low):
            m = _QUANT.search(name)
            sets.setdefault((m.group(1).upper() if m else "", re.sub(r"-\d{5}-of-\d+", "", name)), []).append((name, sha, size))
    kinds = {}
    for (kind, name), files in sorted(sets.items(), key=lambda x: len(x[0][1])):
        parts = re.search(r"-of-(\d+)", files[0][0])
        if sum(f[2] for f in files) < 0.3 * weights or (parts and int(parts.group(1)) != len(files)):
            continue   # a helper part, or not all of its files are there
        kinds.setdefault(kind, sorted(files))      # the shortest name is the plain model
    if list(kinds) == [""]:     # versions without a known name
        best = kinds[""]
    else:
        best = next((kinds[k] for k in BEST if k in kinds), [])
        eye = min((e[2] for e in eyes), default=0)
        if best and fit_note(sum(f[2] for f in best) + eye, vram, ram) != "good":
            best = next((kinds[k] for k in SMALLER if k in kinds and fit_note(sum(f[2] for f in kinds[k]) + eye, vram, ram) == "good"), best)
    eye = next((e for want in ("mmproj-f16", "mmproj-bf16", "f16", "") for e in sorted(eyes) if want in e[0].lower()), None)
    return best + [eye] if best and eye else best


_UNCENSORED = re.compile(r"uncensor|abliterat|ablated|heretic|decensor|unfiltered|unrestricted|nsfw|erotic|lewd|jailbr", re.I)


def nice_name(repo) -> str:
    """'bartowski/mistralai_Mistral-Small-3.2-GGUF' -> 'Mistral-Small-3.2'."""
    name = re.sub(r"[-_.]?(i1[-_.])?gg(uf|ml)$", "", repo.split("/")[-1], flags=re.I)
    name = re.sub(r"^[A-Za-z0-9\-]+_(?=[A-Za-z])", "", name)
    return re.sub(r"[^\w.\-]+", "-", name).strip(".-") or "model"


def _get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=15) as r:
        return json.loads(r.read())


# ---------- downloads ----------
class Cancelled(Exception):
    pass


def fetch(url, dest, sha, size, step, cancelled) -> None:
    """Download to `dest` (continues a half download), check the fingerprint. step(bytes) reports progress."""
    dest = Path(dest)
    if dest.is_file():
        step(dest.stat().st_size)
        return
    part = dest.with_name(dest.name + ".part")
    dest.parent.mkdir(parents=True, exist_ok=True)
    digest, have = hashlib.sha256(), 0
    if part.is_file():
        with open(part, "rb") as f:
            while True:
                block = f.read(1 << 22)
                if not block:
                    break
                digest.update(block)
                have += len(block)
                if cancelled():
                    raise Cancelled()
        step(have)
    fails = 0
    while True:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", **({"Range": "bytes=%d-" % have} if have else {})})
            try:
                r = urllib.request.urlopen(req, timeout=60)
            except urllib.error.HTTPError as exc:
                if exc.code == 416 and have:   # it was already complete
                    break
                raise
            with r:
                if have and r.status != 206:   # the server starts over
                    digest, have = hashlib.sha256(), 0
                    step(None)
                total = have + int(r.headers.get("Content-Length") or 0)
                with open(part, "ab" if have else "wb") as f:
                    while True:
                        if cancelled():
                            raise Cancelled()
                        block = r.read(1 << 20)
                        if not block:
                            break
                        f.write(block)
                        digest.update(block)
                        have += len(block)
                        fails = 0
                        step(len(block))
                if have < total:
                    raise OSError("the connection broke off")
            break
        except OSError as exc:
            if exc.errno == errno.ENOSPC or getattr(exc, "winerror", 0) in (39, 112):
                raise EngineError("Your disk is full. Free some space, then press the arrow again: it goes on where it stopped.")
            fails += 1
            if fails > 5:
                raise
            time.sleep(min(20, 2 * fails))
    if digest.hexdigest() != sha:
        part.unlink()
        raise EngineError("The download was damaged. Please try again.")
    os.replace(part, dest)


# ---------- the engine ----------
class Engine:
    def __init__(self, home=HOME, log=lambda m: None, use_ollama_models=True):
        self.home, self.log, self.use_ollama = Path(home), log, use_ollama_models
        self.lock = threading.Condition(threading.RLock())
        self.proc = self.job = None
        self.now = {}            # the loaded model: name, port, where, pack
        self.busy = 0            # answers being written right now
        self.last = time.time()
        self.srv, self.port = None, 0
        self.hub = {}            # models found on Hugging Face: "hf:maker/name" -> what to download
        self._knows = {}
        self._lists, self._pages = {}, {}   # answers of Hugging Face, kept for a while: people type the same names again
        self.jobs = {}           # downloads: id -> {done, total, error, cancel, running}
        self._hw = None
        self._pack_lock = threading.Lock()   # two downloads may both need the engine files
        self.fresh = ""          # the model the one-click setup just made ready (until the page has seen it)
        self._gone = False
        self.addr_file, self.url = None, ""
        self.on_ready = self.announce   # after every finished download

    # ---- settings and files ----
    def config(self) -> dict:
        try:
            d = json.loads((self.home / "engine.json").read_text(encoding="utf-8"))
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def set_config(self, **kw) -> None:
        d = dict(self.config(), **kw)
        self.home.mkdir(parents=True, exist_ok=True)
        tmp = self.home / "engine.json.tmp"
        tmp.write_text(json.dumps(d), encoding="utf-8")
        os.replace(tmp, self.home / "engine.json")

    def models_dir(self) -> Path:
        return Path(self.config().get("models_dir") or self.home / "models")

    def pack_dir(self, kind) -> Path:
        return self.home / "engine" / (BUILD + "-" + kind)

    def has_pack(self, kind) -> bool:
        return (self.pack_dir(kind) / "llama-server.exe").is_file()

    def ready(self) -> bool:
        return self.has_pack("cuda") or self.has_pack("vulkan")

    def models(self) -> list:
        """Every chat model on this PC (own ones first; the same name only once)."""
        out, seen = [], set()
        for m in own_models(self.models_dir()) + self._linked() + (ollama_models(ollama_dir()) if self.use_ollama else []):
            if m["name"] in seen:
                continue
            try:
                f = facts(m["path"])
            except (OSError, ValueError, KeyError, struct.error):
                continue
            if f["projector"]:
                continue
            seen.add(m["name"])
            caps = ["embedding"] if f["embed"] else ["completion"]
            caps += [c for c, on in (("tools", f["tools"]), ("thinking", f["think"]), ("vision", bool(m["eyes"]))) if on and not f["embed"]]
            out.append(dict(m, caps=caps, context=f["context"], mtp=f["mtp"], levels=f["levels"]))
        return out

    def _links(self) -> list:
        return [x for x in self.config().get("linked") or [] if isinstance(x, dict) and x.get("path") and x.get("name")]

    def _linked(self) -> list:
        """The user's own model files: they stay where they are (a file that is away, like on a USB stick, is not offered)."""
        out = []
        for x in self._links():
            try:
                f = Path(x["path"])
                parts, _missing = split_parts(f)
                eyes = self._eyes_for(f)
                out.append({"name": x["name"], "path": str(f), "eyes": str(eyes) if eyes else "", "source": "linked",
                            "size": sum(p.stat().st_size for p in parts) + (eyes.stat().st_size if eyes else 0),
                            "digest": hashlib.sha256((str(f) + str(f.stat().st_mtime_ns)).encode()).hexdigest()})
            except (OSError, ValueError):
                continue
        return out

    @staticmethod
    def _eyes_for(f):
        """The picture part next to a linked file, only when it really fits this model."""
        try:
            near = [x for x in f.parent.glob("*.gguf")]
            eyes = [x for x in near if "mmproj" in x.name.lower()]
            if not eyes:
                return None
            width = facts(f)["width"]
            others = [x for x in near if x not in eyes and x not in split_parts(f)[0]]
            short = re.split(r"[-._](?:UD-)?I?Q\d", f.stem, flags=re.I)[0].lower()
            return next((e for e in sorted(eyes) if width and facts(e)["width"] == width and (not others or short in e.name.lower())), None)
        except (OSError, ValueError, KeyError, struct.error):
            return None

    def link_file(self, path) -> str:
        """Use a .gguf file the user already has. Returns its name in Atlas."""
        f = Path(path).resolve()
        if f.suffix.lower() != ".gguf":
            raise EngineError("Atlas can only use model files that end in .gguf.", 400)
        first = re.sub(r"-\d{5}(-of-\d{5})$", r"-00001\1", f.stem)
        f = f.with_name(first + f.suffix)
        parts, missing = split_parts(f)
        if missing:
            raise EngineError("This model has several files and some are missing. Put all of them in one folder.", 400)
        try:
            what = facts(f)
        except (OSError, ValueError, KeyError, struct.error, MemoryError):
            raise EngineError("This file is damaged or not a real model file.", 400)
        if what["projector"]:
            raise EngineError("This is only the picture part of a model. Choose the big file next to it.", 400)
        if what["embed"] or not what["arch"]:
            raise EngineError("This model cannot chat, so Atlas can't use it here.", 400)
        if not self._can_run(what["arch"]):
            raise EngineError("This model is too new for this Atlas. Update Atlas and try again.", 400)
        with self.lock:
            have = self.models()
            for m in have:
                if os.path.normcase(m["path"]) == os.path.normcase(str(f)):
                    return m["name"]
            base = re.sub(r"[^\w.\-]+", "-", re.sub(r"-00001-of-\d+$", "", f.stem)).strip("-") or "model"
            taken = {m["name"].lower() for m in have} | {x["name"].lower() for x in self._links()}
            name = next(n for n in [base] + ["%s-%d" % (base, i) for i in range(2, 999)] if n.lower() not in taken)
            self.set_config(linked=[x for x in self._links() if os.path.normcase(x["path"]) != os.path.normcase(str(f))] + [{"path": str(f), "name": name}])
        if self.ready():
            self.on_ready()
        else:
            self.get_pack("vulkan")
        return name

    def find(self, name) -> dict:
        name = str(name or "")
        for want in (name, name + ":latest"):
            for m in self.models():
                if m["name"] == want:
                    return m
        raise EngineError("Ollama model '%s' not found" % name, 404)   # app.py explains this one to the user

    def hardware(self) -> dict:
        if self._hw is None:
            gpu = nvidia()
            card = {"name": gpu["name"], "vram": gpu["total"], "nvidia": True} if gpu else {"name": "", "vram": 0, "nvidia": False}
            if not gpu:
                d = best_device(parse_devices(_run([str(self.pack_dir("vulkan") / "llama-server.exe"), "--list-devices"], 30))
                                if self.has_pack("vulkan") else registry_cards())
                if d:   # one built into the processor shares the PC's memory: it never makes a big model quick
                    card = {"name": d["name"], "vram": 0 if built_in(d) else d["total"], "nvidia": False}
            self._hw = dict(card, ram=ram_bytes())
        return self._hw

    # ---- running a model ----
    def _tries(self) -> list:
        """(pack, extra flags) from best to the one that always works."""
        out = []
        if self.has_pack("cuda") and nvidia():
            out.append(("cuda", []))
        if self.has_pack("vulkan"):
            d = best_device(parse_devices(_run([str(self.pack_dir("vulkan") / "llama-server.exe"), "--list-devices"], 30)))
            if d:
                out.append(("vulkan", ["--device", d["id"]]))
        any_pack = next((k for k in ("vulkan", "cuda") if self.has_pack(k)), None)
        if any_pack:
            out.append((any_pack, ["--device", "none"]))
        return out

    def _context(self, m) -> int:
        roomy = self.hardware()["vram"] >= 24 * GB and m["size"] < 20 * GB
        want = 65536 if roomy else 32768
        return min(want, m["context"] or want)

    def _start(self, m, pack, extra) -> bool:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        key = secrets.token_urlsafe(16)
        cmd = [str(self.pack_dir(pack) / "llama-server.exe"), "-m", m["path"], "-c", str(self._context(m)), "-np", "1",
               "--host", "127.0.0.1", "--port", str(port), "--no-ui", "--no-slots", "--offline"] + extra
        if m["eyes"]:
            cmd += ["--mmproj", m["eyes"]]
        free = nvidia().get("free", 0)
        self.home.mkdir(parents=True, exist_ok=True)
        logfile = self.home / "engine.log"
        with open(logfile, "wb") as out:
            self.proc = subprocess.Popen(cmd, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, creationflags=NO_WINDOW,
                                         cwd=str(self.pack_dir(pack)), env=dict(os.environ, LLAMA_API_KEY=key))
        self.job = _tie_to_us(self.proc)
        t0 = time.time()
        while self.proc.poll() is None and time.time() - t0 < LOAD_SECONDS and not self._gone:
            try:
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                c.request("GET", "/health")
                ok = c.getresponse().status == 200
                c.close()
                if ok:
                    where = self._where(m["size"], free, "none" in extra)
                    self.now = {"name": m["name"], "port": port, "key": key, "pack": pack, "where": where, "size": m["size"], "see": bool(m["eyes"]), "levels": m["levels"]}
                    self.log("engine: %s loaded in %.1fs (%s, %s)" % (m["name"], time.time() - t0, pack, where))
                    return True
            except OSError:
                pass
            time.sleep(0.15)
        self.log("engine: %s did not start with %s %s: %s" % (m["name"], pack, extra, logfile.read_bytes()[-600:].decode("utf-8", "replace")))
        self._stop_model()
        return False

    @staticmethod
    def _where(size, free_before, cpu) -> str:
        """'card', 'both' (the model is bigger than the card's free memory: slower) or 'cpu'."""
        if cpu:
            return "cpu"
        if not free_before:   # other cards do not tell
            return "card"
        if free_before - nvidia().get("free", 0) < 0.05 * size:
            return "cpu"
        return "both" if size > 0.95 * free_before else "card"

    def _stop_model(self) -> None:
        proc, job, self.proc, self.job, self.now = self.proc, self.job, None, None, {}
        if proc is not None and proc.poll() is None:
            proc.kill()
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                pass
        _close_job(job)

    def _take(self, name) -> dict:
        """Load this model if needed and hold it until _give(). Another model that is still answering finishes first."""
        m = self.find(name)
        if "embedding" in m["caps"]:
            raise EngineError("%s is not a chat model" % m["name"], 400)
        with self.lock:
            while True:
                if self._gone:
                    raise EngineError("Atlas is closing.")
                alive = self.proc is not None and self.proc.poll() is None
                if alive and self.now.get("name") == m["name"]:
                    break
                if self.busy and alive:
                    self.lock.wait(1)
                    continue
                self._stop_model()
                for pack, extra in self._tries():
                    if (m["mtp"] and self._start(m, pack, extra + ["--spec-type", "draft-mtp"])) or self._start(m, pack, extra):
                        break
                else:
                    raise EngineError("This model could not start on this PC. It may be too big, or the engine is not installed.")
                break
            self.busy += 1
            self.last = time.time()
            return dict(self.now)

    def _give(self) -> None:
        with self.lock:
            self.busy -= 1
            self.last = time.time()
            self.lock.notify_all()

    def chat(self, body):
        """Ollama-style /api/chat: yields Ollama lines."""
        now = self._take(body.get("model"))
        conn = http.client.HTTPConnection("127.0.0.1", now["port"], timeout=600)
        try:
            conn.request("POST", "/v1/chat/completions", json.dumps(to_server(body, now["see"], now["levels"])),
                         {"Content-Type": "application/json", "Authorization": "Bearer " + now["key"]})
            r = conn.getresponse()
            if r.status != 200:
                raw = r.read(4000).decode("utf-8", "replace")
                try:
                    raw = json.loads(raw)["error"]["message"]
                except (ValueError, KeyError, TypeError):
                    pass
                raise EngineError(str(raw)[:400], 400 if r.status < 500 else 500)
            yield from from_server(r, now["name"])
        except (OSError, http.client.HTTPException) as exc:
            raise EngineError("The model stopped unexpectedly (%s)." % type(exc).__name__)
        finally:
            conn.close()   # also tells the server to stop writing
            self._give()

    def _idle_watch(self) -> None:
        while not self._gone:
            time.sleep(5)
            with self.lock:
                if self.proc is not None and not self.busy and time.time() - self.last > IDLE_SECONDS:
                    self.log("engine: %s unloaded (not used)" % self.now.get("name"))
                    self._stop_model()

    # ---- the local address ----
    def start(self, addr_file=None) -> str:
        eng = self

        class _H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _allowed(self):   # only programs on this PC, never a web page
                host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
                if host in ("127.0.0.1", "localhost") and not self.headers.get("Origin"):
                    return True
                self._send({"error": "not allowed"}, 403)
                return False

            def _send(self, data, code=200):
                raw = json.dumps(data).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if not self._allowed():
                    return
                if self.path == "/api/tags":
                    self._send({"models": [{"name": m["name"], "model": m["name"], "size": m["size"], "digest": m["digest"],
                                            "capabilities": m["caps"]} for m in eng.models()]})
                elif self.path == "/api/ps":
                    n = eng.now
                    self._send({"models": [{"name": n["name"], "size": n["size"], "where": n["where"], "pack": n["pack"]}] if n else []})
                elif self.path in ("/", "/api/version"):
                    self._send({"version": "atlas-" + BUILD})
                else:
                    self._send({"error": "unknown address"}, 404)

            def do_POST(self):
                size = int(self.headers.get("Content-Length") or 0)
                if not self._allowed():
                    self.close_connection = True
                    return
                try:
                    body = json.loads(self.rfile.read(size) or b"{}")
                    if self.path == "/api/show":
                        m = eng.find(body.get("model") or body.get("name"))
                        return self._send({"capabilities": m["caps"], "details": {"context_length": m["context"]}})
                    if self.path != "/api/chat":
                        return self._send({"error": "unknown address"}, 404)
                    lines = eng.chat(body)
                    first = next(lines)   # a problem before the first word is a normal error answer
                except EngineError as exc:
                    return self._send({"error": str(exc)}, exc.code)
                except (ValueError, StopIteration, AttributeError) as exc:
                    return self._send({"error": "bad request: " + str(exc)[:200]}, 400)
                if body.get("stream") is False:
                    msg = {"role": "assistant", "content": "", "thinking": ""}
                    end = first
                    try:
                        while True:
                            m = end["message"]
                            msg["content"] += m.get("content") or ""
                            msg["thinking"] += m.get("thinking") or ""
                            if m.get("tool_calls"):
                                msg["tool_calls"] = m["tool_calls"]
                            if end["done"]:
                                break
                            end = next(lines)
                    except EngineError as exc:
                        return self._send({"error": str(exc)}, exc.code)
                    return self._send(dict(end, message=msg))
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    self._chunk(first)
                    for x in lines:
                        self._chunk(x)
                    self.wfile.write(b"0\r\n\r\n")
                except EngineError as exc:
                    self._chunk({"error": str(exc)})
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    self.close_connection = True   # Stop was pressed: nobody listens any more
                finally:
                    lines.close()

            def _chunk(self, data):
                raw = json.dumps(data).encode("utf-8") + b"\n"
                self.wfile.write(b"%x\r\n" % len(raw) + raw + b"\r\n")
                self.wfile.flush()

        class _Srv(ThreadingHTTPServer):
            allow_reuse_address = False   # on Windows "reuse" would let two programs share one address
            daemon_threads = True

            def handle_error(self, request, client_address):
                pass
        for port in (PORT, 0):   # the same address after a restart, so long background work goes on
            try:
                self.srv = _Srv(("127.0.0.1", port), _H)
                break
            except OSError:
                continue
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        threading.Thread(target=self._idle_watch, daemon=True).start()
        url = "http://127.0.0.1:%d" % self.port
        self.addr_file, self.url = Path(addr_file) if addr_file else None, url
        self.announce()
        return url

    def announce(self) -> bool:
        """Tell the other parts of Atlas to use this engine: as soon as it can run and there is a model."""
        if not self.addr_file or not self.ready() or not any("completion" in m["caps"] for m in self.models()):
            return False
        self.addr_file.parent.mkdir(parents=True, exist_ok=True)
        self.addr_file.write_text(self.url, encoding="utf-8")
        return True

    def stop(self) -> None:
        self._gone = True
        for j in self.jobs.values():
            j["cancel"] = True
        self._stop_model()
        if self.srv:
            threading.Thread(target=self.srv.shutdown, daemon=True).start()
            self.srv.server_close()
        try:
            if self.addr_file and self.addr_file.read_text(encoding="utf-8") == "http://127.0.0.1:%d" % self.port:
                self.addr_file.unlink()
        except (OSError, AttributeError):
            pass

    # ---- getting the engine and models ----
    def _can_run(self, arch) -> bool:
        """Does this engine know this kind of model? (the kinds are written in its program file)"""
        dll = next((self.pack_dir(k) / "llama.dll" for k in ("cuda", "vulkan") if (self.pack_dir(k) / "llama.dll").is_file()), None)
        if not arch or not dll:
            return True   # not known yet
        if arch not in self._knows:
            # only the end is checked: the compiler lets "qwen2" share the text of "rwkv6qwen2", so nothing marks its start
            self._knows[arch] = arch.encode("utf-8", "replace") + b"\0" in dll.read_bytes()
        return self._knows[arch]

    def _origins(self) -> dict:
        """Folders of downloaded models: Hugging Face name -> folder."""
        out = {}
        for f in self.models_dir().glob("*/origin.json") if self.models_dir().is_dir() else []:
            try:
                out[json.loads(f.read_text(encoding="utf-8"))["repo"]] = f.parent
            except (OSError, ValueError, KeyError, TypeError):
                continue
        return out

    def _repos(self, text, need, uncensored) -> tuple:
        """(chat models on Hugging Face for these words, most downloaded first; how many were left out; is that all)"""
        for limit in (100, 400, 1000):
            key = (text.lower(), limit)
            hit = self._lists.get(key)
            if not hit or time.time() - hit[0] > 600:
                q = urllib.parse.urlencode([("search", text), ("filter", "gguf"), ("sort", "downloads"), ("direction", "-1"), ("limit", str(limit))]
                                           + [("expand[]", x) for x in ("gguf", "gated", "pipeline_tag")])
                found, seen = [], set()
                answer = _get_json(_API + "?" + q)
                for m in answer:
                    chat = (m.get("gguf") or {}).get("chat_template") or m.get("pipeline_tag") in ("text-generation", "image-text-to-text")
                    name = nice_name(m["id"]).lower()
                    if chat and not m.get("gated") and name not in seen:   # the same model from several makers: the most used one
                        seen.add(name)
                        found.append(m["id"])
                if len(self._lists) > 60:
                    self._lists.clear()
                hit = self._lists[key] = (time.time(), found, len(answer) < limit)
            repos = [r for r in hit[1] if uncensored or not _UNCENSORED.search(r)]
            if len(repos) > need or hit[2]:
                break
        return repos, len(hit[1]) - len(repos), hit[2]

    def _look(self, repo):
        """What one model on Hugging Face would be on this PC (None = nothing Atlas can use)."""
        hw = self.hardware()
        try:
            d = self._pages.get(repo)
            if d is None:
                d = _get_json(_API + "/" + repo + "?blobs=true")
                if len(self._pages) > 600:
                    self._pages.clear()
                self._pages[repo] = d = {"id": d["id"], "sha": d["sha"], "gated": d.get("gated"), "siblings": d.get("siblings"),
                                         "gguf": {k: (d.get("gguf") or {}).get(k) for k in ("total", "architecture")}}
            files = pick_files(d.get("siblings"), hw["vram"], hw["ram"], int(d["gguf"].get("total") or 0))
            if not files or d.get("gated"):
                return None
            size, arch, jid = sum(f[2] for f in files), str(d["gguf"].get("architecture") or ""), "hf:" + d["id"]
            self.hub[jid] = {"id": jid, "label": nice_name(d["id"]), "repo": d["id"], "rev": d["sha"], "files": files}
            return {"id": jid, "label": nice_name(d["id"]).replace("-", " "), "maker": d["id"].split("/")[0], "size": size,
                    "fit": fit_note(size, hw["vram"], hw["ram"]) if self._can_run(arch) else "new"}
        except (OSError, ValueError, KeyError, TypeError) as exc:
            self.log("engine: %s: %r" % (repo, exc))
            return None

    def search(self, text, start=0, uncensored=False) -> dict:
        """Chat models on Hugging Face for these words (or a pasted link), each with the version that suits this PC.
        start = where to go on ("next" of the answer before); uncensored models only when wanted or asked for by name."""
        text, start = str(text or "").strip()[:200], max(0, int(start or 0))
        link = re.search(r"(?:huggingface\.co/|hf\.co/|^)([\w.\-]+/[\w.\-]+)", text)
        rows, hidden, at, more = [], 0, start, False
        try:
            if link:
                repos, done = [link.group(1)], True
            else:
                repos, hidden, done = self._repos(text, start + 24, uncensored or bool(_UNCENSORED.search(text)))
            with ThreadPoolExecutor(12) as pool:
                while at < len(repos) and at < start + 36 and sum(r["fit"] in ("good", "slow") for r in rows) < 6:
                    rows += [r for r in pool.map(self._look, repos[at:at + 12]) if r]
                    at += 12
            more = at < len(repos) or not done and len(repos) > start
        except urllib.error.HTTPError as exc:
            self.log("engine search: %r" % exc)
            return {"rows": [], "next": 0, "hidden": 0, "error": "Hugging Face is busy. Wait a minute and try again." if exc.code == 429
                    else "Hugging Face did not answer. Please try again."}
        except (OSError, ValueError, KeyError, TypeError) as exc:
            self.log("engine search: %r" % exc)
            return {"rows": [], "next": 0, "hidden": 0, "error": "Could not reach Hugging Face. Check your internet and try again."}
        rows.sort(key=lambda r: {"good": 0, "slow": 1}.get(r["fit"], 2))   # what runs here first, then the most downloaded
        return {"rows": rows, "next": at if more else 0, "hidden": hidden,
                "error": "" if rows or start else "Nothing found that runs in Atlas. Try a shorter name, for example qwen or mistral."}

    def _folder_for(self, m) -> Path:
        if "label" in m and m["id"].startswith("hf:"):
            have = self._origins()
            if m["repo"] in have:
                return have[m["repo"]]
            folder = self.models_dir() / m["label"]
            return folder if not folder.exists() else self.models_dir() / (m["label"] + "-" + m["repo"].split("/")[0])
        return self.models_dir() / m["id"].replace(":", "=")

    def _begin(self, jid, total, work, **more) -> bool:
        with self.lock:
            if self.jobs.get(jid, {}).get("running"):
                return False
            job = self.jobs[jid] = {"done": 0, "total": total, "error": "", "cancel": False, "running": True, **more}

        def step(n):
            job["done"] = 0 if n is None else job["done"] + n

        def go():
            try:
                work(step, lambda: job["cancel"])
            except Cancelled:
                self.jobs.pop(jid, None)
            except EngineError as exc:
                job["error"] = str(exc)
            except Exception as exc:
                self.log("engine download %s failed: %r" % (jid, exc))
                job["error"] = "The download stopped. Check your internet and try again."
            else:
                self._hw = None
                self.jobs.pop(jid, None)
                try:
                    self.on_ready()
                except Exception as exc:
                    self.log("engine: " + repr(exc))
            job["running"] = False
        threading.Thread(target=go, daemon=True).start()
        return True

    def _install_pack(self, kind, step, cancelled) -> None:
        with self._pack_lock:
            if not self.has_pack(kind):
                self._install_pack_now(kind, step, cancelled)

    def _install_pack_now(self, kind, step, cancelled) -> None:
        base = self.home / "engine"
        tmp = base / ("_new-" + kind)
        shutil.rmtree(tmp, ignore_errors=True)
        for name, sha, size in PACKS[kind]:
            z = base / "_dl" / name
            fetch(_REL + name, z, sha, size, step, cancelled)
            with zipfile.ZipFile(z) as zf:
                zf.extractall(tmp)
        if not (tmp / "llama-server.exe").is_file():
            raise EngineError("The engine download is not complete. Please try again.")
        shutil.rmtree(self.pack_dir(kind), ignore_errors=True)
        os.replace(tmp, self.pack_dir(kind))
        for name, _sha, _size in PACKS[kind]:
            (base / "_dl" / name).unlink(missing_ok=True)

    def get_pack(self, kind) -> bool:
        return kind in PACKS and self._begin("engine-" + kind, sum(f[2] for f in PACKS[kind]), lambda s, c: self._install_pack(kind, s, c))

    def get_model(self, mid) -> bool:
        """Download a suggested model or one from the search (and the small engine, if there is none yet)."""
        m = next((x for x in CATALOG if x["id"] == mid), None) or self.hub.get(mid)
        if not m or self._setting_up() == mid:
            return False
        packs = [] if self.ready() else ["vulkan"]
        return self._begin(mid, sum(f[2] for f in m["files"]) + self._pack_bytes(packs), lambda s, c: self._fetch_model(m, packs, s, c))

    @staticmethod
    def _pack_bytes(kinds) -> int:
        return sum(f[2] for k in kinds for f in PACKS[k])

    def _fetch_model(self, m, packs, step, cancelled) -> None:
        size, folder = sum(f[2] for f in m["files"]), self._folder_for(m)
        self.models_dir().mkdir(parents=True, exist_ok=True)
        have = sum(f.stat().st_size for f in folder.glob("*")) if folder.is_dir() else 0
        if shutil.disk_usage(self.models_dir()).free < size - have + 2 * GB:
            raise EngineError("Not enough free space: this needs %.0f GB." % ((size + 2 * GB) / GB))
        for kind in packs:
            self._install_pack(kind, step, cancelled)
        folder.mkdir(parents=True, exist_ok=True)
        if m["id"].startswith("hf:"):
            (folder / "origin.json").write_text(json.dumps({"repo": m["repo"]}), encoding="utf-8")
        for name, sha, n in reversed(m["files"]):   # the model itself last: until then it is not offered
            fetch(_HF % (m["repo"], m["rev"], urllib.parse.quote(name)), folder / name.split("/")[-1], sha, n, step, cancelled)

    # ---- one click: the best model for this PC ----
    def best(self) -> dict:
        """The strongest suggested model that runs well here; without a good card the smallest one."""
        hw = self.hardware()
        fits = [(fit_note(sum(f[2] for f in c["files"]), hw["vram"], hw["ram"]), c) for c in CATALOG]
        good = [c for f, c in fits if f == "good"]
        return good[-1] if good else next((c for f, c in fits if f == "slow"), {})

    def _setting_up(self) -> str:
        j = self.jobs.get("setup")
        return j.get("model", "") if j and j["running"] else ""

    def setup(self) -> bool:
        """Everything in one go: engine files for this PC, the best model, and a first start to be sure it works."""
        m = self.best()
        if not m or self.jobs.get(m["id"], {}).get("running"):
            return False
        packs = [k for k in ["vulkan"] + (["cuda"] if self.hardware()["nvidia"] else []) if not self.has_pack(k)]
        there = any(x["name"] == m["id"] for x in self.models())
        total = self._pack_bytes(packs) + (0 if there else sum(f[2] for f in m["files"]))

        def work(step, cancelled):
            if there:
                for kind in packs:
                    self._install_pack(kind, step, cancelled)
            else:
                self._fetch_model(m, packs, step, cancelled)
            self.jobs["setup"]["starting"] = True
            self._take(m["id"])
            self._give()
            if cancelled():
                raise Cancelled()
            self.fresh = m["id"]
        return self._begin("setup", total, work, model=m["id"])

    def cancel(self, jid) -> None:
        j = self.jobs.get(jid)
        if j:
            j["cancel"] = True
            if not j["running"]:
                self.jobs.pop(jid, None)

    def remove(self, name) -> bool:
        """Delete a model Atlas downloaded (never one that belongs to Ollama). A linked file is only taken off the list."""
        if any(x["name"] == name for x in self._linked()):
            with self.lock:
                if self.now.get("name") == name:
                    if self.busy:
                        return False
                    self._stop_model()
                self.set_config(linked=[x for x in self._links() if x["name"] != name])
            return True
        m = next((x for x in own_models(self.models_dir()) if x["name"] == name), None)
        root = self.models_dir().resolve()
        folder = Path(m["path"]).resolve().parent if m else root
        if not m or folder == root or root not in folder.parents:
            return False
        with self.lock:
            if self.now.get("name") == name:
                if self.busy:
                    return False
                self._stop_model()
            shutil.rmtree(folder)
        return True

    def state(self) -> dict:
        """Everything the settings page shows."""
        hw = self.hardware()
        have = self.models()
        names = {m["name"] for m in have}
        paths = {str(Path(m["path"]).parent) for m in have}

        def dl(jid):
            j = self.jobs.get(jid)
            return {"pct": min(100, int(100 * j["done"] / max(1, j["total"]))), "error": j["error"], "running": j["running"],
                    "starting": bool(j.get("starting"))} if j else None
        best = self.best()
        return {
            "have": ["hf:" + repo for repo, folder in self._origins().items() if str(folder) in paths],
            "found": [{"id": j, "label": self.hub[j]["label"].replace("-", " "), "size": sum(f[2] for f in self.hub[j]["files"]), "dl": dl(j)}
                      for j in list(self.jobs) if j in self.hub],
            "best": {"id": best["id"], "label": best["label"], "size": sum(f[2] for f in best["files"]), "have": best["id"] in names and self.ready(),
                     "slow": not hw["vram"], "dl": dl("setup")} if best else None,
            "fresh": self.fresh, "base_dl": dl("engine-vulkan"),
            "ready": self.ready(), "card": hw["name"], "vram": hw["vram"], "ram": hw["ram"], "nvidia": hw["nvidia"],
            "cuda": self.has_pack("cuda"), "cuda_mb": round(sum(f[2] for f in PACKS["cuda"]) / 1e6), "cuda_dl": dl("engine-cuda"),
            "loaded": self.now.get("name", ""), "where": self.now.get("where", ""),
            "models": [{"name": m["name"], "size": m["size"], "own": m["source"] == "atlas", "linked": m["source"] == "linked"} for m in have if "embedding" not in m["caps"]],
            "more": [{"id": c["id"], "label": c["label"], "note": c["note"], "size": sum(f[2] for f in c["files"]),
                      "fit": fit_note(sum(f[2] for f in c["files"]), hw["vram"], hw["ram"]), "dl": dl(c["id"])}
                     for c in CATALOG if c["id"] not in names or c["id"] in self.jobs]}
