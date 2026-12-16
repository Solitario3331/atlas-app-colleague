import re

FENCE = "`" * 3

_CODE_SPAN = re.compile(r"`([^`\n]+)`")
_INLINE = re.compile(
    r"\*\*(.+?)\*\*|(?<![*\w])\*(?![\s*])(.+?)(?<![\s*])\*(?![*\w])"
)


def blocks(text):
    if text is None:
        text = ""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    out = []
    para = []

    def flush():
        if para:
            out.append({"kind": "p", "text": "\n".join(para)})
            del para[:]

    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]

        # 1. Fence
        if line.lstrip().startswith(FENCE):
            flush()
            i += 1
            code_lines = []
            while i < n:
                if lines[i].strip().startswith(FENCE):
                    i += 1
                    break
                code_lines.append(lines[i])
                i += 1
            out.append({"kind": "code", "text": "\n".join(code_lines)})
            continue

        # 1b. Table: | a | b | with a |---|---| line under the header
        if re.fullmatch(r"\s*\|.*\|\s*", line) and i + 1 < n and re.fullmatch(r"\s*\|[\s:|-]*-[\s:|-]*\|\s*", lines[i + 1]):
            flush()
            rows = [line]
            i += 2
            while i < n and re.fullmatch(r"\s*\|.*\|\s*", lines[i]):
                rows.append(lines[i])
                i += 1
            out.append({"kind": "table", "rows": [[c.strip() for c in r.strip()[1:-1].split("|")] for r in rows]})
            continue

        # 2. Rule
        if re.fullmatch(r"\s*(-{3,}|\*{3,}|_{3,})\s*", line):
            flush()
            out.append({"kind": "hr"})
            i += 1
            continue

        # 3. Heading
        m = re.fullmatch(r"(#{1,6})\s+(.*)", line.strip())
        if m:
            flush()
            out.append({"kind": "h", "level": len(m.group(1)), "text": m.group(2).strip()})
            i += 1
            continue

        # 4. Quote
        m = re.fullmatch(r"\s*>\s?(.*)", line)
        if m:
            flush()
            qlines = []
            while i < n:
                qm = re.fullmatch(r"\s*>\s?(.*)", lines[i])
                if not qm:
                    break
                qlines.append(qm.group(1).rstrip())
                i += 1
            out.append({"kind": "quote", "text": "\n".join(qlines)})
            continue

        # 5. Lists
        m = re.fullmatch(r"\s*[-*+]\s+(.*)", line)
        if m:
            flush()
            out.append({"kind": "li", "marker": "\u2022", "text": m.group(1).strip()})
            i += 1
            continue
        m = re.fullmatch(r"\s*(\d{1,4})[.)]\s+(.*)", line)
        if m:
            flush()
            out.append({"kind": "li", "marker": m.group(1) + ".", "text": m.group(2).strip()})
            i += 1
            continue

        # 6. Blank
        if line.strip() == "":
            flush()
            i += 1
            continue

        # 7. Paragraph
        para.append(line.strip())
        i += 1

    flush()
    return out


def _run(text, bold=False, italic=False, code=False):
    return {"text": text, "bold": bold, "italic": italic, "code": code}


def _scan_plain(segment, result):
    pos = 0
    for m in _INLINE.finditer(segment):
        if m.start() > pos:
            result.append(_run(segment[pos:m.start()]))
        if m.group(1) is not None:
            result.append(_run(m.group(1), bold=True))
        else:
            result.append(_run(m.group(2), italic=True))
        pos = m.end()
    if pos < len(segment):
        result.append(_run(segment[pos:]))


def runs(text):
    if not text:
        return []
    raw = []
    pos = 0
    for m in _CODE_SPAN.finditer(text):
        if m.start() > pos:
            _scan_plain(text[pos:m.start()], raw)
        raw.append(_run(m.group(1), code=True))
        pos = m.end()
    if pos < len(text):
        _scan_plain(text[pos:], raw)

    merged = []
    for r in raw:
        if r["text"] == "":
            continue
        if merged and all(merged[-1][k] == r[k] for k in ("bold", "italic", "code")):
            merged[-1]["text"] += r["text"]
        else:
            merged.append(dict(r))
    return merged


def plain(text):
    return "".join(r["text"] for r in runs(text))
