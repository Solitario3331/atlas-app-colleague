import json


class GatewayError(Exception):
    pass


class ModelNotAllowed(ValueError):
    pass


def _parse_price(value):
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def parse_models(payload, build_mode=True):
    if not isinstance(payload, dict):
        return []
    data = payload.get("data")
    if not isinstance(data, list):
        return []

    models = []
    for entry in data:
        if not isinstance(entry, dict):
            continue
        mid = entry.get("id")
        if not isinstance(mid, str) or not mid:
            continue

        name = entry.get("name")
        if not isinstance(name, str) or not name:
            name = mid

        context = entry.get("context_length")
        if isinstance(context, bool) or not isinstance(context, int):
            context = 0

        pricing = entry.get("pricing")
        if not isinstance(pricing, dict):
            pricing = {}
        price_in = _parse_price(pricing.get("prompt"))
        price_out = _parse_price(pricing.get("completion"))

        arch = entry.get("architecture")
        if not isinstance(arch, dict):
            arch = {}
        input_modalities = arch.get("input_modalities")
        if not isinstance(input_modalities, list):
            input_modalities = []
        vision = "image" in input_modalities

        params = entry.get("supported_parameters")
        if not isinstance(params, list):
            params = []
        reasoning = "reasoning" in params or "include_reasoning" in params   # can think (and be told not to)
        effort = "reasoning_effort" in params                                 # accepts an effort level

        free = mid.endswith(":free") or (price_in == 0.0 and price_out == 0.0)

        outputs = arch.get("output_modalities")
        # a normal chat model answers with text only (music, image and video makers do not belong in a chat)
        chat = (not isinstance(outputs, list)) or (len(outputs) > 0 and all(o == "text" for o in outputs))

        models.append({
            "id": mid,
            "name": name,
            "free": free,
            "context": context,
            "price_in": price_in,
            "price_out": price_out,
            "vision": vision,
            "chat": chat,
            "reasoning": reasoning,
            "effort": effort,
            "tools": "tools" in params,
        })

    if build_mode:
        models = [m for m in models if m["free"]]

    models.sort(key=lambda m: (not m["free"], m["name"].lower()))
    return models


def check_model_allowed(model_id, catalog, build_mode=True):
    for m in catalog:
        if m.get("id") == model_id:
            if build_mode and not m.get("free"):
                raise ModelNotAllowed(f"Model {model_id} is not free")
            return None
    raise ModelNotAllowed(f"Model {model_id} not found")


def build_chat_request(model, messages, max_tokens=1024, temperature=0.7, reasoning=None, tools=None):
    if not isinstance(messages, list) or not messages:
        raise ValueError("messages must be a non-empty list")

    cleaned = []
    for msg in messages:
        if not isinstance(msg, dict):
            raise ValueError("each message must be a dict")
        role = msg.get("role")
        if role == "tool":   # the result of a tool the model used
            if not msg.get("tool_call_id") or not isinstance(msg.get("content"), str):
                raise ValueError("a tool message needs tool_call_id and text")
            cleaned.append({"role": "tool", "tool_call_id": str(msg["tool_call_id"]), "content": msg["content"]})
            continue
        if role == "assistant" and msg.get("tool_calls"):
            one = {"role": "assistant", "content": msg.get("content") or "", "tool_calls": msg["tool_calls"]}
            if msg.get("reasoning_details"):   # some models refuse the next step without their own notes
                one["reasoning_details"] = msg["reasoning_details"]
            cleaned.append(one)
            continue
        if role not in ("system", "user", "assistant"):
            raise ValueError("invalid role")
        content = msg.get("content")
        if isinstance(content, list) and role == "user":   # text + pictures: [{"type": "text"...}, {"type": "image_url"...}]
            if not content or not all(isinstance(p, dict) and p.get("type") in ("text", "image_url") for p in content):
                raise ValueError("invalid content parts")
        elif not isinstance(content, str) or not content.strip():
            raise ValueError("content must be a non-empty string")
        cleaned.append({"role": role, "content": content})

    try:
        mt = int(max_tokens)
    except (TypeError, ValueError):
        mt = 1024
    mt = max(1, min(8192, mt))

    try:
        t = float(temperature)
    except (TypeError, ValueError):
        t = 0.7
    t = max(0.0, min(2.0, t))

    req = {
        "model": model,
        "messages": cleaned,
        "stream": True,
        "max_tokens": mt,
        "temperature": t,
    }
    if isinstance(reasoning, dict) and reasoning:   # e.g. {"effort": "high"} or {"enabled": False}
        req["reasoning"] = reasoning
    if tools:
        req["tools"] = tools
    return req


def parse_delta(line):
    """The raw delta of a stream line ({} when there is none): tool calls and reasoning details come in here."""
    if isinstance(line, bytes):
        line = line.decode("utf-8", errors="replace")
    line = line.strip()
    if not line.startswith("data:"):
        return {}
    try:
        delta = json.loads(line[5:].strip())["choices"][0]["delta"]
        return delta if isinstance(delta, dict) else {}
    except (ValueError, TypeError, KeyError, IndexError):
        return {}


