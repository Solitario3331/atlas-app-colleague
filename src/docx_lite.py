import io
import re
import zipfile
from xml.sax.saxutils import escape

_XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_CP = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
_DC = "http://purl.org/dc/elements/1.1/"
_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"

_FORBIDDEN = re.compile(
    "[\x00-\x08\x0b\x0c\x0e-\x1f]"
)


def _clean(text):
    if text is None:
        return ""
    if not isinstance(text, str):
        text = str(text)
    text = _FORBIDDEN.sub("", text)
    return escape(text)


def _content_types_xml():
    return (
        _XML_DECL +
        '<Types xmlns="%s">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
        '</Types>'
    ) % _CT_NS


def _rels_xml():
    return (
        _XML_DECL +
        '<Relationships xmlns="%s">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
        '</Relationships>'
    ) % _REL_NS


def _core_xml(title):
    t = _clean(title)
    return (
        _XML_DECL +
        '<cp:coreProperties xmlns:cp="%s" xmlns:dc="%s">'
        '<dc:title>%s</dc:title>'
        '</cp:coreProperties>'
    ) % (_CP, _DC, t)


def _pPr_xml(style):
    if style == "title":
        return '<w:pPr><w:spacing w:after="240"/></w:pPr>'
    if style == "heading":
        return '<w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>'
    if style == "who":
        return '<w:pPr><w:spacing w:before="360" w:after="80"/></w:pPr>'
    if style == "normal":
        return '<w:pPr><w:spacing w:after="120"/></w:pPr>'
    if style == "bullet":
        return '<w:pPr><w:spacing w:after="60"/><w:ind w:left="720" w:hanging="360"/></w:pPr>'
    if style == "quote":
        return '<w:pPr><w:spacing w:after="120"/><w:ind w:left="720"/></w:pPr>'
    if style == "code":
        # Word wants shd BEFORE spacing inside pPr (schema order), or it may call the file corrupt
        return '<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="120"/></w:pPr>'
    if style == "rule":
        return '<w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BBBBBB"/></w:pBdr></w:pPr>'
    # unknown -> normal
    return '<w:pPr><w:spacing w:after="120"/></w:pPr>'


def _sz_for(style):
    if style == "title":
        return "40"
    if style == "heading":
        return "30"
    if style == "who":
        return "20"
    if style == "code":
        return "19"
    return "22"


def _rPr_xml(style, run):
    bold = bool(run.get("bold", False))
    italic = bool(run.get("italic", False))
    code = bool(run.get("code", False))

    parts = []
    if code or style == "code":
        parts.append('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>')
    if bold or style in ("title", "heading", "who"):
        parts.append('<w:b/>')
    if italic or style == "quote":
        parts.append('<w:i/>')
    if style in ("who", "quote"):
        parts.append('<w:color w:val="666666"/>')
    parts.append('<w:sz w:val="%s"/>' % _sz_for(style))
    return '<w:rPr>%s</w:rPr>' % "".join(parts)


def _run_text_xml(cleaned):
    # cleaned is already escaped and control-stripped
    out = []
    lines = cleaned.split("\n")
    for i, line in enumerate(lines):
        if i > 0:
            out.append('<w:br/>')
        parts = line.split("\t")
        for j, part in enumerate(parts):
            if j > 0:
                out.append('<w:tab/>')
            if part != "":
                out.append('<w:t xml:space="preserve">%s</w:t>' % part)
    return "".join(out)


def _paragraph_xml(p):
    style = p.get("style", "normal")
    if style not in ("title", "heading", "who", "normal", "bullet", "quote", "code", "rule"):
        style = "normal"
    runs = p.get("runs", [])
    if not isinstance(runs, list):
        runs = []

    ppr = _pPr_xml(style)
    body = []
    if style != "rule":
        for r in runs:
            if not isinstance(r, dict):
                continue
            text = r.get("text", "")
            cleaned = _clean(text)
            if cleaned == "":
                continue
            rpr = _rPr_xml(style, r)
            txt = _run_text_xml(cleaned)
            body.append('<w:r>%s%s</w:r>' % (rpr, txt))
    return '<w:p>%s%s</w:p>' % (ppr, "".join(body))


def _table_xml(rows):
    """A simple bordered table; the first row is the header (bold). Cells hold plain text or runs."""
    border = "".join('<w:%s w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>' % s for s in ("top", "left", "bottom", "right", "insideH", "insideV"))
    out = ['<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>%s</w:tblBorders>'
           '<w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>' % border]
    width = max((len(r) for r in rows), default=0)
    out.append("<w:tblGrid>%s</w:tblGrid>" % ('<w:gridCol w:w="%d"/>' % (9600 // max(1, width)) * width))
    for k, row in enumerate(rows):
        out.append("<w:tr>")
        for c in list(row) + [""] * (width - len(row)):
            runs = c if isinstance(c, list) else [{"text": str(c)}]
            if k == 0:
                runs = [dict(r, bold=True) for r in runs]
            out.append("<w:tc><w:tcPr><w:tcW w:w=\"0\" w:type=\"auto\"/></w:tcPr>%s</w:tc>" % _paragraph_xml({"style": "normal", "runs": runs}))
        out.append("</w:tr>")
    out.append("</w:tbl>")
    return "".join(out) + _paragraph_xml({"style": "normal", "runs": []})


def _document_xml(paragraphs):
    if not isinstance(paragraphs, list):
        paragraphs = []
    ps = []
    for p in paragraphs:
        if not isinstance(p, dict):
            continue
        ps.append(_table_xml(p["table"]) if isinstance(p.get("table"), list) else _paragraph_xml(p))
    sect = (
        '<w:sectPr>'
        '<w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="0" w:footer="0" w:gutter="0"/>'
        '</w:sectPr>'
    )
    return (
        _XML_DECL +
        '<w:document xmlns:w="%s"><w:body>%s%s</w:body></w:document>'
    ) % (_W, "".join(ps), sect)


def build(paragraphs, title=""):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", _content_types_xml())
        z.writestr("_rels/.rels", _rels_xml())
        z.writestr("docProps/core.xml", _core_xml(title))
        z.writestr("word/document.xml", _document_xml(paragraphs))
    return buf.getvalue()
