"""Save a picture of the Atlas window (what the user sees, including the preview panel) to logs/aura_shot.png.
usage: python aura_shot.py   -> prints the file path; then look at that picture."""
import json
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "logs" / "aura_shot.png"

try:
    info = json.loads((ROOT / "logs" / "aura_ctl.json").read_text(encoding="utf-8"))
    r = requests.get("http://127.0.0.1:%d/shot" % int(info["port"]), params={"token": info["token"]}, timeout=15)
    print(str(OUT) if r.status_code == 200 and OUT.exists() else "Could not take a picture of the Atlas window.")
except Exception as exc:
    print("Could not take a picture of the Atlas window (%s)." % type(exc).__name__)