def add_tool_calls(calls, delta):
    """Tool calls arrive in pieces: put the pieces of this delta into the list `calls`."""
    parts = delta.get("tool_calls")
    for part in parts if isinstance(parts, list) else []:
        if not isinstance(part, dict):
            continue
        fn = part.get("function") if isinstance(part.get("function"), dict) else {}
        idx = part.get("index")
        if not isinstance(idx, int) or isinstance(idx, bool):
            idx = len(calls) if (part.get("id") or fn.get("name") or not calls) else len(calls) - 1
        idx = max(0, min(idx, len(calls)))
        if idx == len(calls):
            calls.append({"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
        c = calls[idx]
        if part.get("id"):
            c["id"] = str(part["id"])
        if fn.get("name"):
            c["function"]["name"] = str(fn["name"])
        args = fn.get("arguments")
        if isinstance(args, dict):
            args = json.dumps(args)
        if isinstance(args, str):
            c["function"]["arguments"] += args
    return calls


def parse_stream_line(line):
    if isinstance(line, bytes):
        line = line.decode("utf-8", errors="replace")
    line = line.strip()
    if not line or line.startswith(":"):
        return ("skip", "")
    if line == "data: [DONE]":
        return ("done", "")
    if line.startswith("data:"):
        payload = line[5:].strip()
        try:
            obj = json.loads(payload)
        except (ValueError, TypeError):
            return ("skip", "")
        if not isinstance(obj, dict):
            return ("skip", "")
        if "error" in obj:
            err = obj["error"]
            if isinstance(err, dict):
                msg = err.get("message")
                if isinstance(msg, str) and msg:
                    return ("error", msg)
            return ("error", "Unknown error")
        choices = obj.get("choices")
        if isinstance(choices, list) and choices:
            first = choices[0]
            if isinstance(first, dict):
                delta = first.get("delta")
                if isinstance(delta, dict):
                    content = delta.get("content")
                    if isinstance(content, str) and content:
                        return ("text", content)
                    thought = delta.get("reasoning")
                    if isinstance(thought, str) and thought:
                        return ("think", thought)
        return ("skip", "")
    return ("skip", "")


def friendly_error(status, body=""):
    if status in (401, 403):
        msg = "Your API key was rejected"
    elif status == 402:
        msg = "You need more credit"
    elif status == 404:
        msg = "That model was not found"
    elif status == 429:
        msg = "This free model is at its shared limit right now, please try again later"
    elif status in (408, 504):
        msg = "The request took too long"
    elif 500 <= status <= 599:
        msg = "The provider had a problem"
    else:
        msg = "Something went wrong"

    if body:
        try:
            obj = json.loads(body)
            if isinstance(obj, dict):
                err = obj.get("error")
                if isinstance(err, dict):
                    m = err.get("message")
                    if isinstance(m, str) and m:
                        m = m[:120]
                        msg += " (" + m + ")"
        except (ValueError, TypeError):
            pass
    return msg


class Gateway:
    def __init__(self, api_key, build_mode=True, http=None):
        self.api_key = api_key
        self.build_mode = build_mode
        self.http = http
        self._catalog = None

    def _require_key(self):
        if not self.api_key or not self.api_key.strip():
            raise GatewayError("A valid API key is required")

    def models(self, refresh=False):
        self._require_key()
        if self._catalog is not None and not refresh:
            return self._catalog
        status, text = self.http.get("https://openrouter.ai/api/v1/models",
                                     {"Authorization": "Bearer " + self.api_key})
        if status != 200:
            raise GatewayError(friendly_error(status, text))
        self._catalog = parse_models(json.loads(text), self.build_mode)
        return self._catalog

    def chat(self, model, messages, on_think=None, calls=None, details=None, **kw):
        self._require_key()
        if self._catalog is None:
            self.models()
        check_model_allowed(model, self._catalog, self.build_mode)
        request = build_chat_request(model, messages, **kw)
        status, lines = self.http.post_stream(
            "https://openrouter.ai/api/v1/chat/completions",
            {"Authorization": "Bearer " + self.api_key,
             "Content-Type": "application/json"},
            request)
        if status != 200:
            body = "".join(str(l) for l in lines)
            raise GatewayError(friendly_error(status, body))
        for line in lines:
            kind, value = parse_stream_line(line)
            if calls is not None or details is not None:
                delta = parse_delta(line)
                if calls is not None:
                    add_tool_calls(calls, delta)
                if details is not None and isinstance(delta.get("reasoning_details"), list):
                    details.extend(delta["reasoning_details"])
            if kind == "text":
                yield value
            elif kind == "think":
                if on_think:
                    on_think(value)
            elif kind == "done":
                break
            elif kind == "error":
                raise GatewayError(value)
