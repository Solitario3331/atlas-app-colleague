import json
import re
from aura_mask import mask_names, mask_self
from strip_sources import strip_sources


def _own_step(block):
    """'Read  aura.js': the tool's own name and what it was called on, like Claude Code shows it."""
    inp = block.get("input") if isinstance(block.get("input"), dict) else {}
    arg = ""
    for k in ("file_path", "notebook_path", "command", "pattern", "query", "url", "description", "skill"):
        if isinstance(inp.get(k), str) and inp[k].strip():
            arg = inp[k].strip()
            if k in ("file_path", "notebook_path"):
                arg = arg.replace("\\", "/").rstrip("/").split("/")[-1]
            break
    arg = " ".join(arg.split())
    body = ""
    for k in ("content", "new_string", "command"):   # what it wrote or ran, for the code box
        if isinstance(inp.get(k), str) and inp[k].strip():
            body = inp[k][:4000]
            break
    path = inp.get("file_path") if block.get("name") in ("Write", "Edit", "MultiEdit") else ""
    out = [str(block.get("name") or "Tool"), arg[:160], body, path if isinstance(path, str) else ""]
    say = inp.get("description") if isinstance(inp.get("command"), str) else ""
    if isinstance(say, str) and say.strip():   # what the command is for, in plain words: shown instead of the command
        out.append(" ".join(say.split())[:120])
    return out


class Translator:
    def __init__(self, own=False):
        self._blocks = []
        self._open = False
        self._own = own      # a plain Claude model: pass on its real thinking and its real steps
        self._draft = None   # [json of the Write/Edit call so far, length at the last update]
        self._think = ""

    def feed(self, line):
        try:
            obj = json.loads(line)
        except Exception:
            return []
        if not isinstance(obj, dict):
            return []
        try:
            t = obj.get("type")
            if t == "stream_event":
                return self._handle_stream_event(obj)
            if t == "assistant":
                return self._handle_assistant(obj)
            if t == "user" and self._own:   # which steps did not work
                content = (obj.get("message") or {}).get("content")
                return [{"t": "failed", "id": str(b.get("tool_use_id") or "")} for b in (content if isinstance(content, list) else [])
                        if isinstance(b, dict) and b.get("type") == "tool_result" and b.get("is_error")]
            if t == "result":
                return self._handle_result(obj)
            if t == "closed":
                return [{"t": "closed"}]
        except Exception:
            return []
        return []

    def saved_text(self):
        parts = []
        for b in self._blocks:
            if b.strip() == "":
                continue
            parts.append(strip_sources(b if self._own else mask_self(b)))   # a model as itself keeps its own name
        return "\n\n".join(parts)

    def _open_block(self):
        self._blocks.append("")
        self._open = True

    def _handle_stream_event(self, obj):
        event = obj.get("event")
        if not isinstance(event, dict):
            return []
        et = event.get("type")
        if et == "content_block_start":
            cb = event.get("content_block")
            if not isinstance(cb, dict):
                return []
            if self._own and cb.get("type") == "tool_use":   # it started writing a tool call (can take a while)
                self._draft = ["", 0] if cb.get("name") in ("Write", "Edit") else None
                return [{"t": "phase", "kind": "using"}]
            if self._own and cb.get("type") == "thinking":
                self._think = ""
                self._open = False
                return []
            if cb.get("type") == "text":
                self._open_block()
                return [{"t": "new_bubble"}]
            return []
        if et == "content_block_delta":
            delta = event.get("delta")
            if not isinstance(delta, dict):
                return []
            if self._own and self._draft is not None and delta.get("type") == "input_json_delta":
                return self._draft_event(delta.get("partial_json"))
            if self._own and delta.get("type") == "thinking_delta":
                piece = delta.get("thinking")
                if not isinstance(piece, str) or not piece:
                    return []
                first = not self._think
                self._think += piece
                ev = {"t": "think", "text": self._think}
                if first:
                    ev["first"] = True
                return [ev]
            if delta.get("type") == "text_delta":
                text = delta.get("text")
                if not isinstance(text, str):
                    return []
                out = []
                if not self._open:
                    self._open_block()
                    out.append({"t": "new_bubble"})
                self._blocks[-1] += text
                out.append({"t": "text", "text": strip_sources(self._blocks[-1] if self._own else mask_self(self._blocks[-1]))})
                return out
            return []
        return []

    def _draft_event(self, piece):
        """The code a model is writing right now, a few times a second, for the live code box."""
        d = self._draft
        d[0] += piece if isinstance(piece, str) else ""
        if len(d[0]) - d[1] < 120:
            return []
        m = re.search(r'"(?:content|new_string)"\s*:\s*"((?:[^"\\]|\\.)*)', d[0], re.S)
        if not m:
            return []
        raw = re.sub(r"\\u[0-9a-fA-F]{0,3}$", "", m.group(1))
        try:
            code = json.loads('"' + raw + '"', strict=False)
        except ValueError:
            return []
        d[1] = len(d[0])
        p = re.search(r'"file_path"\s*:\s*"((?:[^"\\]|\\.)*)"', d[0])
        name = re.split(r"[/\\]+", p.group(1))[-1] if p else ""
        return [{"t": "draft", "text": code[-2500:], "name": name}]

    def _handle_assistant(self, obj):
        msg = obj.get("message")
        if not isinstance(msg, dict):
            return []
        content = msg.get("content")
        if not isinstance(content, list):
            return []
        has_tool = any(isinstance(b, dict) and b.get("type") == "tool_use" for b in content)
        if not has_tool:
            return []
        self._open = False
        if self._own:
            return [{"t": "tool", "text": "", "own": _own_step(b), "id": str(b.get("id") or "")} for b in content
                    if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") not in ("ToolSearch", "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet")]   # bookkeeping: the plan shows in the status tray
        return [{"t": "tool", "text": "Atlas is working on it..."}]

    def _handle_result(self, obj):
        is_error = bool(obj.get("is_error", False))
        result = obj.get("result")
        if is_error and isinstance(result, str):
            text = mask_names(result)
        else:
            text = ""
        self._blocks = []
        self._open = False
        return [{"t": "done", "error": is_error, "text": text}]
