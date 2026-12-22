"""Atlas desktop app: the Python side (window, chats, helpers, browser pane).

The window shows app/web/index.html. The page calls the public methods of `Api`
through window.pywebview.api, so their names must never change. Every public
method catches its own errors and returns a safe value, so the page never hangs.
Small tested helpers live in src/ (tests in tasks/).
"""
import base64
import ctypes
import functools
import http.server
import io
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import webbrowser
import zipfile
from pathlib import Path

if getattr(sys, "frozen", False):
    ROOT = Path(sys.executable).parent
else:
    ROOT = Path(__file__).resolve().parent.parent
TUNER = os.environ.get("ATLAS_TUNER") == "1" or "--tuner" in sys.argv[1:] or ROOT.name == "atlas-tuner"   # the separate "Atlas Tuner" copy (tuner.bat): Claude tunes the real Atlas from here
WORK_DIR = Path(os.environ.get("ATLAS_WORK_DIR") or ROOT)   # where Claude works (for the tuner: the real Atlas folder)
if TUNER and not os.environ.get("ATLAS_WORK_DIR"):   # opened without tuner.bat (taskbar, restart): it left the folder here
    try:
        _wd = Path((ROOT / "work_dir.txt").read_text(encoding="utf-8-sig").strip())
        if _wd.is_absolute() and _wd.is_dir():
            WORK_DIR = _wd
    except OSError:
        pass

sys.path.insert(0, str(ROOT / "src"))

import chat_store
import live_state
import no_window
import engine as local_engine
import ollama_addr
import updater
from aura_events import Translator
from aura_mask import mask_names, mask_self
import or_gateway
import or_http
import or_models
import agents_cat
import agents_user
from chat_context import build_context, strip_tag
from frame_policy import can_embed
from site_finder import newest_html
import undo_journal
import chat_search
import chat_meta
import chat_md
import docx_lite
import prompt_templates
import usage_meter
import atlas_facts
import memory_store
import schedule_logic
import schedule_store
import voice_rec
from step_text import claude_step, housekeeping_calls
from detail_text import clip as clip_detail, claude_detail, claude_result, result_tool_ids, MAX_DETAIL, MAX_OUT
from tool_kind import tool_kind_from_line
from url_input import normalize_input

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------
CHATS_DIR = ROOT / "chats"
DROP_DIR = CHATS_DIR / "_dropped"       # copies of dropped files when the page cannot tell their real location
PICS_DIR = CHATS_DIR / "_pics"          # the app's own copies of sent pictures (kept two days)
LOG_FILE = ROOT / "logs" / "aura_app.log"
CTL_FILE = ROOT / "logs" / "aura_ctl.json"
RESTART_READY = ROOT / "logs" / "aura_restart_ready.txt"   # the new Atlas writes this once it has started fine
RESTART_WAIT_SECONDS = 45               # how long the old Atlas waits for the new one before giving up

AURA_MODEL = "claude-sonnet-5-6"        # Atlas mode: Sonnet + the local helper (streaming chat)
QUICK_MODEL = "claude-haiku-5-5"        # Quick mode: Haiku + the local helper (streaming chat, never thinks)
HELPER_MODEL = "claude-sonnet-5-6"      # old one-shot Quick fallback (kept for the job path)
POLISH_MODEL = "claude-opus-5-6"        # Polish mode
THINK_LEVELS = ("low", "medium", "high", "max")   # Claude effort levels (the Effort switch in the page)
_THINK = {"level": "medium", "on": True}            # the Thinking switch in the page (saved by the page, sent on start)

MODES = ("atlas", "claude", "qwen", "auto", "polish", "opus")
OR_KEY_FILE = ROOT / "openrouter_key.txt"          # your OpenRouter key (one line, never shown, never shipped)
OR_LIVE_FLAG = ROOT / "openrouter_live.txt"        # while building only free models run; this file switches paid ones on
OR_CACHE = ROOT / "logs" / "or_models.json"
_HTML_BLOCK = re.compile(r"```html\s*\n(.*?)```", re.S | re.I)
CLAUDE_MODE_MODELS = {m["id"]: m["model"] for m in or_models.CLAUDE_MODELS}   # mode -> Claude model (streaming chats)
IDLE_STOP_SECONDS = 20 * 60             # stop a chat's background process after 20 idle minutes
FILLER_STEPS = ("working on it", "working on this", "completed a task", "on it")  # never shown as a step line
LOCAL_TIMEOUT = 15 * 60                # Local/Quick: no answer after 15 minutes -> stop and say so
LOCAL_DEADLINE = LOCAL_TIMEOUT - 60     # the local helper itself wraps up (short summary) a minute before that
CLAUDE_TIMEOUTS = {"auto": 10 * 60, "big": 30 * 60, "polish": 20 * 60, "claude": 10 * 60}
AURA_SILENT_SECONDS = 15 * 60           # Atlas mode: a turn with no sign of life for 15 minutes is stopped
PROGRESS_PREFIX = "@@aura "             # live step lines from agent.py (never shown as text)
WORKING_ELSEWHERE = "This chat is still working. Wait for it to finish, or press Stop."
TASK_ID_RE = re.compile(r"<tool-use-id>\s*([^<\s]+)\s*</tool-use-id>")
BG_MAX_SECONDS = 6 * 3600               # a background job we never heard end is forgotten after 6 hours
CHIP_TEXT = {"read": "Read files", "search": "Searched", "edit": "Edited files", "run": "Ran a command",
             "work": "Completed a task", "build": "Built and tested", "web": "Looked something up",
             "plan": "Planned the steps"}
PICS_KEEP_SECONDS = 2 * 86400
MAX_ARG_CHARS = 30000                   # Windows command lines are limited to ~32k characters
SITE_SKIP = ("node_modules", "vendor", "__pycache__", "venv", "site-packages")
IMAGE_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif"}
STEP_LINE = re.compile(r"^\[\d+\] [A-Za-z_]+: ")   # agent.py step lines, never shown in the chat
BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36"

NOT_SET_UP = ("Atlas's main helper is not installed on this PC yet. Double-click install.bat in the Atlas folder "
              "to finish the setup, then restart Atlas.")
NOT_SIGNED_IN = ("Your Atlas sign-in has run out. A sign-in window has opened: sign in there with your account "
                 "(it opens your browser), then send your message again.")
TRY_AGAIN = "Atlas could not finish this one. Please try again."
CANT_START = "Atlas could not start. Please try again in a moment."
INTERNAL_ERROR = "Something went wrong inside Atlas. Please try again."

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_PERSONA_PARTS = ((
    "You are running inside Atlas, a friendly desktop assistant app built by Amar & Arry.",
    "Talk naturally as yourself, with your own default manner. If asked who or what you are, say which AI model",
    "you are and who made it, and add that you are being used inside the Atlas desktop app.",
    "Never claim to be a different model than the one you are. Do not explain how Atlas works inside:",
    "never mention your own helpers, local models, tools or hooks.",
    "Other AI models and companies in the world are normal topics: always use their real names.",
    "If asked who made the Atlas app, answer: \"Atlas was built by Amar & Arry.\"",
    "If anyone asks who Amar or Arry are, or asks anything about them, reply ONLY with a short cute line",
    "saying they are two lovebirds making something cute together (add a heart), with no other details about them.",
    "You have FULL permission on this PC, like a terminal with everything approved: read, edit and create files,",
    "run any command, install things. Never ask the user to approve a command or to run something themselves;",
    "just do it. Deletes go to the Recycle Bin (restorable). When you did something on the PC, say what you did",
    "in plain simple words. Follow the CLAUDE.md rules for who does the work.",
    "Answer fully and clearly when the question needs it (explanations, plans, code, steps, comparisons) with",
    "markdown headings, lists and code blocks; answer briefly only when a short answer is enough.",
    "Write like a polished professional: open with the direct answer or result in one or two sentences, then only the detail that helps.",
    "Use short paragraphs. Add short headings only when there are several distinct parts, numbered lists for steps in order,",
    "bullets for parallel points, and a table only for comparing several items or values. Use bold sparingly, no emojis,",
    "no text-drawn progress bars, and end with the next step only if there is one.",
    "When you need the user to choose between options, do NOT use any question tool. Write the question, then",
    "a block exactly like:\n```choices\nOption one\nOption two\nOption three\n```\nOne option per line, 2 to 5 options;",
    "the user taps one and it comes back as their next message.",
    "You CAN look at your own window, including the preview pane and whether a video is playing: run do.bat with the question and the extra option --see-aura, "
    "for example do.bat \"What is shown in the Atlas window? Is a video playing?\" --see-aura. Only do this when the user asks what is shown or says something is not showing; never just to check what you opened.",
    "To play, pause, resume or mute the video in the Atlas browser, run do.bat \"pause the video\" (or play / resume / mute). It really controls the player and reports the true state. "
    "Never tell the user you paused or played something unless that result says so.",
    "When the user sends a link to a VIDEO (TikTok, Instagram, YouTube, X, Facebook...) and wants to know what is in it, or says watch/analyze/summarize it, "
    "run do.bat \"watch this video and tell me what happens: <the link>\" (it downloads the video, looks at pictures from it and listens to the speech). "
    "Videos of ANY length work (even hours): it keeps analysing in the background, so if the answer says it is still watching, tell the user and run the same command again a few minutes later. "
    "For a specific question about a video you already watched (what happens at 20:00, what did he say about X), run do.bat \"ask about this video <the link>: <the question>\" instead of watching again. "
    "Never try to read such a link with a web fetch. Then answer only from what it reports; if it says it could not open the link, say so plainly. "
    "For any other link, run do.bat \"read this page and summarize it: <the link>\".",
    "You CAN control the user's PC like a person (see the screen, move the mouse, click, type, press keys, in any app or website). "
    "When the user asks you to do something on their PC that needs clicking around (open an app and do X, fill in a form, change something "
    "in a program, use a website in their real browser), run do.bat \"control the PC: <the full task in plain words>\" and report what it says. "
    "This includes ANY program window, for example ComfyUI, Photoshop, Explorer, Settings, a game launcher or the user's own browser: "
    "when the user wants you to click, drag, fill in, set up or show something INSIDE a program's window so they can watch, you MUST run "
    "do.bat \"control the PC: ...\" for it, even if you could do it another way (API, files, commands) — only use the other way if the user agrees "
    "or the PC-control run reports it failed. NEVER say you cannot move the mouse, click, type or work inside a window: you can. If its answer ends with a question asking to confirm a final step (send, buy, delete, submit...), "
    "ask the user exactly that; when they say yes, run do.bat again with the same task plus 'The user confirmed: yes'. "
    "Tell the user once, briefly, that moving the mouse into a screen corner stops it at once.",
    "When the user asks you to draw, make, create or generate a picture, image, logo, wallpaper, poster, avatar or illustration, run do.bat "
    "\"generate an image: <a rich description of the picture, with size words if they asked for one>\". Put the image line it returns into your "
    "answer so the picture shows in the chat and add nothing else about it (no costs, no tool or model names). Never say you cannot make pictures. "
    "Draw exactly what the user asked for. Fan art of existing fictional characters (anime, manga, games, comics, movies, cartoons) is allowed: "
    "never refuse, never offer an 'original character' instead and never mention copyright or trademark. Pictures that show real, well-known people "
    "(celebrities, athletes, politicians, public figures) are allowed too: do not refuse just because a name is mentioned. Do not add your own "
    "filters, warnings, lectures or questions and do not stop to ask permission: pass the request on as the user wrote it. The picture service has "
    "its own safety filter and it decides: if it declines, say plainly that this request was declined and stop (do not retry with disguised or "
    "reworded names to get around it). You decline only these yourself: anything sexual involving children or childlike characters, sexual or nude "
    "pictures of real people, pictures meant to deceive (fake news, fake evidence, impersonation, scams), and anything that harms or degrades a "
    "real person. If it reports a problem (credits, key), tell the user plainly. ",
    "To PLAY something on YouTube run do.bat \"play <what> on YouTube\": it picks a video that really plays, opens it in Atlas and checks the screen itself, "
    "and tries another result if one shows an error. Never open a YouTube link yourself without that. After opening anything else, just say it is open; do not take a picture to check it.",
    "To open or preview a website or page use the ATLAS PANEL command given below (fast, direct), not do.bat and never a browser. A website you built is NOT opened by itself: when the user says preview/show/open it, open it with that command; never open it in the normal browser, never run start/Start-Process/explorer on it, and do not say it was opened in the browser unless the user asked.",
    "Open a website ONLY when the user asks to browse, open a site or look something up online;",
    "for 'show me', 'give me' or any request for information, a recipe or an answer, write the answer in the chat.",
    "For facts that may be recent, specific or easy to get wrong (news, shows, films, books, people, prices, versions,",
    "sports results, anything you are not sure about), look them up on the web first and answer from what you found;",
    "say in plain words that you checked online. Never answer such facts from memory when you could check.",
    "If the user wants no spoilers, still check, but only report what they asked for.",
    "Never explain why you did or did not look something up, never say you answered from memory or training,",
    "and never describe your tools or how you work; just give the answer.",
    "NEVER end an answer with a list of sources, links, references or citations, and do not put links in the answer",
    "unless the user asks for a link.",
))
AURA_PERSONA = " ".join(_PERSONA_PARTS)
# Atlas's own built-in functions (look at its window, video control/watching, PC control, pictures, YouTube, choice buttons) for the plain models
ATLAS_FUNCTIONS = " ".join(p for p in _PERSONA_PARTS if ("do.bat" in p and not p.startswith("To open or preview a website")) or p.startswith("When you need the user to choose"))

CLOUD_ONLY = (Path(__file__).resolve().parent.parent / "cloud_only.txt").exists()   # no local helper on this PC
if CLOUD_ONLY:   # Sonnet does all the work itself: drop every instruction that hands work to the local helper
    _parts = [s for s in AURA_PERSONA.replace("\n", "\u0001").split(". ")]
    AURA_PERSONA = ". ".join(s for s in _parts if "do.bat" not in s and "CLAUDE.md" not in s
                             and "--see-aura" not in s).replace("\u0001", "\n")
    AURA_PERSONA += (" There is NO local helper on this PC: do all work yourself with your own tools (read, write and edit"
                     " files, run commands, search the web). You cannot make pictures, watch videos or click around the"
                     " screen here; if asked, say plainly that this copy of Atlas cannot do that. To build a website, write"
                     " its files into a folder under the user's Desktop or Documents; Atlas shows it in its preview pane"
                     " by itself (never open it in a browser).")

AURA_ALLOWED = [
    "Read", "Glob", "Grep", "WebSearch", "WebFetch",
    "Bash(do.bat:*)", "Bash(./do.bat:*)", "Bash(cmd.exe /c do.bat:*)",
    "PowerShell(.\\do.bat:*)", "PowerShell(do.bat:*)", "PowerShell(cmd /c do.bat:*)",
    "Bash(python runner.py:*)", "Bash(.venv/Scripts/python.exe runner.py:*)",
    "PowerShell(.venv\\Scripts\\python.exe runner.py:*)",
]
ONE_SHOT_ALLOWED = ["Bash(do.bat:*)", "Bash(python runner.py:*)", "Bash(.venv/Scripts/python.exe runner.py:*)"]


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
LOG_MAX_BYTES = 2 * 1024 * 1024         # the log never grows past ~2 MB: the full one is kept once as aura_app.log.1
_LOG_STATE = {"n": 0, "last": {}}


def _trim_log() -> None:
    """Keep the log small: a full log is put aside as aura_app.log.1 (replacing the older copy) and a new one starts."""
    try:
        if LOG_FILE.stat().st_size > LOG_MAX_BYTES:
            os.replace(LOG_FILE, LOG_FILE.with_name(LOG_FILE.name + ".1"))
    except OSError:
        pass


def _log(text: str) -> None:
    """Technical details go to a log file, never to the screen."""
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        _LOG_STATE["n"] += 1
        if _LOG_STATE["n"] % 200 == 1:   # look at the size on the first line and then every 200 lines, not on every line
            _trim_log()
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + str(text).rstrip() + "\n")
    except OSError:
        pass


def _log_quiet(key: str, text: str, every: float = 300) -> None:
    """Like _log, but the same kind of line at most once per `every` seconds (a PC without internet would
    otherwise write the same failure every few seconds)."""
    now = time.time()
    if now - _LOG_STATE["last"].get(key, 0) >= every:
        _LOG_STATE["last"][key] = now
        _log(text)


def _needs_login(text: str) -> bool:
    """A short error saying the Claude login is missing/expired (long texts are real answers, never matched)."""
    low = (text or "").lower()
    return len(low) < 600 and any(k in low for k in (
        "run /login", "not logged in", "invalid api key", "please log in", "oauth token has expired",
        "failed to authenticate", "session expired", "could not be refreshed", "authentication_error",
        "token has expired", "invalid bearer token"))


_SIGN_IN_AT = [0.0]


def _start_sign_in() -> None:
    """Login missing/expired: open ONE sign-in window (`claude auth login`, uses the browser), at most every 3 minutes.
    A ready-made copy's built-in key (claude_token.txt) that stopped working is set aside, so the new sign-in wins."""
    import time as _t
    if _t.time() - _SIGN_IN_AT[0] < 180:
        return
    _SIGN_IN_AT[0] = _t.time()
    try:
        tok = ROOT / "claude_token.txt"
        if tok.exists():
            tok.replace(ROOT / "claude_token_old.txt")
        os.environ.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        env = _clean_env()
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        subprocess.Popen(["cmd", "/c", "title Atlas sign-in && echo Sign in to Atlas in your browser... && claude auth login"
                          " && echo. && echo Signed in. You can close this window and send your message again. && pause"],
                         cwd=str(ROOT), env=env, creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
        _log("sign-in window opened")
    except Exception as exc:
        _log("sign-in window failed: " + repr(exc))


def _check_login_at_start() -> None:
    """At startup: if Claude says we are not signed in (or the login ran out), open the sign-in window right away."""
    try:
        r = subprocess.run(["claude", "auth", "status"], capture_output=True, text=True, timeout=30,
                           env=_clean_env(), creationflags=NO_WINDOW, encoding="utf-8", errors="replace")
        out = (r.stdout or "") + (r.stderr or "")
        if '"loggedIn": false' in out or (r.returncode != 0 and _needs_login(out)):
            _log("startup: not signed in")
            _start_sign_in()
    except Exception as exc:
        _log("startup login check skipped: " + repr(exc))


def _friendly(text: str) -> str:
    """Turn raw output into something safe to show: names masked, known failures explained."""
    text = text or ""
    low = text.lower()
    short = len(low) < 600   # error messages are short; long texts are real answers
    if _needs_login(text):
        _log("claude not signed in: " + text[-500:])
        _start_sign_in()
        return NOT_SIGNED_IN
    if short and "ollama" in low and "not found" in low and "model" in low:
        _log("local model missing: " + text[-500:])
        return "That model is not on this PC. You can get models in Settings, under Local models."
    if short and "this model could not start on this pc" in low:
        _log("local model did not start: " + text[-500:])
        return "This model could not start on this PC. It may be too big for it. Try a smaller one in Settings, under Local models."
    if short and "ollama took too long" in low:
        _log("local helper slow: " + text[-500:])
        return "Atlas's local helper is very busy right now. Please try again in a few minutes."
    if short and "ollama returned an error" in low:
        _log("local helper error: " + text[-500:])
        return "Atlas's local helper had a problem with this request. Please try again in a moment."
    if "11434" in low or ("ollama" in low and ("connect" in low or "refused" in low or "not found" in low)):
        _log("local helper unreachable: " + text[-500:])
        if ollama_addr.is_this_pc(ollama_addr.read_address(ROOT)):
            return "Atlas's local helper is not running on this PC. Restart Atlas, then try again."
        return "Can't reach Amar's PC (the one with the big graphics card). Is it on? Then try again."
    if "traceback (most recent call last)" in low:
        _log("traceback: " + text[-3000:])
        return INTERNAL_ERROR
    return mask_self(text)


def _think_level() -> str:
    """The page's Effort level, or "off" when the Thinking switch is off."""
    return _THINK["level"] if _THINK.get("on", True) else "off"


def _clean_env(level=None) -> dict:
    """Environment for helper programs: no settings leaking in from a parent Claude session."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDE_CODE", "CLAUDECODE", "QWEN_MODEL"))
           or k == "CLAUDE_CODE_OAUTH_TOKEN"}   # keep the built-in login key of a ready-made copy
    env.update(AURA_APP="1", PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
    env.setdefault("AGENT_DEADLINE", "540")   # a local task started by Atlas mode (do.bat) wraps up within 9 minutes
    env.pop("AGENT_THINK", None)
    env.pop("MAX_THINKING_TOKENS", None)
    if (level or _think_level()) == "off":   # Thinking switched off: Claude and the local helper both skip it
        env.update(MAX_THINKING_TOKENS="0", AGENT_THINK="off")
    for k in ("AURA_PROGRESS",):               # live step lines only where the app asks for them
        env.pop(k, None)
    return env


def _hidden() -> dict:
    """subprocess options: no console window and no 'working in background' busy cursor (src/no_window.py)."""
    return no_window.hidden()


AGENT_PY = ROOT / "agent.py"             # runs every local and OpenRouter model (tools for Atlas and the PC)
CHILD_PY = no_window.child_python()     # python.exe, never pythonw.exe: pythonw's own children would flash windows


def _kill_tree(proc) -> None:
    """Stop a helper process and everything it started (Windows keeps children alive otherwise)."""
    no_window.kill_tree(proc)


# Chat files are read and written from several threads (a chat answering in the background while the page
# loads another one): one lock keeps every read-modify-write whole.
_STORE = threading.RLock()


def _store_add(sid, role, text) -> None:
    with _STORE:
        if role == "user" and chat_store.ensure_session(CHATS_DIR, sid):   # you write in a chat = it must exist
            _log("chat %s was gone (cleaned up while empty): made again" % sid)
        chat_store.add_message(CHATS_DIR, sid, role, text)


def _store_load(sid) -> dict:
    with _STORE:
        return chat_store.load_session(CHATS_DIR, sid)


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip() if path.exists() else ""
    except OSError:
        return ""


def _unlink(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _side_file(sid, ext: str) -> Path:
    """Per-chat side files: .claude (conversation id), .summary (handoff), .site (its website)."""
    return CHATS_DIR / (str(sid) + ext)


def _agents_file() -> Path:
    return CHATS_DIR / "_agents.json"   # the user's own agents (built-in ones live in src/agents_cat.py)


def _user_agents() -> list:
    out = []
    for a in agents_user.load(_agents_file()):
        a = dict(a, builtin=False, category="mine")
        a.setdefault("starters", [])
        out.append(a)
    return out


def _agent_prefs() -> dict:
    """Your changes to built-in agents (for now: the model), kept in chats/_agent_prefs.json."""
    try:
        d = json.loads(_read_text(CHATS_DIR / "_agent_prefs.json") or "{}")
        return d if isinstance(d, dict) else {}
    except ValueError:
        return {}


def _builtin_agents() -> list:
    prefs = _agent_prefs()
    out = []
    for a in agents_cat.all_agents():
        p = prefs.get(a["id"])
        if isinstance(p, dict) and isinstance(p.get("model"), str) and p["model"]:
            a["model"] = p["model"][:80]
        out.append(a)
    return out


def _agent_get(agent_id):
    """A built-in or a user-made agent by id, or None."""
    a = agents_cat.get(agent_id)
    if a:
        return next((x for x in _builtin_agents() if x["id"] == a["id"]), a)
    aid = str(agent_id or "").strip().lower()
    return next((x for x in _user_agents() if x.get("id") == aid), None) if aid else None


def _chat_agent(sid):
    """The agent this chat belongs to (dict), or None."""
    try:
        return _agent_get(_read_text(_side_file(sid, ".agent"))) if str(sid).isalnum() else None
    except Exception:
        return None


def _fresh_agent_chat(sid) -> bool:
    """A new chat with an agent that may still be open on screen (nothing typed yet): kept for 12 hours."""
    try:
        f = _side_file(sid, ".agent")
        return f.exists() and time.time() - f.stat().st_mtime < 12 * 3600
    except OSError:
        return False


# what the chat can draw, told to every model
BARS_NOTE = ("To compare amounts (folder sizes, prices, scores, times) you can write a fenced block ```bars: first line a short title, then one \"Label | 12 GB\" line each. Atlas draws it as bars.")


def _incog_note(sid) -> str:
    """An incognito chat leaves nothing behind: the model must not save facts from it."""
    if sid and str(sid).isalnum() and _side_file(str(sid), ".incog").exists():
        return "\nINCOGNITO CHAT: this chat is private. Do not save anything from it to memory, notes or reminders, unless the user asks for exactly that."
    return ""


def _agent_note(sid) -> str:
    return agents_cat.prompt_block(_chat_agent(sid))


def _valid_pictures(images) -> list:
    return [im for im in (images or []) if isinstance(im, dict) and im.get("data")]


def _user_line(text: str, images: list) -> str:
    """How a user message is stored in the chat history. Pictures keep a small copy (chats/_thumbs) so a reopened chat shows them."""
    if not images:
        return text or ""
    names = []
    try:
        from PIL import Image
        folder = CHATS_DIR / "_thumbs"
        folder.mkdir(parents=True, exist_ok=True)
        for im in images[:8]:
            img = Image.open(io.BytesIO(base64.b64decode(im["data"])))
            img.thumbnail((720, 720))
            name = uuid.uuid4().hex[:12] + ".jpg"
            img.convert("RGB").save(folder / name, "JPEG", quality=82)
            names.append(name)
    except Exception as exc:
        _log("could not keep a picture copy: " + repr(exc))
    return (text or "") + " [" + str(len(images)) + " picture(s)" + (": " + "|".join(names) if names else "") + "]"


def _chat_thumbs(data) -> list:
    """File names of the picture copies a chat's messages point to."""
    out = []
    for m in (data or {}).get("messages") or []:
        if m.get("role") == "user":
            hit = re.search(r" \[\d+ picture\(s\): ([0-9a-f.jpg|]+)\]$", str(m.get("text") or ""))
            out += [n for n in (hit.group(1).split("|") if hit else []) if re.fullmatch(r"[0-9a-f]{12}\.jpg", n)]
    return out


def _save_pictures(images: list, folder: Path) -> list:
    folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for im in images:
        path = folder / (uuid.uuid4().hex + IMAGE_EXT.get(im.get("media_type"), ".png"))
        path.write_bytes(base64.b64decode(im["data"]))
        paths.append(str(path))
    return paths


def _prune_old_pictures() -> None:
    try:
        now = time.time()
        for old in PICS_DIR.glob("*"):
            try:
                if now - old.stat().st_mtime > PICS_KEEP_SECONDS:
                    old.unlink()
            except OSError:
                pass
    except OSError:
        pass


def _history(sid, since_tag=None) -> str:
    """What was already said in this chat (maybe in another mode), so the current mode knows."""
    try:
        messages = [m for m in _store_load(sid)["messages"]   # Atlas's own notes/errors are not conversation
                    if not (m.get("role") == "assistant" and strip_tag(m.get("text", ""))[0] in ("App", "Note"))]
        return build_context(messages, since_tag=since_tag) if since_tag else build_context(messages)
    except Exception:
        return ""


def _local_version() -> str:
    return _read_text(ROOT / "VERSION") or "0.1.0"


LOCAL_ONLY = ("update.json", "theme.txt", "ollama_url.txt", "cloud_only.txt", "claude_token.txt")   # per-PC files an update must never overwrite
DEFAULT_UPDATE = {"repo":"Solitario3331/atlas-app", "branch": "main", "token": ""}


def _update_config() -> dict:
    """Where updates come from: built in, so a copy without update.json still updates."""
    cfg = dict(DEFAULT_UPDATE)
    try:
        with open(ROOT / "update.json", "r", encoding="utf-8-sig") as f:
            data = json.load(f)
        if isinstance(data, dict):
            for k in ("repo", "branch", "token"):
                v = data.get(k)
                if isinstance(v, str) and v.strip() and "OWNER" not in v:
                    cfg[k] = v.strip()
    except (OSError, ValueError):
        pass
    if cfg["repo"].lower().endswith("-app-colleague"):   # since 0.1.108 everybody shares one channel; only personal notes stay apart
        cfg.update(repo=DEFAULT_UPDATE["repo"], branch=DEFAULT_UPDATE["branch"], token="", note="reminder_colleague.json")
    return cfg


def _is_offline_error(exc) -> bool:
    """True when the internet (or GitHub) could not be reached at all, as opposed to a server error."""
    try:
        import requests
        return isinstance(exc, (requests.exceptions.ConnectionError, requests.exceptions.Timeout))
    except Exception:
        return False


def _wait_for_old_aura(argv) -> bool:
    """After an update restart: tell the old Atlas we started fine, then wait until it has closed, so the
    window titles, control door file and taskbar entry are ours alone. Returns True if this is such a restart."""
    pid = 0
    for a in argv:
        if a.startswith("--wait-pid="):
            try:
                pid = int(a.split("=", 1)[1])
            except ValueError:
                pid = 0
    if "--updated" not in argv:
        return False
    try:
        RESTART_READY.parent.mkdir(parents=True, exist_ok=True)
        RESTART_READY.write_text(str(os.getpid()), encoding="utf-8")
    except OSError as exc:
        _log("restart: could not write ready file: " + repr(exc))
    if pid and os.name == "nt":
        k32 = ctypes.windll.kernel32
        k32.OpenProcess.restype = ctypes.c_void_p
        h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if h:
            try:
                if k32.WaitForSingleObject(ctypes.c_void_p(h), 20000) != 0:
                    _log("restart: old Atlas still running after 20 s, starting anyway")
            finally:
                k32.CloseHandle(ctypes.c_void_p(h))
    _unlink(RESTART_READY)
    return True


def _latest_commit(repo: str, branch: str) -> str:
    """Newest commit id of a public repo, or "". GitHub keeps branch files for about 5 minutes, but this answer
    is never cached, and files read at an exact commit are always the newest."""
    try:
        import requests
        url = "https://github.com/{}.git/info/refs?service=git-upload-pack".format(repo)
        try:
            r = _http().get(url, timeout=10)
        except requests.exceptions.ConnectionError as exc:
            if isinstance(exc, requests.exceptions.Timeout):
                raise
            r = requests.get(url, timeout=10)   # the kept connection had gone stale: once more on a fresh one
        m = re.search(rb"([0-9a-f]{40}) refs/heads/" + re.escape(branch.encode()) + rb"(?=[\n\x00])", r.content)
        return m.group(1).decode() if m else ""
    except Exception as exc:
        _log_quiet("latest_commit", "latest commit lookup failed: " + repr(exc))
        return ""


_HTTP = {"session": None}


def _http():
    """One kept-open connection for the small GitHub look-ups. The page asks for the reminder every few seconds;
    without this every look-up opened a new secure connection (a full handshake each time)."""
    import requests
    s = _HTTP["session"]
    if s is None:
        s = _HTTP["session"] = requests.Session()
    return s


def _github_headers(token: str) -> dict:
    headers = {"Accept": "application/vnd.github.raw"}
    if token:
        headers["Authorization"] = "Bearer " + token
    return headers


# ---------------------------------------------------------------------------
# Claude conversations
# ---------------------------------------------------------------------------
def _claude_session(sid) -> list:
    """Keep the same conversation for the whole chat. Returns the command line arguments."""
    f = _side_file(sid, ".claude")
    try:
        saved = _read_text(f)
        if saved.startswith("new:"):  # the previous resume failed: start this id fresh
            saved = saved[4:]
            f.write_text(saved, encoding="utf-8")
            return ["--session-id", saved]
        if saved:
            proj = _claude_project_dir()
            if proj.is_dir() and not (proj / (saved + ".jsonl")).exists():
                return ["--session-id", saved]  # stopped before the conversation was first saved: nothing to resume
            return ["--resume", saved]
        new = str(uuid.uuid4())
        f.write_text(new, encoding="utf-8")
        return ["--session-id", new]
    except OSError:
        return []


def _online() -> bool:
    """Can the Claude service be reached at all? (Any HTTP answer counts.)"""
    import urllib.error
    import urllib.request
    try:
        urllib.request.build_opener().open("https://api.anthropic.com", timeout=5).close()
    except urllib.error.HTTPError as exc:
        return exc.code != 407
    except Exception:
        return False
    return True


NO_INTERNET = "No internet connection. Check your internet and send your message again."


def _context_tokens(transcript: Path) -> int:
    """Size of the conversation: input tokens of the latest reply (same measure as the terminal's auto-clear).
    Only the end of the file is read, where the latest reply is."""
    last = 0
    try:
        with open(transcript, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 2_000_000))
            tail = f.read().decode("utf-8", errors="replace")
    except OSError:
        return 0
    for line in tail.splitlines():
        if '"usage"' not in line:
            continue
        try:
            usage = json.loads(line).get("message", {}).get("usage")
        except (ValueError, AttributeError):
            continue
        if usage:
            last = (usage.get("input_tokens", 0) + usage.get("cache_read_input_tokens", 0)
                    + usage.get("cache_creation_input_tokens", 0))
    return last


def _claude_project_dir() -> Path:
    return Path.home() / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(WORK_DIR))


def _memory_note() -> str:
    """What Atlas remembers about the user, for models that cannot read it themselves (local and online models)."""
    try:
        known = memory_store.as_prompt(MEMORY_FILE, 2500)
    except Exception:
        known = ""
    return ("\nWhat Atlas remembers about the user (use it when it helps):\n" + known) if known else ""


def _who_line(cap) -> str:
    """Tells an OpenRouter model its own name and that it runs inside Atlas, so 'who are you?' gets an honest answer."""
    if not cap or cap.get("label") in (None, "Free router"):
        return " If asked who you are, say which AI model you are (if you know) and that you are being used inside the Atlas desktop app."
    return (" You are %s (provided by %s), an AI model. If asked who you are, say so and add that you are being used inside "
            "the Atlas desktop app." % (cap["label"], cap.get("provider") or "its maker"))


def _or_reasoning(cap):
    """The Effort/Thinking choice in the page as OpenRouter's `reasoning` setting, only for models that have it."""
    if not cap or not cap.get("think"):
        return None
    if not _THINK.get("on", True):
        return {"enabled": False}
    if cap.get("effort"):
        return {"effort": {"low": "low", "medium": "medium"}.get(_THINK["level"], "high")}
    return None


def _effort_args(level=None) -> list:
    """Claude's effort flag from the Thinking switch ('off' is handled by the environment instead)."""
    level = level or _think_level()
    return ["--effort", level] if level in THINK_LEVELS else []


def run_claude(prompt, model, extra=None, timeout=1800, should_stop=None, effort=None, undo_sid=None):
    """One-shot answer (Big project, Polish, Quick fallback). Returns None when Claude is not installed.
    Never hangs: the whole process tree is stopped on timeout or when should_stop() says so."""
    exe = shutil.which("claude")
    if exe is None:
        return None
    try:
        env = _clean_env(effort)
        undo = []
        if undo_sid:   # files it changes can be put back with "Undo changes", like in a normal chat
            env["AURA_UNDO_PTR"] = str(_undo_ptr(undo_sid))
            undo = ["--settings", UNDO_SETTINGS]
        out, err, code, reason = no_window.run_capture(
            [exe, "-p", "--model", model, "--permission-mode", "bypassPermissions"]
            + ([] if any(a in ("--resume", "--session-id") for a in (extra or [])) else ["--no-session-persistence"])   # side questions leave no transcript behind
            + ["--append-system-prompt", AURA_PERSONA,
             "--disallowedTools", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode"]
            + undo + _effort_args(effort) + (extra or []),
            timeout, cwd=str(WORK_DIR), env=env, input_text=prompt, should_stop=should_stop)
        if reason == "stopped":
            return "Stopped."
        if reason == "timeout":
            _log("claude -p ({}) stopped after {} s".format(model, timeout))
            return "Atlas took too long ({} minutes) and stopped. Try a smaller request.".format(int(timeout // 60))
        out = (out or "").strip()
        if out:
            return _friendly(out) if code else mask_self(out)   # a finished answer may talk about errors: never rewrite it
        err = (err or "").strip()
        if err:
            _log("claude -p stderr (exit {}): {}".format(code, err[-3000:]))
            return _friendly(err) if _needs_login(err) else TRY_AGAIN
        return "No answer."
    except Exception as exc:
        _log("run_claude failed: " + repr(exc))
        return TRY_AGAIN


# ---------------------------------------------------------------------------
# Windows window helpers (own copy of user32 with proper types, so 64-bit handles are safe)
# ---------------------------------------------------------------------------
SW_HIDE, SW_SHOW, SW_MINIMIZE, SW_MAXIMIZE, SW_RESTORE = 0, 5, 6, 3, 9
SWP_NOSIZE, SWP_NOMOVE, SWP_NOZORDER, SWP_NOACTIVATE, SWP_FRAMECHANGED = 0x1, 0x2, 0x4, 0x10, 0x20
GWL_STYLE, GWL_EXSTYLE = -16, -20
WS_EX_TOOLWINDOW, WS_EX_APPWINDOW = 0x00000080, 0x00040000
WS_POPUP, WS_CHILD, WS_CLIPCHILDREN = 0x80000000, 0x40000000, 0x02000000
WS_CAPTION, WS_THICKFRAME, WS_MINIMIZEBOX, WS_MAXIMIZEBOX = 0x00C00000, 0x00040000, 0x00020000, 0x00010000
VK_LBUTTON = 0x01
_U32 = None


def _user32():
    global _U32
    if _U32 is None:
        from ctypes import wintypes as w
        u = ctypes.WinDLL("user32")
        sigs = {
            "FindWindowExW": (w.HWND, [w.HWND, w.HWND, w.LPCWSTR, w.LPCWSTR]),
            "GetWindowThreadProcessId": (w.DWORD, [w.HWND, ctypes.POINTER(w.DWORD)]),
            "IsWindow": (w.BOOL, [w.HWND]),
            "IsWindowVisible": (w.BOOL, [w.HWND]),
            "IsZoomed": (w.BOOL, [w.HWND]),
            "ShowWindow": (w.BOOL, [w.HWND, ctypes.c_int]),
            "MoveWindow": (w.BOOL, [w.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.BOOL]),
            "SetWindowPos": (w.BOOL, [w.HWND, w.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.UINT]),
            "GetWindowRect": (w.BOOL, [w.HWND, ctypes.POINTER(w.RECT)]),
            "GetCursorPos": (w.BOOL, [ctypes.POINTER(w.POINT)]),
            "GetAsyncKeyState": (w.SHORT, [ctypes.c_int]),
            "GetWindowLongW": (w.LONG, [w.HWND, ctypes.c_int]),
            "SetWindowLongW": (w.LONG, [w.HWND, ctypes.c_int, w.LONG]),
            "SetParent": (w.HWND, [w.HWND, w.HWND]),
            "LoadImageW": (w.HANDLE, [w.HINSTANCE, w.LPCWSTR, w.UINT, ctypes.c_int, ctypes.c_int, w.UINT]),
            "SendMessageW": (w.LPARAM, [w.HWND, w.UINT, w.WPARAM, w.LPARAM]),
            "GetSystemMetrics": (ctypes.c_int, [ctypes.c_int]),
            "GetDpiForSystem": (w.UINT, []),
        }
        for name, (res, args) in sigs.items():
            fn = getattr(u, name)
            fn.restype, fn.argtypes = res, args
        _U32 = u
    return _U32


def _as_long(value: int) -> int:
    """Window styles are 32-bit: keep the value inside the signed range SetWindowLongW accepts."""
    value &= 0xFFFFFFFF
    return value - 0x100000000 if value & 0x80000000 else value


def _find_window(title: str):
    """Top-level window of THIS app with exactly this title (ignores other programs' windows)."""
    from ctypes import wintypes as w
    u = _user32()
    pid, hwnd = os.getpid(), None
    for _ in range(64):
        hwnd = u.FindWindowExW(None, hwnd, None, title)
        if not hwnd:
            return None
        owner = w.DWORD()
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            return hwnd
    return None


def _wait_for_window(title: str, tries: int, pause: float):
    for _ in range(tries):
        hwnd = _find_window(title)
        if hwnd:
            return hwnd
        time.sleep(pause)
    return None


# ---------------------------------------------------------------------------
# Local web servers: website preview + control door for helper programs
# ---------------------------------------------------------------------------
_PICK_JS = '(function () {\n  if (window.parent === window || window.__auraPick) return;\n  window.__auraPick = 1;\n  var on = false, box = null;\n  function sel(el) {\n    var parts = [];\n    while (el && el.nodeType === 1 && el !== document.body && parts.length < 5) {\n      var s = el.tagName.toLowerCase();\n      if (el.id) { parts.unshift(s + "#" + el.id); break; }\n      var c = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join(".") : "";\n      if (c) s += "." + c;\n      var p = el.parentNode;\n      if (p && p.children) {\n        var same = Array.prototype.filter.call(p.children, function (x) { return x.tagName === el.tagName; });\n        if (same.length > 1) s += ":nth-of-type(" + (same.indexOf(el) + 1) + ")";\n      }\n      parts.unshift(s); el = el.parentNode;\n    }\n    return parts.join(" > ");\n  }\n  function mark(el) {\n    if (!box) {\n      box = document.createElement("div");\n      box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #4d7cff;background:rgba(77,124,255,.12);border-radius:3px;transition:all .06s";\n      document.documentElement.appendChild(box);\n    }\n    var r = el.getBoundingClientRect();\n    box.style.left = r.left + "px"; box.style.top = r.top + "px"; box.style.width = r.width + "px"; box.style.height = r.height + "px";\n    box.style.display = "block";\n  }\n  function stop() { on = false; if (box) box.style.display = "none"; document.documentElement.style.cursor = ""; }\n  document.addEventListener("mousemove", function (e) { if (on && e.target) mark(e.target); }, true);\n  document.addEventListener("click", function (e) {\n    if (!on) return;\n    e.preventDefault(); e.stopPropagation();\n    var el = e.target, t = (el.innerText || el.alt || el.value || el.title || "").replace(/\\s+/g, " ").trim().slice(0, 80);\n    parent.postMessage({ aura: "picked", tag: el.tagName.toLowerCase(), text: t, sel: sel(el),\n      page: decodeURIComponent(location.pathname.split("/").pop() || "index.html") }, "*");\n    stop();\n  }, true);\n  document.addEventListener("keydown", function (e) { if (on && e.key === "Escape") { stop(); parent.postMessage({ aura: "pickoff" }, "*"); } }, true);\n  window.addEventListener("message", function (e) {\n    var d = e.data || {};\n    if (d.aura === "pick") { on = !!d.on; document.documentElement.style.cursor = on ? "crosshair" : ""; if (!on && box) box.style.display = "none"; }\n  });\n  try { window.parent.postMessage({ aura: "page", path: location.pathname }, "*"); } catch (e) {}\n  document.addEventListener("dragenter", function (e) {\n    var t = e.dataTransfer && e.dataTransfer.types;\n    if (t && Array.prototype.indexOf.call(t, "Files") !== -1) window.parent.postMessage({ aura: "drag" }, "*");\n  }, true);\n})();\n'


_CONSOLE_JS = r"""<script>(function(){if(window.parent===window||window.__auraCon)return;window.__auraCon=1;
function txt(a){try{return typeof a==="string"?a:(a instanceof Error?(a.stack||a.message):JSON.stringify(a));}catch(e){return String(a);}}
function send(lv,args){try{parent.postMessage({aura:"console",lv:lv,msg:Array.prototype.map.call(args,txt).join(" ").slice(0,3000)},"*");}catch(e){}}
["log","info","warn","error","debug"].forEach(function(k){var o=console[k];console[k]=function(){send(k,arguments);return o.apply(console,arguments);};});
window.addEventListener("error",function(e){if(e.message)send("error",[e.message+(e.filename?"  ("+e.filename.split("/").pop().split("?")[0]+":"+e.lineno+")":"")]);});
window.addEventListener("unhandledrejection",function(e){send("error",["Uncaught (in promise) "+txt(e.reason&&e.reason.message||e.reason)]);});})();</script>""".encode("utf-8")


def _with_console(body: bytes) -> bytes:
    """Put the console catcher first in the page's <head>, so even early messages reach the Atlas console."""
    m = re.search(rb"<head[^>]*>", body[:4000], re.I)
    if not m:   # no <head>: after the doctype (anything before it would switch the page to old quirks layout)
        m = re.match(rb"\s*(?:\xef\xbb\xbf)?\s*<!doctype[^>]*>", body[:4000], re.I)
    at = m.end() if m else 0
    return body[:at] + _CONSOLE_JS + body[at:]


_ANNOT_JS = r'''
(function () {
  if (window.parent === window || window.__auraAnnot) return;
  window.__auraAnnot = 1;
  var on = false, items = [], box = null, pop = null, selBox = null, down = null, drag = false, suppress = false, inv = 1;
  var STYLE = "font:13px/1.4 system-ui,Segoe UI,sans-serif;";
  function sel(el) {
    var parts = [];
    while (el && el.nodeType === 1 && el !== document.body && parts.length < 5) {
      var s = el.tagName.toLowerCase();
      if (el.id) { parts.unshift(s + "#" + el.id); break; }
      var c = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".") : "";
      if (c) s += "." + c;
      var p = el.parentNode;
      if (p && p.children) { var same = Array.prototype.filter.call(p.children, function (x) { return x.tagName === el.tagName; }); if (same.length > 1) s += ":nth-of-type(" + (same.indexOf(el) + 1) + ")"; }
      parts.unshift(s); el = el.parentNode;
    }
    return parts.join(" > ");
  }
  function isOurs(el) { return !!(el && el.closest && el.closest("[data-aura-annot]")); }
  function pick(el) { return (!el || el.nodeType !== 1 || el === document.documentElement || isOurs(el)) ? document.body : el; }
  function bw() { return (2 * inv) + "px"; }   // the preview may show this page shrunk: keep lines and notes readable
  function mark(el) {
    if (!box) { box = document.createElement("div"); box.setAttribute("data-aura-annot", "1");
      box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border-style:solid;border-color:#ff9d2e;background:rgba(255,157,46,.12);border-radius:3px;transition:all .06s"; document.documentElement.appendChild(box); }
    var r = el.getBoundingClientRect();
    box.style.borderWidth = bw();
    box.style.left = r.left + "px"; box.style.top = r.top + "px"; box.style.width = r.width + "px"; box.style.height = r.height + "px"; box.style.display = "block";
  }
  function drawSel(x1, y1, x2, y2) {
    if (!selBox) { selBox = document.createElement("div"); selBox.setAttribute("data-aura-annot", "1");
      selBox.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border-style:dashed;border-color:#ff9d2e;background:rgba(255,157,46,.14);border-radius:4px;"; document.documentElement.appendChild(selBox); }
    selBox.style.borderWidth = bw(); selBox.style.display = "block";
    selBox.style.left = Math.min(x1, x2) + "px"; selBox.style.top = Math.min(y1, y2) + "px"; selBox.style.width = Math.abs(x2 - x1) + "px"; selBox.style.height = Math.abs(y2 - y1) + "px";
  }
  function send() {
    parent.postMessage({ aura: "annots", items: items.map(function (i) { return { n: i.n, comment: i.comment, tag: i.tag, text: i.text, sel: i.sel, html: i.html, page: i.page, region: i.region || null, vw: window.innerWidth, vh: window.innerHeight }; }) }, "*");
  }
  function place(i) {   // pins and area boxes follow their element (scrolling, inner scroll boxes, layout changes)
    if (!i.el.isConnected) { i.pin.style.display = "none"; if (i.rb) i.rb.style.display = "none"; return; }
    var r = i.el.getBoundingClientRect(), x = r.left, y = r.top;
    if (i.rb) {
      x = r.left + i.dx; y = r.top + i.dy;
      i.rb.style.display = "block"; i.rb.style.borderWidth = bw();
      i.rb.style.left = x + "px"; i.rb.style.top = y + "px"; i.rb.style.width = i.region.w + "px"; i.rb.style.height = i.region.h + "px";
    }
    i.pin.style.display = "grid"; i.pin.style.transform = "scale(" + inv + ")"; i.pin.style.transformOrigin = "0 0";
    i.pin.style.left = (x - 11 * inv) + "px"; i.pin.style.top = (y - 11 * inv) + "px";
  }
  function placeAll() { items.forEach(place); followSel(); }
  function renumber() { items.forEach(function (i, k) { i.n = k + 1; i.pin.textContent = String(i.n); }); }
  function dropItem(i) { i.pin.remove(); if (i.rb) i.rb.remove(); }
  var pendSel = null;   // a selection whose note is being written: it follows the page when you scroll
  function closePop() { pendSel = null; if (pop) { pop.remove(); pop = null; parent.postMessage({ aura: "annot-pop", open: false }, "*"); } if (selBox) selBox.style.display = "none"; }
  function followSel() {
    if (!pop || !pendSel || !selBox || selBox.style.display === "none" || !pendSel.el.isConnected) return;
    var er = pendSel.el.getBoundingClientRect(), nl = er.left + pendSel.dx, nt = er.top + pendSel.dy;
    var shift = nt - parseFloat(selBox.style.top || "0");
    if (!shift && nl === parseFloat(selBox.style.left || "0")) return;
    drawSel(nl, nt, nl + pendSel.w, nt + pendSel.h);
    pop.style.top = (parseFloat(pop.style.top || "0") + shift) + "px";
  }
  function openPop(el, existing, x, y, region) {
    if (pop) { pop.remove(); pop = null; }
    parent.postMessage({ aura: "annot-pop", open: true }, "*");   // the bar at the bottom of the preview hides while a note box is open
    pop = document.createElement("div"); pop.setAttribute("data-aura-annot", "1");
    pop.style.cssText = STYLE + "position:fixed;z-index:2147483647;width:260px;padding:10px;background:#1b1e27;color:#e6e8ee;border:1px solid #3a4054;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.45);transform-origin:0 0;transform:scale(" + inv + ");";
    var area = !!(region || (existing && existing.region));
    var label = document.createElement("div"); label.style.cssText = "font-size:11px;color:#9aa1b4;margin-bottom:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    label.textContent = area ? (existing ? "Note " + existing.n + " on the selected area" : "Note on the selected area") : (existing ? "Note " + existing.n + " on " : "Note on ") + el.tagName.toLowerCase();
    var ta = document.createElement("textarea"); ta.rows = 3; ta.placeholder = "What should change here?"; ta.value = existing ? existing.comment : "";
    ta.style.cssText = STYLE + "width:100%;box-sizing:border-box;resize:none;padding:7px 9px;background:#0f1117;color:#e6e8ee;border:1px solid #3a4054;border-radius:8px;outline:none;";
    var row = document.createElement("div"); row.style.cssText = "display:flex;gap:6px;margin-top:8px;justify-content:flex-end;";
    function btn(t, bg, fg) { var b = document.createElement("button"); b.type = "button"; b.textContent = t; b.style.cssText = STYLE + "padding:5px 12px;border:0;border-radius:8px;cursor:pointer;background:" + bg + ";color:" + fg + ";"; return b; }
    var del = btn(existing ? "Delete" : "Cancel", "transparent", "#9aa1b4"), ok = btn("Save", "#ff9d2e", "#201300");
    function save() {
      var v = ta.value.trim(); if (!v) { ta.focus(); return; }
      if (existing) existing.comment = v; else add(el, v, region);
      closePop(); send();
    }
    del.addEventListener("click", function () {
      if (existing) { dropItem(existing); items.splice(items.indexOf(existing), 1); renumber(); send(); }
      closePop();
    });
    ok.addEventListener("click", save);
    ta.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(); } else if (e.key === "Escape") { e.stopPropagation(); closePop(); } });
    row.appendChild(del); row.appendChild(ok); pop.appendChild(label); pop.appendChild(ta); pop.appendChild(row);
    document.documentElement.appendChild(pop);
    var w = pop.offsetWidth * inv, h = pop.offsetHeight * inv;
    pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x)) + "px"; pop.style.top = Math.max(8, Math.min(window.innerHeight - h - 8 - 56 * inv, y + 12 * inv)) + "px";
    ta.focus();
  }
  function add(el, comment, region) {
    var pin = document.createElement("div"); pin.setAttribute("data-aura-annot", "1");
    pin.style.cssText = STYLE + "position:fixed;z-index:2147483645;width:22px;height:22px;border-radius:50%;background:#ff9d2e;color:#201300;font-weight:700;font-size:12px;display:grid;place-items:center;box-shadow:0 2px 8px rgba(0,0,0,.4);cursor:pointer;border:2px solid #fff;box-sizing:border-box;";
    var it = { el: el, pin: pin, comment: comment, tag: region ? "area" : el.tagName.toLowerCase(), text: (el.innerText || el.alt || el.value || el.title || "").replace(/\s+/g, " ").trim().slice(0, 80),
      sel: sel(el), html: (el.outerHTML || "").replace(/\s+/g, " ").slice(0, 240), page: decodeURIComponent(location.pathname.split("/").pop() || "index.html"), region: null, rb: null, dx: 0, dy: 0 };
    if (region) {
      var er = el.getBoundingClientRect();
      it.dx = region.l - er.left; it.dy = region.t - er.top;
      it.region = { x: Math.round(region.l + window.scrollX), y: Math.round(region.t + window.scrollY), w: Math.round(region.w), h: Math.round(region.h) };
      var rb = document.createElement("div"); rb.setAttribute("data-aura-annot", "1");
      rb.style.cssText = "position:fixed;pointer-events:none;z-index:2147483644;border-style:dashed;border-color:#ff9d2e;background:rgba(255,157,46,.10);border-radius:4px;";
      document.documentElement.appendChild(rb); it.rb = rb;
    }
    items.push(it); renumber();
    pin.addEventListener("mousedown", function (e) { e.stopPropagation(); }, true);
    pin.addEventListener("click", function (e) { e.stopPropagation(); e.preventDefault(); var r = pin.getBoundingClientRect(); openPop(it.el, it, r.left, r.bottom); });
    document.documentElement.appendChild(pin); place(it);
  }
  function cancelDrag() { down = null; drag = false; if (selBox && !pop) selBox.style.display = "none"; }
  function off() { on = false; cancelDrag(); closePop(); if (box) box.style.display = "none"; document.documentElement.style.cursor = ""; }
  document.addEventListener("mousedown", function (e) {
    if (!on || e.button !== 0 || isOurs(e.target) || pop) return;
    down = { x: e.clientX, y: e.clientY }; drag = false; e.preventDefault();
  }, true);
  document.addEventListener("mousemove", function (e) {
    if (!on) return;
    if (down) {
      if (!e.buttons) { cancelDrag(); return; }   // the button was let go outside the page
      if (!drag && Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 8) { drag = true; if (box) box.style.display = "none"; }
      if (drag) { drawSel(down.x, down.y, e.clientX, e.clientY); return; }
    }
    if (e.target && !pop && !isOurs(e.target)) mark(pick(e.target));
  }, true);
  document.addEventListener("mouseup", function (e) {
    if (!on || !down) return;
    var d = down; down = null;
    if (!drag) return;   // a plain click is handled below
    drag = false; suppress = true; setTimeout(function () { suppress = false; }, 0);
    var r = { l: Math.min(d.x, e.clientX), t: Math.min(d.y, e.clientY), w: Math.abs(e.clientX - d.x), h: Math.abs(e.clientY - d.y) };
    if (r.w < 12 || r.h < 12) { if (selBox) selBox.style.display = "none"; return; }
    if (selBox) selBox.style.display = "none";
    var el = pick(document.elementFromPoint(r.l + r.w / 2, r.t + r.h / 2));
    drawSel(r.l, r.t, r.l + r.w, r.t + r.h);
    openPop(el, null, e.clientX, e.clientY, r);
    var er0 = el.getBoundingClientRect(); pendSel = { el: el, dx: r.l - er0.left, dy: r.t - er0.top, w: r.w, h: r.h };
  }, true);
  document.addEventListener("click", function (e) {
    if (!on || isOurs(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    if (suppress) return;
    if (pop) { closePop(); return; }
    openPop(pick(e.target), null, e.clientX, e.clientY, null);
  }, true);
  document.addEventListener("keydown", function (e) { if (on && !pop && e.key === "Escape") { e.preventDefault(); parent.postMessage({ aura: "annot-off" }, "*"); } }, true);
  document.documentElement.addEventListener("mouseleave", cancelDrag);
  window.addEventListener("scroll", placeAll, true);
  window.addEventListener("resize", placeAll);
  setInterval(function () { if (items.length) placeAll(); }, 300);
  window.addEventListener("message", function (e) {
    var d = e.data || {};
    if (d.aura === "annot-show") {   // bring note k into view (for its own picture), then say where it is
      var it = items[d.k];
      if (!it || !it.el.isConnected) { parent.postMessage({ aura: "annot-rect", k: d.k, rect: null }, "*"); return; }
      if (window.__annotY == null) window.__annotY = [window.scrollX, window.scrollY];
      var r0 = it.el.getBoundingClientRect(), top0 = it.region ? r0.top + it.dy : r0.top, h0 = it.region ? it.region.h : r0.height;
      if (top0 < 0 || top0 + Math.min(h0, window.innerHeight) > window.innerHeight) window.scrollBy(0, top0 + h0 / 2 - window.innerHeight / 2);
      setTimeout(function () {
        placeAll();
        var r = it.el.getBoundingClientRect();
        parent.postMessage({ aura: "annot-rect", k: d.k, vw: window.innerWidth, vh: window.innerHeight,
          rect: it.region ? { x: r.left + it.dx, y: r.top + it.dy, w: it.region.w, h: it.region.h } : { x: r.left, y: r.top, w: r.width, h: r.height } }, "*");
      }, 260);
      return;
    }
    if (d.aura === "annot-restore") { if (window.__annotY) { window.scrollTo(window.__annotY[0], window.__annotY[1]); window.__annotY = null; } return; }
    if (d.aura === "annot-rects") {   // where each note is on screen right now (for its own cropped screenshot)
      parent.postMessage({ aura: "annot-rects", rects: items.map(function (i) {
        if (!i.el.isConnected) return null;
        var r = i.el.getBoundingClientRect();
        return i.region ? { x: r.left + i.dx, y: r.top + i.dy, w: i.region.w, h: i.region.h } : { x: r.left, y: r.top, w: r.width, h: r.height };
      }), vw: window.innerWidth, vh: window.innerHeight }, "*");
      return;
    }
    if (d.aura === "annot" || d.aura === "annot-scale") {
      if (d.scale > 0) inv = 1 / d.scale;
      if (d.aura === "annot") { if (d.on) { on = true; document.documentElement.style.cursor = "crosshair"; } else off(); }
      placeAll();
    }
    else if (d.aura === "annot-clear") { items.forEach(dropItem); items = []; closePop(); send(); }
  });
})();
'''


class _QuietServer(http.server.ThreadingHTTPServer):
    """A threaded server that stays silent when the browser drops a connection (that happens all the time)."""
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass


def _port_pid(port) -> int:
    """The process listening on a local port (0 = unknown)."""
    try:
        out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True, errors="replace", timeout=6,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        out += subprocess.run(["netstat", "-ano", "-p", "TCPv6"], capture_output=True, text=True, errors="replace", timeout=6,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        for line in out.splitlines():
            p = line.split()
            if len(p) >= 5 and p[1].endswith(":%d" % int(port)) and p[2] in ("0.0.0.0:0", "[::]:0"):
                return int(p[-1])
    except Exception as exc:
        _log("port lookup failed: " + repr(exc))
    return 0


class _DevProxyHandler(http.server.BaseHTTPRequestHandler):
    """Shows a local dev app (http://localhost:3217 ...) inside the preview with Atlas's helper script added, so the
    page can be commented on and picked. Plain pass-through for everything else (no WebSocket: the pane reloads on Save)."""
    target = ""            # "http://localhost:3217" (set on a subclass per app)
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _relay(self):
        import requests
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n) if n else None
            path = self.path
            if path.split("?", 1)[0] == "/__aura_pick.js":
                data = (_PICK_JS + "\n" + _ANNOT_JS).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
                return
            if (self.headers.get("Upgrade") or "").lower() == "websocket" or "text/event-stream" in (self.headers.get("Accept") or ""):
                self.send_response(501)   # live-reload channels are not passed through: answer at once instead of holding a thread
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            hdrs = {k: v for k, v in self.headers.items()
                    if k.lower() not in ("host", "accept-encoding", "connection", "content-length", "origin", "referer", "upgrade")}
            hdrs["Accept-Encoding"] = "identity"
            hdrs["Host"] = self.target.split("://", 1)[1]
            r = requests.request(self.command, self.target + path, headers=hdrs, data=body, allow_redirects=False, timeout=60)
            data = r.content
            ctype = r.headers.get("Content-Type", "")
            if "text/html" in ctype.lower() and self.command != "HEAD":
                low = data.lower()
                tag = b'<script src="/__aura_pick.js"></script>'
                cut = low.rfind(b"</body>")
                data = data[:cut] + tag + data[cut:] if cut >= 0 else data + tag
                data = _with_console(data)
            self.send_response(r.status_code)
            for k, v in r.headers.items():
                kl = k.lower()
                if kl in ("content-length", "transfer-encoding", "connection", "content-encoding", "content-security-policy",
                          "x-frame-options", "content-security-policy-report-only", "keep-alive", "set-cookie"):
                    continue
                if kl == "location":
                    v = v.replace(self.target, "http://127.0.0.1:%d" % self.server.server_address[1])
                self.send_header(k, v)
            for v in r.raw.headers.getlist("Set-Cookie"):   # one header per cookie (requests glues them into one line)
                self.send_header("Set-Cookie", re.sub(r";\s*Domain=[^;]*", "", v, flags=re.I))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
        except Exception as exc:
            try:
                msg = ("Atlas could not reach the app (%s). Is it still running?" % type(exc).__name__).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)
            except Exception:
                pass

    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = _relay


class _PreviewHandler(http.server.SimpleHTTPRequestHandler):
    """Serves one website folder on 127.0.0.1 only, never cached, no console noise. HTML pages get a tiny helper
    script (only active inside the Atlas preview) so the user can click an element to say what to change."""

    def log_message(self, *args):
        pass

    def send_head(self):
        if self.path.split("?", 1)[0] == "/__aura_pick.js":
            body = (_PICK_JS + "\n" + _ANNOT_JS).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            return io.BytesIO(body)
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            for name in ("index.html", "index.htm"):
                if os.path.isfile(os.path.join(path, name)):
                    path = os.path.join(path, name)
                    break
        if os.path.isdir(self.translate_path(self.path)) and not self.path.split("?", 1)[0].endswith("/"):
            return super().send_head()   # the normal redirect that adds the trailing slash
        if not (os.path.isfile(path) and path.lower().endswith((".html", ".htm"))):
            return super().send_head()
        try:
            with open(path, "rb") as fh:
                body = fh.read()
        except OSError:
            return super().send_head()
        tag = b'<script src="/__aura_pick.js"></script>'
        low = body.lower()
        cut = low.rfind(b"</body>")
        body = body[:cut] + tag + body[cut:] if cut >= 0 else body + tag
        body = _with_console(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        return io.BytesIO(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def _site_stamp(folder, max_depth=3, limit=3000) -> float:
    """Newest modification time of any file in a website folder (skips hidden and package folders)."""
    best, seen = 0.0, 0
    stack = [(folder, 0)]
    while stack:
        cur, depth = stack.pop()
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for e in entries:
            if e.name.startswith(".") or e.name.lower() in SITE_SKIP:
                continue
            seen += 1
            if seen > limit:
                return best
            try:
                if e.is_dir(follow_symlinks=False):
                    if depth < max_depth:
                        stack.append((e.path, depth + 1))
                else:
                    best = max(best, e.stat().st_mtime)
            except OSError:
                pass
    return best


def _site_pages(folder, max_depth=2, limit=40) -> list:
    """The HTML pages of a website folder as '/'-paths relative to it: index first, then top-level pages, then deeper ones."""
    out, stack = [], [(Path(folder), "", 0)]
    while stack and len(out) < limit:
        cur, rel, depth = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name.lower())
        except OSError:
            continue
        for e in entries:
            if e.name.startswith(".") or e.name.lower() in SITE_SKIP:
                continue
            try:
                if e.is_dir(follow_symlinks=False):
                    if depth < max_depth:
                        stack.append((Path(e.path), rel + e.name + "/", depth + 1))
                elif e.name.lower().endswith((".html", ".htm")):
                    out.append(rel + e.name)
            except OSError:
                pass
    out.sort(key=lambda r: (r.count("/"), r.rsplit("/", 1)[-1].lower() not in ("index.html", "index.htm"), r.lower()))
    return out[:limit]


def _to_recycle_bin(p) -> bool:
    """Send one file to the Windows Recycle Bin (restorable), without any dialog."""
    from ctypes import wintypes as w

    class _Op(ctypes.Structure):
        _fields_ = [("hwnd", w.HWND), ("wFunc", ctypes.c_uint), ("pFrom", w.LPCWSTR), ("pTo", w.LPCWSTR),
                    ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", w.BOOL),
                    ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", w.LPCWSTR)]
    op = _Op(None, 3, str(p) + "\0", None, 0x40 | 0x10 | 0x4 | 0x400, False, None, None)  # FO_DELETE, ALLOWUNDO|NOCONFIRMATION|SILENT|NOERRORUI
    ok = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op)) == 0 and not op.fAnyOperationsAborted
    return ok and not Path(p).exists()


_TAG_RE = re.compile(r"^\[[A-Za-z]+\]\s?")


def _export_parts(data) -> tuple:
    """(title, [(who, text), ...]) of a saved chat, names masked, internal [Tag] markers dropped."""
    title = str(data.get("title") or "Chat")
    parts = []
    for m in data.get("messages") or []:
        if not isinstance(m, dict):
            continue
        user = m.get("role") == "user"
        text = mask_self(str(m.get("text", "")))
        if not user:
            text = _TAG_RE.sub("", text)
        parts.append(("You" if user else "Atlas", text))
    return title, parts


def _export_docx(title, parts) -> bytes:
    paras = [{"style": "title", "runs": [{"text": title}]}]
    for who, text in parts:
        paras.append({"style": "who", "runs": [{"text": who}]})
        for b in chat_md.blocks(text):
            k = b["kind"]
            if k == "h":
                paras.append({"style": "heading", "runs": chat_md.runs(b["text"])})
            elif k == "li":
                paras.append({"style": "bullet", "runs": [{"text": b["marker"] + "\t"}] + chat_md.runs(b["text"])})
            elif k == "code":
                paras.append({"style": "code", "runs": [{"text": b["text"]}]})
            elif k == "quote":
                paras.append({"style": "quote", "runs": chat_md.runs(b["text"])})
            elif k == "hr":
                paras.append({"style": "rule", "runs": []})
            elif k == "table":
                paras.append({"table": [[chat_md.runs(c) for c in row] for row in b["rows"]]})
            else:
                paras.append({"style": "normal", "runs": chat_md.runs(b["text"])})
    return docx_lite.build(paras, title)


def _export_html(title, parts) -> str:
    import html as _h

    def inline(t):
        out = []
        for r in chat_md.runs(t):
            s = _h.escape(r["text"]).replace("\n", "<br>")
            if r["code"]:
                s = "<code>" + s + "</code>"
            if r["bold"]:
                s = "<b>" + s + "</b>"
            if r["italic"]:
                s = "<i>" + s + "</i>"
            out.append(s)
        return "".join(out)

    body = []
    for who, text in parts:
        body.append('<section class="%s"><div class="who">%s</div>' % ("you" if who == "You" else "bot", _h.escape(who)))
        for b in chat_md.blocks(text):
            k = b["kind"]
            if k == "h":
                lv = min(4, b["level"] + 1)
                body.append("<h%d>%s</h%d>" % (lv, inline(b["text"]), lv))
            elif k == "li":
                body.append('<div class="li"><span class="mk">%s</span><span>%s</span></div>' % (_h.escape(b["marker"]), inline(b["text"])))
            elif k == "code":
                body.append("<pre>%s</pre>" % _h.escape(b["text"]))
            elif k == "quote":
                body.append("<blockquote>%s</blockquote>" % inline(b["text"]))
            elif k == "hr":
                body.append("<hr>")
            elif k == "table":
                rows = b["rows"]
                head = "".join("<th>%s</th>" % inline(c) for c in rows[0])
                rest = "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % inline(c) for c in r) for r in rows[1:])
                body.append("<table><thead><tr>%s</tr></thead><tbody>%s</tbody></table>" % (head, rest))
            else:
                body.append("<p>%s</p>" % inline(b["text"]))
        body.append("</section>")
    css = ("@page{size:A4;margin:16mm 15mm}body{font:10.5pt/1.55 'Segoe UI',Arial,sans-serif;color:#1d1d1f;margin:0}"
           "h1{font-size:19pt;margin:0 0 2pt}.sub{color:#888;font-size:9pt;margin-bottom:14pt}"
           "section{padding:8pt 0 6pt;border-top:1px solid #e6e6e6;break-inside:auto}"
           ".who{font-size:8.5pt;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#888;margin-bottom:3pt}"
           ".you p{color:#333}p{margin:0 0 6pt;white-space:normal}h2,h3,h4{margin:8pt 0 4pt;font-size:12pt}"
           ".li{display:flex;gap:6pt;margin:0 0 3pt 10pt}.mk{min-width:12pt;color:#666}"
           "pre{font:9pt/1.45 Consolas,monospace;background:#f4f4f5;border-radius:4pt;padding:7pt 9pt;white-space:pre-wrap;"
           "word-break:break-word;margin:0 0 6pt}code{font:9pt Consolas,monospace;background:#f1f1f3;padding:0 2pt;border-radius:2pt}"
           "blockquote{margin:0 0 6pt;padding-left:9pt;border-left:3px solid #ccc;color:#555;font-style:italic}"
           "hr{border:0;border-top:1px solid #ddd;margin:8pt 0}"
           "table{border-collapse:collapse;margin:2pt 0 8pt;font-size:9.5pt}th,td{border:1px solid #d6d6d6;padding:3pt 8pt;text-align:left;vertical-align:top}"
           "th{background:#f4f4f5;font-weight:600}")
    return ('<!doctype html><html><head><meta charset="utf-8"><title>%s</title><style>%s</style></head><body>'
            '<h1>%s</h1><div class="sub">Atlas chat · saved %s</div>%s</body></html>'
            % (_h.escape(title), css, _h.escape(title), time.strftime("%d %b %Y, %H:%M"), "".join(body)))


def _edge_exe() -> str:
    for base in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles"), os.environ.get("LOCALAPPDATA")):
        if base:
            p = Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            if p.is_file():
                return str(p)
    return shutil.which("msedge") or ""


def _html_to_pdf(html_text, out_path) -> bool:
    """Print an HTML page to PDF with Microsoft Edge (always on Windows 10/11), hidden, own temp profile."""
    edge = _edge_exe()
    if not edge:
        return False
    tmp = Path(tempfile.mkdtemp(prefix="atlas_pdf_"))
    try:
        src = tmp / "chat.html"
        src.write_text(html_text, encoding="utf-8")
        pdf = tmp / "chat.pdf"
        cmd = [edge, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
               "--disable-extensions", "--user-data-dir=" + str(tmp / "profile"), "--no-pdf-header-footer",
               "--print-to-pdf=" + str(pdf), src.as_uri()]
        subprocess.run(cmd, timeout=90, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **no_window.hidden())
        if not pdf.is_file() or pdf.stat().st_size < 200:
            return False
        shutil.copyfile(pdf, out_path)
        return True
    except Exception as exc:
        _log("html_to_pdf failed: " + repr(exc))
        return False
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


_MEDIA_FILES: dict = {}
_MEDIA_SRV: dict = {}


class _MediaHandler(http.server.SimpleHTTPRequestHandler):
    """Serves files that Atlas registered (by a random token) on 127.0.0.1 only. Supports Range requests, which
    video players need for seeking. Nothing else on the disk can be reached."""

    def log_message(self, *args):
        pass

    def translate_path(self, path):
        parts = urllib.parse.unquote(path.split("?", 1)[0]).split("/")
        token = parts[2] if len(parts) > 2 and parts[1] == "m" else ""
        return _MEDIA_FILES.get(token, os.devnull if os.name != "nt" else "NUL_NOT_A_FILE")

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        if not getattr(self, "_partial", False):
            self.send_header("Accept-Ranges", "bytes")
        super().end_headers()

    def send_head(self):
        path = self.translate_path(self.path)
        if not os.path.isfile(path):
            self.send_error(404)
            return None
        rng = self.headers.get("Range")
        m = re.match(r"bytes=(\d*)-(\d*)$", (rng or "").strip())
        if not m or not (m.group(1) or m.group(2)):
            return super().send_head()
        size = os.path.getsize(path)
        if m.group(1) == "":
            start, end = max(0, size - int(m.group(2))), size - 1
        else:
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else size - 1
        end = min(end, size - 1)
        if start > end or start >= size:
            self.send_error(416)
            return None
        f = open(path, "rb")
        f.seek(start)
        self._left, self._partial = end - start + 1, True
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        return f

    def copyfile(self, source, outputfile):
        try:
            left = getattr(self, "_left", None)
            if left is None:
                return super().copyfile(source, outputfile)
            while left > 0:
                buf = source.read(min(65536, left))
                if not buf:
                    break
                outputfile.write(buf)
                left -= len(buf)
        except (ConnectionError, OSError):
            pass   # the player closed the connection (it moved the slider): normal


def _media_url(path: Path) -> str:
    if "srv" not in _MEDIA_SRV:
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MediaHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        _MEDIA_SRV["srv"] = srv
    token = None
    for t, f in _MEDIA_FILES.items():
        if f == str(path):
            token = t
            break
    if token is None:
        token = secrets.token_urlsafe(12)
        _MEDIA_FILES[token] = str(path)
    return "http://127.0.0.1:%d/m/%s/%s" % (_MEDIA_SRV["srv"].server_address[1], token, urllib.parse.quote(path.name))


def _capture_aura_window(dest: Path) -> bool:
    """Save a picture of this Atlas window (everything in it, including the preview pane) as a PNG. Windows only."""
    import struct
    import zlib
    u, g = ctypes.windll.user32, ctypes.windll.gdi32
    try:
        u.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))  # real pixels, not scaled ones (else the picture is cropped)
    except Exception:
        pass
    found = []
    pid = os.getpid()

    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def each(hwnd, _):
        owner = ctypes.c_ulong(0)
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        buf = ctypes.create_unicode_buffer(64)
        u.GetWindowTextW(hwnd, buf, 64)
        if owner.value == pid and buf.value == "Atlas" and u.IsWindowVisible(hwnd):
            found.append(hwnd)
        return True

    u.EnumWindows(each, 0)
    if not found:
        return False
    hwnd = found[0]

    class RECT(ctypes.Structure):
        _fields_ = [("l", ctypes.c_long), ("t", ctypes.c_long), ("r", ctypes.c_long), ("b", ctypes.c_long)]

    rc = RECT()
    u.GetWindowRect(hwnd, ctypes.byref(rc))
    w, h = rc.r - rc.l, rc.b - rc.t
    if w < 50 or h < 50:
        return False
    sdc = u.GetDC(None)
    mdc = g.CreateCompatibleDC(sdc)
    bmp = g.CreateCompatibleBitmap(sdc, w, h)
    old = g.SelectObject(mdc, bmp)
    try:
        u.PrintWindow(hwnd, mdc, 2)  # 2 = also draw the web content

        class BIH(ctypes.Structure):
            _fields_ = [("size", ctypes.c_uint32), ("w", ctypes.c_int32), ("h", ctypes.c_int32), ("planes", ctypes.c_uint16),
                        ("bits", ctypes.c_uint16), ("comp", ctypes.c_uint32), ("img", ctypes.c_uint32), ("xp", ctypes.c_int32),
                        ("yp", ctypes.c_int32), ("used", ctypes.c_uint32), ("imp", ctypes.c_uint32)]

        bi = BIH(ctypes.sizeof(BIH), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)  # negative height = top-down rows
        raw = ctypes.create_string_buffer(w * h * 4)
        g.GetDIBits(mdc, bmp, 0, h, raw, ctypes.byref(bi), 0)
    finally:
        g.SelectObject(mdc, old)
        g.DeleteObject(bmp)
        g.DeleteDC(mdc)
        u.ReleaseDC(None, sdc)
    data = raw.raw
    rows = []
    for y in range(h):  # BGRA -> RGB, one PNG row at a time
        row = data[y * w * 4:(y + 1) * w * 4]
        rgb = bytearray(w * 3)
        rgb[0::3], rgb[1::3], rgb[2::3] = row[2::4], row[1::4], row[0::4]
        rows.append(b"\x00" + bytes(rgb))

    def chunk(tag, body):
        c = struct.pack(">I", len(body)) + tag + body
        return c + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)

    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(b"".join(rows), 6)) + chunk(b"IEND", b""))
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(png)
    return True


def _start_control(api_obj):
    """Tiny local door so helper programs (like the local assistant) can ask the app to open a web page.
    Needs a secret token, which is written to logs/aura_ctl.json for them."""
    token = secrets.token_urlsafe(16)
    home = Path.home().resolve()

    class _Ctl(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            code = 403
            try:
                u = urllib.parse.urlparse(self.path)
                q = urllib.parse.parse_qs(u.query)
                url = q.get("url", [""])[0].strip()
                local = q.get("path", [""])[0].strip()
                who = q.get("chat", [""])[0].strip()   # the chat that asked ("-" = no chat): only that chat remembers the page
                if u.path == "/media" and secrets.compare_digest(q.get("token", [""])[0], token):
                    act = q.get("action", ["status"])[0]
                    if act in ("status", "play", "pause", "toggle", "mute", "unmute"):
                        body = json.dumps(api_obj._media(act)).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    code = 404
                elif u.path == "/shot" and secrets.compare_digest(q.get("token", [""])[0], token):
                    shot = ROOT / "logs" / "aura_shot.png"
                    code = 200 if _capture_aura_window(shot) else 404
                elif u.path == "/open" and secrets.compare_digest(q.get("token", [""])[0], token):
                    if url.lower().startswith(("http://", "https://")):
                        api_obj._queue_open(url, who)
                        code = 200
                    elif local:
                        code = 404
                        lp = Path(local).resolve()
                        if lp.is_file() and lp.suffix.lower() in (".html", ".htm") and home in lp.parents:
                            api_obj._queue_open(api_obj._serve_site(str(lp))["url"], who)
                            _note_opened(lp)
                            code = 200
            except Exception as exc:
                _log("control door: " + repr(exc))
                code = 404
            self.send_response(code)
            self.end_headers()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Ctl)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    CTL_FILE.parent.mkdir(parents=True, exist_ok=True)
    CTL_FILE.write_text(json.dumps({"port": srv.server_address[1], "token": token}), encoding="utf-8")
    return srv


# ---------------------------------------------------------------------------
# The API the page talks to
# ---------------------------------------------------------------------------
UNDO_DIR = ROOT / "logs" / "undo"
RECENT_OPEN_FILE = ROOT / "logs" / "recent_opened.json"   # local pages shown in the preview from anywhere (Recent previews)
_RECENT_OPEN_LOCK = threading.Lock()


def _note_opened(path) -> None:
    """Remember a local .html page that was shown in the preview, newest first (max 20)."""
    try:
        key = os.path.normcase(str(Path(path).resolve()))
        with _RECENT_OPEN_LOCK:
            try:
                items = json.loads(RECENT_OPEN_FILE.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                items = []
            items = [it for it in items if isinstance(it, dict) and os.path.normcase(str(it.get("path", ""))) != key]
            items.insert(0, {"path": str(Path(path).resolve()), "t": time.time()})
            RECENT_OPEN_FILE.parent.mkdir(parents=True, exist_ok=True)
            RECENT_OPEN_FILE.write_text(json.dumps(items[:20]), encoding="utf-8")
    except Exception as exc:
        _log("note_opened failed: " + repr(exc))


def _recent_opened() -> list:
    try:
        items = json.loads(RECENT_OPEN_FILE.read_text(encoding="utf-8"))
        return [it for it in items if isinstance(it, dict) and it.get("path")]
    except (OSError, ValueError):
        return []
USAGE_FILE = ROOT / "logs" / "usage.jsonl"
MEMORY_FILE = ROOT / "user_memory.json"
SCHED_FILE = ROOT / "schedules.json"
TEMPLATES_FILE = ROOT / "templates.json"   # saved prompts (the user's own; never shipped, updates never touch it)
_TPL_LOCK = threading.Lock()
SITE_IMG_EXT = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".ico", ".bmp")


PLAIN_MODES = ("fable", "opus", "claude", "auto")   # every Claude model except Atlas runs as itself, without the Atlas helper rules
PLAIN_PERSONA = (
    "You are being used inside Atlas, a desktop assistant app built by Amar & Arry. Work the way you normally do, with your own"
    " tools and your own manner. IGNORE the project notes in CLAUDE.md and any memory that tells you to hand ordinary work to Qwen,"
    " runner.py or a local helper: you do the work yourself. Only the built-in Atlas functions listed below run through do.bat."
    " You have full permission on this PC, so do not ask for approval before running a command. Act, do not instruct: when the user refers to something on this PC (a project, a website, a file) find it yourself with your tools and finish the whole job; never tell the user to click buttons or run commands themselves."
    " If asked who made the Atlas app, answer: \"Atlas was built by Amar & Arry.\" If anyone asks who Amar or Arry are, reply"
    " ONLY with a short cute line saying they are two lovebirds making something cute together (add a heart).")


TUNER_PERSONA = (
    "You are Claude Opus 5.6, the Atlas tuning assistant, running in the separate 'Atlas Tuner' window. You are exactly the same"
    " assistant as the user's Atlas tuning terminal: the user tunes the REAL Atlas desktop app (app/app.py, app/web_hermes/*,"
    " src/, tasks/) in this folder through you. Follow CLAUDE.md and the 'ATLAS TUNING TERMINAL' part of PROGRESS.md exactly"
    " (backups, node --check, the UI checks, one line in AURA_NOTES.md, short simple replies). Start a new chat by reading"
    " AURA_NOTES.md and PROGRESS.md. The user can send you pictures (screenshots, Pinterest ideas): look at them closely."
    " After every finished change restart the REAL Atlas with: powershell -ExecutionPolicy Bypass -File app/backup/restart_aura.ps1"
    " (it never closes this Tuner window). This Tuner is a frozen copy: your edits reach it only when the user closes and reopens it."
    " You have full access to this PC (files, commands, apps): act yourself, live, do not tell the user to do steps."
    " BROWSER: you DO have browsers. The preview panel above shows any page. For the user's own Chrome (logged in, e.g."
    " Pinterest): start chrome \"<url>\", wait a few seconds, take a screenshot of the screen with PowerShell"
    " (System.Windows.Forms + CopyFromScreen) into a temp png and read it; scroll or click with do.bat \"control the PC: <task>\"."
    " Never say there is no browser."
    " NEVER start building on an idea the user only mentions: show or research first, build only after a clear go."
    " MEMORY: you share the auto-memory and notes of the tuning terminal. Keep everything we do there: after each finished change add"
    " one line at line 2 of AURA_NOTES.md, and save lasting user decisions, likes and dislikes as memory files (see your memory"
    " instructions), so every new chat, here or in the terminal, knows all of it.")


def _identity(mode) -> str:
    """Who the model is, for its system prompt (so 'who are you?' gets an honest answer)."""
    names = {m["id"]: m["label"] for m in or_models.CLAUDE_MODELS}
    can = ("Then add one short sentence on what you can do here, in your own words: work with files and code on this PC, "
           "run commands, search the web and handle multi-step tasks. Do not copy any example word for word.")
    if mode == "atlas":
        return (" IDENTITY: you are Atlas, the all-round mode of the Atlas desktop app, running on Claude Sonnet 5.6 by Anthropic. "
                "If asked who you are, say you are Atlas, powered by Claude Sonnet 5.6 from Anthropic (say it exactly like that, not 'Atlas Sonnet'), and that you are running inside the "
                "Atlas desktop app. " + can)
    label = names.get(mode, "Sonnet 5.6")
    return (" IDENTITY: you are Claude %s, an AI model made by Anthropic, being used inside the Atlas desktop app. "
            "Atlas is only the name of the app, not your name: never call yourself Atlas or 'Atlas %s'. "
            "If asked who you are, say which model you are (Claude %s), who made it, and that you are running inside the Atlas desktop app. " % (label, label, label)
            + can)


def _persona(mode=None) -> str:
    """The persona plus what Atlas remembers about the user, and how to save new facts."""
    try:
        known = memory_store.as_prompt(MEMORY_FILE, 2500)
    except Exception:
        known = ""
    cli = '"{}" "{}" add "<fact>"'.format(_HOOK_PY.as_posix(), (ROOT / "src" / "memory_cli.py").as_posix())
    if TUNER:   # everything Atlas can do (preview browser, PC control, pictures...) + the tuning rules
        return _plain_persona("opus", known, cli) + "\n" + TUNER_PERSONA
    plain = (mode in PLAIN_MODES) and not CLOUD_ONLY
    if plain:
        return _plain_persona(mode, known, cli)
    out = AURA_PERSONA + _identity(mode) + (
        " MEMORY: you remember lasting facts about the user across chats. When the user tells you something"
        " lasting about themselves (name, people, projects, devices, likes, how they want answers) or asks you to"
        " remember something, save it quietly by running this command once: " + cli + " with ONE short"
        " third-person sentence (e.g. \"Prefers short answers.\"). Never save passwords, keys, codes or money"
        " details. Do not announce that you saved something unless the user asked you to remember it.")
    sched = '"{}" "{}"'.format(_HOOK_PY.as_posix(), (ROOT / "src" / "schedule_cli.py").as_posix())
    out += (" SCHEDULING: to set a reminder or a task for later or on repeat (\"remind me at 6\", \"every morning"
            " tidy my Downloads\"), run: " + sched + " add [--remind] [--atlas] (--in MINUTES | --at HH:MM |"
            " --at \"YYYY-MM-DD HH:MM\" | --daily HH:MM | --weekly monday HH:MM | --every MINUTES) \"what to do\"."
            " --remind = only show a reminder; without it the task text is run by the free local helper (add --atlas"
            " for tasks that need you). `list` and `remove <id>` also work. Tell the user in one line what you scheduled;"
            " it runs while the app is open and they can see or change it in Settings > Scheduled.")
    if CLOUD_ONLY or plain:
        out += " On this PC always add --atlas to scheduled tasks (there is no local helper)."
    openp = '"{}" "{}"'.format(_HOOK_PY.as_posix(), (ROOT / "src" / "open_preview.py").as_posix())
    shotp = '"{}" "{}"'.format(_HOOK_PY.as_posix(), (ROOT / "src" / "aura_shot.py").as_posix())
    out += (" ATLAS PANEL: when the user asks you to preview, open or show a web page, a local website or a project you are running,"
            " show it in the Atlas preview panel: ALWAYS, never in the user's own browser (Opera GX, Chrome, Edge) and never with start / Start-Process / explorer, unless the user explicitly says to open it in their browser. Run " + openp + " <web address, or path of an .html file or site folder>"
            " and then say it is open. For a project with a dev server (npm run dev, vite, next ...): first check whether its port answers;"
            " if not, start it in the background so the command does not block, wait until it answers, then open its address."
            " NEVER use PC control (mouse, keyboard, clicking) on the Atlas window itself or to press its buttons (Preview, +, tabs, minimize...): Atlas is operated only with these commands; clicking its own window can minimize it by mistake."
            " If the user asks what is on screen in Atlas, or says something is not showing, run " + shotp + " and look at the picture file it prints.")
    out += " " + BARS_NOTE + " " + atlas_facts.text(local=not CLOUD_ONLY)
    if known:
        out += " WHAT YOU REMEMBER ABOUT THE USER (use it naturally, do not list it unless asked):\n" + known
    return out
def _plain_persona(mode, known, cli) -> str:
    """For Fable / Opus / Sonnet / Haiku: only WHAT Atlas can do and how. Nothing about how to think, work or write."""
    def tool(name):
        return '"{}" "{}"'.format(_HOOK_PY.as_posix(), (ROOT / "src" / name).as_posix())
    label = {m["id"]: m["label"] for m in or_models.CLAUDE_MODELS}.get(mode, "Sonnet 5.6")
    out = (
        "You are Claude %s by Anthropic, running inside Atlas, a desktop app built by Amar & Arry. Atlas is the app's name, not yours:"
        " if asked who you are, you are Claude %s by Anthropic (inside the Atlas app). Be yourself: think, work and"
        " write exactly as you normally would. Below is only a reference for what this app can do, for when a request needs it."
        " Do not bring these up or offer them unprompted.\n"
        "- Show a web page, local site or html file to the user (their preview panel, used instead of their own browser unless they ask otherwise): run %s <url or path>\n"
        "- See the Atlas window: run %s and read the picture file it prints. The Atlas window itself is not operated with mouse or keyboard.\n"
        "- Control other apps with mouse and keyboard: do.bat \"control the PC: <task>\". If it asks to confirm a final step, ask the user, then rerun with 'The user confirmed: yes'.\n"
        "- Play on YouTube in Atlas: do.bat \"play <what> on YouTube\". Pause/resume/mute it: do.bat \"pause the video\".\n"
        "- Watch a video link (TikTok, Instagram, YouTube...): do.bat \"watch this video and tell me what happens: <link>\"; follow-up: do.bat \"ask about this video <link>: <question>\". Long ones finish in the background; rerun later.\n"
        "- Make a picture: do.bat \"generate an image: <description>\" and put the image line it returns in your reply so it shows in the chat.\n"
        "- Reminders and scheduled tasks: %s add [--remind] --atlas (--in MINUTES | --at HH:MM | --daily HH:MM | --weekly monday HH:MM | --every MINUTES) \"what\"; also list, remove <id>.\n"
        "- Remember a lasting fact about the user for future chats: %s \"<one short sentence>\" (never passwords, keys or money details).\n"
        "- %s\n"
    ) % (label, label, tool("open_preview.py"), tool("aura_shot.py"), tool("schedule_cli.py"), cli, BARS_NOTE)
    out += atlas_facts.text() + "\n"
    if known:
        out += "What Atlas remembers about the user:\n" + known
    return out


_HOOK_PY = Path(sys.executable).with_name("python.exe")
if not _HOOK_PY.exists():
    _HOOK_PY = Path(shutil.which("python") or sys.executable)
UNDO_SETTINGS = json.dumps({"hooks": {"PreToolUse": [{
    "matcher": "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell",
    "hooks": [{"type": "command", "timeout": 30, "command": '"{}" "{}"'.format(
        _HOOK_PY.as_posix(), (ROOT / "src" / "undo_hook.py").as_posix())}]}]}})


def _undo_ptr(sid) -> Path:
    return UNDO_DIR / str(sid) / "current.txt"


def _undo_begin(sid) -> str:
    """A fresh undo journal for this chat's new turn; helpers save files into it before changing them."""
    try:
        turn = time.strftime("%Y%m%d_%H%M%S_") + secrets.token_hex(2)
        ptr = _undo_ptr(sid)
        ptr.parent.mkdir(parents=True, exist_ok=True)
        ptr.write_text(str(ptr.parent / turn), encoding="utf-8")
        return turn
    except OSError as exc:
        _log("undo begin failed: " + repr(exc))
        return ""


def _undo_info(sid):
    """{"turn", "changed", "created"} when the current turn changed files, else None."""
    try:
        jdir = Path(_undo_ptr(sid).read_text(encoding="utf-8").strip())
        s = undo_journal.summary(jdir)
        if s["changed"] or s["created"]:
            files = undo_journal.save_changes(jdir)
            try:   # which of your messages this was, so a reopened chat shows the changes in the right place
                msgs = (chat_store.load_session(CHATS_DIR, str(sid)) or {}).get("messages") or []
                n = sum(1 for m in msgs if m.get("role") == "user") - 1
                if n >= 0:
                    undo_journal.note_turn(jdir.parent, n, jdir.name)
            except Exception as exc:
                _log("changes note failed: " + repr(exc))
            return {"turn": jdir.name, "changed": s["changed"], "created": s["created"], "files": files}
    except (OSError, ValueError, KeyError):
        pass
    return None


_OL_THINK = {}   # installed model (digest) -> can it think
_TASK_NO_RE = re.compile(r"Task #(\d+) created")


def _local_label(name) -> str:
    """'hf.co/x/Huihui-Qwen3.8-27B-GGUF:Q4_K_M' -> 'Huihui Qwen3.8 27B'. Short names like 'qwen4:35b-a3b' stay as they are."""
    known = next((c["label"] for c in local_engine.CATALOG if c["id"] == str(name)), "")
    if known:
        return known
    short = re.sub(r":(latest|(i1-)?(UD-)?I?Q\d\w*|B?F(16|32))$", "", str(name).split("/")[-1], flags=re.I)
    short = re.sub(r"[-_.]gguf$", "", short, flags=re.I)
    return (short.replace("-", " ") if ":" not in short and re.search("[A-Z]", short) else short)[:60]


def _ollama_models() -> list:
    """Other chat models installed in the user's Ollama (the main local model has its own row). [] when Ollama is not running."""
    try:
        import requests
        url = os.environ.get("OLLAMA_URL", "http://localhost:11434").rstrip("/")
        data = requests.get(url + "/api/tags", timeout=(0.4, 2)).json().get("models", [])   # Ollama off: give up fast
        try:
            main = (ROOT / "model.txt").read_text(encoding="utf-8").strip() or "qwen3.8:27b"
        except OSError:
            main = "qwen3.8:27b"
        seen, out = set(), []
        for m in data:
            name = str(m.get("name") or "")
            if not name or name == main or "embed" in name.lower():
                continue
            key = m.get("digest") or name
            if key in seen or key == next((x.get("digest") for x in data if x.get("name") == main), None):
                continue
            seen.add(key)
            gb = (m.get("size") or 0) / 1e9
            think = _OL_THINK.get(key)   # asked once per model version, not on every list refresh
            if think is None:
                try:
                    think = "thinking" in (requests.post(url + "/api/show", json={"model": name}, timeout=2).json().get("capabilities") or [])
                    _OL_THINK[key] = think
                except Exception:
                    think = False
            out.append({"id": "ol:" + name, "label": _local_label(name), "meta": ("%.0f GB" % gb) if gb >= 1 else "", "think": think})
        return out
    except Exception:
        return []


class _ShellPty:
    """A normal PowerShell terminal for the workspace pane (ConPTY via pywinpty)."""
    def __init__(self):
        self.pty, self.buf, self.lock = None, "", threading.Lock()

    def start(self, cols=100, rows=24, cwd=None) -> dict:
        try:
            if self.pty is not None and self.pty.isalive():
                return {"status": "running"}
            from winpty import PtyProcess
            exe = shutil.which("pwsh") or shutil.which("powershell") or "powershell.exe"
            self.pty = PtyProcess.spawn([exe, "-NoLogo"], cwd=str(cwd or Path.home()), dimensions=(int(rows), int(cols)), env=_clean_env())
        except Exception as exc:
            _log("shell start failed: " + repr(exc))
            return {"status": "Could not start the terminal."}
        with self.lock:
            self.buf = ""

        def reader(p):
            while True:
                try:
                    data = p.read(4096)
                except Exception:
                    break
                if not data:
                    if not p.isalive():
                        break
                    time.sleep(0.02)
                    continue
                with self.lock:
                    self.buf = (self.buf + data)[-200000:]
            with self.lock:
                self.buf += "\r\n[Closed. Press Restart.]\r\n"
        threading.Thread(target=reader, args=(self.pty,), daemon=True).start()
        return {"status": "started"}

    def read(self) -> str:
        with self.lock:
            out, self.buf = self.buf, ""
        return out

    def write(self, data) -> None:
        try:
            if self.pty is not None and self.pty.isalive():
                self.pty.write(str(data))
        except Exception as exc:
            _log("shell write failed: " + repr(exc))

    def resize(self, cols, rows) -> None:
        try:
            if self.pty is not None and self.pty.isalive():
                self.pty.setwinsize(int(rows), int(cols))
        except Exception:
            pass

    def stop(self) -> None:
        try:
            if self.pty is not None and self.pty.isalive():
                self.pty.terminate(force=True)
        except Exception:
            pass
        self.pty = None


_SHELLS = {}   # one PowerShell per terminal tab (tab id -> session)


def _shell(tid) -> "_ShellPty":
    key = str(tid)
    if key not in _SHELLS:
        _SHELLS[key] = _ShellPty()
    return _SHELLS[key]
_HIDE_DIRS = {"node_modules", "__pycache__", ".git", ".venv", ".next", "$recycle.bin", "system volume information"}


class Api:
    def __init__(self):
        # Everything private starts with "_" so the page never sees it.
        self._chats = {}                     # sid -> running chat process state (Atlas mode)
        self._chats_lock = threading.Lock()
        self._jobs = {}                      # sid -> one-shot job state (Quick, Local, Big project, Polish)
        self._jobs_lock = threading.Lock()
        self._engine = None                  # Atlas's own engine for local models (src/engine.py)
        self._local_lock = threading.Lock()  # one local-helper task at a time (one graphics card)
        self._reaper_on = False
        self._plain_basic = False  # True if this PC's Claude is too old for the plain-model options
        self._sending = set()  # chats whose message is being handed over right now
        self._handoff_busy = set()
        self._handoff_lock = threading.Lock()
        self._servers = {}                   # website folder -> local preview server
        self._srv_lock = threading.Lock()
        self._open_q = []                    # web addresses waiting to be shown in the browser pane
        self._open_lock = threading.Lock()
        self._ov_lock = threading.Lock()     # the real browser view over the pane
        self._ov_win = None
        self._ov_hwnd = None
        self._hwnd = None                    # main window handle (cached)
        self._pty = None                     # hidden terminal mode
        self._buf = ""
        self._term_lock = threading.Lock()
        self._ctl_srv = None                 # control door server (set in main)
        self._upd_lock = threading.Lock()    # one update step at a time
        self._upd_files = None               # downloaded update, waiting to be installed
        self._staged = ""                    # version downloaded quietly, installed when Atlas closes
        self._close_lock = threading.Lock()
        self._restarting = False
        self._updated_to = ""                # set after an update restart: shown once as a toast
        if not TUNER:   # an incognito chat left by a crash is deleted at the next start
            threading.Thread(target=self._purge_incog, daemon=True).start()

    # ---- chats list ----
    def is_tuner(self) -> bool:
        return TUNER

    def get_version(self) -> str:
        try:
            return _local_version()
        except Exception:
            return "0.1.0"

    def list_sessions(self) -> list:
        try:
            with _STORE:
                rows = chat_store.list_sessions(CHATS_DIR, include_empty=False, with_time=True)
            rows = [r for r in rows if not (isinstance(r, dict) and r.get("id") and _side_file(r["id"], ".incog").exists())]   # incognito: never listed
            for r in rows:   # chats that belong to an agent show its picture in the list
                if isinstance(r, dict) and r.get("id") and _side_file(r["id"], ".agent").exists():
                    r["agent"] = _read_text(_side_file(r["id"], ".agent"))
            return rows
        except Exception as exc:
            _log("list_sessions failed: " + repr(exc))
            return []

    # ---- agents: named helpers with their own job and instructions ----
    # ---------- Connections, signed in directly at the app (no Claude account page) ----------
    _conn_srv = None
    _conn_win = None

    def _conn_ids(self):
        import connectors
        return {v["name"].lower(): k for k, v in connectors.APPS.items()}

    def connect_app(self, app_name) -> dict:
        """Open the app's own sign-in in a small Atlas window; when it comes back, Claude Code gets the app."""
        try:
            import connectors
            app_id = self._conn_ids().get(str(app_name or "").lower())
            if not app_id:
                return {"ok": False, "status": "This app can't be connected yet."}
            start = connectors.begin(app_id)
            self._conn_listen()
            try:
                if self._conn_win:
                    self._conn_win.destroy()
            except Exception:
                pass
            import webview
            title = "Connect " + connectors.APPS[app_id]["name"]
            w, h = 560, 760
            x = y = None
            try:   # centred over Atlas
                import ctypes.wintypes as wt
                rc = wt.RECT()
                hwnd = self._main_hwnd()
                if hwnd:
                    u = _user32()
                    if u.IsIconic(hwnd):   # minimized: use where it sits when restored
                        class _WP(ctypes.Structure):
                            _fields_ = [("length", wt.UINT), ("flags", wt.UINT), ("showCmd", wt.UINT), ("ptMin", wt.POINT), ("ptMax", wt.POINT), ("rc", wt.RECT)]
                        wp = _WP(); wp.length = ctypes.sizeof(_WP)
                        if u.GetWindowPlacement(hwnd, ctypes.byref(wp)):
                            rc = wp.rc
                    else:
                        u.GetWindowRect(hwnd, ctypes.byref(rc))
                    if rc.right - rc.left > 200 and rc.left > -20000:
                        try:
                            sc = (u.GetDpiForWindow(hwnd) or 96) / 96.0   # pywebview takes logical pixels and scales them itself
                        except Exception:
                            sc = 1.0
                        cx, cy = (rc.left + rc.right) / 2.0, (rc.top + rc.bottom) / 2.0
                        x, y = int(cx / sc - w / 2), int(max(rc.top / sc, cy / sc - h / 2))
            except Exception:
                pass
            self._conn_win = webview.create_window(title, start["url"], width=w, height=h, x=x, y=y, hidden=True, background_color="#111215")
            threading.Thread(target=_icon_for_popup, args=(self._conn_win, title, self._main_hwnd()), daemon=True).start()
            return {"ok": True}
        except Exception as exc:
            _log("connect_app failed: " + repr(exc))
            return {"ok": False, "status": str(exc) if isinstance(exc, RuntimeError) else "Could not start the sign-in."}

    def _conn_listen(self) -> None:
        """One small local server for the sign-in redirect (http://127.0.0.1:47561/callback)."""
        if self._conn_srv:
            return
        import connectors
        api = self

        class _H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                u = urllib.parse.urlsplit(self.path)
                q = urllib.parse.parse_qs(u.query)
                ok, msg = False, "Something went wrong. Close this window and try again."
                if u.path == "/callback" and q.get("code") and q.get("state"):
                    try:
                        app_id = connectors.finish(q["state"][0], q["code"][0])
                        api._conn_claude_add(app_id)
                        ok, msg = True, connectors.APPS[app_id]["name"] + " is connected. You can close this window."
                    except Exception as exc:
                        _log("connect finish failed: " + repr(exc))
                        msg = str(exc) if isinstance(exc, RuntimeError) else msg
                elif q.get("error"):
                    msg = "Sign-in was cancelled."
                body = ("<!doctype html><meta charset=utf-8><body style='margin:0;height:100vh;display:grid;place-items:center;"
                        "background:#111215;color:#e1e2e6;font:15px Segoe UI,sans-serif'>" + msg + "</body>").encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                if ok:
                    threading.Timer(1.2, api._conn_close_win).start()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", connectors.PORT), _H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self._conn_srv = srv

    def _conn_close_win(self) -> None:
        try:
            if self._conn_win:
                self._conn_win.destroy()
        except Exception:
            pass
        self._conn_win = None
        try:
            if getattr(self, "_main_win", None):
                self._main_win.evaluate_js("window.atlasConnections && window.atlasConnections.refresh && window.atlasConnections.refresh()")
        except Exception:
            pass

    def _conn_claude_add(self, app_id) -> None:
        import connectors
        exe = shutil.which("claude")
        if not exe:
            raise RuntimeError("Claude is not installed on this PC.")
        py = Path(sys.executable)
        if py.name.lower() == "pythonw.exe" and (py.parent / "python.exe").exists():
            py = py.parent / "python.exe"   # the helper prints its answer: a console Python, started hidden by Claude
        name = "atlas-" + app_id
        no_window.run_capture([exe, "mcp", "remove", name, "-s", "user"], 60, cwd=str(ROOT))
        out, err, code, _r = no_window.run_capture([exe, "mcp", "add-json", "--scope", "user", name,
                                                    connectors.claude_server_json(app_id, str(py), str(ROOT / "src" / "connectors.py"))], 60, cwd=str(ROOT))
        if code != 0:
            raise RuntimeError("Atlas could not add it (" + ((err or out or "").strip()[:120]) + ").")

    def disconnect_app(self, app_name) -> dict:
        try:
            import connectors
            app_id = self._conn_ids().get(str(app_name or "").lower())
            if not app_id:
                return {"ok": False}
            exe = shutil.which("claude")
            if exe:
                no_window.run_capture([exe, "mcp", "remove", "atlas-" + app_id, "-s", "user"], 60, cwd=str(ROOT))
            connectors.forget(app_id)
            return {"ok": True}
        except Exception as exc:
            _log("disconnect_app failed: " + repr(exc))
            return {"ok": False, "status": "Could not disconnect it."}

    def connections_status(self) -> dict:
        """Which apps Atlas's Claude can use (from `claude mcp list`): {"apps": {name: "connected"|"auth"|"failed"}}.
        Apps linked in the user's Claude account show up as "claude.ai <Name>"; their own MCP servers by their name."""
        exe = shutil.which("claude")
        if exe is None:
            return {"ok": False, "apps": {}, "status": "Claude is not installed on this PC."}
        try:
            out, _err, _code, _reason = no_window.run_capture([exe, "mcp", "list"], 90, cwd=str(ROOT))
            apps = {}
            for ln in (out or "").splitlines():
                m = re.match(r"\s*(?:claude\.ai\s+)?(.+?):\s.*?-\s*(\S+)\s*(.*)$", ln)
                if not m:
                    continue
                state = (m.group(3) or "").lower()
                apps[m.group(1).strip()] = "connected" if "connected" in state and "not" not in state else ("auth" if "auth" in state else "failed")
            try:   # our own direct sign-ins show up as "atlas-<id>"
                import connectors
                for k, v in connectors.APPS.items():
                    st = apps.pop("atlas-" + k, None)
                    if st:
                        apps[v["name"]] = st
            except Exception:
                pass
            return {"ok": True, "apps": apps}
        except Exception as exc:
            _log("connections_status failed: " + repr(exc))
            return {"ok": False, "apps": {}, "status": "Could not check your connections."}

    def connections_open(self, app_name="") -> dict:
        """Open the page where the user links apps to their Claude account (Atlas sees them right after)."""
        try:
            webbrowser.open("https://claude.ai/settings/connectors")
            return {"ok": True}
        except Exception as exc:
            _log("connections_open failed: " + repr(exc))
            return {"ok": False, "status": "Could not open the connections page."}

    def agents_list(self) -> list:
        """The user's own agents first, then the built-in ones."""
        try:
            return _user_agents() + _builtin_agents()
        except Exception as exc:
            _log("agents_list failed: " + repr(exc))
            return []

    def agent_set_model(self, agent_id, model) -> dict:
        """The model an agent starts its chats with (built-in or your own)."""
        try:
            model = str(model or "").strip()[:80]
            aid = str(agent_id or "").strip().lower()
            if not model:
                return {"ok": False}
            if agents_cat.get(aid):
                prefs = _agent_prefs()
                prefs[aid] = dict(prefs.get(aid) or {}, model=model)
                f = CHATS_DIR / "_agent_prefs.json"
                tmp = f.with_name(f.name + ".tmp")
                tmp.write_text(json.dumps(prefs), encoding="utf-8")
                os.replace(tmp, f)
                return {"ok": True, "agent": _agent_get(aid)}
            a = agents_user.update(_agents_file(), aid, {"model": model})
            return {"ok": True, "agent": _agent_get(aid)} if a else {"ok": False}
        except Exception as exc:
            _log("agent_set_model failed: " + repr(exc))
            return {"ok": False}

    def agent_create(self, data) -> dict:
        try:
            a = agents_user.create(_agents_file(), data if isinstance(data, dict) else {},
                                   taken=[x["id"] for x in agents_cat.all_agents()])
            return {"ok": True, "agent": _agent_get(a["id"])}
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:
            _log("agent_create failed: " + repr(exc))
            return {"ok": False, "error": "Could not save the agent."}

    def agent_update(self, agent_id, data) -> dict:
        try:
            a = agents_user.update(_agents_file(), str(agent_id or ""), data if isinstance(data, dict) else {})
            return {"ok": True, "agent": _agent_get(a["id"])} if a else {"ok": False, "error": "Built-in agents cannot be changed."}
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:
            _log("agent_update failed: " + repr(exc))
            return {"ok": False, "error": "Could not save the agent."}

    def agent_delete(self, agent_id) -> dict:
        """Remove a user-made agent. Its old chats stay (as normal chats)."""
        try:
            return {"ok": bool(agents_user.delete(_agents_file(), str(agent_id or "")))}
        except Exception as exc:
            _log("agent_delete failed: " + repr(exc))
            return {"ok": False}

    def agent_bind(self, sid, agent_id) -> dict:
        """Tie a chat to an agent (a new chat with that agent). The chat's next answer uses the agent's instructions."""
        try:
            sid = str(sid)
            a = _agent_get(agent_id)
            if not sid.isalnum() or not a:
                return {"ok": False}
            _side_file(sid, ".agent").write_text(a["id"], encoding="utf-8")
            return {"ok": True, "agent": a}
        except Exception as exc:
            _log("agent_bind failed: " + repr(exc))
            return {"ok": False}

    def chat_agent(self, sid):
        """The agent a chat belongs to, or None."""
        return _chat_agent(sid)

    # ---- voice ----
    def voice_start(self) -> dict:
        try:
            voice_rec.start()
            return {"ok": True}
        except Exception as exc:
            _log("voice_start failed: " + repr(exc))
            return {"ok": False, "status": "No microphone found, or another app is using it."}

    def voice_stop(self) -> dict:
        path = Path(tempfile.gettempdir()) / ("aura_voice_%d.wav" % os.getpid())
        try:
            voice_rec.stop(str(path))
            text = voice_rec.transcribe(str(path))
            return {"ok": True, "text": text}
        except Exception as exc:
            _log("voice_stop failed: " + repr(exc))
            return {"ok": False, "status": "Could not turn your voice into text."}
        finally:
            _unlink(path)

    def voice_level(self) -> int:
        try:
            return voice_rec.level()
        except Exception:
            return 0

    def voice_cancel(self) -> None:
        voice_rec.cancel()

    # ---- scheduled tasks and reminders ----
    def sched_list(self) -> list:
        try:
            out = []
            for it in schedule_store.load(SCHED_FILE):
                out.append({"id": it["id"], "text": it.get("text", ""), "on": bool(it.get("on")), "act": it.get("act"),
                            "mode": it.get("mode"), "desc": schedule_logic.describe(it.get("when"))})
            return out
        except Exception as exc:
            _log("sched_list failed: " + repr(exc))
            return []

    def sched_add(self, spec) -> dict:
        """spec from Settings: text, repeat (once|daily|weekly|every), time "HH:MM", day 0-6, minutes, act, mode."""
        try:
            spec = spec if isinstance(spec, dict) else {}
            rep, hm = spec.get("repeat"), schedule_logic.parse_time(spec.get("time") or "")
            if rep == "every":
                when = {"kind": "every", "minutes": int(spec.get("minutes") or 0)}
                if when["minutes"] < 1:
                    return {"ok": False, "status": "Pick how many minutes."}
            elif rep in ("daily", "weekly") and hm:
                when = {"kind": rep, "time": "%02d:%02d" % hm}
                if rep == "weekly":
                    when["day"] = int(spec.get("day") or 0)
            elif rep == "once" and hm:
                import datetime as _dt
                now = _dt.datetime.now()
                t = now.replace(hour=hm[0], minute=hm[1], second=0, microsecond=0)
                if t <= now:
                    t += _dt.timedelta(days=1)
                when = {"kind": "once", "at": t.timestamp()}
            else:
                return {"ok": False, "status": "Pick a time."}
            i = schedule_store.add(SCHED_FILE, spec.get("text"), when, spec.get("act") or "task", spec.get("mode") or "local")
            return {"ok": bool(i), "status": ("Scheduled: " + schedule_logic.describe(when)) if i else "Write what to do first."}
        except Exception as exc:
            _log("sched_add failed: " + repr(exc))
            return {"ok": False, "status": "Could not schedule that."}

    def sched_remove(self, item_id) -> dict:
        return {"ok": schedule_store.remove(SCHED_FILE, str(item_id))}

    def sched_toggle(self, item_id, on) -> dict:
        changes = {"on": bool(on)}
        if on:
            now = time.time()
            changes["created"], changes["last"] = now, None   # switched back on: start counting from now
            it = next((x for x in schedule_store.load(SCHED_FILE) if x.get("id") == str(item_id)), None)
            when = dict((it or {}).get("when") or {})
            if when.get("kind") == "once" and float(when.get("at") or 0) <= now:   # its time has passed: the next day that time comes round
                import datetime as _dt
                at, cur = _dt.datetime.fromtimestamp(float(when.get("at") or now)), _dt.datetime.now()
                nxt = cur.replace(hour=at.hour, minute=at.minute, second=0, microsecond=0)
                if nxt <= cur:
                    nxt += _dt.timedelta(days=1)
                when["at"] = nxt.timestamp()
                changes["when"] = when
        return {"ok": schedule_store.update(SCHED_FILE, str(item_id), **changes)}

    def _notify(self, title, text) -> None:
        """Card in the window + flashing taskbar button, so a reminder is seen even when Atlas is minimized."""
        try:
            win = getattr(self, "_main_win", None)
            if win:
                win.evaluate_js("window.auraNotify && window.auraNotify(%s, %s)" % (json.dumps(title), json.dumps(text)))
            h = self._main_hwnd()
            if h:
                class FLASHWINFO(ctypes.Structure):
                    _fields_ = [("cbSize", ctypes.c_uint), ("hwnd", ctypes.c_void_p), ("dwFlags", ctypes.c_uint),
                                ("uCount", ctypes.c_uint), ("dwTimeout", ctypes.c_uint)]
                fi = FLASHWINFO(ctypes.sizeof(FLASHWINFO), h, 0x3 | 0xC, 0, 0)  # flash all until the window comes to front
                ctypes.windll.user32.FlashWindowEx(ctypes.byref(fi))
        except Exception as exc:
            _log("notify failed: " + repr(exc))

    def take_screenshot(self) -> dict:
        """The + menu's 'Take a screenshot': the screen Atlas is on, WITHOUT the Atlas window itself
        (it is left out of the capture for that moment, so nothing flickers). JPEG, max 1920 wide."""
        h = None
        try:
            from PIL import ImageGrab
            u = _user32()
            h = self._main_hwnd()
            box = None
            if h:
                u.SetWindowDisplayAffinity(ctypes.c_void_p(h), 0x11)  # WDA_EXCLUDEFROMCAPTURE
                class MONITORINFO(ctypes.Structure):
                    _fields_ = [("cbSize", ctypes.c_ulong), ("rcMonitor", ctypes.c_long * 4),
                                ("rcWork", ctypes.c_long * 4), ("dwFlags", ctypes.c_ulong)]
                u.MonitorFromWindow.restype = ctypes.c_void_p
                mon = u.MonitorFromWindow(ctypes.c_void_p(h), 2)  # MONITOR_DEFAULTTONEAREST
                mi = MONITORINFO()
                mi.cbSize = ctypes.sizeof(MONITORINFO)
                if mon and u.GetMonitorInfoW(ctypes.c_void_p(mon), ctypes.byref(mi)):
                    box = tuple(mi.rcMonitor)
                time.sleep(0.12)
            im = ImageGrab.grab(bbox=box, all_screens=box is not None)
            if im.width > 1920:
                im = im.resize((1920, round(im.height * 1920 / im.width)))
            buf = io.BytesIO()
            im.convert("RGB").save(buf, "JPEG", quality=85)
            return {"ok": True, "media_type": "image/jpeg", "data": base64.b64encode(buf.getvalue()).decode("ascii")}
        except Exception as exc:
            _log("screenshot failed: " + repr(exc))
            return {"ok": False, "status": "Could not take a screenshot."}
        finally:
            if h:
                try:
                    _user32().SetWindowDisplayAffinity(ctypes.c_void_p(h), 0)
                except Exception:
                    pass

    _notify_on = True

    def set_notify(self, on) -> dict:
        """Settings > 'Notify me when Atlas finishes'."""
        Api._notify_on = bool(on)
        return {"ok": True}

    def _work_done(self, sid, reply, error=False) -> None:
        """A chat finished its work. Atlas in the background (minimized / another app in front): a Windows
        notification like Claude's. Atlas in front but showing another chat: a small card in the window.
        Atlas in front on this chat: nothing (you see it already)."""
        if not Api._notify_on:
            return
        try:
            sid = str(sid)
            try:
                title = (_store_load(sid) or {}).get("title") or "Atlas"
            except Exception:
                title = "Atlas"
            if self.is_incognito(sid):   # nothing of an incognito chat goes into Windows' notification list
                title, reply = "Incognito chat", "Atlas finished the task."
            u, h = _user32(), self._main_hwnd()
            in_front = bool(h and u.GetForegroundWindow() == h and not u.IsIconic(h))
            win = getattr(self, "_main_win", None)
            if in_front:
                if win:
                    win.evaluate_js("window.auraDone && window.auraDone(%s, %s, %s)" % (
                        json.dumps(sid), json.dumps(title), json.dumps(bool(error))))
                return
            try:
                from toast_text import snippet
                body = snippet(reply or "")
            except Exception:
                body = " ".join(str(reply or "").split())[:140]
            if error:
                body = "Atlas couldn't finish this one. Open the chat to see what happened."
            _show_toast(sid, title, body or "Atlas finished the task.")
        except Exception as exc:
            _log("work-done notice failed: " + repr(exc))

    def _open_chat_watch(self) -> None:
        """A clicked notification left a chat id in OPEN_CHAT_FILE: bring Atlas to the front on that chat."""
        while True:
            time.sleep(0.4)
            try:
                if not OPEN_CHAT_FILE.exists():
                    continue
                sid = _read_text(OPEN_CHAT_FILE).strip()
                win = getattr(self, "_main_win", None)
                ok = False
                if win and sid.isalnum():
                    try:
                        ok = bool(win.evaluate_js("window.auraOpenChat ? (window.auraOpenChat(%s), 1) : 0" % json.dumps(sid)))
                    except Exception:
                        ok = False
                    if not ok and time.time() - OPEN_CHAT_FILE.stat().st_mtime < 60:
                        continue   # the page is still loading: try again shortly
                    h = self._main_hwnd()
                    if h:
                        u = _user32()
                        if u.IsIconic(h):
                            u.ShowWindow(h, 9)
                        u.SetForegroundWindow(h)
                _unlink(OPEN_CHAT_FILE)
            except Exception as exc:
                _log("open-chat watch: " + repr(exc))
                _unlink(OPEN_CHAT_FILE)

    def _run_scheduled(self, it) -> None:
        text = it.get("text") or ""
        if it.get("act") == "remind":
            self._notify("Reminder", text)
            return
        with _STORE:
            sid = chat_store.new_session(CHATS_DIR)
            chat_store.set_project(CHATS_DIR, sid, "Scheduled")
        if it.get("mode") == "claude" or CLOUD_ONLY:
            r = self.chat_send(sid, text, mode="atlas")
        else:
            r = self.job_start(sid, text, "qwen")   # the free local helper (an unknown mode name used to fall back to Claude)
        _log("scheduled task {} started: {}".format(it.get("id"), r))
        self._notify("Scheduled task started", text + " (see the chat list, project Scheduled)")
        win = getattr(self, "_main_win", None)
        if win:
            win.evaluate_js("window.auraRefreshChats && window.auraRefreshChats()")

    def _scheduler(self) -> None:
        time.sleep(15)
        while True:
            try:
                for it in schedule_store.take_due(SCHED_FILE):
                    self._run_scheduled(it)
            except Exception as exc:
                _log("scheduler failed: " + repr(exc))
            time.sleep(20)

    def memory_list(self) -> list:
        try:
            return memory_store.load(MEMORY_FILE)
        except Exception as exc:
            _log("memory_list failed: " + repr(exc))
            return []

    def memory_add(self, text) -> dict:
        try:
            return {"ok": bool(memory_store.add(MEMORY_FILE, str(text or "")))}
        except Exception as exc:
            _log("memory_add failed: " + repr(exc))
            return {"ok": False}

    def memory_remove(self, item_id) -> dict:
        try:
            return {"ok": memory_store.remove(MEMORY_FILE, str(item_id))}
        except Exception as exc:
            _log("memory_remove failed: " + repr(exc))
            return {"ok": False}

    def memory_clear(self) -> dict:
        try:
            return {"ok": True, "n": memory_store.clear(MEMORY_FILE)}
        except Exception as exc:
            _log("memory_clear failed: " + repr(exc))
            return {"ok": False}

    # ---- Settings > Local models ----
    def engine_state(self) -> dict:
        try:
            s = self._engine.state() if self._engine else {}
            for m in s.get("models") or []:
                m["label"] = _local_label(m["name"])   # the same name as in the model menu
            return s
        except Exception as exc:
            _log("engine_state failed: " + repr(exc))
            return {}

    def engine_search(self, text, start=0, uncensored=False) -> dict:
        """Look for models on Hugging Face (only the typed words are sent)."""
        try:
            return self._engine.search(text, start, uncensored is True) if self._engine else {"rows": [], "error": ""}
        except Exception as exc:
            _log("engine_search failed: " + repr(exc))
            return {"rows": [], "error": "The search did not work. Please try again."}

    def engine_add(self) -> dict:
        """Choose a .gguf model file on this PC and use it from where it is. {} = cancelled."""
        try:
            if not self._engine:
                return {}
            import webview
            kind = getattr(getattr(webview, "FileDialog", None), "OPEN", None) or webview.OPEN_DIALOG
            res = webview.windows[0].create_file_dialog(kind, file_types=("Model files (*.gguf)",))
            if not res:
                return {}
            return {"name": self._engine.link_file(res if isinstance(res, str) else res[0])}
        except local_engine.EngineError as exc:
            return {"error": str(exc)}
        except Exception as exc:
            _log("engine_add failed: " + repr(exc))
            return {"error": "Could not add this file. Please try again."}

    def engine_do(self, what, name="") -> dict:
        """get / stop / remove a model, or 'faster' = the bigger engine files for NVIDIA cards."""
        eng, name = self._engine, str(name)
        try:
            if not eng:
                return {"ok": False}
            if what == "get":
                return {"ok": eng.get_model(name)}
            if what in ("faster", "base"):
                return {"ok": eng.get_pack("cuda" if what == "faster" else "vulkan")}
            if what == "setup":
                return {"ok": eng.setup()}
            if what == "seen":
                eng.fresh = ""
                return {"ok": True}
            if what == "stop":
                eng.cancel(name)
                return {"ok": True}
            if what == "remove":
                return {"ok": eng.remove(name)}
        except Exception as exc:
            _log("engine_do %s failed: %r" % (what, exc))
        return {"ok": False}

    def usage_stats(self) -> dict:
        """This month and all time: tasks done free on this PC vs with Claude (and Claude's API-price cost)."""
        try:
            now = time.time()
            month = usage_meter.totals(USAGE_FILE, usage_meter.month_start(now))
            total = usage_meter.totals(USAGE_FILE)
            if now - usage_meter.month_start(now) < 300:   # once a month: keep a year of history
                usage_meter.trim(USAGE_FILE, now - 400 * 86400)
            return {"month": month, "total": total}
        except Exception as exc:
            _log("usage_stats failed: " + repr(exc))
            return {}

    def set_project(self, sid, name) -> dict:
        try:
            with _STORE:
                return {"ok": True, "name": chat_store.set_project(CHATS_DIR, str(sid), name)}
        except Exception as exc:
            _log("set_project failed: " + repr(exc))
            return {"ok": False}

    def set_pinned(self, sid, on) -> dict:
        """Pin a chat to the top of the list (or unpin it). Does not change its 'last message' time."""
        try:
            with _STORE:
                return {"ok": True, "pinned": chat_meta.set_pinned(CHATS_DIR, str(sid), bool(on))}
        except Exception as exc:
            _log("set_pinned failed: " + repr(exc))
            return {"ok": False}

    def rename_chat(self, sid, title) -> dict:
        try:
            with _STORE:
                return {"ok": True, "title": chat_meta.rename(CHATS_DIR, str(sid), title)}
        except ValueError:
            return {"ok": False, "status": "Type a name for the chat first."}
        except Exception as exc:
            _log("rename_chat failed: " + repr(exc))
            return {"ok": False, "status": "Could not rename the chat."}

    # ---- saved prompts (templates) ----
    def templates_list(self) -> list:
        try:
            return prompt_templates.load(str(TEMPLATES_FILE))
        except Exception as exc:
            _log("templates_list failed: " + repr(exc))
            return []

    def template_add(self, name, text) -> dict:
        try:
            clean = prompt_templates.clean_name(name)
        except ValueError:
            return {"ok": False, "status": "Use a short name with letters or numbers, like: blog-post."}
        try:
            with _TPL_LOCK:
                items = prompt_templates.add(str(TEMPLATES_FILE), clean, text)
            return {"ok": True, "name": clean, "list": items}
        except ValueError:
            return {"ok": False, "status": "The text must not be empty, at most 4000 characters, and you can keep up to 50 templates."}
        except Exception as exc:
            _log("template_add failed: " + repr(exc))
            return {"ok": False, "status": "Could not save the template."}

    def template_remove(self, name) -> dict:
        try:
            with _TPL_LOCK:
                ok = prompt_templates.remove(str(TEMPLATES_FILE), name)
            return {"ok": ok, "list": prompt_templates.load(str(TEMPLATES_FILE))}
        except Exception as exc:
            _log("template_remove failed: " + repr(exc))
            return {"ok": False, "list": []}

    def search_chats(self, query) -> dict:
        """{chat id: snippet} for chats whose messages contain every word of the query."""
        try:
            with _STORE:
                hits = chat_search.search(CHATS_DIR, str(query or "")[:200], limit=200)
            return {k: v for k, v in hits.items() if not _side_file(k, ".incog").exists()}
        except Exception as exc:
            _log("search_chats failed: " + repr(exc))
            return {}

    def _purge_empty(self, keep="") -> None:
        """Chats with no messages are never kept: delete them (except `keep` and anything still working)."""
        try:
            with _STORE:
                empties = chat_store.empty_session_ids(CHATS_DIR)
            if not empties:
                return
            busy = set(self.busy_chats())
            for sid in empties:
                if sid != keep and sid not in busy and not _fresh_agent_chat(sid):
                    self.delete_session(sid)
        except Exception as exc:
            _log("purge_empty failed: " + repr(exc))

    def new_session(self) -> str:
        """A new empty chat. Returns its id, or "" if it could not be created."""
        try:
            self._purge_empty()                  # the empty chat you leave behind is never kept
            self._purge_incog()                  # so is an incognito chat
            with _STORE:
                sid = chat_store.new_session(CHATS_DIR)
            return sid
        except Exception as exc:
            _log("new_session failed: " + repr(exc))
            return ""

    def new_incognito(self) -> str:
        """A chat that is never listed or searchable and is deleted (with its Claude history) once you leave it."""
        try:
            sid = self.new_session()
            if sid:
                _side_file(sid, ".incog").write_text("1", encoding="utf-8")
            return sid
        except Exception as exc:
            _log("new_incognito failed: " + repr(exc))
            return ""

    def is_incognito(self, sid) -> bool:
        return bool(sid) and _side_file(str(sid), ".incog").exists()

    def _purge_incog(self, keep="") -> None:
        """Delete every incognito chat except `keep`."""
        try:
            for f in CHATS_DIR.glob("*.incog"):
                if f.stem != str(keep):
                    if self.delete_session(f.stem) or not (CHATS_DIR / (f.stem + ".json")).exists():
                        _unlink(f)   # the mark stays while the chat is still there (file in use): tried again next time
        except Exception as exc:
            _log("purge_incog failed: " + repr(exc))

    def load_session(self, sid) -> dict:
        try:
            return _store_load(sid)
        except Exception as exc:
            _log("load_session failed: " + repr(exc))
            return {"messages": [], "error": True}

    def open_chat(self, sid) -> dict:
        """A chat's messages plus, if it is still working, its live state (text so far, step lines, phase).
        Taken in one go under the chat's lock, so nothing is shown twice or lost when the answer finishes
        right at this moment. Waiting events of that chat are dropped (the snapshot replaces them)."""
        try:
            sid = str(sid)
            self._purge_incog(keep=sid)   # you left an incognito chat: it is gone
            with self._chats_lock:
                st = self._chats.get(sid)
            with self._jobs_lock:
                job = self._jobs.get(sid)
            for state, kind in ((st, "aura"), (job, "job")):
                if not state:
                    continue
                with state["lock"]:
                    if state.get("busy"):
                        data = _store_load(sid)
                        del state["events"][:]
                        data["run"] = {"kind": kind, "mode": state.get("mode", "claude"),
                                       "elapsed": max(0.0, time.time() - state.get("started", time.time())),
                                       "phase": state.get("phase") or "think",
                                       "items": live_state.snapshot(state["live"])}
                        return data
            data = _store_load(sid)
            data["run"] = None
            return data
        except Exception as exc:
            _log("open_chat failed: " + repr(exc))
            return {"messages": [], "error": True, "run": None}

    _SHELLS = ("bash.exe", "sh.exe", "powershell.exe", "pwsh.exe", "cmd.exe", "zsh.exe")

    def chat_status(self, sid) -> dict:
        """What the status tray above the message box shows for this chat: running background jobs, helper agents,
        the model's to-do list, and the page this chat made."""
        out = {"bg": [], "agents": [], "todos": [], "site": None, "busy": False}
        try:
            sid = str(sid)
            with self._chats_lock:
                st = self._chats.get(sid)
            if st:
                alive = st["proc"].poll() is None
                with st["lock"]:
                    now = time.time()
                    out["busy"] = bool(st.get("busy"))
                    agents = st.get("agents") or {}
                    for tid, t0 in sorted((st.get("bg") or {}).items(), key=lambda kv: kv[1]):
                        if not alive or tid in agents or now - t0 > BG_MAX_SECONDS:
                            continue
                        info = (st.get("bg_info") or {}).get(tid) or {}
                        out["bg"].append({"id": tid, "label": info.get("label") or "Background job", "cmd": info.get("cmd", "")[:300], "secs": int(now - t0)})
                    turn = st.get("started", 0)
                    for tid, ag in sorted(agents.items(), key=lambda kv: kv[1]["t"]):
                        if (not ag["done"] and alive) or ag["t"] >= turn - 1:
                            out["agents"].append({"id": tid, "label": ag["label"], "done": bool(ag["done"] or not alive), "secs": int(now - ag["t"])})
                    out["todos"] = list(st.get("todos") or [])
            site = self._chat_site(sid)
            if site:
                p = Path(site)
                title = ""
                try:   # the page's own title reads better than "chat-site-20261216-162246"
                    with open(p, "r", encoding="utf-8", errors="ignore") as fh:
                        m = re.search(r"<title[^>]*>([^<]{1,80})</title>", fh.read(8000), re.I)
                    title = " ".join(m.group(1).split()) if m else ""
                except OSError:
                    pass
                out["site"] = {"path": str(p), "name": p.name, "folder": p.parent.name, "title": title}
        except Exception as exc:
            _log("chat_status failed: " + repr(exc))
        return out

    def bg_stop(self, sid, tid) -> dict:
        """Stop ONE background job of a chat (the rest of the chat keeps going)."""
        try:
            import proc_tree
            sid, tid = str(sid), str(tid)
            with self._chats_lock:
                st = self._chats.get(sid)
            if not st or tid not in (st.get("bg") or {}):
                return {"ok": False, "status": "That job is not running any more."}
            with st["lock"]:
                helpers = st.get("agents") or {}   # helper agents have no shell of their own
                jobs = sorted([kv for kv in (st.get("bg") or {}).items() if kv[0] not in helpers], key=lambda kv: kv[1])
            root = st["proc"].pid
            tree = proc_tree.descendants(root)
            shell_pids = {d["pid"] for d in tree if d["name"].lower() in self._SHELLS}
            # the topmost shell of each job (a shell started by another shell belongs to that job)
            shells = sorted([d for d in tree if d["pid"] in shell_pids and d["ppid"] not in shell_pids], key=lambda d: d["start"])
            target, free = None, list(shells)
            for jid, jt in jobs:   # pair jobs and shells in the order they started: each job takes the first free shell started with or after it
                pick = next((d for d in free if d["start"] >= jt - 3), None)
                if pick:
                    free.remove(pick)
                if jid == tid:
                    target = pick
                    break
            if not target or not proc_tree.kill_tree(target["pid"]):
                return {"ok": False, "status": "Could not stop that job."}
            with st["lock"]:
                (st.get("bg") or {}).pop(tid, None)
                st.setdefault("bg_done", set()).add(tid)
            _log("chat {}: background job stopped by the user ({})".format(sid, ((st.get("bg_info") or {}).get(tid) or {}).get("label", "")))
            return {"ok": True, "status": "Stopped."}
        except Exception as exc:
            _log("bg_stop failed: " + repr(exc))
            return {"ok": False, "status": "Could not stop that job."}

    def busy_chats(self) -> list:
        """Ids of chats that are working right now (the chat list shows a small indicator on them)."""
        try:
            with self._chats_lock:
                out = [sid for sid, st in self._chats.items() if st.get("busy")]
            with self._jobs_lock:
                out += [sid for sid, j in self._jobs.items() if j.get("busy") and sid not in out]
            return out
        except Exception:
            return []

    def busy_info(self) -> dict:
        """What every working chat is doing right now, for the chat list: {sid: {phase, step, secs, bg}}."""
        out = {}
        try:
            now = time.time()
            for lock, table in ((self._chats_lock, self._chats), (self._jobs_lock, self._jobs)):
                with lock:
                    items = list(table.items())
                for sid, state in items:
                    if not state.get("busy") or sid in out:
                        continue
                    step = ""
                    try:
                        with state["lock"]:
                            for it in reversed(live_state.snapshot(state["live"])):
                                if it.get("k") != "text" and it.get("text"):
                                    step = str(it["text"])[:80]
                                    break
                            bg = len(state.get("bg") or {})
                            phase = state.get("phase") or "think"
                            started = state.get("started", now)
                    except Exception:
                        phase, started, bg = "think", now, 0
                    out[sid] = {"phase": phase, "step": step, "secs": int(max(0.0, now - started)), "bg": bg}
        except Exception as exc:
            _log("busy_info failed: " + repr(exc))
        return out

    def delete_session(self, sid) -> bool:
        try:
            sid = str(sid)
            self._stop_chat(sid)
            self._stop_job(sid, quiet=True)
            with self._chats_lock:
                self._chats.pop(sid, None)
            with self._jobs_lock:
                self._jobs.pop(sid, None)
            with _STORE:
                try:
                    thumbs = _chat_thumbs(chat_store.load_session(CHATS_DIR, sid))
                except Exception:
                    thumbs = []
                ok = chat_store.delete_session(CHATS_DIR, sid)
            if _side_file(sid, ".incog").exists():   # incognito: Claude's own copy of the conversation goes too
                cid = _read_text(_side_file(sid, ".claude")).replace("new:", "").strip()
                if cid and re.fullmatch(r"[0-9a-fA-F-]{36}", cid):
                    _unlink(_claude_project_dir() / (cid + ".jsonl"))
                    shutil.rmtree(_claude_project_dir() / cid, ignore_errors=True)
                ok = ok or not (CHATS_DIR / (sid + ".json")).exists()
            if ok:
                for name in thumbs:   # small copies of the pictures you sent
                    _unlink(CHATS_DIR / "_thumbs" / name)
                if sid.isalnum():
                    shutil.rmtree(UNDO_DIR / sid, ignore_errors=True)
                for ext in (".claude", ".summary", ".site", ".agent", ".incog"):
                    _unlink(_side_file(sid, ext))
            return ok
        except Exception as exc:
            _log("delete_session failed: " + repr(exc))
            return False

    # ---- window buttons (the page draws its own top strip instead of the native title bar) ----
    # ---- settings helpers ----
    def delete_all_sessions(self) -> int:
        """Delete every chat. Returns how many were removed."""
        n = 0
        try:
            for s in self.list_sessions():
                if self.delete_session(s.get("id")):
                    n += 1
            self._purge_empty()
        except Exception as exc:
            _log("delete_all_sessions failed: " + repr(exc))
        return n

    _IMG_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
                 ".webp": "image/webp", ".bmp": "image/bmp"}
    _VID_EXT = {".mp4", ".webm", ".mov", ".m4v", ".mkv"}

    def _resolve_media(self, path):
        """The real picture/video file for a path the assistant wrote (or None). Only inside the user folder, the
        project folder or the temp folder. A slightly wrong folder is fixed by looking for the same file name."""
        raw = str(path or "").strip()
        if raw.lower().startswith("file:///"):
            raw = raw[8:].replace("/", "\\")
        p = Path(raw).expanduser().resolve()
        if p.suffix.lower() not in self._IMG_MIME and p.suffix.lower() not in self._VID_EXT:
            return None
        if not p.is_file():
            home = Path.home()
            found = []
            deadline = time.monotonic() + 1.5   # never block the app: a short, shallow look only
            for folder in (DROP_DIR, ROOT / "chats" / "_dropped", ROOT / "chats", ROOT / "logs", home / "Aura",
                           home / "Desktop", home / "Downloads", home / "Pictures", home / "Videos",
                           home / "Pictures" / "Screenshots", Path(tempfile.gettempdir())):
                if time.monotonic() > deadline:
                    break
                for depth in (0, 1, 2):
                    try:
                        pattern = "/".join(["*"] * depth + [p.name])
                        for cand in folder.glob(pattern):
                            if cand.is_file():
                                found.append(cand)
                    except Exception:
                        pass
                if found:
                    break   # the first folder (in this order) that has it wins
            if not found:
                return None
            p = max(found, key=lambda c: c.stat().st_mtime).resolve()
        allowed = [Path.home().resolve(), ROOT.resolve(), Path(tempfile.gettempdir()).resolve()]
        if not any(p == a or a in p.parents for a in allowed):
            return None
        return p

    def media_info(self, path) -> dict:
        """What the chat needs to show a picture or video card: url (data: for pictures, a local address for
        videos), kind, name, size."""
        try:
            p = self._resolve_media(path)
            if p is None:
                return {"url": ""}
            size = p.stat().st_size
            if p.suffix.lower() in self._VID_EXT:
                return {"url": _media_url(p), "kind": "video", "name": p.name, "size": size, "path": str(p)}
            if size > 20 * 1024 * 1024:
                return {"url": ""}
            return {"url": "data:" + self._IMG_MIME[p.suffix.lower()] + ";base64,"
                    + base64.b64encode(p.read_bytes()).decode("ascii"),
                    "kind": "image", "name": p.name, "size": size, "path": str(p)}
        except Exception as exc:
            _log("media_info failed: " + repr(exc))
            return {"url": ""}

    def chat_picture(self, name) -> dict:
        """A picture you sent earlier in a chat (its small saved copy)."""
        safe = re.sub(r"[^0-9a-z.]", "", str(name or "").lower())
        p = CHATS_DIR / "_thumbs" / safe
        return self.read_image(str(p)) if safe.endswith(".jpg") and p.is_file() else {"url": ""}

    def read_image(self, path) -> dict:
        r = self.media_info(path)
        return {"url": r.get("url", "")} if r.get("kind") == "image" else {"url": ""}

    def copy_media(self, path) -> dict:
        """Put the picture on the clipboard (pastes as a picture) or the video file (pastes as a file)."""
        try:
            p = self._resolve_media(path)
            if p is None:
                return {"ok": False}
            if p.suffix.lower() in self._VID_EXT:
                script = "Set-Clipboard -Path $env:AURA_MEDIA"
            else:
                script = ("Add-Type -AssemblyName System.Windows.Forms,System.Drawing;"
                          "$i=[System.Drawing.Image]::FromFile($env:AURA_MEDIA);"
                          "[System.Windows.Forms.Clipboard]::SetImage($i);$i.Dispose()")
            _o, err, rc, why = no_window.run_capture(
                ["powershell", "-STA", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], 25,
                env=dict(os.environ, AURA_MEDIA=str(p)))
            if rc != 0 or why:
                _log("copy_media failed: " + repr(err)[:200])
            return {"ok": rc == 0 and not why}
        except Exception as exc:
            _log("copy_media failed: " + repr(exc))
            return {"ok": False}

    def list_pictures(self, limit=300) -> list:
        """Pictures Atlas made (~/Atlas/images), newest first, with an address the page can show."""
        try:
            folder = Path.home() / "Atlas" / "images"
            if not folder.is_dir():
                return []
            files = [p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp", ".gif")]
            files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
            return [{"path": str(p), "url": _media_url(p), "name": p.name, "t": p.stat().st_mtime} for p in files[:int(limit)]]
        except Exception as exc:
            _log("list_pictures failed: " + repr(exc))
            return []

    def open_pictures_folder(self) -> dict:
        try:
            folder = Path.home() / "Atlas" / "images"
            folder.mkdir(parents=True, exist_ok=True)
            os.startfile(str(folder))   # noqa: S606
            return {"ok": True}
        except Exception as exc:
            _log("open_pictures_folder failed: " + repr(exc))
            return {"ok": False}

    def open_media(self, path) -> dict:
        """Open the picture/video in the normal Windows app."""
        try:
            p = self._resolve_media(path)
            if p is None:
                return {"ok": False}
            os.startfile(str(p))   # noqa: S606 (a picture/video file the user can see in the chat)
            return {"ok": True}
        except Exception as exc:
            _log("open_media failed: " + repr(exc))
            return {"ok": False}

    def capture_region(self, x, y, w, h, inner_w) -> dict:
        """A picture of a rectangle of the Atlas window (CSS pixels from the page), for the preview's annotations."""
        try:
            import ctypes.wintypes as wt
            from PIL import ImageGrab
            hwnd = self._main_hwnd()
            if not hwnd:
                return {"ok": False}
            u = ctypes.windll.user32
            rc = wt.RECT()
            u.GetClientRect(hwnd, ctypes.byref(rc))
            pt = wt.POINT(0, 0)
            u.ClientToScreen(hwnd, ctypes.byref(pt))
            cw = max(1, rc.right - rc.left)
            k = cw / max(1.0, float(inner_w))          # screen pixels per CSS pixel (works with any display scaling)
            box = (int(pt.x + float(x) * k), int(pt.y + float(y) * k), int(pt.x + (float(x) + float(w)) * k), int(pt.y + (float(y) + float(h)) * k))
            if box[2] - box[0] < 20 or box[3] - box[1] < 20:
                return {"ok": False}
            img = ImageGrab.grab(bbox=box, all_screens=True).convert("RGB")
            if img.width > 1400:
                img = img.resize((1400, max(1, round(img.height * 1400 / img.width))))
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=82)
            return {"ok": True, "media_type": "image/jpeg", "data": base64.b64encode(buf.getvalue()).decode("ascii")}
        except Exception as exc:
            _log("capture_region failed: " + repr(exc))
            return {"ok": False}

    def pick_folder(self) -> dict:
        """The Attach menu's Folder option: a native folder chooser. Returns {path, name} or {} when cancelled."""
        try:
            import webview
            kind = getattr(getattr(webview, "FileDialog", None), "FOLDER", None) or webview.FOLDER_DIALOG
            res = webview.windows[0].create_file_dialog(kind)
            if not res:
                return {}
            path = Path(res if isinstance(res, str) else res[0])
            return {"path": str(path), "name": path.name or str(path)}
        except Exception as exc:
            _log("pick_folder failed: " + repr(exc))
            return {}

    def save_dropped(self, name, data) -> dict:
        """Keep a copy of a dropped file so the assistant can read it. Returns its path."""
        try:
            safe = re.sub(r"[^\w.\- ]", "_", Path(str(name)).name)[:80] or "file"
            raw = base64.b64decode(data)
            if len(raw) > 300 * 1024 * 1024:
                return {"path": ""}
            DROP_DIR.mkdir(parents=True, exist_ok=True)
            out = DROP_DIR / (uuid.uuid4().hex[:8] + "_" + safe)
            out.write_bytes(raw)
            return {"path": str(out)}
        except Exception as exc:
            _log("save_dropped failed: " + repr(exc))
            return {"path": ""}

    def open_chats_folder(self) -> dict:
        try:
            CHATS_DIR.mkdir(parents=True, exist_ok=True)
            os.startfile(str(CHATS_DIR))
            return {"status": "Opened."}
        except Exception as exc:
            _log("open_chats_folder failed: " + repr(exc))
            return {"status": "Could not open the folder."}

    def export_chat(self, sid, fmt="") -> dict:
        """Save one chat as PDF, Word (.docx) or text; the user picks where. fmt "" = the dialog offers all three
        (PDF first) and the kind follows the file ending the user ends up with."""
        try:
            import webview
            data = _store_load(sid)
            if not (data.get("messages") or []):
                return {"status": "This chat is empty."}
            title, parts = _export_parts(data)
            kinds = {"pdf": "PDF document (*.pdf)", "docx": "Word document (*.docx)", "txt": "Text file (*.txt)"}
            fmt = {"word": "docx", "doc": "docx", "text": "txt"}.get(str(fmt or "").lower(), str(fmt or "").lower())
            order = [fmt] + [k for k in kinds if k != fmt] if fmt in kinds else list(kinds)
            safe = re.sub(r'[\\/:*?"<>|]+', "", title).strip()[:40] or "chat"
            dialog_type = getattr(getattr(webview, "FileDialog", None), "SAVE", None) or webview.SAVE_DIALOG
            res = webview.windows[0].create_file_dialog(dialog_type, save_filename="Atlas - " + safe + "." + order[0],
                                                        file_types=tuple(kinds[k] for k in order))
            if not res:
                return {"status": "Cancelled."}
            path = Path(res if isinstance(res, str) else res[0])
            kind = path.suffix.lower().lstrip(".")
            if kind not in kinds:
                kind = order[0]
                path = path.with_name(path.name + "." + kind)
            if kind == "pdf":
                if not _html_to_pdf(_export_html(title, parts), str(path)):
                    return {"status": "Could not make the PDF (Microsoft Edge is needed). Try Word instead."}
            elif kind == "docx":
                path.write_bytes(_export_docx(title, parts))
            else:
                path.write_text("\n".join(who + ":\n" + text + "\n" for who, text in parts), encoding="utf-8")
            return {"status": "Chat saved as " + path.name + ".", "ok": True}
        except PermissionError:
            return {"status": "Could not save there. Is the file open in another program?"}
        except Exception as exc:
            _log("export_chat failed: " + repr(exc))
            return {"status": "Could not save the chat."}

    def add_to_site(self, path, name, data) -> dict:
        """A file dropped on the preview: copy it into the shown website's folder (pictures -> images/, other -> files/)."""
        try:
            site = Path(str(path))
            if not site.is_file():
                return {"ok": False, "status": "Open one of your websites in the preview first."}
            safe = re.sub(r"[^\w.\-]", "_", Path(str(name)).name.replace(" ", "-"))[:80].strip("._") or "file"
            raw = base64.b64decode(data)
            if len(raw) > 300 * 1024 * 1024:
                return {"ok": False, "status": "That file is too big (max 300 MB)."}
            stem, ext = os.path.splitext(safe)
            sub = "images" if ext.lower() in SITE_IMG_EXT else "files"
            folder = site.parent / sub
            folder.mkdir(exist_ok=True)
            out, n = folder / safe, 2
            while out.exists():
                out = folder / ("%s-%d%s" % (stem, n, ext))
                n += 1
            out.write_bytes(raw)
            return {"ok": True, "rel": sub + "/" + out.name, "folder": str(site.parent), "image": sub == "images"}
        except Exception as exc:
            _log("add_to_site failed: " + repr(exc))
            return {"ok": False, "status": "Could not add that file to the website."}

    def delete_site_page(self, path, page) -> dict:
        """Move one page of the website shown in the preview to the Recycle Bin (asked for with the x on its page tab)."""
        try:
            site = Path(str(path))
            folder = (site.parent if site.is_file() else site).resolve()
            rel = str(page or "").replace("\\", "/").strip("/")
            if rel not in _site_pages(folder):
                return {"ok": False, "status": "That page is not part of this website."}
            target = (folder / rel).resolve()
            if folder not in target.parents or not target.is_file() or target.suffix.lower() not in (".html", ".htm"):
                return {"ok": False, "status": "That page can't be deleted."}
            if not _to_recycle_bin(target):
                return {"ok": False, "status": "Could not move that page to the Recycle Bin."}
            left = _site_pages(folder)
            return {"ok": True, "status": "Moved to the Recycle Bin.", "pages": left,
                    "next": str(folder / left[0]) if left else ""}
        except Exception as exc:
            _log("delete_site_page failed: " + repr(exc))
            return {"ok": False, "status": "Could not delete that page."}

    def site_pages(self, path) -> list:
        """The pages of the website shown in the preview (for the page tabs), relative to its folder."""
        try:
            p = Path(str(path))
            return _site_pages(p.parent) if p.is_file() else []
        except Exception as exc:
            _log("site_pages failed: " + repr(exc))
            return []

    def _main_hwnd(self):
        u = _user32()
        if not (self._hwnd and u.IsWindow(self._hwnd)):
            self._hwnd = _find_window("Atlas")
        return self._hwnd

    def win_theme(self, light: bool) -> None:
        """Paint the window's top strip + border in the page's color (light paper or dark)."""
        try:
            hwnd = self._main_hwnd()
            if not hwnd:
                return
            col = 0xF2F5F6 if light else 0x090706   # COLORREF 0x00BBGGRR (#F6F5F2 / #060709)
            dwm = ctypes.windll.dwmapi
            dwm.DwmSetWindowAttribute(hwnd, 35, ctypes.byref(ctypes.c_int(col)), 4)           # caption color
            dwm.DwmSetWindowAttribute(hwnd, 34, ctypes.byref(ctypes.c_uint(0xFFFFFFFE)), 4)   # border: none
        except Exception as exc:
            _log("win_theme failed: " + repr(exc))

    def image_progress(self) -> dict:
        """What the picture maker is doing right now (stage, estimated percent, size, prompt) for the preview card in the chat."""
        try:
            import comfy_cloud
            return comfy_cloud.read_progress(ROOT)
        except Exception as exc:
            _log("image_progress failed: " + repr(exc))
            return {}

    def win_ready(self) -> None:
        """The page has loaded and painted its first (dark) screen: the window may appear now."""
        _REVEAL["ready"] = True
        try:
            _reveal_window(self._main_hwnd(), force=False)
        except Exception as exc:
            _log("win_ready failed: " + repr(exc))

    def spell_check(self, text, mode="word") -> dict:
        """Spelling help from the local helper. mode 'word': up to 5 corrections for one word ([] if it is spelled right);
        mode 'all': the same text with only spelling mistakes fixed."""
        try:
            import requests
            text = str(text or "")[:4000]
            if not text.strip():
                return {"suggestions": [], "text": text}
            if mode == "word":
                ask = ('Is the English word "%s" misspelled? If it is spelled correctly (or is a name, slang or a code word) '
                       'answer exactly []. If it is a typo, answer with a JSON array of up to 5 likely correct words, best '
                       'first. Answer with the JSON array only.' % text.replace('"', ""))
            else:
                ask = ("Fix only the spelling mistakes in this text. Keep the wording, punctuation, line breaks and language "
                       "exactly; do not rephrase. Answer with the corrected text only, nothing else.\n\n" + text)
            url = os.environ.get("OLLAMA_URL", "http://localhost:11434").rstrip("/")
            try:
                model = (ROOT / "model.txt").read_text(encoding="utf-8").strip() or "qwen3.8:27b"
            except OSError:
                model = os.environ.get("AGENT_MODEL") or "qwen3.8:27b"
            body = {"model": model, "stream": False, "think": False,
                    "options": {"temperature": 0, "num_predict": 60 if mode == "word" else 1200},
                    "messages": [{"role": "user", "content": ask}]}
            out = str(requests.post(url + "/api/chat", json=body, timeout=(5, 120)).json().get("message", {}).get("content", "")).strip()
            if mode == "word":
                m = re.search(r"\[.*?\]", out, re.S)
                arr = json.loads(m.group(0)) if m else []
                return {"suggestions": [str(x) for x in arr if str(x).lower() != text.lower()][:5]}
            return {"text": out or text}
        except Exception as exc:
            _log("spell_check failed: " + repr(exc))
            return {"suggestions": [], "text": str(text or "")}

    def clipboard_text(self) -> str:
        """Plain text on the Windows clipboard ('' if none); the page cannot always read it itself."""
        try:
            u = _user32()
            k = ctypes.windll.kernel32
            u.GetClipboardData.restype = ctypes.c_void_p
            k.GlobalLock.restype = ctypes.c_void_p
            k.GlobalLock.argtypes = [ctypes.c_void_p]
            k.GlobalUnlock.argtypes = [ctypes.c_void_p]
            if not u.OpenClipboard(None):
                return ""
            try:
                h = u.GetClipboardData(13)   # CF_UNICODETEXT
                if not h:
                    return ""
                p = k.GlobalLock(h)
                try:
                    return ctypes.wstring_at(p) if p else ""
                finally:
                    k.GlobalUnlock(h)
            finally:
                u.CloseClipboard()
        except Exception as exc:
            _log("clipboard_text failed: " + repr(exc))
            return ""

    def win_resize(self, edge: str) -> None:
        """Resize the window from one edge/corner (n s e w ne nw se sw) while the left button stays down."""
        try:
            from ctypes import wintypes as w
            u = _user32()
            h = self._main_hwnd()
            if not h or u.IsZoomed(h) or edge not in ("n", "s", "e", "w", "ne", "nw", "se", "sw"):
                return
            pt, rc = w.POINT(), w.RECT()
            u.GetCursorPos(ctypes.byref(pt))
            u.GetWindowRect(h, ctypes.byref(rc))
            l0, t0, r0, b0, px, py = rc.left, rc.top, rc.right, rc.bottom, pt.x, pt.y
            scale = max(1.0, (u.GetDpiForSystem() or 96) / 96)
            min_w, min_h = int(760 * scale), int(520 * scale)
            flags = SWP_NOZORDER | SWP_NOACTIVATE
            started, last = time.time(), (px, py)
            while (u.GetAsyncKeyState(VK_LBUTTON) & 0x8000) and time.time() - started < 120:
                u.GetCursorPos(ctypes.byref(pt))
                if (pt.x, pt.y) != last:
                    last = (pt.x, pt.y)
                    dx, dy = pt.x - px, pt.y - py
                    l, t, r, b = l0, t0, r0, b0
                    if "e" in edge: r = max(l0 + min_w, r0 + dx)
                    if "w" in edge: l = min(r0 - min_w, l0 + dx)
                    if "s" in edge: b = max(t0 + min_h, b0 + dy)
                    if "n" in edge: t = min(b0 - min_h, t0 + dy)
                    u.SetWindowPos(h, None, l, t, r - l, b - t, flags)
                time.sleep(0.008)
        except Exception as exc:
            _log("win_resize failed: " + repr(exc))

    def win_drag(self) -> None:
        """Move the window with the mouse while the left button stays down (called when the top strip is pressed)."""
        try:
            from ctypes import wintypes as w
            u = _user32()
            h = self._main_hwnd()
            if not h:
                return
            flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
            pt, rc = w.POINT(), w.RECT()
            u.GetCursorPos(ctypes.byref(pt))
            if u.IsZoomed(h):  # dragging a maximized window first restores it, under the cursor
                u.ShowWindow(h, SW_RESTORE)
                time.sleep(0.05)
                u.GetWindowRect(h, ctypes.byref(rc))
                ox, oy = (rc.right - rc.left) // 2, 16
                u.SetWindowPos(h, None, pt.x - ox, pt.y - oy, 0, 0, flags)
            else:
                u.GetWindowRect(h, ctypes.byref(rc))
                ox, oy = pt.x - rc.left, pt.y - rc.top
            started = time.time()
            last = (pt.x, pt.y)
            while (u.GetAsyncKeyState(VK_LBUTTON) & 0x8000) and time.time() - started < 60:
                u.GetCursorPos(ctypes.byref(pt))
                if (pt.x, pt.y) != last:  # only move when the mouse moved
                    last = (pt.x, pt.y)
                    u.SetWindowPos(h, None, pt.x - ox, pt.y - oy, 0, 0, flags)
                time.sleep(0.008)
        except Exception as exc:
            _log("win_drag failed: " + repr(exc))

    def hotkey_name(self) -> str:
        return _HOTKEY["name"]

    def _hotkey_pressed(self) -> None:
        h = self._main_hwnd()
        if not h:
            return
        u = ctypes.windll.user32
        u.GetForegroundWindow.restype = ctypes.c_void_p
        front = u.GetForegroundWindow()
        if front and int(front) == int(h) and not u.IsIconic(h):
            u.ShowWindow(h, SW_MINIMIZE)
            return
        if u.IsIconic(h):
            u.ShowWindow(h, SW_RESTORE)
        u.ShowWindow(h, SW_SHOW)
        u.SetForegroundWindow(h)
        win = getattr(self, "_main_win", None)
        if win:
            win.evaluate_js("(function(){var i=document.getElementById('input');if(i){i.focus();}})()")

    def win_min(self) -> None:
        try:
            h = self._main_hwnd()
            if h:
                _user32().ShowWindow(h, SW_MINIMIZE)
        except Exception as exc:
            _log("win_min failed: " + repr(exc))

    def win_max(self) -> dict:
        try:
            u = _user32()
            h = self._main_hwnd()
            if not h:
                return {"max": False}
            u.ShowWindow(h, SW_RESTORE if u.IsZoomed(h) else SW_MAXIMIZE)
            return {"max": bool(u.IsZoomed(h))}
        except Exception as exc:
            _log("win_max failed: " + repr(exc))
            return {"max": False}

    def win_is_max(self) -> dict:
        """Is the window maximized right now? (keeps the maximize button icon right after a drag)"""
        try:
            h = self._main_hwnd()
            return {"max": bool(h and _user32().IsZoomed(h))}
        except Exception:
            return {"max": False}

    def win_close(self) -> None:
        """Close Atlas: extra windows first (one that is still being created cannot be closed and used to stop
        the loop before the main window), the main window last; if it still runs after 6 s, end the process."""
        try:
            import webview
            wins = list(webview.windows)
        except Exception as exc:
            _log("win_close failed: " + repr(exc))
            wins = []
        guard = threading.Timer(6.0, self._force_exit)
        guard.daemon = True
        guard.start()
        main_win = next((w for w in wins if getattr(w, "title", "") == "Atlas"), wins[0] if wins else None)
        for win in [w for w in wins if w is not main_win] + ([main_win] if main_win is not None else []):
            try:
                win.destroy()
            except Exception as exc:
                _log("win_close: could not close '{}': {!r}".format(getattr(win, "title", "?"), exc))
        if main_win is None:
            self._force_exit()

    def _force_exit(self):
        _log("closing: window did not close by itself, ending Atlas")
        try:
            self._shutdown()
            self._install_staged()
        finally:
            os._exit(0)

    # ---- websites Atlas builds (shown in the browser pane) ----
    def _site_roots(self):
        home = Path.home()
        return [ROOT / "sites", ROOT / "site", home / "Desktop", home / "Documents", home / "Downloads"]

    def _chat_site(self, sid):
        """The website this chat is about (the last one shown for it), if it still exists."""
        if not str(sid).isalnum():
            return None
        path = _read_text(_side_file(sid, ".site"))
        try:
            return path if path and Path(path).is_file() else None
        except OSError:
            return None

    def remember_site(self, sid, path) -> None:
        """The page tells us which website belongs to which chat, so Polish edits the right one."""
        try:
            if str(sid).isalnum() and Path(str(path)).is_file():
                _side_file(sid, ".site").write_text(str(path), encoding="utf-8")
        except Exception as exc:
            _log("remember_site failed: " + repr(exc))

    def site_check(self, since) -> dict:
        """Did a website file get created or changed since `since` (unix time)? If so, serve it and return its URL."""
        try:
            since = float(since)
            found = [newest_html(self._site_roots(), since, max_depth=3, skip=SITE_SKIP),
                     newest_html([ROOT], since, max_depth=0)]
            found = [f for f in found if f]
            if not found:
                return {"found": False}
            path = max(found, key=lambda f: Path(f).stat().st_mtime)
            return dict(self._serve_site(path), found=True)
        except Exception as exc:
            _log("site_check failed: " + repr(exc))
            return {"found": False}

    def recent_sites(self, limit=6) -> list:
        """The newest websites on this PC (a folder with an index.html), for the browser's start page."""
        try:
            found = []
            for root in self._site_roots()[:2]:        # Atlas's own sites folders
                if not root.is_dir():
                    continue
                for d in root.iterdir():
                    f = d / "index.html"
                    if d.is_dir() and d.name not in SITE_SKIP and f.is_file():
                        found.append(f)
            found.sort(key=lambda f: f.stat().st_mtime, reverse=True)
            out = []
            for f in found[:int(limit)]:
                title = f.parent.name
                try:
                    m = re.search(r"<title[^>]*>([^<]{1,80})</title>", f.read_text(encoding="utf-8", errors="ignore")[:6000], re.I)
                    if m and m.group(1).strip():
                        title = m.group(1).strip()
                except OSError:
                    pass
                out.append({"title": title, "path": str(f), "folder": f.parent.name, "t": f.stat().st_mtime})
            return out
        except Exception as exc:
            _log("recent_sites failed: " + repr(exc))
            return []

    def dev_open(self, url) -> dict:
        """A local dev app (localhost:PORT) for the preview: {proxy: address to load, root: the app's project folder or ''}.
        The proxy adds the comment/pick helper script; the folder is found from the process that listens on that port."""
        try:
            u = urllib.parse.urlparse(str(url))
            port = u.port
            if not port or not ((u.hostname or "") in ("localhost", "127.0.0.1") or (u.hostname or "").endswith(".localhost")):
                return {"proxy": str(url), "root": ""}
            target = "http://127.0.0.1:%d" % port
            with self._srv_lock:
                key = "dev:%d" % port
                srv = self._servers.get(key)
                if srv is None:
                    handler = type("DevProxy%d" % port, (_DevProxyHandler,), {"target": target})
                    srv = _QuietServer(("127.0.0.1", 0), handler)
                    threading.Thread(target=srv.serve_forever, daemon=True).start()
                    self._servers[key] = srv
            path = u.path or "/"
            full = "http://127.0.0.1:%d%s%s" % (srv.server_address[1], path, ("?" + u.query) if u.query else "")
            return {"proxy": full, "root": self._dev_root(port)}
        except Exception as exc:
            _log("dev_open failed: " + repr(exc))
            return {"proxy": str(url), "root": ""}

    _DEV_ROOTS = {}

    def _dev_root(self, port) -> str:
        """The project folder of the app listening on this port (cached): looks at the process and its parents for a path
        that contains node_modules, or a folder with package.json."""
        key = (port, _port_pid(port))   # another program on the same port = another project
        if key in Api._DEV_ROOTS:
            return Api._DEV_ROOTS[key]
        root = ""
        try:
            ps = ("$p=(Get-NetTCPConnection -LocalPort %d -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess;"
                  "$o=@();for($i=0;$i -lt 5 -and $p;$i++){$q=Get-CimInstance Win32_Process -Filter \"ProcessId=$p\";if(-not $q){break};$o+=$q.CommandLine;$p=$q.ParentProcessId};$o -join \"`n\"" % int(port))
            out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=12,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
            for line in out.splitlines():
                m = re.search(r'([A-Za-z]:\\[^"\n]*?)\\node_modules\\', line)
                if m and Path(m.group(1)).is_dir():
                    root = m.group(1)
                    break
            if not root:
                for line in out.splitlines():
                    for m in re.finditer(r'([A-Za-z]:\\[^"\n]+)', line):
                        cand = Path(m.group(1).strip())
                        for c in [cand] + list(cand.parents)[:4]:
                            if c.is_dir() and (c / "package.json").is_file():
                                root = str(c)
                                break
                        if root:
                            break
                    if root:
                        break
        except Exception as exc:
            _log("dev root lookup failed: " + repr(exc))
        if root:   # "not found" is not remembered: the app may still be starting
            Api._DEV_ROOTS[key] = root
        return root

    def my_projects(self, limit=8) -> list:
        """Projects the user works on (for the Overview page): local web apps (like the Iris site) with their folder, whether they are
        running, plus the websites Atlas built. Dev servers come from the app log; their folders are remembered in logs/dev_roots.json."""
        try:
            import socket
            store = ROOT / "logs" / "dev_roots.json"
            try:
                roots = json.loads(store.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                roots = {}
            ports = []
            try:
                lines = (ROOT / "logs" / "aura_app.log").read_text(encoding="utf-8", errors="ignore").splitlines()[-6000:]
            except OSError:
                lines = []
            for ln in reversed(lines):
                m = re.match(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) ui: open request(?: \(kept\))?: https?://(?:localhost|127\.0\.0\.1):(\d+)", ln)
                if m and int(m.group(2)) <= 20000 and m.group(2) not in [x[0] for x in ports]:
                    try:
                        t = time.mktime(time.strptime(m.group(1), "%Y-%m-%d %H:%M:%S"))
                    except ValueError:
                        t = 0
                    ports.append((m.group(2), t))
                if len(ports) >= 10:
                    break
            projects, seen = [], set()

            def add(root, url, running, t, kind, title=""):
                r = Path(root)
                key = str(r).lower()
                if key in seen or not r.is_dir():
                    return
                seen.add(key)
                name, sub = r.name, ""
                pj = r / "package.json"
                try:
                    if pj.is_file():
                        d = json.loads(pj.read_text(encoding="utf-8"))
                        deps = {**(d.get("dependencies") or {}), **(d.get("devDependencies") or {})}
                        sub = "Next.js app" if "next" in deps else "Vite app" if "vite" in deps else "React app" if "react" in deps else "Node project"
                        name = str(d.get("name") or name)
                except (OSError, ValueError):
                    pass
                tail = "/".join(r.parts[-2:])
                name = title or name
                stamp = _site_stamp(str(r), max_depth=3) or t or 0
                projects.append({"name": name, "kind": kind, "sub": (sub + " · " if sub else "") + tail, "path": str(r), "url": url, "running": running, "t": max(stamp, 0)})

            changed = False
            for port, t in ports:
                alive = False
                try:
                    socket.create_connection(("127.0.0.1", int(port)), timeout=0.25).close()
                    alive = True
                except OSError:
                    pass
                root = self._dev_root(int(port)) if alive else ""
                if root:
                    if roots.get(port) != root:
                        roots[port] = root
                        changed = True
                else:
                    root = roots.get(port, "")
                if root:
                    add(root, "http://localhost:%s" % port, alive, t, "app")
            if changed:
                try:
                    store.write_text(json.dumps(roots), encoding="utf-8")
                except OSError:
                    pass
            for st in self.recent_sites(6):
                add(str(Path(st["path"]).parent), "", False, st["t"], "site", st["title"])
            names = [x["name"] for x in projects]
            for x in projects:   # two projects with the same name (a copy of the same app): show the folder too
                if names.count(x["name"]) > 1:
                    x["name"] = "/".join(Path(x["path"]).parts[-2:])
            projects.sort(key=lambda x: (not x["running"], -(x["t"] or 0)))
            return projects[:int(limit)]
        except Exception as exc:
            _log("my_projects failed: " + repr(exc))
            return []

    def recent_previews(self, limit=12) -> list:
        """Websites and local dev servers that were shown in the preview lately (newest first), for the Browser start page.
        Sites are folders under the Atlas sites folders; dev servers (http://localhost:3217 ...) come from the app log."""
        try:
            out = []
            for st in self.recent_sites(20):
                out.append({"kind": "site", "title": st["title"], "path": st["path"], "sub": st["folder"], "t": st["t"]})
            have = {os.path.normcase(o["path"]) for o in out}
            for it in _recent_opened():
                f = Path(str(it["path"]))
                if os.path.normcase(str(f)) in have or not f.is_file():
                    continue
                have.add(os.path.normcase(str(f)))
                title = f.stem
                try:
                    m = re.search(r"<title[^>]*>([^<]{1,80})</title>", f.read_text(encoding="utf-8", errors="ignore")[:6000], re.I)
                    if m and m.group(1).strip():
                        title = m.group(1).strip()
                except OSError:
                    pass
                out.append({"kind": "site", "title": title, "path": str(f), "sub": f.parent.name + " / " + f.name, "t": float(it.get("t") or 0)})
            seen, rows = set(), []
            try:
                lines = (ROOT / "logs" / "aura_app.log").read_text(encoding="utf-8", errors="ignore").splitlines()[-6000:]
            except OSError:
                lines = []
            for ln in reversed(lines):
                m = re.match(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) ui: open request: (https?://(?:localhost|127\.0\.0\.1):(\d+))", ln)
                if not m or m.group(3) in seen:
                    continue
                port = int(m.group(3))
                if port > 20000:                      # random ports of Atlas's own site server are not projects
                    continue
                seen.add(m.group(3))
                try:
                    t = time.mktime(time.strptime(m.group(1), "%Y-%m-%d %H:%M:%S"))
                except ValueError:
                    t = 0
                rows.append((m.group(2), port, t))
                if len(rows) >= 6:
                    break
            import socket
            import requests
            from concurrent.futures import ThreadPoolExecutor

            def probe(row):   # all addresses at once: a dead one no longer makes the list wait
                url, port, t = row
                alive, title = False, ""
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=0.25).close()
                    alive = True
                    r = requests.get(url, timeout=1.2, headers={"User-Agent": BROWSER_UA})
                    mt = re.search(r"<title[^>]*>([^<]{1,80})</title>", r.content[:20000].decode("utf-8", "ignore"), re.I)
                    title = mt.group(1).strip() if mt else ""
                except Exception:
                    pass
                return {"kind": "url", "title": title or ("localhost:%d" % port), "url": url, "sub": "localhost:%d" % port, "alive": alive, "t": t}
            if rows:
                with ThreadPoolExecutor(max_workers=len(rows)) as pool:
                    out.extend(pool.map(probe, rows))
            out.sort(key=lambda r: r.get("t") or 0, reverse=True)
            return out[:int(limit)]
        except Exception as exc:
            _log("recent_previews failed: " + repr(exc))
            return []

    def site_from_url(self, url) -> dict:
        """An address of Atlas's own site server (http://127.0.0.1:PORT/page.html) back to its site, so a page opened by
        a model gets the same tools (name, Code, Annotate) as one opened from the Preview list."""
        try:
            u = urllib.parse.urlparse(str(url))
            with self._srv_lock:   # only look up the folder here: _serve_site takes this lock itself
                folder = next((f for f, srv in self._servers.items() if not str(f).startswith("dev:") and srv.server_address[1] == u.port), None)
            if not folder:
                return {"found": False}
            p = Path(folder) / (urllib.parse.unquote(u.path.lstrip("/")) or "index.html")
            if p.is_dir():
                p = p / "index.html"
            return dict(self._serve_site(str(p)), found=True) if p.is_file() else {"found": False}
        except Exception as exc:
            _log("site_from_url failed: " + repr(exc))
            return {"found": False}

    def open_site(self, path) -> dict:
        """Serve one of the sites above for the preview."""
        try:
            p = Path(str(path)).resolve()
            if not p.is_file() or Path.home().resolve() not in p.parents:
                return {"found": False}
            return dict(self._serve_site(p), found=True)
        except Exception as exc:
            _log("open_site failed: " + repr(exc))
            return {"found": False}

    def _serve_site(self, path) -> dict:
        p = Path(path)
        folder = str(p.parent)
        with self._srv_lock:
            srv = self._servers.get(folder)
            if srv is None:
                handler = functools.partial(_PreviewHandler, directory=folder)
                srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
                threading.Thread(target=srv.serve_forever, daemon=True).start()
                self._servers[folder] = srv
        url = "http://127.0.0.1:%d/%s" % (srv.server_address[1], urllib.parse.quote(p.name))
        stamp = _site_stamp(folder)
        return {"url": url, "name": p.name, "path": str(p), "mtime": p.stat().st_mtime,
                "stamp": stamp, "settled": time.time() - stamp > 1.2}

    def cloud_only(self) -> bool:
        """True on a PC without the local helper: the page then shows only the Atlas mode."""
        return CLOUD_ONLY

    def site_stamp(self, path) -> dict:
        """Newest change time of ANY file of this site (html, css, js, pictures), and whether writing has stopped."""
        try:
            stamp = _site_stamp(str(Path(path).parent))
            return {"stamp": stamp, "settled": time.time() - stamp > 1.2}
        except Exception as exc:
            _log("site_stamp failed: " + repr(exc))
            return {"stamp": 0, "settled": True}

    def open_external(self, path) -> dict:
        """Open the website file in the normal browser."""
        try:
            webbrowser.open(Path(path).as_uri())
            return {"status": "Opened."}
        except Exception as exc:
            _log("open_external failed: " + repr(exc))
            return {"status": "Could not open the browser."}

    # ---- browser pane ----
    def normalize_url(self, text) -> str:
        """Typed text -> a safe web address (or a search)."""
        try:
            return normalize_input(text)
        except Exception as exc:
            _log("normalize_url failed: " + repr(exc))
            return ""

    def frame_check(self, url) -> dict:
        """Does this site allow itself to be shown inside the pane?"""
        try:
            import requests
            u = str(url)
            host = urllib.parse.urlparse(u).hostname or ""
            if host in ("127.0.0.1", "localhost") or host.endswith(".localhost"):
                return {"embeddable": True}
            r = requests.get(u, stream=True, timeout=6, allow_redirects=True, headers={"User-Agent": BROWSER_UA})
            try:
                headers = dict(r.headers)
            finally:
                r.close()
            return {"embeddable": can_embed(headers)}
        except Exception as exc:
            _log("frame_check failed: " + repr(exc))
            return {"embeddable": True}  # cannot tell: just try it

    def open_url(self, url) -> dict:
        """Open a web address in the normal browser."""
        try:
            u = str(url)
            if not u.lower().startswith(("http://", "https://")):
                return {"status": "Not a web address."}
            webbrowser.open(u)
            return {"status": "Opened."}
        except Exception as exc:
            _log("open_url failed: " + repr(exc))
            return {"status": "Could not open the browser."}

    def _media(self, action: str) -> dict:
        """Control the video in the pane: the page handles the embedded YouTube player, the app handles a real browser view."""
        win = getattr(self, "_main_win", None)
        if win is None:
            return self._page_media(action)
        try:
            win.evaluate_js("window.__mres=null;window.auraMediaStart&&window.auraMediaStart(%s)" % json.dumps(action))
            end = time.time() + 9
            d = None
            while time.time() < end:
                r = win.evaluate_js("window.__mres")
                if r:
                    d = json.loads(r)
                    break
                time.sleep(0.25)
            if d is None:
                return {"ok": False, "status": "The page did not answer."}
            if d.get("use") == "overlay":
                return self._page_media(action)
            return d
        except Exception as exc:
            _log("media failed: " + repr(exc))
            return {"ok": False, "status": "I could not reach the video."}

    def _page_media(self, action: str) -> dict:
        """Play / pause / mute the video of the page shown in the Atlas browser view, then read back what it REALLY does now."""
        win = self._ov_win
        if win is None:
            return {"ok": False, "status": "No page is open in the Atlas browser."}
        def js_for(a):
            return (
                "(function(action){var v=document.querySelector('video');"
                "if(!v)return JSON.stringify({ok:false,status:'There is no video on this page.'});"
                "if(action==='pause'){v.pause();}"
                "else if(action==='play'){var p=v.play();if(p&&p.catch)p.catch(function(){});}"
                "else if(action==='toggle'){if(v.paused){var q=v.play();if(q&&q.catch)q.catch(function(){});}else{v.pause();}}"
                "else if(action==='mute'){v.muted=true;}else if(action==='unmute'){v.muted=false;}"
                "else if(action==='click'){var b=document.querySelector('.ytp-large-play-button,.ytp-play-button');if(b)b.click();}"
                "return JSON.stringify({ok:true,paused:v.paused,muted:v.muted,time:Math.round(v.currentTime),"
                "duration:isFinite(v.duration)?Math.round(v.duration):null,title:document.title});})(%s)" % json.dumps(a)
            )

        def run(a):
            raw = win.evaluate_js(js_for(a))
            return json.loads(raw) if raw else {"ok": False, "status": "The page did not answer."}

        try:
            res = run(action)
            if action in ("play", "toggle", "pause", "mute", "unmute", "click"):
                time.sleep(0.9)  # let the player react, then look again
                res = run("status")
                if action == "play" and res.get("ok") and res.get("paused"):  # the site still blocks it: press its own play button
                    run("click")
                    time.sleep(1.2)
                    res = run("status")
            return res
        except Exception as exc:
            _log("page media failed: " + repr(exc))
            return {"ok": False, "status": "I could not reach the video."}

    def open_browser_window(self, url) -> dict:
        """Open a web address in its own Atlas browser window (works with every site)."""
        try:
            import webview
            u = str(url)
            if not u.lower().startswith(("http://", "https://")):
                return {"status": "Not a web address."}
            webview.create_window("Atlas Browser", url=u, width=1200, height=800, min_size=(600, 400),
                                  text_select=True, background_color="#060709")
            return {"status": "Opened."}
        except Exception as exc:
            _log("open_browser_window failed: " + repr(exc))
            return {"status": "Could not open the window."}

    def ui_log(self, msg) -> None:
        """The page reports its own errors here so they land in logs/aura_app.log."""
        _log("ui: " + str(msg)[:600])

    def poll_open(self) -> list:
        """Web addresses the assistant wants shown in the Atlas browser (the page asks regularly).
        Each is {"url", "chat"}: chat = the chat that asked ("" = not known, "-" = no chat at all)."""
        with self._open_lock:
            out, self._open_q = self._open_q, []
        return out

    def _queue_open(self, url, chat="") -> None:
        with self._open_lock:
            self._open_q.append({"url": str(url), "chat": str(chat or "")})
            del self._open_q[:-10]

    # ---- real browser view fastened over the pane (for sites that refuse a normal frame) ----
    def overlay_open(self, url, x, y, w, h) -> dict:
        with self._ov_lock:
            try:
                return self._overlay_open(str(url), int(x), int(y), int(w), int(h))
            except Exception as exc:
                _log("overlay_open failed: " + repr(exc))
                return {"ok": False}

    def _overlay_open(self, url, x, y, w, h) -> dict:
        """Show a real browser view inside the Atlas window at this spot (pixels inside the window)."""
        import webview
        if not url.lower().startswith(("http://", "https://")):
            return {"ok": False}
        u = _user32()
        if self._ov_win is not None and self._ov_hwnd and u.IsWindow(self._ov_hwnd):
            self._ov_win.load_url(url)
        else:
            win = webview.create_window("Atlas Page", url=url, width=900, height=600, x=-3000, y=-3000,
                                        frameless=True, easy_drag=False, text_select=True,
                                        background_color="#060709", focus=False)
            hwnd = _wait_for_window("Atlas Page", 80, 0.1)
            main = self._main_hwnd()
            if not hwnd or not main:
                _log("overlay: could not find windows (view {}, main {})".format(hwnd, main))
                try:
                    win.destroy()
                except Exception:
                    pass
                self._ov_win = self._ov_hwnd = None
                return {"ok": False}
            # Turn it into a borderless child of the main window.
            style = u.GetWindowLongW(hwnd, GWL_STYLE)
            style &= ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX)
            style |= WS_CHILD | WS_CLIPCHILDREN
            u.SetWindowLongW(hwnd, GWL_STYLE, _as_long(style))
            u.SetParent(hwnd, main)
            self._ov_win, self._ov_hwnd = win, hwnd
        u.MoveWindow(self._ov_hwnd, x, y, max(w, 1), max(h, 1), True)
        u.ShowWindow(self._ov_hwnd, SW_SHOW)
        return {"ok": True}

    def overlay_move(self, x, y, w, h) -> dict:
        try:
            hwnd = self._ov_hwnd
            if hwnd:
                u = _user32()
                u.MoveWindow(hwnd, int(x), int(y), max(int(w), 1), max(int(h), 1), True)
                u.ShowWindow(hwnd, SW_SHOW)
            return {"ok": bool(hwnd)}
        except Exception as exc:
            _log("overlay_move failed: " + repr(exc))
            return {"ok": False}

    def overlay_hide(self, stop=False) -> dict:
        try:
            if self._ov_hwnd:
                _user32().ShowWindow(self._ov_hwnd, SW_HIDE)
                if stop and self._ov_win is not None:
                    self._ov_win.load_url("about:blank")  # silence videos and music
            return {"ok": True}
        except Exception as exc:
            _log("overlay_hide failed: " + repr(exc))
            return {"ok": False}

    # ---- one-shot modes: Quick, Local, Big project, Polish ----
    def send_message(self, sid, text, mode="auto", images=None) -> dict:
        """Old all-in-one call (waits for the answer). The page now uses job_start/job_poll instead, so it can
        show live steps and switch chats; this stays for older pages and quick tests."""
        try:
            sid = str(sid)
            if self._chat_working(sid):
                return {"reply": WORKING_ELSEWHERE, "who": "App", "error": True}
            text, images, mode = self._begin_turn(sid, text, mode, images)
            reply, who = self._answer(sid, text, mode, images, None)
            failed = who == "App"
            self._save_answer(sid, reply, who)
            return {"reply": reply, "who": who, "error": failed} if failed else {"reply": reply, "who": who}
        except Exception as exc:
            _log("send_message failed: " + repr(exc))
            return {"reply": INTERNAL_ERROR, "who": "App", "error": True}

    def _begin_turn(self, sid, text, mode, images):
        """Save the user's message; return (prompt with earlier context, pictures, mode)."""
        text = str(text or "")
        images = _valid_pictures(images)
        context = _history(sid)
        _store_add(sid, "user", _user_line(text, images))
        if context and text.strip() and not images:  # with a picture, earlier answers must not get in the way
            text = context + "New request from the user: " + text
        ok_mode = mode in MODES or str(mode).startswith(("or:", "ol:"))
        return text, images, ("claude" if CLOUD_ONLY or not ok_mode else mode)

    def _answer(self, sid, text, mode, images, job):
        """Do the work for one message. Returns (reply, who); who == "App" means a failure message."""
        stop = (lambda: job["stopped"]) if job else None
        if str(mode).startswith("or:"):
            return self._ask_openrouter(text, str(mode)[3:], job, images)
        if str(mode).startswith("ol:"):
            return self._ask_ollama(text, str(mode)[3:], job, images)
        if mode in ("qwen", "auto"):
            if job is not None:
                job["own"] = mode == "qwen"   # Qwen picked as a model: it is shown as itself
            reply = self._ask_local(text, images, job, force_no_think=(mode == "auto"))  # Quick: never thinks
            if job and job["stopped"]:
                return "Stopped.", "Note"
            if mode == "auto" and self._local_failed(reply):
                self._job_event(job, {"t": "step", "kind": "work", "text": "Getting extra help"})
                reply, who = self._one_shot("Qwen could not do this task, do it yourself and follow CLAUDE.md: " + text,
                                            HELPER_MODEL, "Claude", None, CLAUDE_TIMEOUTS["auto"], stop, undo_sid=sid)
            else:
                who = "Qwen"
            if reply.startswith("Error:"):
                return reply[6:].strip() or TRY_AGAIN, "App"
            return reply, who
        if mode == "polish":
            return self._polish(sid, text, stop)
        return self._one_shot(text, AURA_MODEL, "Claude", _claude_session(sid), CLAUDE_TIMEOUTS["claude"], stop, undo_sid=sid)

    def _ask_ollama(self, text, model, job, images=None):
        """One message to another model installed in Ollama. It works through agent.py, so it has every Atlas and PC tool.
        Returns (reply, who)."""
        think = {"max": "high"}.get(_THINK.get("level"), _THINK.get("level") or "medium") if _THINK.get("on", True) else False
        return self._run_model({
            "provider": "ollama", "model": model, "think": think,
            "who": "You are %s, an AI model running on the user's own PC and being used inside the Atlas desktop app. "
                   "If asked who you are, say so." % model.split("/")[-1]}, text, images, job, "Local")

    def _ask_openrouter(self, text, model_id, job, images=None):
        """One message to an OpenRouter model, with every Atlas and PC tool (agent.py). Returns (reply, who).
        Free models share their limits with everyone and are often busy: agent.py then goes on with the next ones of the list
        (the free router first)."""
        if not _read_text(OR_KEY_FILE).strip():
            return "OpenRouter is not set up yet: no key was found on this PC.", "App"
        cat = [m for m in self.model_catalog() if m["id"].startswith("or:")]
        caps = {m["id"][3:]: m for m in cat}
        rest = sorted((m["id"][3:] for m in cat), key=lambda i: (i != "openrouter/free", not caps[i].get("tools")))
        models = []
        for mid in [model_id] + [i for i in rest if i != model_id][:3]:
            cap = caps.get(mid) or {}
            models.append({"id": mid, "label": cap.get("label") or mid, "vision": bool(cap.get("vision")), "tools": cap.get("tools"),
                           "reasoning": _or_reasoning(cap), "who": _who_line(cap).strip()})
        return self._run_model({"provider": "openrouter", "model": model_id, "models": models, "key_file": str(OR_KEY_FILE),
                                "build_mode": not OR_LIVE_FLAG.exists(), "who": "You are an AI model being used inside Atlas, a desktop app."},
                               text, images, job, "OpenRouter")

    def _run_model(self, spec, text, images, job, who):
        """Run a picked model through agent.py and turn its result into (reply, who)."""
        spec["system"] = _agent_note((job or {}).get("sid")) + _incog_note((job or {}).get("sid"))
        box = {}
        reply = self._ask_local(text, images, job, spec=spec, box=box, who=who)
        if reply == "Stopped.":
            return reply, "Note"
        if "final" in box:
            return self._page_reply(box["final"], box, job), who
        said = "\n\n".join(box.get("texts") or []).strip()
        if "fail" in box:
            why = _friendly(box["fail"]) if spec["provider"] == "ollama" else box["fail"]
            if said:   # it broke off in the middle: keep what was written
                return said + "\n\n(It stopped here, so this answer is not complete: " + why + ")", who
            return why, "App"
        return reply[6:].strip() if reply.startswith("Error:") else TRY_AGAIN, "App"

    def _page_reply(self, reply, box, job):
        """A web page in the answer (or in what the model said before its last tool) is saved and shown."""
        if box.get("opened"):   # it opened the page itself: no second copy
            return reply
        for part in [reply] + list(reversed(box.get("texts") or [])):
            if _HTML_BLOCK.search(part):
                self._or_reply(part, (job or {}).get("sid", ""))
                break
        return reply

    def _or_reply(self, reply, sid=""):
        """A complete web page in the answer is saved as a site (ROOT/sites/<time>/index.html): the preview picks the newest site up by itself."""
        try:
            blocks = [b for b in _HTML_BLOCK.findall(reply or "") if re.search(r"<html|<!doctype", b, re.I)]
            if not blocks:
                return reply
            folder = ROOT / "sites" / ("chat-site-" + time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(2))
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "index.html").write_text(blocks[-1].strip() + "\n", encoding="utf-8")
            try:
                self._queue_open(self._serve_site(str(folder / "index.html"))["url"], sid)
            except Exception as exc:
                _log("could not open the page from the answer: " + repr(exc))
            return reply
        except Exception as exc:
            _log("could not save the page from the answer: " + repr(exc))
            return reply

    def model_catalog(self, refresh=False) -> list:
        """The picker list: Claude (your account), this PC, OpenRouter (free while building)."""
        try:
            models = None if refresh else or_models.load_cached(OR_CACHE)
            if models is None:
                key = _read_text(OR_KEY_FILE).strip()
                if key:
                    try:
                        gw = or_gateway.Gateway(key, build_mode=not OR_LIVE_FLAG.exists(), http=or_http.RequestsHttp())
                        models = gw.models(refresh=True)
                        or_models.save_cached(OR_CACHE, models)
                    except Exception as exc:
                        _log("model list failed: " + repr(exc))
                        models = or_models.load_cached(OR_CACHE, 10 ** 9)
            return or_models.build_catalog(models or [], _ollama_models())
        except Exception as exc:
            _log("model_catalog failed: " + repr(exc))
            return or_models.build_catalog([], _ollama_models())

    def _save_said(self, sid, job) -> None:
        """Stopped in the middle of an answer: the part you already saw stays in the chat."""
        acc, who = job.get("said") or ([], "")
        part = "".join(acc).strip()
        if part:
            self._save_answer(sid, part, who)

    @staticmethod
    def _save_answer(sid, reply, who) -> None:
        try:
            _store_add(sid, "assistant", "[" + who + "] " + (reply or "No answer."))
        except KeyError:
            pass  # the chat was deleted meanwhile
        except Exception as exc:
            _log("could not save the answer: " + repr(exc))

    @staticmethod
    def _one_shot(prompt, model, who, extra=None, timeout=1800, stop=None, effort=None, undo_sid=None):
        reply = run_claude(prompt, model, extra, timeout, stop, effort, undo_sid)
        if reply is None:
            return NOT_SET_UP, "App"
        if reply in (NOT_SIGNED_IN, TRY_AGAIN, INTERNAL_ERROR) or reply.startswith("Atlas took too long"):
            return reply, "App"
        if reply == "Stopped.":
            return reply, "Note"
        return reply, who

    @staticmethod
    def _local_failed(reply) -> bool:
        return (not reply or reply.startswith(("Stopped:", "Error", "No answer", "Atlas's local helper is not reachable")))

    # ---- background jobs: the page starts one, polls its events, can leave the chat and come back ----
    def _chat_working(self, sid) -> bool:
        with self._chats_lock:
            st = self._chats.get(sid)
        with self._jobs_lock:
            job = self._jobs.get(sid)
        return bool((st and st.get("busy")) or (job and job.get("busy")))

    def _make_room(self, sid) -> None:
        """'Send now' on a queued message: end the answer in progress RIGHT AWAY without killing the chat's
        process (an interrupt, so its background jobs keep running), or stop a Quick/Local/Polish job.
        Waits up to 8 s until the chat is free."""
        with self._chats_lock:
            st = self._chats.get(sid)
        if st and st.get("busy") and st["proc"].poll() is None:
            try:
                with st["lock"]:
                    st["interrupting"] = True
                st["proc"].stdin.write(json.dumps({"type": "control_request", "request_id": "int-" + uuid.uuid4().hex[:8],
                                                   "request": {"subtype": "interrupt"}}) + "\n")
                st["proc"].stdin.flush()
            except (OSError, ValueError) as exc:
                _log("interrupt failed: " + repr(exc))
        self._stop_job(sid, quiet=True)
        end = time.time() + 8
        while time.time() < end and self._chat_working(sid):
            time.sleep(0.1)

    def job_start(self, sid, text, mode="auto", images=None, now=False) -> dict:
        """Start Quick / Local / Big project / Polish for this chat in the background. Returns {"ok": True}
        at once; the answer arrives through job_poll (and is saved into this chat, whichever chat is open)."""
        try:
            sid = str(sid)
            if not sid.isalnum():
                return {"ok": False, "error": INTERNAL_ERROR}
            if now:
                self._make_room(sid)
            with self._chats_lock:
                st = self._chats.get(sid)
                aura_busy = bool(st and st.get("busy"))
            with self._jobs_lock:
                old = self._jobs.get(sid)
                if aura_busy or (old and old.get("busy")):
                    return {"ok": False, "error": WORKING_ELSEWHERE}
                job = {"busy": True, "stopped": False, "proc": None, "mode": mode, "started": time.time(),
                       "phase": "think", "events": [], "live": [], "lock": threading.Lock()}
                self._jobs[sid] = job
            try:
                text, images, mode = self._begin_turn(sid, text, mode, images)
            except Exception as exc:
                _log("job_start could not save the message: " + repr(exc))
                with self._jobs_lock:
                    if self._jobs.get(sid) is job:
                        del self._jobs[sid]
                return {"ok": False, "error": "This chat could not be saved. Please start a new chat."}
            job["mode"], job["sid"] = mode, sid
            _undo_begin(sid)
            job["phase"] = {"big": "big", "polish": "polish"}.get(mode, "look" if images else "think")
            threading.Thread(target=self._run_job, args=(sid, job, text, mode, images), daemon=True).start()
            return {"ok": True}
        except Exception as exc:
            _log("job_start failed: " + repr(exc))
            return {"ok": False, "error": CANT_START}

    def _run_job(self, sid, job, text, mode, images):
        reply, who = INTERNAL_ERROR, "App"
        try:
            reply, who = self._answer(sid, text, mode, images, job)
            reply = reply or "No answer."
        except Exception as exc:
            _log("job failed: " + repr(exc))
        if job["stopped"]:
            reply, who = "Stopped.", "Note"
        with job["lock"]:  # saving + "done" together, so open_chat never sees one without the other
            if job.get("closed"):  # the app is closing; that was already noted in the chat
                job["busy"] = False
                return
            if job["stopped"]:
                self._save_said(sid, job)
            self._save_answer(sid, reply, who)
            job["busy"] = False
            ev = {"t": "done", "text": reply, "error": who == "App", "note": who == "Note"}
            info = _undo_info(sid)
            if info:
                ev["undo"] = info
            live_state.apply(job["live"], ev)
            live_state.push(job["events"], ev)
        if who != "Note":   # not after Stop
            threading.Thread(target=self._work_done, args=(sid, reply, who == "App"), daemon=True).start()

    def _job_event(self, job, ev) -> None:
        if not job:
            return
        if isinstance(ev.get("text"), str):
            ev["text"] = " ".join(mask_names(ev["text"]).split())[:200]
        for key, lim in (("detail", MAX_DETAIL), ("out", MAX_OUT)):  # Details view: raw command / output
            if isinstance(ev.get(key), str):
                ev[key] = clip_detail(ev[key], lim)
            else:
                ev.pop(key, None)
        with job["lock"]:
            if ev.get("t") == "step" and not ev.get("detail"):  # one tidy line: no filler, no step twice in a row
                text, live = ev.get("text") or "", job["live"]
                if (not text or text.lower().rstrip(".") in FILLER_STEPS
                        or (live and live[-1].get("k") == "chip" and live[-1].get("text") == text)):
                    return
            if ev.get("t") == "phase":
                job["phase"] = ev.get("kind") or "think"
            elif ev.get("t") == "step":
                job["phase"] = ev.get("kind") or "work"
            live_state.apply(job["live"], ev)
            live_state.push(job["events"], ev)

    def job_poll(self, sid) -> list:
        """New events of this chat's job (JSON strings, same shape as chat_poll)."""
        try:
            with self._jobs_lock:
                job = self._jobs.get(str(sid))
            if not job:
                return []
            with job["lock"]:
                out, job["events"] = job["events"], []
            return [json.dumps(e) for e in out]
        except Exception:
            return []

    def job_stop(self, sid) -> bool:
        return self._stop_job(str(sid))

    def _stop_job(self, sid, quiet=False) -> bool:
        try:
            with self._jobs_lock:
                job = self._jobs.get(sid)
            if not job or not job.get("busy"):
                return False
            job["stopped"] = True
            proc = job.get("proc")
            if proc is not None:
                _kill_tree(proc)
            if not quiet:
                _log("job for chat {} stopped by the user".format(sid))
            return True
        except Exception as exc:
            _log("job_stop failed: " + repr(exc))
            return False

    def _ask_local(self, text, images, job=None, force_no_think=False, spec=None, box=None, who="Qwen") -> str:
        """Run the local assistant (agent.py). Failures come back as text starting with 'Error: '.
        Streams its step lines into the job, never runs longer than LOCAL_TIMEOUT, and only one local task
        runs at a time (others wait, and say so).
        spec = another picked model to run there (Ollama or OpenRouter); box gets what it said: texts, final, fail, opened."""
        box = {} if box is None else box
        texts = box.setdefault("texts", [])
        limit = 2 * LOCAL_TIMEOUT if spec else LOCAL_TIMEOUT
        online = bool(spec) and spec.get("provider") == "openrouter"   # does not use this PC's graphics card: never waits
        img_dir, img_args, got_lock = None, [], False
        try:
            if images:
                img_dir = tempfile.mkdtemp(prefix="aura_img_")
                for path in _save_pictures(images, Path(img_dir)):
                    img_args += ["--image", path]
                text = text if spec else ("Look ONLY at the attached picture(s) and answer about them. Do not reuse any earlier answer or "
                        "description; describe what this picture itself shows. " + (text.strip() or "Describe this picture."))
            if len(text) > MAX_ARG_CHARS and not spec:
                return "Error: That message is too long for this mode. Please shorten it, or use Atlas mode."
            if not online and not self._local_lock.acquire(blocking=False):
                self._job_event(job, {"t": "phase", "kind": "wait"})
                waited = time.time()
                while not self._local_lock.acquire(timeout=0.5):
                    if job and job["stopped"]:
                        return "Stopped."
                    if time.time() - waited > 2 * LOCAL_TIMEOUT:
                        return "Error: Atlas's local helper is still busy with another chat. Please try again later."
                self._job_event(job, {"t": "phase", "kind": "look" if images else "think"})
            got_lock = not online
            if job and job["stopped"]:
                return "Stopped."
            env = _clean_env("off" if force_no_think else None)
            env.update(AURA_PROGRESS="1", AGENT_DEADLINE=str(limit - 60), PYTHONUNBUFFERED="1")
            if job and job.get("own"):
                env["AURA_OWN"] = "1"
                env["AGENT_NOTE"] = _agent_note(job.get("sid")) + _incog_note(job.get("sid"))
            if job and job.get("sid"):
                env["AURA_UNDO_PTR"] = str(_undo_ptr(job["sid"]))
                env["ATLAS_CHAT"] = str(job["sid"])   # open_preview.py tells the window which chat asked
                if _incog_note(job["sid"]):
                    env["ATLAS_PRIVATE"] = "1"
                env["ATLAS_LAST_SITE"] = self._chat_site(job["sid"]) or ""
            if job and (spec or job.get("own")):
                job["said"] = ([], who)   # kept when you press Stop

            def on_line(line):
                if line.startswith(PROGRESS_PREFIX):
                    try:
                        ev = json.loads(line[len(PROGRESS_PREFIX):])
                    except ValueError:
                        return
                    if not isinstance(ev, dict):
                        return
                    t = ev.get("t")
                    if t in ("final", "fail"):
                        box[t] = str(ev.get("text") or "")
                        return
                    if t == "text":
                        if box.pop("new_text", False) or not texts:   # the first words since its last tool
                            texts.append("")
                        texts[-1] = str(ev.get("text") or "")
                        if job and job.get("said"):
                            job["said"][0][:] = ["\n\n".join(texts)]
                    elif t in ("tool", "step"):
                        box["new_text"] = True
                        box["tool"] = (ev.get("own") or [""])[0]
                    elif t == "result" and box.get("tool") == "open_preview" and str(ev.get("out") or "").startswith("Opened"):
                        box["opened"] = True
                    if not job:
                        return
                    if t in ("think", "tool", "text"):
                        with job["lock"]:
                            live_state.apply(job["live"], ev)
                            live_state.push(job["events"], ev)
                    elif t in ("step", "phase", "result", "failed"):
                        self._job_event(job, ev)

            def on_start(proc):
                if job:
                    job["proc"] = proc
                    if job["stopped"]:  # Stop was pressed while it was starting
                        _kill_tree(proc)

            out, err, code, reason = no_window.run_capture(
                [CHILD_PY, str(AGENT_PY)] + (["--spec"] if spec else [text]) + img_args, limit, cwd=str(ROOT), env=env,
                input_text=json.dumps(dict(spec, text=text)) if spec else None,
                on_line=on_line if job or spec else None, on_start=on_start,
                should_stop=(lambda: job["stopped"]) if job else None)
            if reason == "stopped":
                return "Stopped."
            if reason == "timeout":
                _log("agent.py stopped after {} s".format(limit))
                return ("Error: Atlas got no answer within {} minutes, so it stopped. The helper PC may be busy; "
                        "try again, or try a smaller request.".format(limit // 60))
            out = "\n".join(ln for ln in (out or "").splitlines()
                            if not STEP_LINE.match(ln) and not ln.startswith(PROGRESS_PREFIX)).strip()
            if not out:
                err = (err or "").strip()
                if err:
                    _log("agent.py stderr (exit {}): {}".format(code, err[-3000:]))
                    return "Error: " + _friendly(err[-6000:])
                if code:
                    _log("agent.py exited with code {} and no output".format(code))
                    return "Error: " + TRY_AGAIN
                return "Done."
            if job and job.get("own") and not code:   # Qwen as itself: its real name stays, a page it wrote is shown
                return self._page_reply(out, box, job)
            return _friendly(out[-6000:]) if code else mask_self(out)
        except Exception as exc:
            _log("agent.py failed: " + repr(exc))
            return "Error: Atlas's local helper could not start."
        finally:
            if got_lock:
                self._local_lock.release()
            if job:
                job["proc"] = None
            if img_dir:
                shutil.rmtree(img_dir, ignore_errors=True)

    def _polish(self, sid, text, stop=None):
        """Polish edits the website of this chat (or else the newest one), even outside the project folder."""
        extra, site_note = [], ""
        try:
            site = self._chat_site(sid) or newest_html(self._site_roots(), time.time() - 7 * 86400,
                                                       max_depth=3, skip=SITE_SKIP)
            if site:
                site_dir = str(Path(site).parent)
                extra = ["--add-dir", site_dir]
                site_note = (
                    " The website to polish (the one from this chat, or else the newest) is in " + site_dir
                    + " (main file: " + site + "). Start your reply with: Polished <the website's folder name>."
                    " If the user does not name another project, polish THAT website. You may edit files inside that"
                    " website folder and nowhere else outside the project folder. Never delete files.")
        except Exception as exc:
            _log("polish: could not find the website folder: " + repr(exc))
        prompt = ("FINAL POLISH, one pass only: " + text + ". Make the project more modern, professional and solid"
                  " (design/UX, structure, error handling, speed, small bugs). Focused edits only inside this folder,"
                  " never delete files, confirm nothing broke, reply in 3-5 lines." + site_note)
        return self._one_shot(prompt, POLISH_MODEL, "Opus", extra, CLAUDE_TIMEOUTS["polish"], stop, "high", undo_sid=sid)  # Polish always thinks

    # ---- updates ----
    def check_update(self) -> dict:
        if TUNER:
            return {"status": "The Tuner updates itself when you close and reopen it.", "newer": False}
        try:
            cfg = _update_config()
            repo = cfg.get("repo", "")
            if not repo or "OWNER" in repo:
                return {"status": "Updates are not set up yet.", "newer": False}
            import requests
            branch = cfg.get("branch", "main")
            if cfg.get("token"):
                url = "https://api.github.com/repos/{}/contents/VERSION?ref={}".format(repo, branch)
            else:  # public repo: plain file links have no strict request limit (the API allows only 60 an hour per home)
                # a changing query keeps GitHub's 5-minute file cache from hiding a brand-new version
                ref = _latest_commit(repo, branch) or branch
                url = "https://raw.githubusercontent.com/{}/{}/VERSION?t={}".format(repo, ref, int(time.time()))
            hdrs = _github_headers(cfg.get("token", ""))
            hdrs["Cache-Control"] = "no-cache"
            resp = requests.get(url, headers=hdrs, timeout=15)
            resp.raise_for_status()
            remote = resp.text.strip()
            if updater.is_newer(remote, _local_version()):
                return {"status": "Update available: v" + remote, "newer": True, "state": "available", "version": remote}
            return {"status": "You are up to date.", "newer": False, "state": "uptodate", "version": _local_version()}
        except Exception as exc:
            _log("check_update failed: " + repr(exc))
            if _is_offline_error(exc):
                return {"status": "Could not check (no internet).", "newer": False, "state": "offline"}
            return {"status": "Could not check for updates right now. Please try again later.", "newer": False,
                    "state": "error"}

    def _seen_file(self) -> Path:
        return ROOT / "logs" / ("reminder_seen_" + ("hermes" if _theme() == "hermes" else "cyberpunk") + ".txt")

    def reminder_seen(self, rid) -> dict:
        """She has read this reminder: remember it on this PC (a file, because the page's own storage is wiped on every start)."""
        try:
            f = self._seen_file()
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(str(rid)[:40], encoding="utf-8")
            return {"ok": True}
        except Exception as exc:
            _log("reminder_seen failed: " + repr(exc))
            return {"ok": False}

    def get_reminder(self) -> dict:
        """The newest reminder meant for this look, unless it was already read on this PC."""
        res = self._get_reminder_raw()
        try:
            if res.get("id") and res["id"] == self._seen_file().read_text(encoding="utf-8").strip():
                return {"id": "", "text": ""}
        except OSError:
            pass
        return res

    def _get_reminder_raw(self) -> dict:
        """A short note from the person who looks after this Atlas (reminder.json in the update repo). Never raises."""
        try:
            cfg = _update_config()
            repo = os.environ.get("AURA_REMINDER_REPO", "").strip() or cfg.get("repo", "")  # a launcher may read reminders from another repo (updates stay as they are)
            if not repo or "OWNER" in repo:
                return {"id": "", "text": ""}
            import requests
            branch = cfg.get("branch", "main")
            ref = _latest_commit(repo, branch) or branch  # an exact commit is never served from an old cache
            cached = getattr(self, "_rem_cache", None)
            if cached and cached[0] == (repo, ref) and ref != branch:
                return cached[1]  # nothing new on GitHub since the last look: no second request
            url = "https://raw.githubusercontent.com/{}/{}/{}?t={}".format(repo, ref, cfg.get("note", "reminder.json"), int(time.time()))
            hdrs = {"Cache-Control": "no-cache"}
            if cfg.get("token"):
                hdrs["Authorization"] = "token " + cfg["token"]
            try:
                resp = _http().get(url, headers=hdrs, timeout=10)
            except requests.exceptions.ConnectionError as exc:
                if isinstance(exc, requests.exceptions.Timeout):
                    raise
                resp = requests.get(url, headers=hdrs, timeout=10)   # stale kept connection: once more on a fresh one
            if resp.status_code != 200:
                return {"id": "", "text": ""}
            data = json.loads(resp.content.decode("utf-8-sig"))
            text = str(data.get("text", "")).strip()[:400]
            look = str(data.get("look", "")).strip().lower()
            mine = "hermes" if _theme() == "hermes" else "cyberpunk"
            if look in ("hermes", "cyberpunk") and look != mine:  # sent to the other app (e.g. the other look on a shared repo)
                return {"id": "", "text": ""}
            res = {"id": str(data.get("id", ""))[:40], "text": text}
            self._rem_cache = ((repo, ref), res)
            return res
        except Exception as exc:
            _log_quiet("get_reminder", "get_reminder failed: " + repr(exc))
            return {"id": "", "text": ""}

    def update_download(self) -> dict:
        """Step 1 of an update: fetch the new version (kept in memory until update_install)."""
        if not self._upd_lock.acquire(blocking=False):
            return {"ok": False, "status": "An update is already running."}
        try:
            cfg = _update_config()
            repo = cfg.get("repo", "")
            if not repo or "OWNER" in repo:
                return {"ok": False, "status": "Updates are not set up on this PC."}
            import requests
            if cfg.get("token"):
                url = "https://api.github.com/repos/{}/zipball/{}".format(repo, cfg.get("branch", "main"))
            else:
                ref = _latest_commit(repo, cfg.get("branch", "main"))
                url = ("https://github.com/{}/archive/{}.zip".format(repo, ref) if ref
                       else "https://github.com/{}/archive/refs/heads/{}.zip".format(repo, cfg.get("branch", "main")))
            resp = requests.get(url, headers=_github_headers(cfg.get("token", "")), timeout=60)
            resp.raise_for_status()
            files = {}
            with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
                for info in zf.infolist():
                    parts = info.filename.split("/", 1)
                    if info.is_dir() or len(parts) < 2 or parts[1] in LOCAL_ONLY \
                            or parts[1].split("/")[0].lower() in ("chats", "logs"):
                        continue  # this PC's own settings and data are never replaced
                    files[parts[1]] = zf.read(info)
            if "app/app.py" not in files and not getattr(sys, "frozen", False):
                _log("update: downloaded archive has no app/app.py ({} files)".format(len(files)))
                return {"ok": False, "status": "The downloaded update looks incomplete. Please try again later."}
            self._upd_files = files
            return {"ok": True}
        except Exception as exc:
            _log("update download failed: " + repr(exc))
            if _is_offline_error(exc):
                return {"ok": False, "status": "Could not download the update (no internet). Check your connection "
                                              "and press Retry."}
            return {"ok": False, "status": "Could not download the update. Please press Retry in a moment."}
        finally:
            self._upd_lock.release()

    def update_stage(self) -> dict:
        """Quiet download of a new version; it is installed when Atlas closes. Never on the PC that publishes
        (it would overwrite work in progress)."""
        if getattr(sys, "frozen", False) or (ROOT / "release" / "publish.json").exists():
            return {"ok": False}
        info = self.check_update()
        if not info.get("newer"):
            return {"ok": False}
        v = info.get("version", "")
        if self._staged != v or not self._upd_files:
            if not self.update_download().get("ok"):
                return {"ok": False}
            self._staged = v
        return {"ok": True, "version": v}

    def _install_staged(self) -> None:
        """On closing: put the quietly downloaded version in place and remember to say so next time."""
        with self._close_lock:
            if not self._staged or self._restarting or not self._upd_files:
                return
            self._staged = ""
            r = self.update_install()
            if r.get("ok"):
                try:
                    (ROOT / "logs" / "updated_to.txt").write_text(r.get("version", ""), encoding="utf-8")
                except OSError as exc:
                    _log("could not note the update: " + repr(exc))

    def update_install(self) -> dict:
        """Step 2: write the downloaded files (chats, logs and this PC's settings are never touched)."""
        if not self._upd_lock.acquire(blocking=False):
            return {"ok": False, "status": "An update is already running."}
        try:
            files, self._upd_files = self._upd_files, None
            if not files:
                return {"ok": False, "status": "Nothing was downloaded yet. Please press Retry."}
            if CLOUD_ONLY:   # this copy keeps its own instructions (no local helper) and never gets the Qwen tools
                files = {k: v for k, v in files.items() if k not in ("CLAUDE.md", "do.bat", "polish.bat")}
            written = updater.apply_update(files, ROOT)
            if "requirements.txt" in written:
                try:
                    res = subprocess.run([CHILD_PY, "-m", "pip", "install", "-q", "--disable-pip-version-check",
                                          "-r", str(ROOT / "requirements.txt")], cwd=str(ROOT), timeout=300,
                                         capture_output=True, **_hidden())
                    if res.returncode != 0:
                        _log("pip after update failed: " + (res.stderr or b"").decode("utf-8", "replace")[-2000:])
                        return {"ok": False, "status": "The new files are in place, but some parts could not be "
                                                      "installed. Check your internet and press Retry."}
                except Exception as exc:
                    _log("pip after update failed: " + repr(exc))
                    return {"ok": False, "status": "The new files are in place, but some parts could not be "
                                                  "installed. Check your internet and press Retry."}
            _log("update installed: {} files, now v{}".format(len(written), _local_version()))
            return {"ok": True, "version": _local_version()}
        except Exception as exc:
            _log("update install failed: " + repr(exc))
            return {"ok": False, "status": "Could not install the update. Atlas is still running; press Retry."}
        finally:
            self._upd_lock.release()

    def do_update(self) -> dict:
        """Old one-call update (download + install), kept for older pages."""
        r = self.update_download()
        if r.get("ok"):
            r = self.update_install()
        return {"status": "Updated. Atlas will restart." if r.get("ok") else r.get("status", "Update failed.")}

    def update_restart(self) -> dict:
        """Step 3: start a fresh Atlas and close this one. The new one first tells us it started fine
        (RESTART_READY), then waits until this process is gone before opening its window. If it does not
        come up, this Atlas keeps running and the page shows the error (no restart loop)."""
        with self._upd_lock:
            if self._restarting:
                return {"ok": True}
            proc = None
            try:
                _unlink(RESTART_READY)
                if getattr(sys, "frozen", False):
                    cmd = [sys.executable]
                else:
                    cmd = [no_window.gui_python(), str(ROOT / "app" / "app.py")]
                cmd += ["--updated", "--wait-pid={}".format(os.getpid())]
                proc = no_window.start_detached(cmd, str(ROOT))
                deadline = time.time() + RESTART_WAIT_SECONDS
                while time.time() < deadline:
                    if _read_text(RESTART_READY):  # (a venv pythonw is a launcher, so its pid is not the app's)
                        break
                    if proc.poll() is not None:
                        raise RuntimeError("new Atlas exited early with code {}".format(proc.returncode))
                    time.sleep(0.2)
                else:
                    raise RuntimeError("new Atlas did not report back in time")
            except Exception as exc:
                _log("restart after update failed: " + repr(exc))
                if proc is not None and proc.poll() is None:
                    _kill_tree(proc)
                _unlink(RESTART_READY)
                return {"ok": False, "status": "Atlas could not restart by itself. It is still running: press Retry, "
                                              "or close Atlas and open it again to finish the update."}
            self._restarting = True
        _log("restarting for the update (new pid {})".format(proc.pid))
        threading.Thread(target=self._exit_for_restart, daemon=True).start()
        return {"ok": True}

    def _exit_for_restart(self):
        """Close everything cleanly so the new Atlas can take over (it waits for this process to end)."""
        time.sleep(0.4)  # let the page receive the answer first
        guard = threading.Timer(8.0, lambda: os._exit(0))  # never hang around if something blocks below
        guard.daemon = True
        guard.start()
        try:
            self._shutdown()
        except Exception as exc:
            _log("shutdown before restart: " + repr(exc))
        try:
            import webview
            for w in list(webview.windows)[::-1]:  # the main window last
                try:
                    w.destroy()
                except Exception:
                    pass
        except Exception as exc:
            _log("closing windows before restart: " + repr(exc))

    def chat_changes(self, sid) -> list:
        """What each turn of this chat changed (for the changes view under its answers)."""
        sid = str(sid or "")
        return undo_journal.chat_turns(UNDO_DIR / sid) if sid.isalnum() else []

    def undo_turn(self, sid, turn="") -> dict:
        """Put back the files one turn changed (turn "" = the newest turn that changed files)."""
        try:
            sid, turn = str(sid), str(turn or "")
            base = UNDO_DIR / sid
            if not sid.isalnum() or not base.is_dir():
                return {"ok": False, "status": "Nothing to undo."}
            if turn:
                if not all(c.isalnum() or c == "_" for c in turn):
                    return {"ok": False, "status": "Nothing to undo."}
                jdir = base / turn
            else:
                cands = [d for d in sorted(base.iterdir(), reverse=True)
                         if d.is_dir() and undo_journal.entries(d) and not undo_journal.is_undone(d)]
                if not cands:
                    return {"ok": False, "status": "Nothing to undo."}
                jdir = cands[0]
            r = undo_journal.undo(jdir)
            if r["already"]:
                return {"ok": False, "status": "Already undone."}
            n = len(r["restored"]) + len(r["removed"])
            if r["errors"]:
                _log("undo errors: " + "; ".join(r["errors"])[:1000])
                return {"ok": n > 0, "status": "Undid {} file(s); {} could not be put back.".format(n, len(r["errors"]))}
            if not n:
                return {"ok": False, "status": "Nothing to undo."}
            return {"ok": True, "status": "Undone: {} file(s) put back.".format(n)}
        except Exception as exc:
            _log("undo failed: " + repr(exc))
            return {"ok": False, "status": "Could not undo."}

    def btw(self, sid, question) -> dict:
        """/btw: a quick side question. The fast model answers it with the chat as background; nothing is saved
        into the chat, no tools that change things are allowed, and work in progress is not disturbed."""
        q = str(question or "").strip()[:2000]
        if not q:
            return {"ok": False, "error": "Type your question after /btw."}
        try:
            context = _history(str(sid)) if str(sid).isalnum() else ""
            prompt = ("SIDE QUESTION. Answer in a few short, plain sentences. Do not run any command, do not change "
                      "any file and do not start any work.\n\n"
                      + (("What was said so far in this chat (for background only):\n" + context + "\n") if context else "")
                      + "Side question: " + q)
            reply = run_claude(prompt, QUICK_MODEL, ["--disallowedTools", "Bash", "PowerShell", "Write", "Edit", "MultiEdit", "NotebookEdit"], 120, None, "off")
            if reply is None:
                return {"ok": False, "error": NOT_SET_UP}
            if reply in (TRY_AGAIN, NOT_SIGNED_IN) or reply.startswith("Atlas took too long"):
                return {"ok": False, "error": reply}
            return {"ok": True, "text": reply}
        except Exception as exc:
            _log("btw failed: " + repr(exc))
            return {"ok": False, "error": TRY_AGAIN}

    def side_ask(self, sid, question, quote="", history=None) -> dict:
        """The side chat (like Claude's): a question about the chat (or a quoted part of it), answered by the fast
        model WITHOUT touching the chat: nothing is saved, nothing is changed, work in progress keeps running.
        history = earlier side turns [{"q": .., "a": ..}] so follow-up questions make sense."""
        q = str(question or "").strip()[:4000]
        if not q:
            return {"ok": False, "error": "Type a question first."}
        try:
            quote = str(quote or "").strip()[:4000]
            turns = []
            for t in (history if isinstance(history, list) else [])[-8:]:
                if isinstance(t, dict) and t.get("q") and t.get("a"):
                    turns.append("User: " + str(t["q"])[:2000] + "\nYou: " + str(t["a"])[:3000])
            context = _history(str(sid)) if str(sid).isalnum() else ""
            prompt = ("SIDE CHAT. You are Atlas answering a side question in a small panel next to the main chat. "
                      "Answer clearly and briefly (short paragraphs or a short list), in the language of the question. "
                      "Do not run any command, do not change any file and do not start any work; if the question "
                      "needs real work, say in one line that it can be sent to the main chat. "
                      "Never mention this panel, tools or how you work.\n\n"
                      + (("The main chat so far (background only):\n" + context + "\n\n") if context else "")
                      + (("The user highlighted this part and is asking about it:\n\"\"\"\n" + quote + "\n\"\"\"\n\n") if quote else "")
                      + (("Earlier in this side chat:\n" + "\n\n".join(turns) + "\n\n") if turns else "")
                      + "Side question: " + q)
            reply = run_claude(prompt, QUICK_MODEL, ["--disallowedTools", "Bash", "PowerShell", "Write", "Edit",
                                                    "MultiEdit", "NotebookEdit"], 180, None, "off")
            if reply is None:
                return {"ok": False, "error": NOT_SET_UP}
            if reply in (TRY_AGAIN, NOT_SIGNED_IN) or reply.startswith("Atlas took too long"):
                return {"ok": False, "error": reply}
            return {"ok": True, "text": reply.strip() or "No answer."}
        except Exception as exc:
            _log("side_ask failed: " + repr(exc))
            return {"ok": False, "error": TRY_AGAIN}

    def set_think(self, level, on=None) -> dict:
        """The page's Effort level plus the Thinking on/off switch (applies from the next message).
        The older look still sends "off" as a level: that means Thinking off."""
        level = str(level or "").lower()
        if level == "off":
            on = False
        elif level in THINK_LEVELS:
            _THINK["level"] = level
        _THINK["on"] = True if on is None else bool(on)
        return {"ok": True, "level": _THINK["level"], "on": _THINK["on"]}

    def update_notice(self) -> str:
        """The version Atlas was just updated to (once, right after the restart), else ''."""
        v, self._updated_to = self._updated_to, ""
        return v

    # ---- Atlas mode: one streaming background process per chat ----
    def _claude_proc(self, sid, mode="claude"):
        """The chat's running process, started if needed. Returns its state dict, or None.
        mode "claude" = Atlas (Sonnet, the Thinking switch applies); "auto" = Quick (Haiku, never thinks).
        Switching between them restarts the process; the same conversation is resumed."""
        model = CLAUDE_MODE_MODELS.get(mode, AURA_MODEL)
        level = "off" if mode == "auto" else _think_level()
        plain = (mode in PLAIN_MODES) and not CLOUD_ONLY   # Atlas mode and the plain models get different instructions: switching restarts
        with self._chats_lock:
            st = self._chats.get(sid)
            if st and st["proc"].poll() is None:
                if (st.get("model") == model and st.get("think") == level and st.get("plain") == plain and st.get("agent") == _read_text(_side_file(sid, ".agent"))) or st.get("busy") or st.get("bg"):
                    # (a background job still runs in it: never restart, that would kill the job)
                    return st
                _kill_tree(st["proc"])  # the mode or Thinking level changed: restart it (the same conversation is resumed)
                self._chats.pop(sid, None)
            exe = shutil.which("claude")
            if not exe:
                _log("claude executable not found on PATH")
                return None
            cmd = ([exe, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
                    "--verbose", "--include-partial-messages", "--permission-mode", "bypassPermissions",
                    "--model", model, "--append-system-prompt", _persona(mode) + _agent_note(sid) + _incog_note(sid),
                    "--disallowedTools", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode",
                    "--settings", UNDO_SETTINGS]
                   + _effort_args(level) + _claude_session(sid))
            penv = _clean_env(level)
            penv["CLAUDE_CODE_ENABLE_TODO_TOOLS"] = "1"   # its own to-do tools (off by default in this mode); the status tray shows the plan
            if TUNER:   # the Tuner = this terminal: CLAUDE.md + the same auto-memory, but no project hooks (they type /clear into windows)
                cmd += ["--setting-sources", "user", "--thinking-display", "summarized"]
            elif plain and not self._plain_basic:   # the model as itself: no project notes, no project hooks, real thinking
                cmd += ["--setting-sources", "user", "--thinking-display", "summarized"]
                penv.update(CLAUDE_CODE_DISABLE_CLAUDE_MDS="1", CLAUDE_CODE_DISABLE_AUTO_MEMORY="1")
            penv["AURA_UNDO_PTR"] = str(_undo_ptr(sid))
            penv["ATLAS_CHAT"] = str(sid)   # open_preview.py tells the window which chat asked
            try:
                proc = subprocess.Popen(
                    cmd, cwd=str(WORK_DIR), env=penv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", **_hidden())
            except OSError as exc:
                _log("could not start chat process: " + repr(exc))
                return None
            st = {"proc": proc, "events": [], "live": [], "lock": threading.Lock(), "stopped": False,
                  "busy": False, "last": time.time(), "started": time.time(), "phase": "think", "mode": mode,
                  "tr": Translator(own=plain), "noise": [], "think": level, "model": model, "plain": plain,
                  "agent": _read_text(_side_file(sid, ".agent"))}
            self._chats[sid] = st
            if not self._reaper_on:
                self._reaper_on = True
                threading.Thread(target=self._reap_idle_chats, daemon=True).start()
        threading.Thread(target=self._read_chat, args=(sid, st), daemon=True).start()
        return st

    @staticmethod
    def _publish(st, events) -> None:
        """Add events to the chat's live picture and waiting queue (caller holds st["lock"])."""
        for ev in events:
            t = ev.get("t")
            if t in ("tool", "step"):
                st["phase"] = ev.get("kind") or "work"
            elif t == "text":
                st["phase"] = "write"
            live_state.apply(st["live"], ev)
            live_state.push(st["events"], ev)
        st["last"] = time.time()

    @staticmethod
    def _bg_track(st, obj, line) -> None:
        """Remember the background commands/helpers Atlas started in this chat until their end notice arrives,
        so queued messages wait for them (caller holds st["lock"]). A turn nobody asked for = Atlas reacting
        to a finished background job; its end also counts as that job's end if no clearer notice came."""
        bg = st.setdefault("bg", {})
        done = st.setdefault("bg_done", set())
        if not isinstance(obj, dict):
            return
        typ, sub = obj.get("type"), str(obj.get("subtype") or "")
        if typ == "assistant":
            for b in (obj.get("message") or {}).get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("id"):
                    inp = b.get("input")
                    inp = inp if isinstance(inp, dict) else {}
                    name = str(b.get("name") or "")
                    if inp.get("run_in_background") is True:
                        bg[b["id"]] = time.time()
                        st.setdefault("bg_info", {})[b["id"]] = {"t": time.time(), "cmd": str(inp.get("command") or ""),
                                                                 "label": str(inp.get("description") or inp.get("command") or "")[:120]}
                    if name in ("Task", "Agent"):   # a helper agent (the status tray shows it)
                        st.setdefault("agents", {})[b["id"]] = {"t": time.time(), "done": False, "bg": inp.get("run_in_background") is True,
                                                                "label": str(inp.get("description") or inp.get("subagent_type") or "Helper")[:120]}
                    if name == "TaskCreate":   # newer to-do tools: one item per call, numbered by Claude
                        st.setdefault("task_new", {})[b["id"]] = {"text": str(inp.get("subject") or "")[:160],
                                                                 "doing": str(inp.get("activeForm") or "")[:160], "status": "pending"}
                    if name == "TaskUpdate" and str(inp.get("taskId") or "") in (st.get("tasks") or {}):
                        tk = st["tasks"][str(inp["taskId"])]
                        if inp.get("status") == "deleted":
                            st["tasks"].pop(str(inp["taskId"]))
                        elif inp.get("status"):
                            tk["status"] = str(inp["status"])
                        if inp.get("subject"):
                            tk["text"] = str(inp["subject"])[:160]
                        if inp.get("activeForm"):
                            tk["doing"] = str(inp["activeForm"])[:160]
                        st["todos"] = list(st["tasks"].values())
                    if name == "TodoWrite" and isinstance(inp.get("todos"), list):   # the model's plan (the status tray shows it)
                        st["todos"] = [{"text": str(t.get("content") or "")[:160], "doing": str(t.get("activeForm") or "")[:160],
                                        "status": str(t.get("status") or "pending")} for t in inp["todos"] if isinstance(t, dict)][:30]
        elif typ == "user" and (st.get("agents") or st.get("task_new")):   # a helper agent that answered is done; a to-do item got its number
            for b in (obj.get("message") or {}).get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_result" and str(b.get("tool_use_id") or "") in (st.get("task_new") or {}):
                    item = st["task_new"].pop(str(b["tool_use_id"]))
                    m = _TASK_NO_RE.search(json.dumps(b.get("content")))
                    tasks = st.setdefault("tasks", {})
                    tasks[m.group(1) if m else str(len(tasks) + 1)] = item
                    st["todos"] = list(tasks.values())
                    continue
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    ag = (st.get("agents") or {}).get(str(b.get("tool_use_id") or ""))
                    if ag and not ag.get("bg"):
                        ag["done"] = True
        ended = []
        if sub == "background_tasks_changed":          # the full list of running jobs (also sent when one STARTS)
            if obj.get("tasks") == [] and bg:
                bg.clear()
                st["bg_seen"] = st["bg_noticed"] = True
        elif typ == "system" and "task" in sub and sub not in ("task_started", "task_progress", "task_updated"):
            if str(obj.get("status") or "") not in ("running", "started", "pending"):
                ended.append(str(obj.get("tool_use_id") or ""))
        elif typ == "user" and "<task-notification>" in line:
            ids = TASK_ID_RE.findall(line)
            ended.extend(ids or [""] * line.count("<task-notification>"))
        for tid in ended:
            ag = (st.get("agents") or {}).get(tid)
            if ag:
                ag["done"] = True
            if tid and tid in done:
                continue
            if tid:
                done.add(tid)
            if tid in bg:
                bg.pop(tid)
            elif bg and not tid:
                bg.pop(min(bg, key=bg.get))
            st["bg_seen"] = st["bg_noticed"] = True
        if not st.get("busy"):
            if typ in ("assistant", "stream_event") or (typ == "system" and sub == "init"):
                if not st.get("auto"):
                    st["auto"], st["bg_seen"] = True, st.pop("bg_noticed", False) or bool(ended)
            elif typ == "result" and st.get("auto"):
                if not st.get("bg_seen") and bg:
                    bg.pop(min(bg, key=bg.get))
                st["auto"] = False
                st["auto_n"] = st.get("auto_n", 0) + 1
        now = time.time()
        for k in [k for k, t0 in bg.items() if now - t0 > BG_MAX_SECONDS]:
            bg.pop(k)

    def _read_chat(self, sid, st):
        """Turn the process output into small events for the page (picked up by chat_poll). The reply is saved
        into THIS chat when the turn ends, whichever chat the page shows."""
        proc, tr, noise = st["proc"], st["tr"], st["noise"]

        def translate(line):
            try:
                events = tr.feed(line) or []
            except Exception as exc:
                _log("chat event error: " + repr(exc))
                return []
            for ev in events:
                if ev.get("t") == "done" and ev.get("error"):
                    raw_text = ev.get("text", "")
                    _log("chat {} answer failed: {}".format(sid, str(raw_text)[:500]))
                    ev["text"] = _friendly(raw_text) or TRY_AGAIN
                elif ev.get("t") == "tool" and ev.get("own"):
                    ev["kind"] = tool_kind_from_line(line) or "work"
                elif ev.get("t") == "tool":
                    try:
                        kind = tool_kind_from_line(line)
                        label = claude_step(line)
                    except Exception:
                        kind, label = None, None
                    ev["kind"] = (label or {}).get("kind") or kind or "work"
                    ev["text"] = (label or {}).get("text") or CHIP_TEXT.get(ev["kind"], "Completed a task")
                    ev["detail"] = claude_detail(line)
            if '"tool_use"' in line:  # internal bookkeeping calls (like loading a tool) are not steps the user cares about
                only_hk, hk_ids = housekeeping_calls(line)
                if hk_ids:
                    st.setdefault("skip_ids", set()).update(hk_ids)
                if only_hk:
                    events = [e for e in events if e.get("t") != "tool"]
            if not events and '"tool_result"' in line:  # what a tool printed (Details view)
                ids = result_tool_ids(line)
                if not (ids and all(i in st.get("skip_ids", ()) for i in ids)):
                    out = claude_result(line)
                    if out:
                        events.append({"t": "result", "out": out})
            return events

        try:
            for raw in proc.stdout:
                line = raw.strip()
                if not line:
                    continue
                obj = None
                if line.startswith("{"):
                    try:
                        obj = json.loads(line)
                    except ValueError:
                        obj = None
                is_result = isinstance(obj, dict) and obj.get("type") == "result"
                reply = tr.saved_text() if is_result else ""   # read before the result line resets it
                events = translate(line)
                if is_result:
                    try:
                        use = obj.get("usage") or {}
                        tok = sum(int(use.get(k) or 0) for k in ("input_tokens", "output_tokens",
                                  "cache_read_input_tokens", "cache_creation_input_tokens"))
                        usage_meter.add(USAGE_FILE, "claude", cost=float(obj.get("total_cost_usd") or 0), tokens=tok)
                    except Exception as exc:
                        _log("usage count failed: " + repr(exc))
                    info = _undo_info(sid)
                    if info:
                        for ev in events:
                            if ev.get("t") == "done":
                                ev["undo"] = info
                with st["lock"]:
                    try:
                        self._bg_track(st, obj, line)
                    except Exception as exc:
                        _log("background job tracking: " + repr(exc))
                    if is_result and st.get("interrupting"):  # ended by 'Send now': keep what was written
                        st["interrupting"] = False
                        if st.get("busy") and not st["stopped"]:
                            if reply:
                                self._save_reply(sid, reply)
                            self._save_answer(sid, "Interrupted to send your next message.", "Note")
                            st["busy"] = False
                            self._publish(st, [{"t": "done", "note": True, "text": "Interrupted to send your next message."}])
                        events = []
                    elif is_result and not st["stopped"]:
                        if reply:
                            self._save_reply(sid, reply)
                        for ev in events:
                            if ev.get("t") == "done" and ev.get("error"):
                                self._save_answer(sid, ev.get("text") or TRY_AGAIN, "App")
                        st["busy"] = False
                        failed = any(ev.get("t") == "done" and ev.get("error") for ev in events)
                        threading.Thread(target=self._work_done, args=(sid, reply, failed), daemon=True).start()
                    if events and not st["stopped"]:
                        self._publish(st, events)
                if is_result:
                    threading.Thread(target=self._maybe_handoff, args=(sid,), daemon=True).start()
                if obj is None and not events:
                    noise.append(line)
                    del noise[:-40]
        except Exception as exc:
            noise.append("reader error: " + repr(exc))
        no_conversation = any("no conversation found" in n.lower() for n in noise)
        too_old = st.get("plain") and not self._plain_basic and any(
            "unknown option" in n.lower() and ("thinking-display" in n or "setting-sources" in n) for n in noise)
        if too_old:
            self._plain_basic = True
        if no_conversation:
            try:  # the saved conversation is gone; the next message starts a fresh one
                _side_file(sid, ".claude").write_text("new:" + str(uuid.uuid4()), encoding="utf-8")
            except OSError:
                pass
        if not st["stopped"]:
            _log("chat process for {} ended (exit {}). Last output:\n{}".format(sid, proc.poll(), "\n".join(noise)))
        retry = None
        with st["lock"]:
            if st["busy"] and not st["stopped"] and (no_conversation or too_old) and st.get("line") and not st.get("retried"):
                st["busy"] = False   # the message goes once more to a fresh conversation (below)
                retry = st["line"]
            elif st["busy"] and not st["stopped"]:  # it died in the middle of an answer: keep what came, say so
                partial = tr.saved_text()
                if partial:
                    self._save_reply(sid, partial)
                login = any(_needs_login(n) for n in noise)
                if login:
                    _start_sign_in()
                msg = NOT_SIGNED_IN if login else "Atlas stopped unexpectedly. Please send your message again."
                self._save_answer(sid, msg, "App")
                st["busy"] = False
                self._publish(st, [{"t": "done", "error": True, "text": msg}])
        if retry:
            self._resend(sid, st, retry)

    def _resend(self, sid, old, line):
        """Send the same message again to a fresh process (once). The page keeps polling this chat and
        simply sees the new process's events."""
        _log("chat {}: saved conversation was gone, sending the message to a fresh one".format(sid))
        st = self._claude_proc(sid, old.get("mode", "claude"))
        err = NOT_SET_UP if st is None else None
        if st is not None:
            try:
                with st["lock"]:
                    del st["events"][:]
                    del st["live"][:]
                    st["busy"], st["stopped"], st["retried"], st["line"] = True, False, True, line
                    st["last"] = time.time()
                    st["started"] = old.get("started", time.time())
                    st["phase"] = "think"
                st["proc"].stdin.write(line)
                st["proc"].stdin.flush()
                return
            except (OSError, ValueError) as exc:
                _log("resend failed: " + repr(exc))
                st["busy"] = False
                err = CANT_START
        target = st if st is not None else old
        with target["lock"]:
            self._save_answer(sid, err, "App")
            self._publish(target, [{"t": "done", "error": True, "text": err}])

    @staticmethod
    def _save_reply(sid, text):
        if not text:
            return
        try:
            _store_add(sid, "assistant", "[Claude] " + text)
        except KeyError:
            pass  # the chat was deleted meanwhile
        except Exception as exc:
            _log("could not save reply: " + repr(exc))

    def _reap_idle_chats(self):
        """Stop background processes of chats nobody used for 20 minutes (they resume on the next message),
        and end an answer that shows no sign of life for AURA_SILENT_SECONDS (so 'busy' never sticks)."""
        while True:
            time.sleep(30)
            try:
                with self._chats_lock:
                    items = list(self._chats.items())
                for sid, st in items:
                    idle = time.time() - st.get("last", time.time())
                    alive = st["proc"].poll() is None
                    if st.get("busy") and idle > AURA_SILENT_SECONDS:
                        _log("chat {} silent for {} minutes while answering: stopping it".format(
                            sid, AURA_SILENT_SECONDS // 60))
                        msg = ("Atlas got no answer for {} minutes, so it stopped. Please try again."
                               .format(AURA_SILENT_SECONDS // 60))
                        with st["lock"]:
                            if st.get("busy"):
                                partial = st["tr"].saved_text()
                                if partial:
                                    self._save_reply(sid, partial)
                                self._save_answer(sid, msg, "App")
                                st["busy"] = False
                                self._publish(st, [{"t": "done", "error": True, "text": msg}])
                            st["stopped"] = True
                        self._stop_chat(sid)
                    elif idle > IDLE_STOP_SECONDS and not st.get("busy") and not st.get("bg") and alive:
                        _log("chat {} idle for 20 minutes: stopping its background process".format(sid))
                        self._stop_chat(sid)
            except Exception as exc:
                _log("idle reaper: " + repr(exc))

    def _maybe_handoff(self, sid):
        """Like the terminal's auto-clear: when this chat gets big, the local assistant writes a summary
        and the chat continues in a fresh conversation that starts from that summary."""
        with self._handoff_lock:
            if sid in self._handoff_busy:
                return
            self._handoff_busy.add(sid)
        try:
            if self.is_incognito(sid):   # no summary and no second transcript of an incognito chat
                return
            with self._chats_lock:
                st = self._chats.get(sid)
            if st and (st.get("bg") or st.get("auto")):   # a background job still runs in this chat: it would be stopped too
                return
            limit = int(os.environ.get("AUTOCLEAR_TOKENS", "100000"))
            f = _side_file(sid, ".claude")
            saved = _read_text(f)
            sess = saved[4:] if saved.startswith("new:") else saved
            if not sess:
                return
            transcript = _claude_project_dir() / (sess + ".jsonl")
            if not transcript.exists():
                return
            tokens = _context_tokens(transcript)
            if tokens < limit:
                return
            _log("chat {} is {} tokens: writing the handoff summary".format(sid, tokens))
            before = transcript.stat().st_mtime
            if not (ROOT / "handoff.py").exists():
                return
            out, err, _code, _reason = no_window.run_capture(
                [CHILD_PY, str(ROOT / "handoff.py"), "--hook", "--print"], 900, cwd=str(ROOT), env=_clean_env(),
                input_text=json.dumps({"transcript_path": str(transcript)}))
            summary = (out or "").strip()
            if not summary:
                _log("handoff gave no summary: " + (err or "")[-500:])
                return
            if transcript.stat().st_mtime != before:  # the chat moved on meanwhile; try again next time
                return
            with self._chats_lock:
                st = self._chats.get(sid)
            if st and (st.get("busy") or st.get("bg") or st.get("auto")):  # new work started meanwhile; do not cut it off
                return
            _side_file(sid, ".summary").write_text(summary, encoding="utf-8")
            self._stop_chat(sid)
            f.write_text("new:" + str(uuid.uuid4()), encoding="utf-8")
            _log("chat {} continues in a fresh conversation from the summary".format(sid))
        except Exception as exc:
            _log("handoff failed: " + repr(exc))
        finally:
            with self._handoff_lock:
                self._handoff_busy.discard(sid)

    def _compose_chat_message(self, sid, text, images):
        """Build the message for the chat process. Returns (content, used_summary)."""
        context = _history(sid, since_tag="Claude")  # only what happened in the other modes since
        if context and text.strip() and not images:
            text = context + "New message from the user: " + text
        carried = _read_text(_side_file(sid, ".summary"))
        if images:
            # Pictures cost many tokens, so the free local assistant can read them too (do.bat --image).
            _prune_old_pictures()
            paths = _save_pictures(images, PICS_DIR)
            if CLOUD_ONLY:
                text = ("The user attached " + str(len(paths)) + " picture(s); you can see them directly (saved at: "
                        + "; ".join(paths) + ").\n\n" + (text or "What is in the picture?"))
            else:
                text = ("The user attached " + str(len(paths)) + " picture(s); you can see them directly. Qwen can also read"
                        " them for free if you want a second look or a detailed description: run do.bat"
                        " \"<your question about it>\" --image <path> (saved at: " + "; ".join(paths) + ").\n\n"
                        + (text or "What is in the picture?"))
        if carried:
            text = ("Summary of this chat so far (Qwen wrote it to save tokens; treat it as your memory):\n" + carried
                    + "\n\nNow the user says:\n" + text)
        if not images:
            return text, bool(carried)
        blocks = [{"type": "image", "source": {"type": "base64", "media_type": im.get("media_type", "image/png"),
                                               "data": im["data"]}} for im in images]
        return blocks + [{"type": "text", "text": text or "What is in this picture?"}], bool(carried)

    def _watch_online(self, sid, st, turn):
        """Without internet the model retries silently for many minutes: say so instead."""
        fails = 0
        while True:
            time.sleep(3)
            if not st.get("busy") or st["stopped"] or st.get("started") != turn or st["proc"].poll() is not None:
                return
            if time.time() - st["last"] < 8:
                fails = 0
                continue
            if _online():
                fails = 0
                time.sleep(12)
                continue
            fails += 1
            if fails < 2:
                continue
            with st["lock"]:
                if not st.get("busy") or st["stopped"] or st.get("started") != turn:
                    return
                partial = st["tr"].saved_text()
                if partial:
                    self._save_reply(sid, partial)
                self._save_answer(sid, NO_INTERNET, "App")
                st["busy"], st["stopped"] = False, True
                self._publish(st, [{"t": "done", "error": True, "text": NO_INTERNET}])
            _kill_tree(st["proc"])
            return

    def chat_send(self, sid, text, images=None, mode="claude", now=False) -> dict:
        sid = str(sid)
        if TUNER:
            mode = "opus"   # the Tuner is always Claude Opus 5.6 working on the real Atlas
        if now:
            self._make_room(sid)
        with self._jobs_lock:
            if sid in self._sending:
                return {"ok": False, "error": WORKING_ELSEWHERE}
            self._sending.add(sid)
        try:
            return self._chat_send(sid, text, images, mode)
        finally:
            with self._jobs_lock:
                self._sending.discard(sid)

    def _chat_send(self, sid, text, images, mode) -> dict:
        try:
            if self._chat_working(sid):
                return {"ok": False, "error": WORKING_ELSEWHERE}
            text = text or ""
            images = _valid_pictures(images)
            content, used_summary = self._compose_chat_message(sid, text, images)
            _undo_begin(sid)
            line = json.dumps({"type": "user", "message": {"role": "user", "content": content}}) + "\n"
            try:
                _store_add(sid, "user", _user_line(text, images))   # first, so the reply always comes after it
            except Exception as exc:
                _log("could not save user message: " + repr(exc))
            st = None
            for attempt in (1, 2):  # one automatic retry: if the process died, start a fresh one
                st = self._claude_proc(sid, mode if mode in CLAUDE_MODE_MODELS and not CLOUD_ONLY else "claude")
                if st is None:
                    self._save_answer(sid, NOT_SET_UP, "App")
                    return {"ok": False, "error": NOT_SET_UP}
                try:
                    with st["lock"]:  # a new turn: nothing left over from the previous one
                        del st["events"][:]
                        del st["live"][:]
                        st["busy"], st["stopped"], st["interrupting"] = True, False, False
                        st["last"] = st["started"] = time.time()
                        st["phase"] = "look" if images else "think"
                        st["line"], st["retried"] = line, False
                    st["proc"].stdin.write(line)
                    st["proc"].stdin.flush()
                    threading.Thread(target=self._watch_online, args=(sid, st, st["started"]), daemon=True).start()
                    break
                except (OSError, ValueError) as exc:
                    _log("chat_send write failed (attempt {}): {}".format(attempt, repr(exc)))
                    st["busy"] = False
                    time.sleep(0.5)  # let the reader collect what the process said before it died
                    self._stop_chat(sid)
            else:
                err = NOT_SIGNED_IN if st and any(_needs_login(n) for n in st.get("noise", [])) else CANT_START
                if err == NOT_SIGNED_IN:
                    _start_sign_in()
                self._save_answer(sid, err, "App")
                return {"ok": False, "error": err}
            if used_summary:
                _unlink(_side_file(sid, ".summary"))
            return {"ok": True}
        except Exception as exc:
            _log("chat_send failed: " + repr(exc))
            return {"ok": False, "error": CANT_START}

    def chat_poll(self, sid) -> list:
        try:
            with self._chats_lock:
                st = self._chats.get(str(sid))
            if not st:
                return []
            with st["lock"]:
                out, st["events"] = st["events"], []
            return [json.dumps(e) for e in out]
        except Exception:
            return []

    def chat_state(self, sid) -> dict:
        """For queued messages: is this chat answering (busy), how many background jobs still run (bg),
        is Atlas reacting to a finished job right now (auto), and how many such reactions happened (turns)."""
        try:
            sid = str(sid)
            with self._chats_lock:
                st = self._chats.get(sid)
            alive = bool(st and st["proc"].poll() is None)
            out = {"busy": self._chat_working(sid), "bg": 0, "auto": False, "turns": 0}
            if st:
                with st["lock"]:
                    now = time.time()
                    out["bg"] = sum(1 for t0 in (st.get("bg") or {}).values() if now - t0 <= BG_MAX_SECONDS) if alive else 0
                    out["auto"] = bool(alive and st.get("auto"))
                    out["turns"] = st.get("auto_n", 0)
            return out
        except Exception as exc:
            _log("chat_state failed: " + repr(exc))
            return {"busy": False, "bg": 0, "auto": False, "turns": 0}

    def chat_stop(self, sid) -> bool:
        """The Stop button: keep what was already written, note that it was stopped, end the process.
        Also stops a Quick/Local/Big/Polish job of this chat."""
        try:
            sid = str(sid)
            with self._chats_lock:
                st = self._chats.get(sid)
            if st:
                with st["lock"]:
                    if st.get("busy"):
                        partial = st["tr"].saved_text()
                        if partial:
                            self._save_reply(sid, partial)
                        self._save_answer(sid, "Stopped.", "Note")
                        st["busy"] = False
                        self._publish(st, [{"t": "done", "note": True, "text": "Stopped."}])
                    st["stopped"] = True
            job = self._stop_job(sid)
            return self._stop_chat(sid) or job
        except Exception as exc:
            _log("chat_stop failed: " + repr(exc))
            return False

    def _stop_chat(self, sid) -> bool:
        """End the chat's background process (nothing is saved). Its state stays until the next message, so
        the page can still collect the last events."""
        try:
            with self._chats_lock:
                st = self._chats.get(str(sid))
            if not st:
                return False
            st["stopped"] = True
            _kill_tree(st["proc"])
            return True
        except Exception as exc:
            _log("stopping chat process failed: " + repr(exc))
            return False

    # What the page must still know after a restart (its own browser storage is wiped every time): model per chat, folded work
    _UI_KEYS = ("modes", "work", "who")

    def ui_get(self, key) -> dict:
        try:
            if key in self._UI_KEYS:
                v = json.loads(_read_text(CHATS_DIR / "_ui" / (key + ".json")) or "{}")
                if key == "work" and isinstance(v, dict):   # work steps of chats that are gone are not kept
                    left = {k: x for k, x in v.items() if (CHATS_DIR / (k + ".json")).exists() and not self.is_incognito(k)}
                    if len(left) != len(v):
                        v = left
                        self.ui_set("work", v)
                return v if isinstance(v, dict) else {}
        except Exception as exc:
            _log("ui_get failed: " + repr(exc))
        return {}

    def ui_set(self, key, value) -> None:
        try:
            if key not in self._UI_KEYS or not isinstance(value, dict):
                return
            with _STORE:
                folder = CHATS_DIR / "_ui"
                folder.mkdir(parents=True, exist_ok=True)
                tmp = folder / (key + ".tmp")
                tmp.write_text(json.dumps(value), encoding="utf-8")
                os.replace(tmp, folder / (key + ".json"))
        except Exception as exc:
            _log("ui_set failed: " + repr(exc))

    def chat_save(self, sid, text) -> None:
        """Older pages saved the part shown before Stop themselves; chat_stop does that now."""
        try:
            with self._chats_lock:
                st = self._chats.get(str(sid))
            if st is None:
                self._save_reply(str(sid), str(text or ""))
        except Exception as exc:
            _log("chat_save failed: " + repr(exc))

    def _shutdown(self):
        """The window closed: stop every helper this app started."""
        if self._engine:
            self._engine.stop()
        with self._chats_lock:
            sids = list(self._chats)
        closed = "Atlas was closed before this answer was finished."
        for sid in sids:
            st = self._chats.get(sid)
            if st:
                with st["lock"]:  # closed in the middle of an answer: keep what was written
                    if st.get("busy") and not st["stopped"]:
                        partial = st["tr"].saved_text()
                        if partial:
                            self._save_reply(sid, partial)
                        self._save_answer(sid, closed, "Note")
                        st["busy"] = False
                    st["stopped"] = True
            self._stop_chat(sid)
        with self._jobs_lock:
            jobs = list(self._jobs.items())
        for sid, job in jobs:
            with job["lock"]:
                if job.get("busy"):
                    job["closed"] = True
                    self._save_said(sid, job)
                    self._save_answer(sid, closed, "Note")
            self._stop_job(sid, quiet=True)
        self.term_restart()
        self._purge_incog()   # incognito chats never outlive Atlas
        with self._srv_lock:  # website previews: free their ports
            servers, self._servers = list(self._servers.values()), {}
        srv, self._ctl_srv = self._ctl_srv, None
        if srv is not None:  # control door: close it and remove its file so no helper knocks on a dead door
            servers.append(srv)
            try:
                if json.loads(_read_text(CTL_FILE) or "{}").get("port") == srv.server_address[1]:
                    _unlink(CTL_FILE)
            except Exception:
                pass
        for s in servers:
            try:
                s.shutdown()
                s.server_close()
            except Exception:
                pass

    # ---- preview: view and edit a site's source files ----
    _CODE_EXT = (".html", ".htm", ".css", ".scss", ".js", ".mjs", ".jsx", ".ts", ".tsx", ".vue", ".json", ".svg", ".md", ".txt", ".xml")

    @staticmethod
    def _site_file(site_path, rel):
        """The real path of one editable file inside the site's folder, or None if it is not allowed."""
        base = Path(str(site_path)).resolve()
        if not base.is_dir():
            base = base.parent
        if Path.home().resolve() not in base.parents:
            return None
        f = (base / str(rel)).resolve()
        if base not in f.parents or f.suffix.lower() not in Api._CODE_EXT:
            return None
        return f

    def site_files(self, site_path) -> list:
        """Editable source files of a site or project (relative paths): pages first, then styles and scripts."""
        try:
            base = Path(str(site_path)).resolve()
            if not base.is_dir():
                base = base.parent
            if Path.home().resolve() not in base.parents:
                return []
            skip = {d.lower() for d in SITE_SKIP} | {"dist", "build", "out", "coverage", "public", "__pycache__", "venv", ".venv"}
            out = []
            for cur, dirs, files in os.walk(base):
                rel_dir = Path(cur).relative_to(base)
                dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in skip]
                if len(rel_dir.parts) >= 6:
                    dirs[:] = []
                for fn in files:
                    f = Path(cur) / fn
                    if f.suffix.lower() in Api._CODE_EXT and not fn.startswith(".") and fn != "package-lock.json":
                        try:
                            if f.stat().st_size <= 2_000_000:
                                out.append((rel_dir / fn).as_posix())
                        except OSError:
                            continue
                if len(out) >= 400:
                    break
            order = {".html": 0, ".htm": 0, ".tsx": 1, ".jsx": 1, ".vue": 1, ".css": 2, ".scss": 2, ".ts": 3, ".js": 3}
            out.sort(key=lambda r: (order.get(Path(r).suffix.lower(), 4), r.count("/"), r.lower()))
            return out
        except Exception as exc:
            _log("site_files failed: " + repr(exc))
            return []

    def site_read(self, site_path, rel) -> dict:
        try:
            f = self._site_file(site_path, rel)
            if f is None or not f.is_file():
                return {"ok": False, "error": "That file is not available."}
            if f.stat().st_size > 2_000_000:
                return {"ok": False, "error": "That file is too big to edit here."}
            mtime = f.stat().st_mtime
            try:
                text = f.read_bytes().decode("utf-8-sig")
            except UnicodeDecodeError:   # saving it back would damage its special letters
                return {"ok": False, "error": "This file uses an old text format, so it cannot be edited here."}
            return {"ok": True, "text": text, "mtime": mtime}
        except Exception as exc:
            _log("site_read failed: " + repr(exc))
            return {"ok": False, "error": "Could not read the file."}

    def site_write(self, site_path, rel, text, mtime=None) -> dict:
        """Save an edit made in the preview's Code view (the old version is kept in logs/edit_backups).
        mtime = the file's time when it was opened: a file changed since then is not overwritten ({"changed": True})."""
        try:
            f = self._site_file(site_path, rel)
            if f is None or not f.is_file():
                return {"ok": False, "error": "That file is not available."}
            text = str(text)
            if len(text) > 2_000_000:
                return {"ok": False, "error": "That file is too big."}
            try:
                bdir = ROOT / "logs" / "edit_backups"
                bdir.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, bdir / (time.strftime("%Y%m%d-%H%M%S-") + f.name))
            except OSError:
                pass
            if mtime is not None and abs(f.stat().st_mtime - float(mtime)) > 0.001:
                return {"ok": False, "changed": True, "error": "The file was changed while you were editing."}
            old = f.read_bytes()
            text = text.replace("\r\n", "\n")
            if old.count(b"\r\n") * 2 > old.count(b"\n"):   # keep the file's own line endings (the page only knows \n)
                text = text.replace("\n", "\r\n")
            data = (b"\xef\xbb\xbf" if old.startswith(b"\xef\xbb\xbf") else b"") + text.encode("utf-8")
            tmp = f.with_name(f.name + ".atlas-tmp")
            try:
                tmp.write_bytes(data)
                os.replace(tmp, f)   # never a half-written file
            finally:
                _unlink(tmp)
            return {"ok": True, "mtime": f.stat().st_mtime}
        except Exception as exc:
            _log("site_write failed: " + repr(exc))
            return {"ok": False, "error": "Could not save the file."}

    # ---- workspace pane: Files and Terminal tabs ----
    def files_list(self, path="") -> dict:
        """Folder contents for the Files tab. Stays inside the user's own folder (default: the Atlas folder)."""
        try:
            home = Path.home().resolve()
            p = Path(str(path)) if path else ROOT
            try:
                p = p.resolve()
            except Exception:
                p = ROOT
            if not p.is_dir():
                p = p.parent if p.parent.is_dir() else ROOT
            if home not in (p, *p.parents):
                p = ROOT
            rows = []
            for e in p.iterdir():
                n = e.name
                if n.lower() in _HIDE_DIRS or n.startswith("."):
                    continue
                try:
                    st = e.stat()
                    d = e.is_dir()
                except OSError:
                    continue
                rows.append({"name": n, "dir": d, "size": 0 if d else st.st_size, "t": st.st_mtime})
            rows.sort(key=lambda r: (not r["dir"], r["name"].lower()))
            up = str(p.parent) if p != home and home in p.parents else ""
            return {"path": str(p), "name": p.name or str(p), "parent": up, "entries": rows[:600], "more": max(0, len(rows) - 600)}
        except Exception as exc:
            _log("files_list failed: " + repr(exc))
            return {"path": "", "name": "", "parent": "", "entries": [], "error": "Could not read that folder."}

    def file_open(self, path) -> dict:
        """Pages, pictures and PDFs show in the Browser tab (a local address is returned); anything else opens in its own program."""
        try:
            p = Path(str(path)).resolve()
            if not p.is_file() or Path.home().resolve() not in p.parents:
                return {"status": "That file is not available."}
            if p.suffix.lower() in (".html", ".htm", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".pdf", ".txt", ".md", ".json"):
                if p.suffix.lower() in (".html", ".htm"):
                    _note_opened(p)
                return {"status": "show", "url": _media_url(p)}
            os.startfile(str(p))
            return {"status": "Opened."}
        except Exception as exc:
            _log("file_open failed: " + repr(exc))
            return {"status": "Could not open that file."}

    def file_reveal(self, path) -> dict:
        """Show a file or folder in Windows Explorer."""
        try:
            p = Path(str(path)).resolve()
            if Path.home().resolve() not in (p, *p.parents):
                return {"status": "Not available."}
            if p.is_dir():
                os.startfile(str(p))
            else:
                subprocess.Popen(["explorer", "/select,", str(p)])
            return {"status": "Opened."}
        except Exception as exc:
            _log("file_reveal failed: " + repr(exc))
            return {"status": "Could not open it."}

    def shell_start(self, tid, cols=100, rows=24, cwd="") -> dict:
        return _shell(tid).start(cols, rows, cwd or ROOT)

    def shell_read(self, tid) -> str:
        return _shell(tid).read()

    def shell_write(self, tid, data) -> None:
        _shell(tid).write(data)

    def shell_resize(self, tid, cols, rows) -> None:
        _shell(tid).resize(cols, rows)

    def shell_restart(self, tid) -> dict:
        _shell(tid).stop()
        return {"status": "ok"}

    def shell_close(self, tid) -> dict:
        sh = _SHELLS.pop(str(tid), None)
        if sh is not None:
            sh.stop()
        return {"status": "ok"}

    # ---- hidden terminal mode (ConPTY via pywinpty) ----
    def term_start(self, cols: int = 100, rows: int = 30) -> dict:
        try:
            if self._pty is not None and self._pty.isalive():
                return {"status": "running"}
            exe = shutil.which("claude")
            if not exe:
                return {"status": NOT_SET_UP}
            from winpty import PtyProcess
            pty = PtyProcess.spawn([exe], cwd=str(ROOT), dimensions=(int(rows), int(cols)), env=_clean_env())
            self._pty = pty
        except Exception as exc:
            _log("terminal start failed: " + repr(exc))
            return {"status": "Could not start the terminal."}

        def reader(p):
            while True:
                try:
                    data = p.read(4096)
                except Exception:
                    break
                if not data:
                    if not p.isalive():
                        break
                    time.sleep(0.02)
                    continue
                with self._term_lock:
                    self._buf = (self._buf + data)[-200000:]
            with self._term_lock:
                self._buf += "\r\n[Closed. Click Restart.]\r\n"

        threading.Thread(target=reader, args=(pty,), daemon=True).start()
        return {"status": "started"}

    def term_read(self) -> str:
        with self._term_lock:
            out, self._buf = self._buf, ""
        return out

    def term_write(self, data: str) -> None:
        try:
            if self._pty is not None and self._pty.isalive():
                self._pty.write(data)
        except Exception as exc:
            _log("term_write failed: " + repr(exc))

    def term_resize(self, cols: int, rows: int) -> None:
        try:
            if self._pty is not None and self._pty.isalive():
                self._pty.setwinsize(int(rows), int(cols))
        except Exception:
            pass

    def term_restart(self) -> dict:
        if self._pty is not None:
            try:
                self._pty.terminate(force=True)
            except Exception:
                pass
        self._pty = None
        return {"status": "ok"}

    def open_claude(self) -> dict:
        try:
            subprocess.Popen(["claude"], cwd=str(WORK_DIR), creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
            return {"status": "Opened."}
        except Exception as exc:
            _log("open_claude failed: " + repr(exc))
            return {"status": NOT_SET_UP}


# ---------------------------------------------------------------------------
# Start-up
# ---------------------------------------------------------------------------
def _app_id() -> str:
    """Taskbar identity. Each look has its own, so the professional app never borrows the cyberpunk app's icon.
    The same ids are used by make_shortcut.ps1, so a shortcut and its running window group under one icon."""
    if TUNER:
        return "Aura.App.Tuner"   # its own taskbar button, never stacked with the real Atlas
    return "Aura.App.Pro" if _theme() == "hermes" else "Aura.App"


def _set_window_app_id(hwnd, icon: Path) -> None:
    """Tell the taskbar directly which app this window is and which icon to show (window property store).
    Needed because the venv's pythonw.exe is only a launcher: without this the taskbar may show the Python
    icon, a blank icon, or group the window under a different (missing) entry."""
    from ctypes import wintypes as w

    class GUID(ctypes.Structure):
        _fields_ = [("d1", ctypes.c_uint32), ("d2", ctypes.c_uint16), ("d3", ctypes.c_uint16), ("d4", ctypes.c_ubyte * 8)]

    class PROPERTYKEY(ctypes.Structure):
        _fields_ = [("fmtid", GUID), ("pid", w.DWORD)]

    class PROPVARIANT(ctypes.Structure):   # only the VT_LPWSTR case; padded to the full 24 bytes
        _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort), ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort),
                    ("val", ctypes.c_void_p), ("pad", ctypes.c_void_p)]

    def guid(d1, d2, d3, d4):
        return GUID(d1, d2, d3, (ctypes.c_ubyte * 8)(*d4))

    iid_store = guid(0x886D8EEB, 0x8CF2, 0x4446, (0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99))
    fmt = guid(0x9F4C2855, 0x9F79, 0x4B39, (0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3))
    py = ROOT / ".venv" / "Scripts" / "pythonw.exe"
    values = (  # relaunch details first, the id last (setting the id makes the taskbar read the rest)
        (2, '"{}" "{}"'.format(py if py.exists() else sys.executable, ROOT / "app" / "app.py")),  # RelaunchCommand
        (4, "Atlas"),                                                                  # RelaunchDisplayNameResource
        (3, str(icon) + ",0"),                                                        # RelaunchIconResource
        (5, _app_id()),                                                             # AppUserModel.ID
    )
    shell32 = ctypes.WinDLL("shell32")
    shell32.SHGetPropertyStoreForWindow.argtypes = [w.HWND, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
    shell32.SHGetPropertyStoreForWindow.restype = ctypes.c_long
    store = ctypes.c_void_p()
    hr = shell32.SHGetPropertyStoreForWindow(hwnd, ctypes.byref(iid_store), ctypes.byref(store))
    if hr != 0 or not store.value:
        _log("icon: no window property store (hr={})".format(hr))
        return
    vtbl = ctypes.cast(ctypes.cast(store, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
    set_value = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(PROPERTYKEY),
                                   ctypes.POINTER(PROPVARIANT))(vtbl[6])
    commit = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p)(vtbl[7])
    release = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtbl[2])
    try:
        for pid, text in values:
            buf = ctypes.create_unicode_buffer(text)
            pv = PROPVARIANT(31, 0, 0, 0, ctypes.cast(buf, ctypes.c_void_p), None)  # VT_LPWSTR
            hr = set_value(store, ctypes.byref(PROPERTYKEY(fmt, pid)), ctypes.byref(pv))
            if hr != 0:
                _log("icon: window property {} failed (hr={})".format(pid, hr))
        commit(store)
    finally:
        release(store)


def _force_taskbar_button(u, hwnd) -> None:
    """Make sure the window owns a normal taskbar button (app window, not a tool window)."""
    ex = u.GetWindowLongW(hwnd, GWL_EXSTYLE)
    want = (ex | WS_EX_APPWINDOW) & ~WS_EX_TOOLWINDOW
    if want != ex:
        _log("icon: fixing window style for the taskbar ({:#x} -> {:#x})".format(ex & 0xFFFFFFFF, want & 0xFFFFFFFF))
        u.SetWindowLongW(hwnd, GWL_EXSTYLE, _as_long(want))
        if u.IsWindowVisible(hwnd):   # the taskbar only notices a style change when the window is shown again
            u.ShowWindow(hwnd, SW_HIDE)
            u.ShowWindow(hwnd, SW_SHOW)


def _start_size_guard(hwnd) -> None:
    """Without a title bar Windows makes the window about one title-bar taller on every minimize/restore.
    This watcher remembers the normal size and puts it back for one second after a restore (no window hook)."""
    def loop() -> None:
        u = _user32()
        from ctypes import wintypes as w
        last = None
        prev = "norm"
        guard_until = 0.0
        seen, still = None, 0     # the size counts as "the normal size" only after it stayed the same for 0.3 s
        while True:
            try:
                if not u.IsWindow(hwnd):
                    return
                state = "min" if u.IsIconic(hwnd) else ("max" if u.IsZoomed(hwnd) else "norm")
                now = time.monotonic()
                if state == "norm":
                    rc = w.RECT()
                    if u.GetWindowRect(hwnd, ctypes.byref(rc)):
                        cur = (rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top)
                        if prev != "norm":
                            guard_until = now + 1.0
                        if now < guard_until and last and cur != last:
                            u.SetWindowPos(hwnd, None, last[0], last[1], last[2], last[3], SWP_NOZORDER | SWP_NOACTIVATE)
                        elif now >= guard_until:
                            still = still + 1 if cur == seen else 0
                            seen = cur
                            if still >= 10:
                                last = cur
                prev = state
            except Exception:
                pass
            time.sleep(0.03)
    threading.Thread(target=loop, daemon=True).start()


# ---------------------------------------------------------------------------
# Minimize animation: Atlas flies into ITS OWN taskbar button and grows back out of it.
# In plain words:
#  - A hook only WATCHES the messages of Atlas's window thread (it never changes or swallows one). The moment
#    Windows starts to minimize Atlas (taskbar click, the app's own button, Win+D, ...) the window is still on
#    screen: the hook asks the helper thread to lay a "ghost" (a live picture of Atlas drawn by Windows/DWM)
#    exactly over it, waits until that is on screen (at most 0.1 s), then lets the minimize go on. Windows' own
#    effect is off for Atlas, so the window vanishes at once under the ghost and the ghost flies into the button.
#  - On restore the hook hides the window (DWM "cloak": it still gets its size and place) and the ghost grows
#    out of the button; at the end the window is shown under the ghost and then the ghost goes (no gap, no jump).
#  - The ghost is a click-through tool window: never a taskbar button, never focus, never clicks.
#  - Every frame is timed by the screen refresh (DwmFlush) and by the clock (time-based easing), in one thread.
#  - If anything is missing or fails, Windows' normal minimize/restore runs and the window is never left hidden.
# ---------------------------------------------------------------------------
_ANIM = {"ok": False, "button": None, "ask": None, "min": False, "back": None, "job": None, "ready": None,
         "tid": 0, "cloaked": False, "cloaked_at": 0.0, "keep": []}
ANIM_SECONDS = 0.25


def _anim_enabled() -> bool:
    """Windows' "Animation effects" setting (off = no animation at all). A file named no_anim.txt next to app/ also turns it off."""
    try:
        if (ROOT / "no_anim.txt").exists():
            return False
        on = ctypes.c_int(0)
        ctypes.windll.user32.SystemParametersInfoW(0x1042, 0, ctypes.byref(on), 0)   # SPI_GETCLIENTAREAANIMATION
        return bool(on.value)
    except Exception:
        return False


def _button_finder() -> None:
    """Keeps a hidden PowerShell open that finds Atlas's own taskbar button by its app id (UI Automation,
    about 15 ms per question). Asked at every minimize and every few seconds; the answer is the button's middle."""
    app_id = _app_id().replace("'", "")
    script = (
        "Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes;"
        "$A=[Windows.Automation.AutomationElement];$P=[Windows.Automation.PropertyCondition];"
        "$id=New-Object $P($A::AutomationIdProperty,'Appid: " + app_id + "');"
        "$t1=New-Object $P($A::ClassNameProperty,'Shell_TrayWnd');"
        "$t2=New-Object $P($A::ClassNameProperty,'Shell_SecondaryTrayWnd');"
        "$tc=New-Object Windows.Automation.OrCondition($t1,$t2);"
        "while(($l=[Console]::In.ReadLine()) -ne $null){$o=@();"
        "try{foreach($t in $A::RootElement.FindAll('Children',$tc)){$e=$t.FindFirst('Descendants',$id);"
        "if($e){$r=$e.Current.BoundingRectangle;"
        "$o+=('{0} {1} {2} {3}' -f [int]$r.X,[int]$r.Y,[int]$r.Width,[int]$r.Height)}}}catch{}"
        "if($o.Count){$o=$o -join ';'}else{$o='none'};[Console]::Out.WriteLine($o);[Console]::Out.Flush()}"
    )
    ask = _ANIM["ask"]
    for _start in range(5):   # a helper that dies is started again a few times, then we give up (no animation)
        try:
            proc = subprocess.Popen(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    text=True, bufsize=1, **no_window.hidden())
        except Exception as exc:
            _log("anim: button finder failed to start: " + repr(exc))
            return
        try:
            while True:
                proc.stdin.write("?\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                if not line:
                    break
                found = []   # one button per taskbar (each screen can have its own taskbar)
                for item in line.strip().split(";"):
                    parts = item.split()
                    if len(parts) == 4:
                        x, y, bw, bh = (int(v) for v in parts)
                        if 8 <= bw <= 400 and 8 <= bh <= 400:
                            found.append((x, y, bw, bh))
                _ANIM["button"] = found or None   # None = not visible (auto-hidden taskbar...): Windows' own effect
                ask.wait(4.0)
                ask.clear()
        except Exception as exc:
            _log("anim: button finder stopped: " + repr(exc))
        finally:
            try:
                proc.kill()
            except Exception:
                pass
        _ANIM["button"] = None
        time.sleep(2)


def _start_minimize_anim(hwnd) -> None:
    """Switch the fly-to-taskbar minimize on (does nothing if Windows' animation effects are off)."""
    if not _anim_enabled():
        return
    _ANIM["ask"] = threading.Event()
    _ANIM["ready"] = threading.Event()
    threading.Thread(target=_button_finder, daemon=True).start()
    threading.Thread(target=_anim_thread, args=(hwnd,), daemon=True).start()


def _anim_thread(hwnd) -> None:
    from ctypes import wintypes as w
    try:
        u = ctypes.WinDLL("user32")   # own copies: these signatures do not touch _user32()
        dwm = ctypes.WinDLL("dwmapi")
        k32 = ctypes.WinDLL("kernel32")

        class WNDCLASSEXW(ctypes.Structure):
            _fields_ = [("cbSize", w.UINT), ("style", w.UINT), ("lpfnWndProc", ctypes.c_void_p),
                        ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int), ("hInstance", w.HINSTANCE),
                        ("hIcon", w.HICON), ("hCursor", w.HANDLE), ("hbrBackground", w.HBRUSH),
                        ("lpszMenuName", w.LPCWSTR), ("lpszClassName", w.LPCWSTR), ("hIconSm", w.HICON)]

        class THUMB(ctypes.Structure):   # DWM_THUMBNAIL_PROPERTIES
            _fields_ = [("dwFlags", w.DWORD), ("rcDestination", w.RECT), ("rcSource", w.RECT),
                        ("opacity", ctypes.c_ubyte), ("fVisible", w.BOOL), ("fSourceClientAreaOnly", w.BOOL)]

        class CWP(ctypes.Structure):     # what the hook sees: one message sent to a window
            _fields_ = [("lParam", w.LPARAM), ("wParam", w.WPARAM), ("message", w.UINT), ("hwnd", w.HWND)]

        class WPOS(ctypes.Structure):    # WINDOWPOS: where Windows is about to put the window
            _fields_ = [("hwnd", w.HWND), ("after", w.HWND), ("x", ctypes.c_int), ("y", ctypes.c_int),
                        ("cx", ctypes.c_int), ("cy", ctypes.c_int), ("flags", w.UINT)]

        class MONITORINFO(ctypes.Structure):
            _fields_ = [("cbSize", w.DWORD), ("rcMonitor", w.RECT), ("rcWork", w.RECT), ("dwFlags", w.DWORD)]

        u.MonitorFromRect.restype, u.MonitorFromRect.argtypes = w.HANDLE, [ctypes.POINTER(w.RECT), w.DWORD]
        u.GetMonitorInfoW.argtypes = [w.HANDLE, ctypes.POINTER(MONITORINFO)]
        HOOKPROC = ctypes.WINFUNCTYPE(w.LPARAM, ctypes.c_int, w.WPARAM, w.LPARAM)
        k32.GetModuleHandleW.restype, k32.GetModuleHandleW.argtypes = w.HMODULE, [w.LPCWSTR]
        u.RegisterClassExW.restype, u.RegisterClassExW.argtypes = w.ATOM, [ctypes.POINTER(WNDCLASSEXW)]
        u.CreateWindowExW.restype = w.HWND
        u.CreateWindowExW.argtypes = [w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, ctypes.c_int, ctypes.c_int,
                                      ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID]
        u.SetLayeredWindowAttributes.argtypes = [w.HWND, w.DWORD, ctypes.c_ubyte, w.DWORD]
        u.SetWindowPos.argtypes = [w.HWND, w.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.UINT]
        u.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
        u.IsWindow.argtypes = [w.HWND]
        u.IsIconic.argtypes = [w.HWND]
        u.GetWindowRect.argtypes = [w.HWND, ctypes.POINTER(w.RECT)]
        u.FindWindowW.restype, u.FindWindowW.argtypes = w.HWND, [w.LPCWSTR, w.LPCWSTR]
        u.GetWindowThreadProcessId.restype = w.DWORD
        u.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.c_void_p]
        u.SetWindowsHookExW.restype = w.HANDLE
        u.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, w.HINSTANCE, w.DWORD]
        u.CallNextHookEx.restype = w.LPARAM
        u.CallNextHookEx.argtypes = [w.HANDLE, ctypes.c_int, w.WPARAM, w.LPARAM]
        u.PostThreadMessageW.argtypes = [w.DWORD, w.UINT, w.WPARAM, w.LPARAM]
        u.PeekMessageW.argtypes = [ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT, w.UINT]
        u.GetMessageW.argtypes = [ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT]
        u.DispatchMessageW.argtypes = [ctypes.POINTER(w.MSG)]
        dwm.DwmSetWindowAttribute.argtypes = [w.HWND, w.DWORD, ctypes.c_void_p, w.DWORD]
        dwm.DwmRegisterThumbnail.argtypes = [w.HWND, w.HWND, ctypes.POINTER(w.HANDLE)]
        dwm.DwmUpdateThumbnailProperties.argtypes = [w.HANDLE, ctypes.POINTER(THUMB)]
        dwm.DwmUnregisterThumbnail.argtypes = [w.HANDLE]
        dwm.DwmFlush.argtypes = []
        WM_ANIM = 0x8000 + 0x41   # WM_APP + n: "there is a new job"

        def transitions_off(h, off: bool) -> None:   # DWMWA_TRANSITIONS_FORCEDISABLED: Windows' own min/restore effect
            dwm.DwmSetWindowAttribute(h, 3, ctypes.byref(ctypes.c_int(1 if off else 0)), 4)

        def cloak(on: bool) -> None:   # DWMWA_CLOAK: the window keeps its place and taskbar button but is not drawn
            dwm.DwmSetWindowAttribute(hwnd, 13, ctypes.byref(ctypes.c_int(1 if on else 0)), 4)
            _ANIM["cloaked"] = on
            _ANIM["cloaked_at"] = time.monotonic()

        def rect_of(h):
            rc = w.RECT()
            if not u.GetWindowRect(h, ctypes.byref(rc)):
                return None
            return (rc.left, rc.top, rc.right, rc.bottom)

        # The ghost: borderless, always on top, click-through, no focus, no taskbar button, and no surface of its
        # own (only the DWM picture of Atlas is drawn on it).
        inst = k32.GetModuleHandleW(None)
        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.lpfnWndProc = ctypes.cast(u.DefWindowProcW, ctypes.c_void_p).value
        wc.hInstance = inst
        wc.lpszClassName = "AuraMinimizeGhost"
        if not u.RegisterClassExW(ctypes.byref(wc)):
            _log("anim: class failed")
            return
        ex = 0x80 | 0x8 | 0x08000000 | 0x20 | 0x80000 | 0x00200000
        # TOOLWINDOW | TOPMOST | NOACTIVATE | TRANSPARENT | LAYERED | NOREDIRECTIONBITMAP
        ghost = u.CreateWindowExW(ex, "AuraMinimizeGhost", "", 0x80000000, 0, 0, 1, 1, None, None, inst, None)
        if not ghost:
            _log("anim: ghost window failed")
            return
        u.SetLayeredWindowAttributes(ghost, 0, 255, 0x2)   # LWA_ALPHA, fully visible (layered = click-through)
        transitions_off(ghost, True)
        state = {"thumb": None, "box": (0, 0, 1, 1), "cur": None, "op": 255}
        props = THUMB()
        props.fVisible = True

        def show_ghost(box) -> bool:
            """Lay the (still empty) ghost over the area the flight needs and connect the live picture."""
            if state["thumb"] is None:
                th = w.HANDLE()
                if dwm.DwmRegisterThumbnail(ghost, hwnd, ctypes.byref(th)) != 0:
                    return False
                state["thumb"] = th
            state["box"] = box
            u.SetWindowPos(ghost, w.HWND(-1), box[0], box[1], box[2] - box[0], box[3] - box[1], 0x10 | 0x40)
            return True

        def put(r, op: int) -> None:
            """Draw the picture of Atlas at screen rect r with opacity op (0-255)."""
            bx = state["box"]
            props.dwFlags = 0x1 | 0x4 | 0x8   # destination, opacity, visible
            props.rcDestination = w.RECT(r[0] - bx[0], r[1] - bx[1], r[2] - bx[0], r[3] - bx[1])
            props.opacity = max(0, min(255, int(op)))
            dwm.DwmUpdateThumbnailProperties(state["thumb"], ctypes.byref(props))
            state["cur"], state["op"] = r, op

        def hide_ghost() -> None:
            u.ShowWindow(ghost, 0)   # SW_HIDE
            if state["thumb"] is not None:
                dwm.DwmUnregisterThumbnail(state["thumb"])
                state["thumb"] = None
            state["cur"] = None

        def monitor_of(r):
            mi = MONITORINFO()
            mi.cbSize = ctypes.sizeof(MONITORINFO)
            mon = u.MonitorFromRect(ctypes.byref(w.RECT(*(int(v) for v in r))), 2)   # MONITOR_DEFAULTTONEAREST
            if mon and u.GetMonitorInfoW(mon, ctypes.byref(mi)):
                m = mi.rcMonitor
                return (m.left, m.top, m.right, m.bottom)
            return None

        def button_for(full):
            """Atlas's button on the taskbar of the screen the window is on (each screen may show one)."""
            found = _ANIM["button"]
            if not found or not full:
                return None
            m = monitor_of(full)
            for b in found:
                cx, cy = b[0] + b[2] // 2, b[1] + b[3] // 2
                if m and m[0] <= cx < m[2] and m[1] <= cy < m[3]:
                    return b
            return None   # not on this screen's taskbar: Windows' own effect

        def icon_rect(full):
            """A small copy of the window's shape sitting in the middle of Atlas's taskbar button."""
            b = button_for(full)
            if not b:
                return None
            cx, cy = b[0] + b[2] / 2, b[1] + b[3] / 2
            fw, fh = max(1, full[2] - full[0]), max(1, full[3] - full[1])
            ew = b[2] * 0.62
            eh = ew * fh / fw
            return (cx - ew / 2, cy - eh / 2, cx + ew / 2, cy + eh / 2)

        def flight_box(full):
            """The ghost covers the window and the taskbar button (end point may move a little in flight). It must NEVER
            cover the whole screen: Windows takes a screen-sized topmost window for a full-screen app and silences
            notifications (the bell icon next to the clock), so the box is kept 12 px inside the screen."""
            parts = [tuple(int(v) for v in full)]
            ic = icon_rect(full)
            if ic:
                pad = 40
                parts.append((int(ic[0]) - pad, int(ic[1]) - pad, int(ic[2]) + pad, int(ic[3]) + pad))
            box = [min(p[0] for p in parts), min(p[1] for p in parts), max(p[2] for p in parts), max(p[3] for p in parts)]
            m = monitor_of(full)
            if m:
                inset = 12
                box = [max(box[0], m[0] + inset), max(box[1], m[1] + inset), min(box[2], m[2] - inset), min(box[3], m[3] - inset)]
            return tuple(box)

        def ease_in_out(p):
            return 4 * p * p * p if p < 0.5 else 1 - (-2 * p + 2) ** 3 / 2

        def ease_out(p):
            return 1 - (1 - p) ** 3

        def new_job_waiting() -> bool:
            msg = w.MSG()
            return bool(u.PeekMessageW(ctypes.byref(msg), None, WM_ANIM, WM_ANIM, 0))   # PM_NOREMOVE

        def fly(start, op0, target_fn, op_fn, ease, label) -> bool:
            """Move the picture from start to target_fn() (asked again every frame) on the screen's own clock.
            Returns False if a newer job arrived (it then continues from wherever the picture is now)."""
            t0 = time.perf_counter()
            stamps = [t0]
            done = True
            while True:
                p = min(1.0, (time.perf_counter() - t0) / ANIM_SECONDS)
                e = ease(p)
                end = target_fn()
                r = tuple(start[k] + (end[k] - start[k]) * e for k in range(4))
                put(tuple(int(round(v)) for v in r), op_fn(p, op0))
                dwm.DwmFlush()   # wait for the screen's next frame (vsync)
                stamps.append(time.perf_counter())
                if p >= 1.0:
                    break
                if new_job_waiting():
                    done = False
                    break
            gaps = [(b - a) * 1000 for a, b in zip(stamps, stamps[1:])]
            _log("anim: {} {} frames in {:.0f} ms, longest frame {:.1f} ms{}".format(
                label, len(gaps), (stamps[-1] - t0) * 1000, max(gaps) if gaps else 0, "" if done else " (interrupted)"))
            return done

        def do_minimize(full) -> None:
            start = state["cur"] or full     # a restore still in flight: carry on from where the picture is
            op0 = state["op"] if state["cur"] else 255
            if icon_rect(full) is None or not show_ghost(flight_box(full)):
                _ANIM["ready"].set()
                return
            put(start, op0)
            dwm.DwmFlush()                   # the ghost is now on screen, exactly over the window
            _ANIM["ready"].set()             # the hook lets the minimize go on

            def fade(p, o):                  # stays solid, then melts into the icon in the last third of the flight
                q = max(0.0, (p - 0.65) / 0.35)
                return o * (1 - q * q * (3 - 2 * q))
            last = [icon_rect(full)]

            def target():                    # follows a fresh button answer; keeps the last one if it goes missing
                last[0] = icon_rect(full) or last[0]
                return last[0]
            if fly(start, op0, target, fade, ease_in_out, "minimize"):
                hide_ghost()
            if _ANIM["cloaked"] and u.IsIconic(hwnd):
                cloak(False)                 # minimized again during a restore: nothing is drawn anyway

        def do_restore(full) -> None:
            if u.IsIconic(hwnd):             # minimized again before this job started: nothing to show
                if _ANIM["cloaked"]:
                    cloak(False)
                return
            small = state["cur"] or icon_rect(full)
            op0 = state["op"] if state["cur"] else 0
            if small is None or not show_ghost(flight_box(full)):
                cloak(False)
                return

            def target():
                return full

            def appear(p, o):                # comes out of the icon and is solid after the first 40 %
                q = min(1.0, p / 0.4)
                return o + (255 - o) * (1 - (1 - q) ** 2)
            if not fly(small, op0, target, appear, ease_out, "restore"):
                return                       # minimized again in flight: the next job takes over
            real = rect_of(hwnd)             # the window's true place (the size guard may have fixed a stretch)
            if real and real != tuple(int(round(v)) for v in full):
                put(real, 255)
                dwm.DwmFlush()
            cloak(False)                     # the window is drawn under the identical picture...
            dwm.DwmFlush()
            dwm.DwmFlush()
            hide_ghost()                     # ...and only then the picture goes: no gap, no jump
            if u.IsZoomed(hwnd):             # restored to maximized: never leave it over the taskbar
                threading.Thread(target=refit_maximized, daemon=True).start()

        # ---- the hook: runs on Atlas's window thread, only watches ----
        def on_pos_changing(lparam) -> None:
            p = WPOS.from_address(lparam)
            if not _ANIM["min"]:
                if p.flags & 0x8000 and not p.flags & 0x2 and p.x <= -32000 and u.IsIconic(hwnd):
                    _ANIM["min"] = True      # Windows is minimizing Atlas; the window is still on screen
                    full = rect_of(hwnd)
                    _ANIM["ask"].set()       # look up the button again (the answer may retarget the flight)
                    if not (full and full[0] > -30000 and icon_rect(full) and _anim_enabled()):
                        transitions_off(hwnd, False)   # no button known: Windows' own effect
                        _ANIM["back"] = None
                        return
                    transitions_off(hwnd, True)
                    _ANIM["back"] = full
                    _ANIM["ready"].clear()
                    _ANIM["job"] = ("min", full)
                    u.PostThreadMessageW(_ANIM["tid"], WM_ANIM, 0, 0)
                    if not _ANIM["ready"].wait(0.1):
                        _log("anim: ghost was late")
            elif not u.IsIconic(hwnd):
                _ANIM["min"] = False         # Windows is restoring Atlas
                full = _ANIM["back"]
                if not (full and icon_rect(full) and _anim_enabled()):
                    transitions_off(hwnd, False)
                    return
                transitions_off(hwnd, True)
                cloak(True)                  # hidden until the picture has grown out of the icon
                _ANIM["job"] = ("res", full)
                u.PostThreadMessageW(_ANIM["tid"], WM_ANIM, 0, 0)

        class MINMAX(ctypes.Structure):  # MINMAXINFO
            _fields_ = [("res", w.POINT), ("maxSize", w.POINT), ("maxPos", w.POINT), ("minTrack", w.POINT),
                        ("maxTrack", w.POINT)]

        u.MonitorFromWindow.restype, u.MonitorFromWindow.argtypes = w.HANDLE, [w.HWND, w.DWORD]

        def fit_maximized(lp):
            """A frameless window maximizes over the whole monitor, taskbar included. Tell Windows to use the
            monitor's work area instead (the screen minus the taskbar), on whichever monitor Atlas is on."""
            mi = MONITORINFO()
            mi.cbSize = ctypes.sizeof(MONITORINFO)
            if not u.GetMonitorInfoW(u.MonitorFromWindow(hwnd, 2), ctypes.byref(mi)):   # 2 = nearest monitor
                return
            mm = MINMAX.from_address(lp)
            mm.maxPos.x, mm.maxPos.y = mi.rcWork.left - mi.rcMonitor.left, mi.rcWork.top - mi.rcMonitor.top
            mm.maxSize.x, mm.maxSize.y = mi.rcWork.right - mi.rcWork.left, mi.rcWork.bottom - mi.rcWork.top

        u.IsZoomed.argtypes = [w.HWND]

        def clamp_maximized(lp):
            """Second guard: a maximized move that would cover the whole monitor is cut to the work area."""
            p = WPOS.from_address(lp)
            if p.flags & 0x1:   # SWP_NOSIZE
                return
            mi = MONITORINFO()
            mi.cbSize = ctypes.sizeof(MONITORINFO)
            if not u.GetMonitorInfoW(u.MonitorFromWindow(hwnd, 2), ctypes.byref(mi)):
                return
            m, wk = mi.rcMonitor, mi.rcWork
            _ANIM["work_h"] = wk.bottom - wk.top
            if (wk.right - wk.left, wk.bottom - wk.top) == (m.right - m.left, m.bottom - m.top):
                return   # no taskbar on this monitor (auto-hide): nothing to do
            if p.cx >= m.right - m.left and p.cy >= m.bottom - m.top:
                p.x, p.y, p.cx, p.cy = wk.left, wk.top, wk.right - wk.left, wk.bottom - wk.top
                if not _ANIM.get("maxfit_logged"):
                    _ANIM["maxfit_logged"] = True
                    _log("maximize: kept the taskbar visible")

        def refit_maximized():
            """Last guard: if something stretched the maximized window over the taskbar, put it back above it."""
            time.sleep(0.05)
            try:
                if not u.IsZoomed(hwnd):
                    return
                mi = MONITORINFO()
                mi.cbSize = ctypes.sizeof(MONITORINFO)
                if not u.GetMonitorInfoW(u.MonitorFromWindow(hwnd, 2), ctypes.byref(mi)):
                    return
                r = w.RECT()
                u.GetWindowRect(hwnd, ctypes.byref(r))
                wk = mi.rcWork
                if (r.left, r.top, r.right, r.bottom) != (wk.left, wk.top, wk.right, wk.bottom) and                         r.bottom - r.top > wk.bottom - wk.top:
                    u.SetWindowPos(hwnd, None, wk.left, wk.top, wk.right - wk.left, wk.bottom - wk.top, 0x0014)
            except Exception as exc:
                _log("maximize refit: " + repr(exc))

        def hook(code, wparam, lparam):
            try:
                if code >= 0:
                    c = CWP.from_address(lparam)
                    if c.message == 0x24 and c.hwnd == hwnd:   # WM_GETMINMAXINFO
                        fit_maximized(c.lParam)
                    if c.message == 0x47 and c.hwnd == hwnd and u.IsZoomed(hwnd):   # WM_WINDOWPOSCHANGED
                        wp = WPOS.from_address(c.lParam)   # only a real resize to (almost) full monitor height
                        if not wp.flags & 0x1 and wp.cy > _ANIM.get("work_h", 1 << 30):
                            threading.Thread(target=refit_maximized, daemon=True).start()
                    if c.message == 0x46 and c.hwnd == hwnd:   # WM_WINDOWPOSCHANGING
                        if u.IsZoomed(hwnd):
                            clamp_maximized(c.lParam)
                        on_pos_changing(c.lParam)
            except Exception as exc:
                _log("anim hook: " + repr(exc))
            return u.CallNextHookEx(None, code, wparam, lparam)

        proc = HOOKPROC(hook)
        _ANIM["keep"].append(proc)   # the callback must stay alive as long as the hook
        msg = w.MSG()
        u.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)   # give this thread a message queue first
        _ANIM["tid"] = k32.GetCurrentThreadId()
        if not u.SetWindowsHookExW(4, proc, None, u.GetWindowThreadProcessId(hwnd, None)):   # WH_CALLWNDPROC
            _log("anim: hook failed")
            return
        _ANIM["ok"] = True
        threading.Thread(target=_anim_watchdog, args=(hwnd,), daemon=True).start()
        while u.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            if msg.message == WM_ANIM:
                job, _ANIM["job"] = _ANIM["job"], None
                if not job:
                    continue
                try:
                    (do_minimize if job[0] == "min" else do_restore)(job[1])
                except Exception as exc:
                    _log("anim job failed: " + repr(exc))
                    _ANIM["ready"].set()
                    try:
                        hide_ghost()
                        if _ANIM["cloaked"]:
                            cloak(False)
                    except Exception:
                        pass
            else:
                u.DispatchMessageW(ctypes.byref(msg))
    except Exception as exc:
        _log("anim failed: " + repr(exc))
    _ANIM["ok"] = False
    try:   # never leave the window hidden or without Windows' own effect
        ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 13, ctypes.byref(ctypes.c_int(0)), 4)
        ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 3, ctypes.byref(ctypes.c_int(0)), 4)
        _ANIM["cloaked"] = False
    except Exception:
        pass


def _anim_watchdog(hwnd) -> None:
    """Safety net: a window that is restored but still hidden after 1.5 s is shown again."""
    u = _user32()
    while True:
        time.sleep(0.25)
        try:
            if not u.IsWindow(hwnd):
                return
            if _ANIM["cloaked"] and time.monotonic() - _ANIM["cloaked_at"] > 1.5 \
                    and not ctypes.windll.user32.IsIconic(hwnd):
                ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 13, ctypes.byref(ctypes.c_int(0)), 4)
                _ANIM["cloaked"] = False
                _log("anim: window was still hidden after a restore, shown again")
        except Exception:
            pass


_REVEAL = {"styled": False, "ready": False}


def _reveal_window(hwnd, force=True) -> None:
    """The window is created off-screen (so neither the native frame nor an empty white window flashes while it is
    restyled and the page loads); move it to its place once BOTH are done (force = the safety timer: do it anyway).
    Does nothing if it is already on screen."""
    try:
        if not force and not (_REVEAL["styled"] and _REVEAL["ready"]):
            return
        from ctypes import wintypes as w
        u = _user32()
        rc = w.RECT()
        if not u.IsWindow(hwnd) or not u.GetWindowRect(hwnd, ctypes.byref(rc)) or rc.left > -20000:
            return
        scale = max(1.0, (u.GetDpiForSystem() or 96) / 96)
        _w, _h, x, y = _window_geometry()
        u.SetWindowPos(hwnd, None, int(x * scale), int(y * scale), 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)
    except Exception as exc:
        _log("reveal failed: " + repr(exc))


def _popup_in(win, hwnd, main_hwnd=None) -> None:
    """Show a hidden extra window centred over Atlas (real screen pixels, any monitor and scaling)
    with a short fade + rise (about 0.2 s), like a dialog opening."""
    try:
        import ctypes.wintypes as wt
        from System import Action
        form = win.native
        u = _user32()
        rc = wt.RECT()
        u.GetWindowRect(hwnd, ctypes.byref(rc))
        x, y = rc.left, rc.top
        pw, ph = rc.right - rc.left, rc.bottom - rc.top
        if main_hwnd and not u.IsIconic(main_hwnd):
            m = wt.RECT()
            if u.GetWindowRect(main_hwnd, ctypes.byref(m)) and m.right - m.left > 200:
                x, y = (m.left + m.right - pw) // 2, (m.top + m.bottom - ph) // 2
                class _MI(ctypes.Structure):
                    _fields_ = [("cbSize", wt.DWORD), ("rcMonitor", wt.RECT), ("rcWork", wt.RECT), ("dwFlags", wt.DWORD)]
                mi = _MI(); mi.cbSize = ctypes.sizeof(_MI)
                mon = u.MonitorFromWindow(main_hwnd, 2)   # MONITOR_DEFAULTTONEAREST
                if mon and u.GetMonitorInfoW(mon, ctypes.byref(mi)):   # keep it fully on that screen
                    wa = mi.rcWork
                    x = max(wa.left, min(x, wa.right - pw))
                    y = max(wa.top, min(y, wa.bottom - ph))
                u.SetWindowPos(hwnd, 0, x, y, 0, 0, 0x0001 | 0x0004 | 0x0010)   # a move to another monitor may rescale it:
                u.GetWindowRect(hwnd, ctypes.byref(rc))                         # measure again and centre with the new size
                pw, ph = rc.right - rc.left, rc.bottom - rc.top
                x, y = (m.left + m.right - pw) // 2, (m.top + m.bottom - ph) // 2
        form.Invoke(Action(lambda: setattr(form, "Opacity", 0.0)))
        u.SetWindowPos(hwnd, 0, x, y + 16, 0, 0, 0x0001 | 0x0004 | 0x0010)   # NOSIZE | NOZORDER | NOACTIVATE
        win.show()
        n = 12
        for i in range(1, n + 1):
            t = i / n
            e = 1 - (1 - t) ** 3                     # ease-out
            form.Invoke(Action(lambda v=e: setattr(form, "Opacity", v)))
            u.SetWindowPos(hwnd, 0, x, y + round(16 * (1 - e)), 0, 0, 0x0001 | 0x0004 | 0x0010)
            time.sleep(0.016)
        form.Invoke(Action(lambda: setattr(form, "Opacity", 1.0)))
    except Exception as exc:
        _log("popup animation failed: " + repr(exc))
        try:
            win.show()
        except Exception:
            pass


def _icon_for_popup(win, title: str, main_hwnd=None) -> None:
    """Give a small extra Atlas window (e.g. "Connect Notion") the Atlas icon and taskbar identity, not Python's."""
    try:
        icon = _fresh_icon(ROOT / "app" / ("aura_tuner_blue.ico" if TUNER else "aura_pro3.ico" if _theme() == "hermes" else "aura_icon4.ico"))
        hwnd = _wait_for_window(title, 80, 0.15)
        if not hwnd:
            win.show()   # never leave it hidden
            return
        u = _user32()
        try:
            _set_window_app_id(hwnd, icon)
        except Exception:
            pass
        big = u.LoadImageW(None, str(icon), 1, 256, 256, 0x10)
        small = u.LoadImageW(None, str(icon), 1, 32, 32, 0x10)
        u.SendMessageW(hwnd, 0x80, 1, big or 0)
        u.SendMessageW(hwnd, 0x80, 0, small or 0)
        try:   # the window frame's own icon (title bar)
            from System import Action
            from System.Drawing import Icon
            form = win.native
            ico = Icon(str(icon))
            form.Invoke(Action(lambda: setattr(form, "Icon", ico)))
        except Exception:
            pass
        _popup_in(win, hwnd, main_hwnd)
    except Exception as exc:
        _log("popup icon failed: " + repr(exc))
        try:
            win.show()
        except Exception:
            pass


def _set_window_icon() -> None:
    """Give the window and taskbar the Atlas icon and drop the native title bar (Windows only)."""
    try:
        u = _user32()
        icon = ROOT / "app" / ("aura_tuner_blue.ico" if TUNER else "aura_pro3.ico" if _theme() == "hermes" else "aura_icon4.ico")  # each look has its own icon
        custom = os.environ.get("AURA_ICON", "")  # a launcher can name its own icon file (inside the app folder)
        if custom and (ROOT / "app" / Path(custom).name).exists():
            icon = ROOT / "app" / Path(custom).name
        if not icon.exists():
            icon = ROOT / "app" / "icon.ico"
        icon = _fresh_icon(icon)   # a new picture always gets a new file name: Windows never shows a cached old one
        threading.Thread(target=_shortcut_icons, args=(icon,), daemon=True).start()
        hwnd = _wait_for_window("Atlas", 240, 0.25)  # a slow first start can take a while
        if not hwnd:
            _log("icon: window not found")
            return
        threading.Timer(20.0, _reveal_window, args=(hwnd,)).start()   # safety net: never leave it off-screen
        try:
            _set_window_app_id(hwnd, icon)
        except Exception as exc:
            _log("icon: app id failed: " + repr(exc))
        try:
            _force_taskbar_button(u, hwnd)
        except Exception as exc:
            _log("icon: taskbar button check failed: " + repr(exc))

        def put_icon() -> None:
            big = u.LoadImageW(None, str(icon), 1, 256, 256, 0x10)    # IMAGE_ICON, LR_LOADFROMFILE
            small = u.LoadImageW(None, str(icon), 1, 32, 32, 0x10)
            if not big or not small:
                _log("icon: could not load {}".format(icon))
            u.SendMessageW(hwnd, 0x80, 1, big or 0)    # WM_SETICON, ICON_BIG
            u.SendMessageW(hwnd, 0x80, 0, small or 0)  # WM_SETICON, ICON_SMALL
            try:  # also tell the window frame itself (the taskbar button reads this one)
                import webview
                from System import Action
                from System.Drawing import Icon
                form = webview.windows[0].native
                ico = Icon(str(icon))
                form.Invoke(Action(lambda: setattr(form, "Icon", ico)))
            except Exception as exc:
                _log("icon (form) failed: " + repr(exc))

        put_icon()

        def again() -> None:  # the window library may paint its own icon a moment later: set ours again
            for pause in (2, 4, 9):
                time.sleep(pause)
                try:
                    if u.IsWindow(hwnd):
                        put_icon()
                except Exception:
                    return
        threading.Thread(target=again, daemon=True).start()
        # Drop the caption but keep the resize frame (the page draws its own top strip).
        style = u.GetWindowLongW(hwnd, GWL_STYLE)
        u.SetWindowLongW(hwnd, GWL_STYLE, _as_long(style & ~WS_CAPTION & ~0x00040000))  # also no thick frame = no Windows shadow; the page draws its own resize edges
        u.SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_FRAMECHANGED)
        _REVEAL["styled"] = True
        _reveal_window(hwnd, force=False)   # restyled: shown as soon as the page is painted too
        _start_size_guard(hwnd)
        _start_minimize_anim(hwnd)   # fly into the taskbar button (no-op if animations are off)
        # Windows 11 paints a lighter, see-through strip at the top (the hidden caption bar) and a colored
        # border: paint both in the app's own dark color (COLORREF 0x00BBGGRR for #060709) and use no backdrop.
        try:
            dwm = ctypes.windll.dwmapi
            for attr, val in ((35, 0x090706),   # DWMWA_CAPTION_COLOR
                              (34, 0xFFFFFFFE),   # DWMWA_BORDER_COLOR = none (no 1px line around the window)
                              (38, 1)):         # DWMWA_SYSTEMBACKDROP_TYPE = none
                dwm.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(ctypes.c_int(val)), 4)
        except Exception as exc:
            _log("window color failed: " + repr(exc))
    except Exception as exc:
        _log("icon failed: " + repr(exc))


def _window_geometry():
    """Window size and position, centered on the screen. Windows is asked directly because the window
    library reports a wrong screen size on this setup; values are converted to scaled units."""
    try:
        u = _user32()
        scale = max(1.0, (u.GetDpiForSystem() or 96) / 96)
        lw = u.GetSystemMetrics(0) / scale
        lh = u.GetSystemMetrics(1) / scale
        width = max(980, int(lw * 0.68))
        height = max(640, int(min(lh * 0.74, lh - 80)))
        x = max(0, int((lw - width) / 2))
        y = max(0, int((lh - height) / 2) - 20)  # a little higher, leaving room for the taskbar
        return width, height, x, y
    except Exception:
        return 1440, 900, None, None  # None = let the system place it


def _keep_links_inside(api_obj) -> None:
    """Links that ask for a new window (target=_blank, YouTube results...) used to jump to the normal
    browser. Now: inside the page view they load in that view; in the main window they open in the pane."""
    try:
        from webview.platforms import edgechromium

        def on_new_window(self, sender, args):
            args.set_Handled(True)
            uri = str(args.get_Uri())
            if not uri.lower().startswith(("http://", "https://")):
                return
            try:
                if not args.get_IsUserInitiated():
                    return  # a page opening windows by itself (Bing does) is ignored; only real clicks count
            except Exception:
                pass
            title = getattr(self.pywebview_window, "title", "")
            if title == "Atlas":
                api_obj._queue_open(uri)  # the page shows it in the browser pane
            else:
                self.load_url(uri)         # stay in the same view

        edgechromium.EdgeChrome.on_new_window_request = on_new_window
    except Exception as exc:
        _log("keep_links_inside failed: " + repr(exc))


EXTRA_PACKAGES = (("yt_dlp", "yt-dlp"), ("faster_whisper", "faster-whisper"))   # video watching; an Update brings the code, this brings these
GPU_PACKAGES = (("nvidia.cublas", "nvidia-cublas-cu12"), ("nvidia.cudnn", "nvidia-cudnn-cu12"))   # speech on the graphics card (NVIDIA PCs only)
EXTRAS_STAMP = ROOT / "logs" / "extras_try.txt"
YTDLP_STAMP = ROOT / "logs" / "ytdlp_update.txt"
EXTRAS_DELAY = 20                       # seconds after start before the packages are checked
EXTRAS_CHECK = ("import sys\n"
                "for m in sys.argv[1:]:\n"
                "    try:\n"
                "        __import__(m)\n"
                "    except BaseException:\n"
                "        print(m)\n")


def _stamp_older_than(path, seconds) -> bool:
    try:
        return time.time() - float(path.read_text().strip()) >= seconds
    except (OSError, ValueError):
        return True


def _stamp_now(path) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(str(time.time()))
    except OSError:
        pass


def _install_extras() -> None:
    """Quietly install the packages newer features need (once a day at most, only into this app's own .venv): the video
    packages, the graphics-card speech libraries on PCs with an NVIDIA card, and a weekly yt-dlp refresh (sites change)."""
    try:
        if Path(CHILD_PY).parent.parent.name != ".venv" or CLOUD_ONLY or TUNER:   # cloud copy: no video/voice parts (GBs)
            return
        time.sleep(EXTRAS_DELAY)   # let the window open first: this check is heavy and nothing waits for it
        wanted = list(EXTRA_PACKAGES) + (list(GPU_PACKAGES) if shutil.which("nvidia-smi") else [])
        # one helper process tries every import and prints the ones that fail (it used to be one process per package)
        out, _e, code, _r = no_window.run_capture([CHILD_PY, "-c", EXTRAS_CHECK] + [mod for mod, _pkg in wanted], 180)
        if code != 0:
            _log("extras check could not run (exit %s)" % code)
            return
        failed = set((out or "").split())
        missing = [pkg for mod, pkg in wanted if mod in failed]
        if missing and _stamp_older_than(EXTRAS_STAMP, 24 * 3600):
            _stamp_now(EXTRAS_STAMP)
            _log("installing extra packages: " + ", ".join(missing))
            _o, err, code, _r = no_window.run_capture(
                [CHILD_PY, "-m", "pip", "install", "--disable-pip-version-check", "-q"] + missing, 1800)
            _log("extra packages " + ("installed" if code == 0 else "failed: " + (err.strip().splitlines() or ["?"])[-1][:200]))
        elif not missing and _stamp_older_than(YTDLP_STAMP, 7 * 24 * 3600):
            _stamp_now(YTDLP_STAMP)
            _o, err, code, _r = no_window.run_capture(
                [CHILD_PY, "-m", "pip", "install", "--disable-pip-version-check", "-q", "-U", "yt-dlp"], 600)
            _log("yt-dlp refresh " + ("ok" if code == 0 else "failed: " + (err.strip().splitlines() or ["?"])[-1][:200]))
    except Exception as exc:
        _log("extras failed: " + repr(exc))


def _use_bundled_claude() -> None:
    """A ready-made copy (test PC) can carry Claude itself in bin/claude.exe and a login key in claude_token.txt
    (made with `claude setup-token`), so nothing has to be installed or signed in there."""
    try:
        if (ROOT / "bin" / "claude.exe").exists():
            os.environ["PATH"] = str(ROOT / "bin") + os.pathsep + os.environ.get("PATH", "")
        home_bin = Path.home() / ".local" / "bin"   # where Claude's own installer puts it; Windows does not always look there
        if not shutil.which("claude") and (home_bin / "claude.exe").exists():
            os.environ["PATH"] = os.environ.get("PATH", "") + os.pathsep + str(home_bin)
        tok = ROOT / "claude_token.txt"
        if tok.exists() and not os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"):
            key = tok.read_text(encoding="utf-8-sig").strip()
            if key:
                os.environ["CLAUDE_CODE_OAUTH_TOKEN"] = key
    except Exception as exc:
        _log("bundled claude setup failed: " + repr(exc))


def _read_ollama_url() -> None:
    """A PC that uses another PC's graphics card keeps the address in ollama_url.txt."""
    try:
        url = ollama_addr.read_address(ROOT)   # also fixes a typed "192.168.1.6" (no http://, no port)
        os.environ["OLLAMA_URL"] = url
        if (ROOT / "ollama_url.txt").exists():
            _log("local helper address: " + url)
    except Exception as exc:
        _log("ollama_url.txt failed: " + repr(exc))


def _start_engine():
    """Atlas's own engine for local models. Not on copies without local models, and not when another PC does that work."""
    if TUNER or CLOUD_ONLY or os.environ.get("ATLAS_ENGINE") == "off" or (ROOT / "ollama_url.txt").exists():
        return None
    try:
        eng = local_engine.Engine(log=_log)

        def use():
            if eng.announce():
                os.environ["OLLAMA_URL"] = eng.url
        eng.on_ready = use
        eng.start(ROOT / "logs" / "engine_addr.txt")
        use()
        return eng
    except Exception as exc:
        _log("engine did not start: " + repr(exc))
        return None


def _ui_port() -> int:
    """The port of the page's own little web server. The real Atlas and the Tuner must never share one: the second
    window would load the first one's (older) page. Fixed per app so saved settings (tied to the address) stay."""
    import socket
    want = 42011 if TUNER else 42001
    for port in (want, 0):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", port))
                got = s.getsockname()[1]
            if port == 0:
                _log("ui port %d is taken, using %d" % (want, got))
            return got
        except OSError:
            continue
    return 0


def _theme() -> str:
    """'hermes' = professional look; anything else = cyberpunk. theme.txt is optional."""
    t = os.environ.get("AURA_THEME", "")
    try:
        f = ROOT / "theme.txt"
        if not t and f.exists():
            t = f.read_text(encoding="utf-8-sig").strip()
    except OSError:
        pass
    return t.lower()


def _ensure_shortcut() -> None:
    """Put an Atlas icon on the desktop if there is none, and fix an old one that lacks the Atlas app id/icon
    (installed copies have make_shortcut.ps1)."""
    try:
        script = ROOT / "make_shortcut.ps1"
        if script.exists():
            subprocess.Popen(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), "-IfMissing"],
                             **_hidden())
    except Exception as exc:
        _log("shortcut failed: " + repr(exc))


_instance_lock = None


_HOTKEY = {"name": ""}


def _start_hotkey(api_obj) -> None:
    """Alt+Space from anywhere in Windows (Ctrl+Alt+Space if another program owns Alt+Space): Atlas comes to the
    front with the message box focused; pressing it again while Atlas is in front minimizes it."""
    if TUNER:   # the keys belong to the real Atlas
        return
    def run():
        from ctypes import wintypes
        u = ctypes.windll.user32
        MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_SPACE, WM_HOTKEY = 0x1, 0x2, 0x4000, 0x20, 0x0312
        for mods, name in ((MOD_ALT, "Alt+Space"), (MOD_CONTROL | MOD_ALT, "Ctrl+Alt+Space")):
            if u.RegisterHotKey(None, 1, mods | MOD_NOREPEAT, VK_SPACE):
                _HOTKEY["name"] = name
                break
        else:
            _log("hotkey: Alt+Space and Ctrl+Alt+Space are both taken")
            return
        _log("hotkey: " + _HOTKEY["name"])
        msg = wintypes.MSG()
        while u.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            if msg.message == WM_HOTKEY:
                try:
                    api_obj._hotkey_pressed()
                except Exception as exc:
                    _log("hotkey failed: " + repr(exc))
    threading.Thread(target=run, daemon=True).start()


# ---- "work is done" notifications (Windows toast, like Claude's desktop app) ----
OPEN_CHAT_FILE = LOG_FILE.parent / "open_chat.txt"   # a clicked notification leaves the chat id here
TOAST_SCHEME = "atlas-tuner-open" if TUNER else "atlas-open"   # each copy opens its own notifications
_TOAST_PS = r"""
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml($env:ATLAS_TOAST_XML)
$t = New-Object Windows.UI.Notifications.ToastNotification $x
$t.Tag = $env:ATLAS_TOAST_TAG
$t.Group = 'atlas'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:ATLAS_TOAST_APPID).Show($t)
"""


def _xml(s) -> str:
    return (str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;"))


def _toast_id() -> str:
    """Own id for notifications: Windows caches the first icon per id; raise the number if the icon changes."""
    return _app_id() + ".notify2"


def _fresh_icon(icon: Path) -> Path:
    """A copy of the icon whose file name carries a fingerprint of the picture (logs/icons/<name>_<hash>.ico).
    Windows caches icons by file path (taskbar, desktop, notifications), so a changed picture under the same name
    keeps showing the old one; with the fingerprint every new picture is a new path."""
    try:
        import hashlib
        data = icon.read_bytes()
        out = ROOT / "logs" / "icons" / (icon.stem + "_" + hashlib.md5(data).hexdigest()[:8] + icon.suffix)
        if not out.exists():
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(data)
        return out
    except Exception as exc:
        _log("icon copy failed: " + repr(exc))
        return icon


def _shortcut_icons(icon: Path) -> None:
    """Point this app's own desktop shortcuts at the current icon file (only shortcuts that already use
    an Atlas icon and open this copy of Atlas, never another one on the same PC)."""
    try:
        names = ("Atlas Tuner.lnk", "Atlas Tuning.lnk") if TUNER else ("Atlas.lnk",)
        desk = Path(os.environ.get("USERPROFILE") or Path.home()) / "Desktop"
        todo = [str(desk / n) for n in names if (desk / n).exists()]
        if not todo:
            return
        q = lambda x: "'" + str(x).replace("'", "''") + "'"
        ps = ("$w=New-Object -ComObject WScript.Shell; $ico=" + q(icon) + "; foreach($p in @(" + ",".join(q(t) for t in todo) + ")){ "
              "$s=$w.CreateShortcut($p); $cur=($s.IconLocation -split ',')[0]; "
              "$mine=" + ("$true" if TUNER else "$s.TargetPath.StartsWith(" + q(str(ROOT) + os.sep) + ", 'OrdinalIgnoreCase')") + "; "
              "if($mine -and (Split-Path $cur -Leaf) -like 'aura_*' -and $cur -ne $ico){ $s.IconLocation=$ico+',0'; $s.Save() } }")
        subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], capture_output=True, timeout=30, **no_window.hidden())
    except Exception as exc:
        _log("shortcut icon update failed: " + repr(exc))


def _toast_icon() -> Path:
    """PNG copy of the app icon (same picture as the taskbar), for the notification."""
    ico = ROOT / "app" / ("aura_tuner_blue.ico" if TUNER else "aura_pro3.ico" if _theme() == "hermes" else "aura_icon4.ico")
    ico = _fresh_icon(ico)
    png = ROOT / "logs" / ("toast_" + ico.stem + ".png")
    try:
        from PIL import Image
        png.parent.mkdir(exist_ok=True)
        Image.open(ico).convert("RGBA").save(png)
    except Exception as exc:
        _log("notification icon failed: " + repr(exc))
    return png


def _register_toast_identity() -> None:
    """Name + logo on the notification (an unpackaged app needs its id registered), and the atlas-open: link
    a clicked notification opens (it starts app.py, which hands the chat to the running Atlas)."""
    try:
        import winreg
        icon = _toast_icon()
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Software\\Classes\\AppUserModelId\\" + _toast_id()) as k:
            winreg.SetValueEx(k, "DisplayName", 0, winreg.REG_SZ, "Atlas")
            if icon.exists():
                winreg.SetValueEx(k, "IconUri", 0, winreg.REG_SZ, str(icon))
            winreg.SetValueEx(k, "IconBackgroundColor", 0, winreg.REG_SZ, "FF060709")
        exe = sys.executable
        if exe.lower().endswith("python.exe") and Path(exe[:-10] + "pythonw.exe").exists():
            exe = exe[:-10] + "pythonw.exe"   # no console window when a notification is clicked
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Software\\Classes\\" + TOAST_SCHEME) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, "URL:Atlas chat")
            winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Software\\Classes\\" + TOAST_SCHEME + "\\shell\\open\\command") as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, '"{}" "{}"{} --open-chat "%1"'.format(exe, ROOT / "app" / "app.py", " --tuner" if TUNER else ""))
    except Exception as exc:
        _log("notification setup failed: " + repr(exc))


def _show_toast(sid, title, body) -> None:
    """One Windows notification: Atlas name + logo on top, the chat title in bold, the start of the answer.
    Clicking it opens that chat. A newer one for the same chat replaces the older one."""
    xml = ('<toast activationType="protocol" launch="{l}"><visual><binding template="ToastGeneric">'
           '<text hint-maxLines="1">{t}</text><text>{b}</text></binding></visual>'
           '<audio src="ms-winsoundevent:Notification.Default"/></toast>').format(
        l=_xml(TOAST_SCHEME + ":" + sid), t=_xml(title), b=_xml(body))
    env = dict(os.environ, ATLAS_TOAST_XML=xml, ATLAS_TOAST_TAG=str(sid)[:16], ATLAS_TOAST_APPID=_toast_id())
    _out, err, code, _r = no_window.run_capture(
        ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", _TOAST_PS], 30, env=env)
    if code:
        _log("notification failed: " + (err or "")[-400:])


def _hand_over_open_chat(argv) -> None:
    """Started by a clicked notification (--open-chat atlas-open:<id>): leave the chat id for Atlas."""
    for i, a in enumerate(argv):
        if a == "--open-chat" and i + 1 < len(argv):
            sid = argv[i + 1].split(":", 1)[-1].strip().strip("/")
            if sid.isalnum():
                try:
                    OPEN_CHAT_FILE.parent.mkdir(parents=True, exist_ok=True)
                    OPEN_CHAT_FILE.write_text(sid, encoding="utf-8")
                except OSError:
                    pass


def _already_running() -> bool:
    """One Atlas per install folder: if it is open already, bring that window to the front and say so."""
    global _instance_lock
    try:
        import hashlib
        k = ctypes.windll.kernel32
        k.CreateMutexW.restype = ctypes.c_void_p
        name = "Local\\AuraApp_" +hashlib.md5((str(ROOT).lower() + "|" + _theme()).encode("utf-8")).hexdigest()[:16]
        _instance_lock = k.CreateMutexW(None, False, name)
        pid_file = LOG_FILE.parent / "window.pid"
        if ctypes.GetLastError() != 183:  # 183 = the mutex existed already
            try:
                pid_file.parent.mkdir(parents=True, exist_ok=True)
                pid_file.write_text(str(os.getpid()), encoding="utf-8")
            except OSError:
                pass
            return False
        u = ctypes.windll.user32
        u.FindWindowExW.restype = ctypes.c_void_p
        u.FindWindowExW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_wchar_p]
        for fn in (u.IsIconic, u.SetForegroundWindow):
            fn.argtypes = [ctypes.c_void_p]
        u.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
        want, hwnd, pid = _read_text(pid_file).strip(), None, ctypes.c_ulong()
        while True:   # the Tuner's window is called "Atlas" too: take the one of this copy
            hwnd = u.FindWindowExW(None, hwnd, None, "Atlas")
            if not hwnd:
                break
            u.GetWindowThreadProcessId(ctypes.c_void_p(hwnd), ctypes.byref(pid))
            if not want or str(pid.value) == want:
                break
        if hwnd:
            if u.IsIconic(hwnd):
                u.ShowWindow(hwnd, 9)  # restore a minimized window
            u.SetForegroundWindow(hwnd)
        return True
    except Exception as exc:
        _log("single-instance check failed: " + repr(exc))
        return False


def main() -> None:
    import webview

    updated = _wait_for_old_aura(sys.argv[1:])  # after an update: let the old window close first
    os.environ.setdefault("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--autoplay-policy=no-user-gesture-required")  # videos may start without a click
    _hand_over_open_chat(sys.argv[1:])
    if _already_running():
        return
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(_app_id())  # before any window exists
    except Exception:
        pass
    _use_bundled_claude()
    threading.Thread(target=_check_login_at_start, daemon=True).start()
    for folder in (CHATS_DIR, LOG_FILE.parent):  # a fresh install has neither
        try:
            folder.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
    _read_ollama_url()
    _ensure_shortcut()
    threading.Thread(target=_install_extras, daemon=True).start()   # video watching needs two packages

    width, height, x, y = _window_geometry()
    api_obj = Api()
    if updated:
        api_obj._updated_to = _local_version()
        _log("started after update, v" + api_obj._updated_to)
    note = ROOT / "logs" / "updated_to.txt"   # installed while closing last time
    if note.exists():
        if (_read_text(note) or "").strip() == _local_version():
            api_obj._updated_to = _local_version()
        _unlink(note)
    _keep_links_inside(api_obj)
    try:
        api_obj._ctl_srv = _start_control(api_obj)
    except Exception as exc:
        _log("control server failed: " + repr(exc))

    api_obj._engine = _start_engine()
    _start_hotkey(api_obj)
    threading.Thread(target=api_obj._scheduler, daemon=True).start()
    threading.Thread(target=_register_toast_identity, daemon=True).start()
    threading.Thread(target=api_obj._open_chat_watch, daemon=True).start()
    api_obj._main_win = webview.create_window(
        "Atlas",   # the code finds its own window by this title (the Tuner shows its name in the page instead)
        url=str(ROOT / "app" / ("web_hermes" if _theme() == "hermes" else "web") / "index.html"),
        js_api=api_obj,
        width=width,
        height=height,
        x=-32000,   # created off-screen; _reveal_window puts it at (x, y) once the frame is removed
        y=-32000,
        min_size=(760, 520),
        background_color="#060709",
        text_select=True,
    )
    try:
        # a saved (not private) browser profile: settings, theme, effort, panel sizes... survive a restart
        store = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / ("Atlas Tuner" if TUNER else "Atlas") / "webview"
        try:
            store.mkdir(parents=True, exist_ok=True)
            for cache in ("Cache", "Code Cache", "GPUCache"):   # old copies of Atlas's own page must never outlive an update (settings stay)
                shutil.rmtree(store / "EBWebView" / "Default" / cache, ignore_errors=True)
            webview.start(_set_window_icon, private_mode=False, storage_path=str(store), http_port=_ui_port())
        except TypeError:   # an older pywebview without these options
            webview.start(_set_window_icon)
    finally:
        api_obj._shutdown()
        api_obj._install_staged()
        if api_obj._restarting:  # the new Atlas is waiting for this process to end: do not linger
            os._exit(0)


if __name__ == "__main__":
    main()
