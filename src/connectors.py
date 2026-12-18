"""Atlas Connections: sign in to an app's own online connector (MCP server with OAuth) and hand it to Claude Code.

Flow for one app (all standard MCP authorization, no app-specific code):
  1. discover(): the app's MCP address -> its sign-in server (protected-resource + authorization-server metadata)
  2. register(): Atlas registers itself there as a public client (dynamic client registration), once
  3. begin(): a PKCE sign-in address for the app's own login page (shown in a small Atlas window)
  4. finish(): the code from the redirect -> tokens, saved for this Windows user (not in the app folder)
  5. claude_add(): Claude Code gets the app as user-level server "atlas-<id>"; its headersHelper runs
     `python connectors.py header <id>`, which prints fresh headers (refreshing the token when needed)

Command line: python connectors.py header <id>   -> JSON {"Authorization": "Bearer ..."} (for Claude Code)
"""
import base64
import hashlib
import json
import os
import secrets
import sys
import time
from pathlib import Path
from urllib.parse import urlencode, urlsplit

import requests

APPS = {   # only apps whose connector lets any client register itself
    "notion": {"name": "Notion", "url": "https://mcp.notion.com/mcp"},
    "linear": {"name": "Linear", "url": "https://mcp.linear.app/mcp"},
    "canva": {"name": "Canva", "url": "https://mcp.canva.com/mcp"},
    "figma": {"name": "Figma", "url": "https://mcp.figma.com/mcp"},
    "stripe": {"name": "Stripe", "url": "https://mcp.stripe.com"},
    "paypal": {"name": "PayPal", "url": "https://mcp.paypal.com/mcp"},
}
PORT = 47561                      # fixed local port for the sign-in redirect (registered with each app)
REDIRECT = "http://127.0.0.1:%d/callback" % PORT
TIMEOUT = 15


def store_path() -> Path:
    base = os.environ.get("ATLAS_CONN_STORE") or os.path.join(os.environ.get("LOCALAPPDATA") or str(Path.home()), "Atlas", "connections.json")
    return Path(base)


def _load() -> dict:
    try:
        return json.loads(store_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _save(data: dict) -> None:
    p = store_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data), encoding="utf-8")
    os.replace(tmp, p)


def _get_json(url: str):
    try:
        r = requests.get(url, timeout=TIMEOUT)
        if r.ok and "json" in r.headers.get("content-type", ""):
            return r.json()
    except (requests.RequestException, ValueError):
        pass
    return None


def discover(url: str) -> dict:
    """The sign-in server's metadata for an MCP address (tries the path-specific and the root well-known names)."""
    parts = urlsplit(url)
    origin = "%s://%s" % (parts.scheme, parts.netloc)
    path = parts.path.rstrip("/")
    res = None
    for cand in ([origin + "/.well-known/oauth-protected-resource" + path] if path else []) + [origin + "/.well-known/oauth-protected-resource"]:
        res = _get_json(cand)
        if res:
            break
    issuers = (res or {}).get("authorization_servers") or [origin]
    issuer = issuers[0].rstrip("/")
    ip = urlsplit(issuer)
    iorigin, ipath = "%s://%s" % (ip.scheme, ip.netloc), ip.path.rstrip("/")
    for cand in ([iorigin + "/.well-known/oauth-authorization-server" + ipath] if ipath else []) + [
            iorigin + "/.well-known/oauth-authorization-server", issuer + "/.well-known/oauth-authorization-server",
            iorigin + "/.well-known/openid-configuration" + ipath, issuer + "/.well-known/openid-configuration"]:
        md = _get_json(cand)
        if md and md.get("authorization_endpoint") and md.get("token_endpoint"):
            md["_resource"] = (res or {}).get("resource") or url
            md["_scopes"] = (res or {}).get("scopes_supported") or md.get("scopes_supported") or []
            return md
    raise RuntimeError("This app's sign-in could not be found.")


def register(app_id: str, md: dict) -> dict:
    """Atlas's client id at this app (registered once, then reused)."""
    data = _load()
    known = data.get("clients", {}).get(app_id)
    if known and known.get("redirect") == REDIRECT:
        return known
    reg = md.get("registration_endpoint")
    if not reg:
        raise RuntimeError("This app does not let Atlas sign in on its own yet.")
    r = requests.post(reg, json={"client_name": "Atlas", "redirect_uris": [REDIRECT], "grant_types": ["authorization_code", "refresh_token"],
                                 "response_types": ["code"], "token_endpoint_auth_method": "none"}, timeout=TIMEOUT)
    if not r.ok:
        raise RuntimeError("The app did not accept Atlas (%d)." % r.status_code)
    body = r.json()
    client = {"client_id": body["client_id"], "client_secret": body.get("client_secret") or "", "redirect": REDIRECT}
    data.setdefault("clients", {})[app_id] = client
    _save(data)
    return client


