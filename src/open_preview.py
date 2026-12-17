"""Show a web page or a local website in the Atlas preview panel.
usage: python open_preview.py <http(s) address | path to an .html file or a site folder>
Prints one line saying what happened. Never opens the normal browser."""
import json
import os
import sys
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent


def main(arg: str) -> str:
    arg = arg.strip().strip('"')
    params = {}
    if arg.lower().startswith(("http://", "https://")):
        params["url"] = arg
    elif arg and not arg.startswith(("/", "\\")) and "." in arg and not Path(arg).exists() and ":" not in arg[:3]:
        params["url"] = "https://" + arg
    else:
        p = Path(arg).expanduser()
        if p.is_dir():
            for name in ("index.html", "index.htm"):
                if (p / name).is_file():
                    p = p / name
                    break
        if not p.is_file():
            return "That file was not found: " + str(p)
        params["path"] = str(p.resolve())
    try:
        info = json.loads((ROOT / "logs" / "aura_ctl.json").read_text(encoding="utf-8"))
        params["token"] = info["token"]
        params["chat"] = os.environ.get("ATLAS_CHAT") or "-"   # run outside a chat: the page is not tied to any chat
        r = requests.get("http://127.0.0.1:%d/open" % int(info["port"]), params=params, timeout=5)
        if r.status_code == 200:
            return "Opened in the Atlas preview panel: " + (params.get("url") or params.get("path"))
    except Exception as exc:
        return "The Atlas window is not reachable (%s), so nothing was opened." % type(exc).__name__
    return "Atlas refused to open that (only web addresses and .html files in your user folder work)."


if __name__ == "__main__":
    print(main(" ".join(sys.argv[1:])) if len(sys.argv) > 1 else "usage: open_preview.py <address or html file>")