def _pkce():
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(40)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def begin(app_id: str) -> dict:
    """{url, state}: the app's own login page; remembers what finish() needs."""
    if app_id not in APPS:
        raise ValueError("unknown app")
    md = discover(APPS[app_id]["url"])
    client = register(app_id, md)
    verifier, challenge = _pkce()
    state = secrets.token_urlsafe(24)
    q = {"response_type": "code", "client_id": client["client_id"], "redirect_uri": REDIRECT, "state": state,
         "code_challenge": challenge, "code_challenge_method": "S256", "resource": md["_resource"]}
    if md["_scopes"]:
        q["scope"] = " ".join(md["_scopes"])
    data = _load()
    data.setdefault("pending", {})[state] = {"app": app_id, "verifier": verifier, "token_endpoint": md["token_endpoint"],
                                             "resource": md["_resource"], "t": time.time()}
    _save(data)
    return {"url": md["authorization_endpoint"] + ("&" if "?" in md["authorization_endpoint"] else "?") + urlencode(q), "state": state}


def _token_request(endpoint: str, form: dict, client: dict) -> dict:
    if client.get("client_secret"):
        form = dict(form, client_secret=client["client_secret"])
    r = requests.post(endpoint, data=form, headers={"Accept": "application/json"}, timeout=TIMEOUT)
    if not r.ok:
        raise RuntimeError("Sign-in was not accepted (%d)." % r.status_code)
    tok = r.json()
    if not tok.get("access_token"):
        raise RuntimeError("The app sent no sign-in key.")
    return tok


def finish(state: str, code: str) -> str:
    """Trade the code from the redirect for tokens. Returns the app id."""
    data = _load()
    pend = data.get("pending", {}).pop(state, None)
    if not pend or time.time() - pend["t"] > 900:
        _save(data)
        raise RuntimeError("This sign-in expired. Try Connect again.")
    app_id = pend["app"]
    client = data.get("clients", {}).get(app_id, {})
    tok = _token_request(pend["token_endpoint"], {"grant_type": "authorization_code", "code": code, "redirect_uri": REDIRECT,
                                                  "client_id": client.get("client_id", ""), "code_verifier": pend["verifier"],
                                                  "resource": pend["resource"]}, client)
    data.setdefault("tokens", {})[app_id] = {"access": tok["access_token"], "refresh": tok.get("refresh_token", ""),
                                             "expires": time.time() + float(tok.get("expires_in") or 3600),
                                             "token_endpoint": pend["token_endpoint"], "resource": pend["resource"]}
    _save(data)
    return app_id


def access_token(app_id: str) -> str:
    """A valid access token, refreshed when it expires within 2 minutes. '' when not signed in."""
    data = _load()
    t = data.get("tokens", {}).get(app_id)
    if not t:
        return ""
    if t["expires"] - time.time() > 120 or not t.get("refresh"):
        return t["access"]
    client = data.get("clients", {}).get(app_id, {})
    try:
        tok = _token_request(t["token_endpoint"], {"grant_type": "refresh_token", "refresh_token": t["refresh"],
                                                   "client_id": client.get("client_id", ""), "resource": t["resource"]}, client)
    except (RuntimeError, requests.RequestException):
        return t["access"]
    t.update(access=tok["access_token"], refresh=tok.get("refresh_token") or t["refresh"], expires=time.time() + float(tok.get("expires_in") or 3600))
    data["tokens"][app_id] = t
    _save(data)
    return t["access"]


def forget(app_id: str) -> None:
    data = _load()
    data.get("tokens", {}).pop(app_id, None)
    _save(data)


def signed_in(app_id: str) -> bool:
    return bool(_load().get("tokens", {}).get(app_id))


def claude_server_json(app_id: str, python: str, script: str) -> str:
    """The Claude Code server entry: the app's address + a helper that prints fresh sign-in headers."""
    return json.dumps({"type": "http", "url": APPS[app_id]["url"],
                       "headersHelper": '"%s" "%s" header %s' % (python, script, app_id)})


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "header":
        tok = access_token(sys.argv[2])
        print(json.dumps({"Authorization": "Bearer " + tok} if tok else {}))
    else:
        print("usage: connectors.py header <id>")
