/* =====================================================================
   Atlas - the page logic.
   Talks to the Python side through window.pywebview.api (see app/app.py).
   Sections: basics, rich text, messages + status line, chats list,
   pictures, sending, modes, composer, dialog, browser pane, window,
   keyboard, terminal (hidden mode), loading screen, front page, start.
   ===================================================================== */

/* ---------- particle loader: vanilla port of Hermes' loader.tsx, type "fourier-flow" ----------
   window.auraLoader(host) draws into host (an element sized by CSS, color = currentColor).
   Returns stop(). The loop also stops by itself once host leaves the page. */
(function () {
  "use strict";
  var TWO_PI = Math.PI * 2, NS = "http://www.w3.org/2000/svg";

  function baseCurve(name, o) {
    return {
      durationMs: o.durationMs, name: name, particleCount: o.particleCount,
      point: o.point || function () { return { x: 50, y: 50 }; },
      pulseDurationMs: o.pulseDurationMs, rotate: o.rotate || false,
      rotationDurationMs: o.rotationDurationMs || 36000,
      strokeWidth: o.strokeWidth, trailSpan: o.trailSpan
    };
  }
  var FOURIER = baseCurve("Fourier Flow", {
    durationMs: 2200, particleCount: 92, pulseDurationMs: 2000, rotationDurationMs: 15000, strokeWidth: 4.2, trailSpan: 0.31
  });
  FOURIER.point = function (progress, detailScale) {
    var t = progress * TWO_PI;
    var mix = 1 + detailScale * 0.16;
    var x = 17 * Math.cos(t) + 7.5 * Math.cos(3 * t + 0.6 * mix) + 3.2 * Math.sin(5 * t - 0.4);
    var y = 15 * Math.sin(t) + 8.2 * Math.sin(2 * t + 0.25) - 4.2 * Math.cos(4 * t - 0.5 * mix);
    return { x: 50 + x, y: 50 + y };
  };

  function buildPath(config, detailScale, steps) {
    var out = [];
    for (var i = 0; i <= steps; i++) {
      var p = config.point(i / steps, detailScale);
      out.push((i === 0 ? "M" : "L") + " " + p.x.toFixed(2) + " " + p.y.toFixed(2));
    }
    return out.join(" ");
  }
  function detailScaleFor(time, config, phaseOffset) {
    var pulseProgress = ((time + phaseOffset * config.pulseDurationMs) % config.pulseDurationMs) / config.pulseDurationMs;
    var pulseAngle = pulseProgress * TWO_PI;
    return 0.52 + ((Math.sin(pulseAngle + 0.55) + 1) / 2) * 0.48;
  }
  function normalizeProgress(progress) { return ((progress % 1) + 1) % 1; }
  function particleFor(config, index, progress, detailScale, strokeScale) {
    var tailOffset = index / (config.particleCount - 1);
    var point = config.point(normalizeProgress(progress - tailOffset * config.trailSpan), detailScale);
    var fade = Math.pow(1 - tailOffset, 0.56);
    return { opacity: 0.04 + fade * 0.96, radius: (0.9 + fade * 2.7) * strokeScale, x: point.x, y: point.y };
  }
  function rotationFor(time, config, phaseOffset) {
    if (!config.rotate) return 0;
    return -(((time + phaseOffset * config.rotationDurationMs) % config.rotationDurationMs) / config.rotationDurationMs) * 360;
  }

  window.auraLoader = function (host, opts) {
    opts = opts || {};
    var config = FOURIER, pathSteps = opts.pathSteps || 240, strokeScale = opts.strokeScale || 1;
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 100 100"); svg.setAttribute("fill", "none"); svg.setAttribute("aria-hidden", "true");
    var g = document.createElementNS(NS, "g");
    var path = document.createElementNS(NS, "path");
    path.setAttribute("opacity", "0.1"); path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-linecap", "round"); path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("stroke-width", String(config.strokeWidth * strokeScale));
    g.appendChild(path);
    var dots = [];
    for (var i = 0; i < config.particleCount; i++) {
      var c = document.createElementNS(NS, "circle"); c.setAttribute("fill", "currentColor");
      g.appendChild(c); dots.push(c);
    }
    svg.appendChild(g);
    host.textContent = "";
    host.appendChild(svg);

    var frame = 0, stopped = false, startedAt = performance.now(), phaseOffset = Math.random();
    function render(now) {
      if (stopped) return;
      var time = now - startedAt;
      var progress = ((time + phaseOffset * config.durationMs) % config.durationMs) / config.durationMs;
      var detailScale = detailScaleFor(time, config, phaseOffset);
      g.setAttribute("transform", "rotate(" + rotationFor(time, config, phaseOffset) + " 50 50)");
      path.setAttribute("d", buildPath(config, detailScale, pathSteps));
      for (var k = 0; k < dots.length; k++) {
        var p = particleFor(config, k, progress, detailScale, strokeScale);
        dots[k].setAttribute("cx", p.x.toFixed(2)); dots[k].setAttribute("cy", p.y.toFixed(2));
        dots[k].setAttribute("r", p.radius.toFixed(2)); dots[k].setAttribute("opacity", p.opacity.toFixed(3));
      }
    }
    var still = (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      || document.body.classList.contains("calm");
    function loop(now) {
      if (stopped) return;
      if (!host.isConnected) { stopped = true; return; }
      render(now);
      frame = requestAnimationFrame(loop);
    }
    render(performance.now());                     // reduced motion: this one static frame only
    if (!still) frame = requestAnimationFrame(loop);
    return function stop() { stopped = true; cancelAnimationFrame(frame); };
  };
})();

(function () {
  "use strict";

  /* ---------- basics ---------- */
  var api = null, started = false;
  var currentId = null, sessions = [], busy = false, stopFn = null;
  var $ = function (id) { return document.getElementById(id); };
  var messagesEl = $("messages"), input = $("input"), sendBtn = $("sendBtn");
  var noop = function () {};
  var calmMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  var G_CLAUDE = "Anthropic", G_PC = "Local";
  var MODES = [
    { id: "atlas", label: "Atlas", full: "Atlas", tip: "Sonnet 5.6 plus Qwen on this PC, the all-round helper", group: "Atlas" },
    { id: "fable", label: "Fable 5.2", tip: "Strongest, for the hardest work", group: G_CLAUDE },
    { id: "opus", label: "Opus 5.6", tip: "Deep and careful, for big jobs", group: G_CLAUDE },
    { id: "claude", label: "Sonnet 5.6", tip: "Smart and quick, the everyday choice", group: G_CLAUDE },
    { id: "auto", label: "Haiku 5.5", tip: "Fastest, for light tasks (no thinking)", group: G_CLAUDE },
    { id: "qwen", label: "Qwen 3.8", tip: "Runs on this PC, free and private", group: G_PC }
  ];
  var mode = "atlas";
  function isChatMode(m) { return m === "atlas" || m === "claude" || m === "auto" || m === "opus" || m === "fable"; } // Claude chats stream; the others run as jobs
  function isOlMode(m) { return String(m).indexOf("ol:") === 0; }                    // another model installed on this PC (Ollama)
  function isOrMode(m) { return String(m).indexOf("or:") === 0; }                    // an OpenRouter model

  function uiLog(m) { try { if (api && api.ui_log) api.ui_log(String(m)); } catch (x) { /* ignore */ } }
  window.addEventListener("error", function (e) { uiLog("JS error: " + e.message + " @" + (e.lineno || "?")); });
  window.addEventListener("unhandledrejection", function (e) { uiLog("promise error: " + (e.reason && (e.reason.message || e.reason))); });

  var toastTimer = 0;
  function toast(text) {
    var t = $("toast");
    t.textContent = text;
    var box = $("composerWrap"), r = box && !document.querySelector(".modal-back") ? box.getBoundingClientRect() : null;   // just above the typing box, never on it
    var up = $("toBottom") && $("toBottom").classList.contains("show") ? 44 : 0;
    t.style.bottom = r && r.height ? Math.round(window.innerHeight - r.top + 10 + up) + "px" : "";
    t.style.left = r && r.width ? Math.round(r.left + r.width / 2) + "px" : "";
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 3500);
  }

  /* Scrolling: follow new text only while the user is at the bottom. */
  var stick = true;
  messagesEl.addEventListener("scroll", function () { /* follow new text only while you are (almost) at the bottom */
    stick = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 32;
  }, { passive: true });
  messagesEl.addEventListener("wheel", function (e) { if (e.deltaY < 0) stick = false; }, { passive: true }); /* scrolling up = stop following at once */
  messagesEl.addEventListener("touchmove", function () { stick = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 32; }, { passive: true });
  function scrollDown(force) {
    if (force || stick) { messagesEl.scrollTop = messagesEl.scrollHeight; stick = true; }
  }
  var settleUntil = 0;   // just after opening a chat its pictures still load and make it taller
  var settleTimer = 0;
  function settle() { // hold the end in view until everything has its final height, or you touch the chat
    clearInterval(settleTimer); settleUntil = Date.now() + 6000;
    settleTimer = setInterval(function () { if (busy || Date.now() > settleUntil) clearInterval(settleTimer); else scrollDown(true); }, 120);
  }
  ["wheel", "pointerdown", "touchstart"].forEach(function (ev) { messagesEl.addEventListener(ev, function () { settleUntil = 0; }, { passive: true }); });
  document.addEventListener("keydown", function (e) { if (/^(Page|Home|End|Arrow)/.test(e.key)) settleUntil = 0; }, true);
  if (window.ResizeObserver) new ResizeObserver(function () { if (stick && !busy) scrollDown(); }).observe(messagesEl);   // side panel, window or message box changed size: the end stays in view
  /* Following an answer: keep scrolling while it is short, but never past its START, so you can read it from the top. */
  function followAnswer(el) {
    if (!stick || !el) return;
    var box = (el.closest && el.closest(".msg")) || el;
    var bottom = messagesEl.scrollHeight - messagesEl.clientHeight;
    var topLimit = messagesEl.scrollTop + (box.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top) - 16;
    var target = Math.min(bottom, topLimit);
    if (target > messagesEl.scrollTop) messagesEl.scrollTop = target;
  }

  /* ---------- rich text (markdown-lite; builds DOM nodes, never innerHTML) ---------- */
  function addText(el, s) {
    s.split("\n").forEach(function (part, k) {
      if (k) el.appendChild(document.createElement("br"));
      if (part) el.appendChild(document.createTextNode(part));
    });
  }
  function linkNode(text, url) {
    var a = document.createElement("a"); a.className = "msg-link"; a.href = url; a.textContent = text; a.title = url + " (opens in your browser)";
    a.setAttribute("rel", "noopener noreferrer");
    a.addEventListener("click", function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      if (api && api.open_url) api.open_url(url).catch(noop); else window.open(url, "_blank");
    });
    return a;
  }
  /* web addresses you type or paste: blue, clickable links in your own message */
  function linkifyUser(el) {
    var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), list = [], t;
    while ((t = w.nextNode())) if (/https?:\/\//.test(t.nodeValue) && !(t.parentNode.closest && t.parentNode.closest(".u-file"))) list.push(t);
    list.forEach(function (node) {
      var s = node.nodeValue, re = /https?:\/\/[^\s<>"'`\]]+/g, last = 0, m, f = document.createDocumentFragment();
      while ((m = re.exec(s))) {
        var u = m[0].replace(/[.,;:!?)]+$/, "");
        f.appendChild(document.createTextNode(s.slice(last, m.index)));
        f.appendChild(linkNode(u, u));
        last = m.index + u.length;
      }
      f.appendChild(document.createTextNode(s.slice(last)));
      node.parentNode.replaceChild(f, node);
    });
  }
  function fileChip(path) { // a file on this PC: just its name, click to open it (like Hermes)
    var b = document.createElement("button"); b.type = "button"; b.className = "file-chip"; b.title = path;
    b.textContent = path.split(/[\\\/]/).pop();
    b.addEventListener("click", function () {
      if (!api) return;
      api.file_open(path.replace(/\//g, "\\")).then(function (o) {
        if (o && o.status === "show" && o.url) openInPane(o.url); else if (o && o.status) toast(o.status);
      }).catch(noop);
    });
    return b;
  }
  function addInline(el, s) {
    var re = /(`[^`\n]+`|\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|(?<![\w*\\])\*(?![\s*.])[^*\n]*[^\s*]\*(?!\w|\*|\.\w)|~~[^~\n]+~~|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"'`\]]+)/g, last = 0, m, n, t;
    while ((m = re.exec(s))) {
      addText(el, s.slice(last, m.index));
      t = m[0];
      if (t.charAt(0) === "`") { n = /^`[A-Za-z]:[\\\/][^*?"<>|`]+\.\w{1,8}`$/.test(t) ? fileChip(t.slice(1, -1)) : document.createElement("code"); if (n.tagName === "CODE") n.textContent = t.slice(1, -1); }
      else if (t.charAt(0) === "*" || t.charAt(0) === "~") { // ***both***, **bold**, *italic*, ~~struck~~; code and links inside keep working
        var k3 = /^\*{0,3}/.exec(t)[0].length, cut = k3 || 2;
        n = document.createElement(k3 === 0 ? "s" : k3 === 1 ? "em" : "strong");
        var inn = n; if (k3 === 3) { inn = document.createElement("em"); n.appendChild(inn); }
        addInline(inn, t.slice(cut, -cut));
      }
      else if (t.charAt(0) === "[") { var k = t.indexOf("]("); n = linkNode(t.slice(1, k), t.slice(k + 2, -1)); }
      else { // bare address: keep sentence punctuation outside the link
        var tail = /[.,;:!?)]+$/.exec(t); tail = tail ? tail[0] : "";
        var u = t.slice(0, t.length - tail.length);
        n = linkNode(u, u); re.lastIndex = m.index + u.length; t = u;
      }
      el.appendChild(n);
      last = m.index + t.length;
    }
    addText(el, s.slice(last));
  }
  function copyText(s) {
    function fallback() {
      var t = document.createElement("textarea");
      t.value = s; t.style.position = "fixed"; t.style.opacity = "0";
      document.body.appendChild(t); t.select();
      try { document.execCommand("copy"); } catch (e) { /* ignore */ }
      t.remove();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(s).catch(fallback);
    fallback();
    return Promise.resolve();
  }
  var ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/></svg>';
  var ICON_OK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  /* A copy button: icon (+ optional word), shows a check for 1.5 s after copying. getText() is read at click time. */
  function copyButton(cls, label, word, getText) {
    var btn = document.createElement("button"), t = 0;
    btn.type = "button"; btn.className = cls; btn.title = label;
    btn.setAttribute("aria-label", label);
    function paint(done) {
      btn.innerHTML = done ? ICON_OK : ICON_COPY;
      if (word) btn.appendChild(document.createTextNode(done ? "Copied" : word));
      btn.classList.toggle("done", done);
    }
    paint(false);
    btn.addEventListener("click", function () {
      copyText(getText()).then(function () {
        paint(true); clearTimeout(t);
        t = setTimeout(function () { paint(false); }, 1500);
      });
    });
    return btn;
  }
  /* ---------- syntax colours (no library; text is only ever put in as text, never as HTML) ---------- */
  var HL_ALIAS = { py: "py", python: "py", js: "js", javascript: "js", jsx: "js", ts: "js", typescript: "js", tsx: "js", java: "c", c: "c", cpp: "c", "c++": "c", cs: "c", csharp: "c", "c#": "c",
    go: "c", rust: "rs", rs: "rs", php: "c", kotlin: "c", swift: "c", sh: "sh", bash: "sh", shell: "sh", zsh: "sh", powershell: "ps", ps1: "ps", pwsh: "ps", yaml: "sh", yml: "sh", toml: "sh",
    ruby: "sh", rb: "sh", ini: "sh", sql: "sql", css: "css", scss: "css", html: "html", xml: "html", svg: "html", json: "json", bat: "bat", cmd: "bat", batch: "bat" };
  var HL_WORDS = {
    py: "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self",
    js: "async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof interface let new null of return static super switch this throw true try type typeof undefined var void while yield",
    c: "abstract auto bool break case catch char class const continue default defer do double else enum export extends false final float for func fun go goto if implements import in int interface long namespace new null nil override package private protected public return short signed sizeof static string struct switch this throw true try typedef using var val void while echo function",
    rs: "as async await break const continue crate else enum false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
    sh: "if then else elif fi for while do done case esac function in return export local echo exit true false null yes no def end class module require",
    ps: "if else elseif foreach for while do switch function param return try catch finally throw break continue in begin process end",
    sql: "select from where insert into values update set delete create table alter drop join left right inner outer on group by order having limit offset as and or not null is in like distinct union primary key foreign references index view count sum avg min max desc asc",
    css: "", html: "", json: "true false null", bat: "echo off set if else for in do goto call exit not exist setlocal endlocal start"
  };
  function hlRegex(l) {
    var com = l === "py" || l === "sh" ? "(?<![\\w$\\\\{&])#.*" : l === "ps" ? "<#[\\s\\S]*?(?:#>|$)|(?<![\\w$`])#.*"
      : l === "js" || l === "c" || l === "rs" ? "\\/\\*[\\s\\S]*?(?:\\*\\/|$(?![\\s\\S]))|(?<![:\\\\])\\/\\/.*"
      : l === "css" ? "\\/\\*[\\s\\S]*?(?:\\*\\/|$(?![\\s\\S]))" : l === "sql" ? "--.*|\\/\\*[\\s\\S]*?\\*\\/" : l === "html" ? "<!--[\\s\\S]*?(?:-->|$(?![\\s\\S]))"
      : l === "bat" ? "^[ \\t]*(?:::|[Rr][Ee][Mm]\\b).*" : "(?!)";
    var dq = '"(?:\\\\.|[^"\\\\\\n])*(?:"|$)', sq = "'(?:\\\\.|[^'\\\\\\n])*(?:'|$)";
    var str = l === "html" ? '(?<==[ \\t]*)(?:"[^"\\n]*"|\'[^\'\\n]*\')' : l === "rs" || l === "json" ? dq
      : (l === "py" ? '"""[\\s\\S]*?(?:"""|$(?![\\s\\S]))|\'\'\'[\\s\\S]*?(?:\'\'\'|$(?![\\s\\S]))|' : "") + dq + "|" + sq + (l === "js" ? "|`(?:\\\\.|[^`\\\\])*(?:`|$(?![\\s\\S]))" : "");
    var word = l === "html" ? "<\\/?[A-Za-z][\\w:-]*|\\/?>" : l === "css" || l === "ps" || l === "sh" || l === "bat" ? "[A-Za-z_][\\w-]*" : "[A-Za-z_$][\\w$]*";
    return new RegExp("(" + com + ")|(" + str + ")|(\\b(?:0x[0-9a-fA-F]+|\\d[\\d_]*(?:\\.\\d+)?)(?:px|em|rem|ms|s|%)?(?![\\w]))|(" + word + ")", "gm");
  }
  function paintCode(el, code, lang) {
    var l = HL_ALIAS[String(lang || "").toLowerCase()];
    if (!l || code.length > 30000) { el.textContent = code; return; }
    var words = {}; HL_WORDS[l].split(" ").forEach(function (w) { if (w) words["=" + w] = 1; });
    var re = hlRegex(l), last = 0, m;
    function put(cls, text) { var s = document.createElement("span"); s.className = cls; s.textContent = text; el.appendChild(s); }
    while ((m = re.exec(code))) {
      if (!m[0]) { re.lastIndex++; continue; }
      var cls = null;
      if (m[1]) cls = "hl-c";
      else if (m[2]) cls = l === "json" && /^\s*:/.test(code.slice(re.lastIndex, re.lastIndex + 20)) ? "hl-f" : "hl-s";
      else if (m[3]) cls = l === "html" ? null : "hl-n";
      else if (l === "html") cls = "hl-k";
      else {
        var w = l === "sql" || l === "ps" || l === "bat" ? m[4].toLowerCase() : m[4];
        if (words["=" + w]) cls = "hl-k";
        else if (code.charAt(re.lastIndex) === "(" || (l === "ps" && /^[A-Z][a-z]+-[A-Z]\w+$/.test(m[4])) || (l === "css" && /^\s*:/.test(code.slice(re.lastIndex, re.lastIndex + 4)))) cls = "hl-f";
      }
      if (!cls) continue;
      if (m.index > last) el.appendChild(document.createTextNode(code.slice(last, m.index)));
      put(cls, m[0]); last = re.lastIndex;
    }
    if (last < code.length) el.appendChild(document.createTextNode(code.slice(last)));
  }
  /* ---------- result cards: a ```bars block is drawn as bars ---------- */
  function barValue(v) {
    var m = /(-?)\s*([$€£]?)\s*(\d[\d., ]*)\s*([KMGTP]i?[Bb]\b|[KkMB]\b)?/.exec(v);
    if (!m) return null;
    var d = m[3].replace(/ /g, "");
    d = /^\d+,\d{1,2}$/.test(d) ? d.replace(",", ".") : d.replace(/,/g, "");
    var n = parseFloat(d); if (!isFinite(n)) return null;
    var u = (m[4] || "").toUpperCase().replace("I", "");
    var mult = { KB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776, PB: 1125899906842624, K: 1e3, M: 1e6, B: 1e9 }[u] || 1;
    return m[1] ? 0 : n * mult;
  }
  function barsBlock(lines) {
    var title = "", rows = [];
    lines.forEach(function (line) {
      var t = line.trim().replace(/\*\*/g, "").replace(/^\|/, "").replace(/\|$/, "").trim(); if (!t) return;
      var k = t.lastIndexOf("|");
      if (k < 0) { if (!rows.length && !title) title = t.replace(/^#+\s*/, ""); return; }
      var label = t.slice(0, k).replace(/\|\s*$/, "").trim(), val = t.slice(k + 1).trim(), n = barValue(val);
      if (label && n != null) rows.push({ label: label, val: val, n: n });
    });
    if (!rows.length) return null;
    var max = Math.max.apply(null, rows.map(function (r) { return r.n; })) || 1;
    var card = document.createElement("div"); card.className = "bars";
    if (title) { var h = document.createElement("div"); h.className = "bars-title"; h.textContent = title; card.appendChild(h); }
    rows.forEach(function (r) {
      var row = document.createElement("div"); row.className = "bars-row";
      var a = document.createElement("span"); a.className = "bars-label"; a.textContent = r.label; a.title = r.label;
      var track = document.createElement("span"); track.className = "bars-track";
      var fill = document.createElement("i"); fill.style.width = (r.n ? Math.max(2, r.n / max * 100) : 0) + "%"; track.appendChild(fill);
      var v = document.createElement("span"); v.className = "bars-val"; v.textContent = r.val;
      row.appendChild(a); row.appendChild(track); row.appendChild(v); card.appendChild(row);
    });
    return card;
  }
  /* ---------- picture row: two or more pictures next to each other become a neat grid ---------- */
  function groupPictures(root) {
    var run = [], kids = Array.prototype.slice.call(root.childNodes);
    function flush() {
      if (run.length > 1) {
        var row = document.createElement("div"); row.className = "pic-row" + (run.length === 2 || run.length === 4 ? " two" : "");
        root.insertBefore(row, run[0]);
        run.forEach(function (n) { row.appendChild(n); });
      }
      run = [];
    }
    kids.forEach(function (n) { if (n.classList && n.classList.contains("media-card") && n.classList.contains("is-pic")) run.push(n); else flush(); });
    flush();
  }
  /* ---------- changes view: what an answer changed in your files (removed red, added green) ---------- */
  function changesBlock(files, undone) {
    var wrap = document.createElement("div"); wrap.className = "changes" + (undone ? " undone" : "");
    var SHORT = 10;
    files.forEach(function (f, i) {
      var box = document.createElement("div"); box.className = "diff";
      var head = document.createElement("button"); head.type = "button"; head.className = "diff-head"; head.title = f.path;
      head.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/></svg>';
      var what = f.kind === "other" ? (f.was === "new" ? "new file" : f.was === "removed" ? "removed" : "changed") + " (not shown here)"
        : f.kind === "new" ? "new file, " + f.n + " line" + (f.n === 1 ? "" : "s")
        : f.kind === "removed" ? "removed" : f.n + " line" + (f.n === 1 ? "" : "s") + " changed";
      var name = document.createElement("span"); name.className = "diff-name"; name.textContent = f.name;
      var info = document.createElement("span"); info.className = "diff-info"; info.textContent = what + (undone ? " · undone" : "");
      head.appendChild(name); head.appendChild(info); box.appendChild(head);
      var rows = f.rows || [];
      if (rows.length) {
        var body = document.createElement("div"); body.className = "diff-body";
        var all = false;
        var more = document.createElement("button"); more.type = "button"; more.className = "diff-more";
        var paint = function () {
          body.textContent = "";
          (all ? rows : rows.slice(0, SHORT)).forEach(function (r) {
            var d = document.createElement("div"); d.className = "diff-line " + r[0];
            d.textContent = r[0] === "gap" ? "⋯" : (r[0] === "del" ? "− " : r[0] === "add" ? "+ " : "  ") + r[1];
            body.appendChild(d);
          });
          if (all && f.more) { var x = document.createElement("div"); x.className = "diff-line gap"; x.textContent = f.more + " more lines in the file"; body.appendChild(x); }
          more.textContent = all ? "Show less" : "Show " + (rows.length - SHORT) + " more lines";
        };
        more.addEventListener("click", function () { all = !all; paint(); });
        paint();
        box.appendChild(body);
        if (rows.length > SHORT) box.appendChild(more);
        head.setAttribute("aria-expanded", "true");
        // new files and everything after the second file start closed
        if (f.kind === "new" || i > 1) { box.classList.add("shut"); head.setAttribute("aria-expanded", "false"); }
        head.addEventListener("click", function () { var shut = box.classList.toggle("shut"); head.setAttribute("aria-expanded", shut ? "false" : "true"); });
      } else head.disabled = true;
      wrap.appendChild(box);
    });
    return wrap;
  }
  function changesRestore(sid) { // a reopened chat: put each turn's changes back under its answer
    if (!api || !api.chat_changes) return;
    api.chat_changes(sid).then(function (list) {
      if (sid !== currentId || !list) return;
      var users = messagesEl.querySelectorAll(".msg.user"), last = {};
      list.forEach(function (c) { last[c.n] = c; });
      Object.keys(last).forEach(function (n) {
        var u = users[n]; if (!u) return;
        var next = users[+n + 1] || null, at = u.nextElementSibling;
        while (at && at !== next) { if (at.classList.contains("changes")) return; at = at.nextElementSibling; }
        messagesEl.insertBefore(changesBlock(last[n].files, last[n].undone), next);
      });
      scrollDown();   // it arrives after the first scroll: stay at the bottom
    }).catch(function () {});
  }
  function codeBlock(code, lang) {
    var wrap = document.createElement("div"); wrap.className = "code";
    var bar = document.createElement("div"); bar.className = "code-bar";
    var l = document.createElement("span"); l.textContent = lang || "code";
    var btn = copyButton("copy", "Copy code", "Copy", function () { return code; });
    bar.appendChild(l); bar.appendChild(btn);
    var pre = document.createElement("pre"), c = document.createElement("code");
    paintCode(c, code, lang);
    pre.appendChild(c);
    wrap.appendChild(bar); wrap.appendChild(pre);
    return wrap;
  }
  function choiceBlock(options) {
    var wrap = document.createElement("div"); wrap.className = "choices";
    options.forEach(function (o) {
      var b = document.createElement("button"); b.type = "button"; b.className = "choice"; b.textContent = o;
      b.addEventListener("click", function () {
        if (wrap.classList.contains("done") || busy) return;
        wrap.classList.add("done"); b.classList.add("picked");
        sendAs(o);
      });
      wrap.appendChild(b);
    });
    return wrap;
  }

  /* ---------- pictures inside answers: a markdown image or a path to a picture file shows the picture ---------- */
  var picCache = {};
  var IMG_PATH_RE = /!\[[^\]\n]*\]\(\s*<?([^)>\n]+?)>?\s*\)|((?:[A-Za-z]:\\|file:\/\/\/)[^\\\/:*?"<>|\r\n`]+(?:[\\\/][^\\\/:*?"<>|\r\n`]+)*\.(?:png|jpe?g|gif|webp|bmp|mp4|webm|mov|m4v|mkv))/gi;

  /* ---------- picture viewer: click a picture in the chat to inspect it (wheel = zoom, drag = move) ---------- */
  function openLightbox(url) {
    var old = document.getElementById("lightbox"); if (old) old.remove();
    var box = document.createElement("div"); box.id = "lightbox"; box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Picture viewer");
    var im = document.createElement("img"); im.src = url; im.draggable = false; im.alt = "Picture";
    var bar = document.createElement("div"); bar.className = "lb-bar";
    function mk(txt, label, fn) {
      var b = document.createElement("button"); b.type = "button"; b.textContent = txt; b.title = label;
      b.setAttribute("aria-label", label); b.addEventListener("click", function (e) { e.stopPropagation(); fn(); });
      bar.appendChild(b); return b;
    }
    var hint = document.createElement("span"); hint.className = "lb-hint";
    hint.textContent = "Wheel: zoom · Drag: move · Double-click: 100% · Esc: close";
    var scale = 1, fit = 1, tx = 0, ty = 0, drag = null;
    function apply() { im.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + scale + ")"; }
    function fitIt() {
      var w = im.naturalWidth || 1, h = im.naturalHeight || 1;
      fit = Math.min((window.innerWidth * 0.94) / w, (window.innerHeight * 0.88) / h, 1);
      scale = fit; tx = 0; ty = 0; apply();
    }
    function zoomAt(f, cx, cy) {
      var ns = Math.max(fit * 0.5, Math.min(scale * f, 16));
      var r = im.getBoundingClientRect();
      var ox = cx - (r.left + r.width / 2), oy = cy - (r.top + r.height / 2);
      var k = ns / scale; tx -= ox * (k - 1); ty -= oy * (k - 1); scale = ns; apply();
    }
    function close() { box.remove(); document.removeEventListener("keydown", onKey, true); }
    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === "+" || e.key === "=") zoomAt(1.25, window.innerWidth / 2, window.innerHeight / 2);
      else if (e.key === "-") zoomAt(0.8, window.innerWidth / 2, window.innerHeight / 2);
      else if (e.key === "0") fitIt();
      else if (e.key === "ArrowLeft" && pics.length > 1) { e.preventDefault(); e.stopPropagation(); go(-1); }
      else if (e.key === "ArrowRight" && pics.length > 1) { e.preventDefault(); e.stopPropagation(); go(1); }
    }
    mk("+", "Zoom in", function () { zoomAt(1.25, window.innerWidth / 2, window.innerHeight / 2); });
    mk("−", "Zoom out", function () { zoomAt(0.8, window.innerWidth / 2, window.innerHeight / 2); });
    mk("Fit", "Fit to window", fitIt);
    mk("100%", "Actual size", function () { scale = 1; tx = 0; ty = 0; apply(); });
    var here = null;
    Array.prototype.forEach.call(document.querySelectorAll("#messages .media-card.is-pic img.media-el"), function (x) { if (!here && x.getAttribute("src") === url) here = x.closest(".bubble"); });
    var pics = here ? Array.prototype.map.call(here.querySelectorAll(".media-card.is-pic img.media-el"), function (x) { return x.getAttribute("src"); }) : [];
    var at = pics.indexOf(url), count = null;
    function go(d) {
      if (pics.length < 2) return;
      at = (at + d + pics.length) % pics.length; im.src = pics[at]; count.textContent = (at + 1) + " of " + pics.length;
    }
    if (pics.length > 1) {
      var nav = document.createElement("div"); nav.className = "lb-nav";
      var back = mk("← Back", "Previous picture", function () { go(-1); });
      count = document.createElement("span"); count.textContent = (at + 1) + " of " + pics.length;
      var fwd = mk("Next →", "Next picture", function () { go(1); });
      nav.appendChild(back); nav.appendChild(count); nav.appendChild(fwd); box.appendChild(nav);
      hint.textContent = "← → : other pictures · Wheel: zoom · Esc: close";
      hint.classList.add("up");
    }
    mk("×", "Close", close);
    box.appendChild(im); box.appendChild(bar); box.appendChild(hint);
    box.addEventListener("wheel", function (e) { e.preventDefault(); zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY); }, { passive: false });
    im.addEventListener("mousedown", function (e) { e.preventDefault(); drag = { x: e.clientX - tx, y: e.clientY - ty, moved: false }; im.classList.add("grab"); });
    window.addEventListener("mousemove", function mv(e) {
      if (!document.body.contains(box)) { window.removeEventListener("mousemove", mv); return; }
      if (drag) { tx = e.clientX - drag.x; ty = e.clientY - drag.y; drag.moved = true; apply(); }
    });
    window.addEventListener("mouseup", function up() {
      if (!document.body.contains(box)) { window.removeEventListener("mouseup", up); return; }
      drag = null; im.classList.remove("grab");
    });
    im.addEventListener("dblclick", function () { if (Math.abs(scale - 1) < 0.01) fitIt(); else { scale = 1; tx = 0; ty = 0; apply(); } });
    box.addEventListener("click", function (e) { if (e.target === box) close(); });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(box);
    im.addEventListener("load", fitIt);
    if (im.complete && im.naturalWidth) fitIt();
  }
  var picBad = {}, picPending = {};
  function fmtBytes(n) { n = Number(n) || 0; return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB"; }
  function getMedia(path, force, cb) {
    if (!force && picCache[path] && picCache[path].url) { cb(picCache[path]); return; }
    if (!force && picBad[path] && Date.now() - picBad[path] < 8000) { cb(null); return; }   // do not ask again on every streamed chunk
    if (picPending[path]) { picPending[path].push(cb); return; }
    picPending[path] = [cb];
    function done(r) {
      var cbs = picPending[path] || []; delete picPending[path];
      if (r && r.url) { picCache[path] = r; delete picBad[path]; } else { delete picCache[path]; picBad[path] = Date.now(); r = null; }
      cbs.forEach(function (f) { f(r); });
    }
    if (!api || !api.media_info) { done(null); return; }
    api.media_info(path).then(done).catch(function () { done(null); });
  }
  var MEDIA_ICO_EXPAND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6"/><path d="M10 20H4v-6"/><path d="M20 4l-7 7"/><path d="M4 20l7-7"/></svg>';
  var MEDIA_ICO_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z"/></svg>';
  var IG_MAXW = 380, IG_MAXH = 300, igLast = null, igAdopt = null;
  /* the one box size shared by the "creating" card and the finished picture (so the picture appears exactly where the card was) */
  function igBox(w, h) { w = w > 0 ? w : 1; h = h > 0 ? h : 1; var a = w / h, hh = Math.min(IG_MAXH, IG_MAXW / a); return { w: Math.round(hh * a), h: Math.round(hh) }; }
  function imageBlock(path) {
    var name = String(path).split(/[\\\/]/).pop();
    var card = document.createElement("div"); card.className = "media-card is-loading";
    var adopted = null;
    var picIsVid = /\.(mp4|webm|mov|m4v|mkv)$/i.test(name), isGen = /[\\\/]Atlas[\\\/]images[\\\/]/i.test(String(path));
    if (!picIsVid) card.classList.add("is-pic");
    if (isGen && !picIsVid) card.classList.add("is-gen");
    var frame = document.createElement("div"); frame.className = "media-frame";
    var bar = document.createElement("div"); bar.className = "media-bar";
    var meta = document.createElement("span"); meta.className = "media-meta"; meta.textContent = name; meta.title = path;
    var acts = document.createElement("span"); acts.className = "media-acts";
    bar.appendChild(meta); card.appendChild(frame); card.appendChild(bar); card.appendChild(acts);
    var cur = null, isVid = /\.(mp4|webm|mov|m4v|mkv)$/i.test(name);
    function mkBtn(label, svg, fn) {
      var b = document.createElement("button"); b.type = "button"; b.className = "media-btn";
      b.title = label; b.setAttribute("aria-label", label);
      b.innerHTML = svg;
      b.addEventListener("click", function (e) { e.stopPropagation(); fn(b); });
      acts.appendChild(b); return b;
    }
    function copyIt(b) {
      var old = b.innerHTML;
      if (!api || !api.copy_media) { toast("Could not copy."); return; }
      api.copy_media(path).then(function (r) {
        var ok = !!(r && r.ok);
        if (ok) { b.innerHTML = ICO.ok; b.classList.add("ok"); }
        toast(ok ? (isVid ? "Video copied. Paste it in a folder or chat." : "Picture copied.") : "Could not copy it.");
        setTimeout(function () { b.innerHTML = old; b.classList.remove("ok"); }, 1600);
      }).catch(function () { toast("Could not copy it."); });
    }
    function retryIt() { load(true); }
    function buttons(failed) {
      acts.textContent = "";
      if (failed) return;
      mkBtn("Copy", ICO.copy, copyIt);
      if (!isVid) mkBtn("Expand", MEDIA_ICO_EXPAND, function () { if (cur) openLightbox(cur.url); });
      if (isVid) mkBtn("Open", MEDIA_ICO_PLAY, function () { if (api && api.open_media) api.open_media(path); });
      mkBtn("Retry", ICO.redo, retryIt);
    }
    function fail(msg) {
      card.classList.remove("is-loading"); card.classList.add("is-failed");
      frame.textContent = "";
      var box = document.createElement("div"); box.className = "media-fail";
      var t = document.createElement("div"); t.textContent = msg; box.appendChild(t);
      var again = document.createElement("button"); again.type = "button"; again.className = "media-btn";
      again.innerHTML = "<span>Try again</span>"; again.addEventListener("click", retryIt); box.appendChild(again);
      var ask = document.createElement("button"); ask.type = "button"; ask.className = "media-btn";
      ask.innerHTML = "<span>Ask Atlas to show it another way</span>";
      ask.addEventListener("click", function () {
        if (busy) { toast("Wait for Atlas to finish first, or press Stop."); return; }
        sendAs("The " + (isVid ? "video" : "picture") + " " + name + " did not show in the chat. Please show it another way.");
      });
      box.appendChild(ask);
      if (isVid) { var op = document.createElement("button"); op.type = "button"; op.className = "media-btn"; op.innerHTML = "<span>Open in player</span>";
        op.addEventListener("click", function () { if (api && api.open_media) api.open_media(path); }); box.appendChild(op); }
      frame.appendChild(box); buttons(true);
    }
    function show(r) {
      cur = r; isVid = r.kind === "video";
      card.classList.remove("is-loading", "is-failed"); if (!adopted) frame.textContent = "";
      var el = document.createElement(isVid ? "video" : "img"); el.className = "media-el";
      if (adopted) { frame.style.position = "relative"; el.style.cssText = "position:absolute;left:0;top:0;opacity:0"; }
      if (isVid) { el.controls = true; el.preload = "metadata"; el.setAttribute("playsinline", ""); }
      else { el.alt = name; el.title = "Click to open and zoom"; el.addEventListener("click", function () { openLightbox(r.url); }); }
      el.addEventListener("error", function () { fail(isVid ? "This video can't be played here." : "This picture can't be shown."); });
      el.addEventListener(isVid ? "loadedmetadata" : "load", function () {
        var w = isVid ? el.videoWidth : el.naturalWidth, h = isVid ? el.videoHeight : el.naturalHeight;
        if (isGen && !isVid && w && h) { var sb = igBox(w, h); el.style.width = sb.w + "px"; el.style.height = sb.h + "px"; if (!adopted) { frame.style.width = ""; frame.style.height = ""; } }
        if (adopted) {
          var ad = adopted; adopted = null;
          // a Web Animation keeps running when the chat re-renders and moves this element (a CSS transition would be cancelled)
          var fa = el.animate ? el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 700, easing: "ease", fill: "forwards" }) : null;
          if (!fa) el.style.opacity = "1";
          setTimeout(function () { if (fa) fa.cancel(); if (ad.parentNode) ad.parentNode.removeChild(ad); el.style.cssText = el.style.width ? "width:" + el.style.width + ";height:" + el.style.height : ""; frame.style.width = ""; frame.style.height = ""; frame.style.position = ""; }, 800);
        }
        meta.textContent = name + " · " + (w && h ? w + "×" + h + " · " : "") + fmtBytes(r.size);
      });
      el.src = r.url; frame.appendChild(el);
      meta.textContent = name + " · " + fmtBytes(r.size); buttons(false);
    }
    function load(force) {
      card.classList.add("is-loading"); card.classList.remove("is-failed"); frame.textContent = "";
      if (isGen && igLast) { var gb = igBox(igLast.w, igLast.h); frame.style.width = gb.w + "px"; frame.style.height = gb.h + "px"; }
      adopted = null;
      if (isGen && igAdopt) {
        var ab = igAdopt();
        if (ab) {
          adopted = ab.box; card.classList.add("is-adopt"); card.style.visibility = "hidden"; frame.appendChild(ab.box); frame.style.width = ab.box.style.width; frame.style.height = ab.box.style.height;
          // glide from where the animation was to where the picture lives (a few pixels at most in a real chat): never a jump
          setTimeout(function () { card.style.visibility = ""; }, 150);   // safety: never leave it hidden
          requestAnimationFrame(function () {
            var r1 = ab.box.getBoundingClientRect(), dx = ab.rect.left - r1.left, dy = ab.rect.top - r1.top;
            if (ab.rect.width < 1 || Math.abs(dx) + Math.abs(dy) < 0.5) { card.style.visibility = ""; return; }   // no glide when the old spot could not be measured
            if (card.animate) card.animate([{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "none" }], { duration: 450, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" });
            card.style.visibility = "";
          });
        }
      }
      acts.textContent = "";
      getMedia(path, force, function (r) { if (r) show(r); else fail("Could not find this " + (isVid ? "video" : "picture") + "."); });
    }
    load(false);
    return card;
  }
  function imagePathsIn(line) {
    var found = [], m;
    IMG_PATH_RE.lastIndex = 0;
    while ((m = IMG_PATH_RE.exec(line))) {
      var p = (m[1] || m[2] || "").trim();
      if (p && /\.(png|jpe?g|gif|webp|bmp|mp4|webm|mov|m4v|mkv)$/i.test(p) && found.indexOf(p) < 0) found.push(p);
    }
    return found;
  }
  function tableBlock(rows) {
    var wrap = document.createElement("div"); wrap.className = "tbl";
    var table = document.createElement("table"); wrap.appendChild(table);
    rows.forEach(function (row, n) {
      var cells = row.trim().replace(/^\||\|$/g, "").replace(/\\\|/g, "\u0000").split("|");
      var tr = document.createElement("tr");
      cells.forEach(function (c) {
        var td = document.createElement(n ? "td" : "th");
        addInline(td, c.replace(/\u0000/g, "|").trim());
        tr.appendChild(td);
      });
      table.appendChild(tr);
    });
    return wrap;
  }

  function renderRich(el, text) {
    el._raw = String(text || ""); // what the message Copy button copies
    var out = document.createDocumentFragment();
    var lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    var i = 0, para = [], list = null, stack = [], m;
    var pendingImgs = [], prevImgs = el._imgNodes || {}, nextImgs = {};
    function flushImgs() { pendingImgs.forEach(function (pth) { var nd = prevImgs[pth] || imageBlock(pth); nextImgs[pth] = nd; out.appendChild(nd); }); pendingImgs = []; }
    function flushPara() {
      if (!para.length) { flushImgs(); return; }
      var p = document.createElement("p");
      addInline(p, para.join("\n"));
      out.appendChild(p);
      para = [];
      flushImgs();
    }
    function flushAll() { flushPara(); list = null; }
    while (i < lines.length) {
      var line = lines[i];
      if ((m = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/.exec(line))) {
        flushAll();
        var code = [], fence = m[2], pad = m[1].length; m = [m[0], m[3]]; i++;
        while (i < lines.length) { // closed by the same marks, at least as many
          var end = lines[i].trim(); if (end.length >= fence.length && end.split(fence.charAt(0)).join("") === "") break;
          code.push(pad ? lines[i].replace(new RegExp("^\\s{0," + pad + "}"), "") : lines[i]); i++;
        }
        i++;
        if (m[1] === "choices") { var opts = code.map(function (x) { return x.trim(); }).filter(Boolean);
          if (opts.length) { out.appendChild(choiceBlock(opts)); continue; } }
        if (m[1] === "bars") { var card = barsBlock(code); if (card) { out.appendChild(card); continue; } }
        out.appendChild(codeBlock(code.join("\n"), m[1]));
        continue;
      }
      if (/^\s*$/.test(line)) { flushAll(); i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/.test(lines[i + 1] || "")) {
        flushAll();
        var rows = [line]; i += 2;
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
        out.appendChild(tableBlock(rows));
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushAll(); out.appendChild(document.createElement("hr")); i++; continue; }
      if (/^\s*>\s?/.test(line)) {
        flushAll();
        var quoted = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { quoted.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
        var bq = document.createElement("blockquote"); addInline(bq, quoted.join("\n")); out.appendChild(bq);
        continue;
      }
      var imgs = imagePathsIn(line);
      if (imgs.length) {
        var rest = line.replace(IMG_PATH_RE, "").replace(/[`*_:()\[\]<>-]/g, "").replace(/\b(saved|screenshot|picture|image|here|to|at|is|as|the|in|file|path)\b/gi, "").trim();
        if (!rest) { flushAll(); imgs.forEach(function (pth) { var nd = prevImgs[pth] || imageBlock(pth); nextImgs[pth] = nd; out.appendChild(nd); }); i++; continue; }
        imgs.forEach(function (pth) { pendingImgs.push(pth); });
      }
      if ((m = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line))) {
        flushAll();
        var h = document.createElement("h" + Math.min(6, m[1].length + 2));
        addInline(h, m[2]);
        out.appendChild(h);
        i++; continue;
      }
      var ul = /^\s*[-*•]\s+(.*)$/.exec(line), ol = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
      var ind = /^\s*/.exec(line)[0].replace(/	/g, "    ").length;
      if (ul || ol) {
        flushPara();
        var type = ul ? "ul" : "ol";
        if (!list) stack = [];
        while (stack.length > 1 && ind < stack[stack.length - 1].ind) stack.pop(); // back out of a sub-list
        var top = stack[stack.length - 1], nested = top && ind >= top.ind + 2 && top.el.lastChild;
        if (!top || nested || top.type !== type) {
          var el2 = document.createElement(type);
          if (ol && ol[1] !== "1") el2.start = parseInt(ol[1], 10);
          if (nested) top.el.lastChild.appendChild(el2); else { out.appendChild(el2); stack.pop(); }
          stack.push({ el: el2, type: type, ind: ind });
        }
        list = stack[stack.length - 1].el;
        var li = document.createElement("li");
        addInline(li, (ul ? ul[1] : ol[2]).replace(/^\[([ xX])\]\s+/, function (_, x) { return x === " " ? "\u2610 " : "\u2611 "; }));   // a to-do list
        list.appendChild(li);
        i++; continue;
      }
      list = null;
      para.push(line); i++;
    }
    flushPara();
    el._imgNodes = nextImgs;
    groupPictures(out);
    el.textContent = "";
    el.appendChild(out); // one DOM update per render (cheap while streaming)
  }


  /* ---------- message actions: copy, reply (quote), edit (your messages), try again (last answer) ---------- */
  var editing = false;
  var ICO = {
    speak: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/></svg>',
    ok: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    reply: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 6L4 12l6 6"/><path d="M4 12h9a7 7 0 0 1 7 7"/></svg>',
    edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-4L16 5a2 2 0 0 1 3 3L8 19z"/><path d="M14 7l3 3"/></svg>',
    redo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14-4L4 9"/><path d="M4 4v5h5"/><path d="M4 13a8 8 0 0 0 14 4l2-2"/><path d="M20 20v-5h-5"/></svg>'
  };
  function actBtn(cls, label, svg, fn) {
    var x = document.createElement("button");
    x.type = "button"; x.className = "act " + cls; x.title = label; x.setAttribute("aria-label", label);
    x.innerHTML = svg; x.addEventListener("click", fn);
    return x;
  }
  function rawOf(b) { var t = (b._raw != null ? b._raw : b.innerText) || ""; return b._pastes ? b._pastes.concat(t ? [t] : []).join("\n\n") : t; }
  function putInInput(text) {
    input.value = text; input.dispatchEvent(new Event("input")); autoGrow(); focusInput();
    try { input.setSelectionRange(text.length, text.length); } catch (x) { /* ignore */ }
  }
  function quoteReply(b) {
    var t = rawOf(b).replace(/\s+/g, " ").trim();
    if (!t) return;
    quoteAdd(t);
  }
  function editMessage(b) {
    if (busy) { toast("Wait for Atlas to finish first, or press Stop."); return; }
    var t = String((b._raw != null ? b._raw : b.innerText) || "").replace(/^\(edited\) /, "").replace(/\nAttached: [^\n]*$/, "").trim();
    var pasted = b._pastes || [];
    if (!t && !pasted.length) return;
    docs = docs.filter(function (f) { return f.paste == null; }).concat(pasted.map(function (p) { return { name: pasteLabel(p), paste: p }; })); renderThumbs();
    editing = true; putInInput(t);
  }
  function tryAgain() {
    if (busy) { toast("Wait for Atlas to finish first, or press Stop."); return; }
    if (pics.length || docs.length) { toast("Send or remove your attachment first."); return; }
    var draft = input.value;
    input.value = "Please try again with a different answer.";
    send();
    input.value = draft; autoGrow();
  }
  /* ---- Voice: read answers aloud (Windows voices) ---- */
  var speakingEl = null;
  function speakPlain(text) {
    return String(text || "").replace(/```[\s\S]*?```/g, " (code) ").replace(/`([^`]*)`/g, "$1").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[#*_>~|]+/g, " ").replace(/https?:\/\/\S+/g, "a link").replace(/\s+/g, " ").trim();
  }
  function speakStop() {
    try { window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    if (speakingEl) speakingEl.classList.remove("speaking");
    speakingEl = null;
  }
  function speakText(text, btn) {
    if (!window.speechSynthesis) { toast("Reading aloud is not available on this PC."); return; }
    var was = speakingEl === btn && btn;
    speakStop();
    if (was) return; // pressing the same speaker again stops it
    var u = new SpeechSynthesisUtterance(speakPlain(text).slice(0, 8000));
    u.rate = 1.03;
    if (btn) { speakingEl = btn; btn.classList.add("speaking"); }
    u.onend = u.onerror = function () { if (speakingEl === btn) speakStop(); };
    window.speechSynthesis.speak(u);
  }
  function extraActions(acts, b, role) {
    if (role !== "user") { var sp = actBtn("speak", "Read aloud", ICO.speak, function () { speakText(rawOf(b), sp); }); acts.appendChild(sp); }
    acts.appendChild(actBtn("reply", "Reply to this message", ICO.reply, function () { quoteReply(b); }));
    if (role === "user") acts.appendChild(actBtn("edit", "Edit and send again", ICO.edit, function () { editMessage(b); }));
    if (role === "user") acts.appendChild(actBtn("savetpl", "Save as a reusable prompt", '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10v16l-5-4-5 4z"/></svg>', function () { saveAsTemplate(rawOf(b)); }));
    else acts.appendChild(actBtn("regen", "Try again (another answer)", ICO.redo, tryAgain));
  }
  function ownCopy(b) {
    var btn = actBtn("copy", "Copy message", ICO.copy, function () {
      copyText(rawOf(b)).then(function () {
        btn.innerHTML = ICO.ok; btn.classList.add("done");
        setTimeout(function () { btn.innerHTML = ICO.copy; btn.classList.remove("done"); }, 1500);
      });
    });
    return btn;
  }
  /* "Try again" only shows on the very last message, and only when that is an answer. */
  function markLastReply() {
    var all = messagesEl.querySelectorAll(".msg"), last = all.length ? all[all.length - 1] : null;
    Array.prototype.forEach.call(messagesEl.querySelectorAll(".msg.last-reply"), function (m) { if (m !== last) m.classList.remove("last-reply"); });
    if (last && last.classList.contains("assistant") && last.querySelector(".act.regen")) last.classList.add("last-reply");
  }
  if (window.MutationObserver) new MutationObserver(markLastReply).observe(messagesEl, { childList: true });
  /* The input says "Reply to Atlas..." as soon as the chat has messages (like Claude), "Message Atlas..." on an empty chat. */
  var basePlaceholder = input.placeholder || "Message Atlas...";
  var IDEAS = [
    "Build me a tiny website about my cat...", "Show me what takes the most space in my Downloads folder...",
    "Give me a fun fact I can tell my friends...", "Plan a surprise date night...",
    "Ask me a silly question, I dare you...", "Make me a small game to play...",
    "Find a dinner recipe using only rice and eggs...", "Teach me something cool in 30 seconds...",
    "Write a poem about Monday...", "Why is my PC slow? Let's find out...",
    "Explain quantum physics like I'm five...", "What should we build today?",
    "Teach me 5 useful Greek phrases...", "Help me politely say no to a plan...",
    "Open YouTube and find a chill playlist...", "Invent a board game I can play with a pen and paper...",
    "Tell me a riddle and don't give the answer yet...", "Help me write a funny text to cheer up a friend...",
    "Suggest 5 weekend plans that cost almost nothing...", "Make me a 10-minute workout I can do at home...",
    "Explain how the internet actually works...", "Give me a random skill I can learn this week...",
    "Write a short bedtime story about a robot...", "Quiz me on world capitals...",
    "Plan a 3-day trip to somewhere I've never been...", "Teach me how to cook the perfect omelette...",
    "Roast my taste in music, gently...", "What are some good habits to start today?",
    "Create a meal plan for the week...", "Help me name my future cat...",
    "Tell me about a historical event most people don't know...", "Write me a motivational speech for a Monday...",
    "Show me how big my biggest files are...", "Give me a tongue twister and let's see if I can say it...",
    "Explain a confusing word in simple terms...", "Make a tiny website that shows a countdown...",
    "Help me pick a movie for tonight...", "Teach me basic chess opening ideas...",
    "Write a haiku about coffee...", "What would a perfect day look like for me?",
    "Give me a 5-minute brain teaser...", "Find a calm study playlist for me...",
    "Explain a science fact that sounds fake but is true...", "Help me write a polite email to say I'll be late...",
    "Suggest a creative project for a rainy day...", "Teach me 5 useful Spanish phrases for travel...",
    "Tell me a joke only a programmer would get...", "Help me plan a small birthday surprise...",
    "What should I learn first to start coding?", "Describe an animal I've probably never heard of...",
    "Give me a challenge to complete in 15 minutes..."
  ];
  var emptyIdea = "";
  // a shuffled "bag": every idea is shown once before any repeats, never the same twice in a row, remembered between starts
  function pickIdea() {
    var bag = [], last = "";
    try { bag = JSON.parse(localStorage.getItem("atlasIdeaBag") || "[]"); last = localStorage.getItem("atlasIdeaLast") || ""; } catch (e) { bag = []; }
    bag = bag.filter(function (i) { return typeof i === "number" && i >= 0 && i < IDEAS.length; });
    if (!bag.length) {
      bag = IDEAS.map(function (_, i) { return i; });
      for (var i = bag.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = bag[i]; bag[i] = bag[j]; bag[j] = t; }
      if (IDEAS[bag[bag.length - 1]] === last && bag.length > 1) bag.unshift(bag.pop());   // the next one to be taken is not the last shown
    }
    var idx = bag.pop();
    try { localStorage.setItem("atlasIdeaBag", JSON.stringify(bag)); localStorage.setItem("atlasIdeaLast", IDEAS[idx]); } catch (e) { /* ignore */ }
    return IDEAS[idx];
  }
  function paintPlaceholder() {
    var want, ag = typeof chatAgent === "object" && chatAgent ? agentFor(currentId) : null;
    if (ag) { emptyIdea = ""; want = (messagesEl.querySelector(".msg") ? "Reply to " : "Ask ") + ag.name + "…"; }   // an agent chat: no random idea
    else if (messagesEl.querySelector(".msg")) { emptyIdea = ""; want = basePlaceholder.replace(/^Message (Aura|Atlas)/, "Reply to Atlas"); }
    else { if (!emptyIdea) emptyIdea = pickIdea(); want = emptyIdea; }
    if (input.placeholder !== want) input.placeholder = want;
  }
  if (window.MutationObserver) new MutationObserver(paintPlaceholder).observe(messagesEl, { childList: true });
  paintPlaceholder();
  input.addEventListener("input", function () { if (!input.value) editing = false; });

  /* Select text in a message: a small Reply button floats next to the selection and quotes just that part. */
  var selBtn = null, selText = "";
  function selHide() { if (selBtn) { selBtn.remove(); selBtn = null; } selText = ""; }
  function selCheck() {
    var s = window.getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) { selHide(); return; }
    var txt = s.toString().replace(/\s+/g, " ").trim();
    if (!txt) { selHide(); return; }
    var r = s.getRangeAt(0), n = r.commonAncestorContainer;
    n = n.nodeType === 1 ? n : n.parentNode;
    var bub = n && n.closest ? n.closest(".bubble, .sp-ans") : null;
    if (!bub || !(messagesEl.contains(bub) || (sp && sp.contains(bub)))) { selHide(); return; }
    selText = txt;
    if (!selBtn) { // Quote | Ask on the side (like Claude)
      selBtn = document.createElement("div"); selBtn.className = "sel-bar"; selBtn.setAttribute("role", "toolbar"); selBtn.setAttribute("aria-label", "Selected text");
      selBtn.innerHTML = '<button type="button" class="sb-quote" title="Quote it in your next message">' + SP_ICO.quote + '<span>Quote</span></button>' +
        '<i class="sb-sep" aria-hidden="true"></i><button type="button" class="sb-ask" title="Ask about it on the side, without interrupting">' + SP_ICO.ask + '<span>Ask on the side</span></button>';
      selBtn.addEventListener("mousedown", function (e) { e.preventDefault(); }); /* keep the selection alive */
      selBtn.querySelector(".sb-quote").addEventListener("click", function () {
        var t = selText; if (!t) return;
        selHide(); try { window.getSelection().removeAllRanges(); } catch (x) { /* ignore */ }
        quoteAdd(t);
      });
      selBtn.querySelector(".sb-ask").addEventListener("click", function () {
        var t = selText; if (!t) return;
        selHide(); try { window.getSelection().removeAllRanges(); } catch (x) { /* ignore */ }
        sideOpen({ quote: t });
      });
      document.body.appendChild(selBtn);
    }
    /* above the first selected line; no room there (title bar) -> below the last line; always inside the window */
    var rects = r.getClientRects(), first = rects[0] || r.getBoundingClientRect(), last = rects[rects.length - 1] || first;
    var w = selBtn.offsetWidth || 220, h = selBtn.offsetHeight || 36, gap = 8;
    var strip = parseFloat(getComputedStyle(document.body).getPropertyValue("--strip")) || 0;
    var minTop = strip + gap, maxTop = window.innerHeight - h - gap;
    var top = first.top - h - gap, cx = first.left + first.width / 2;
    if (top < minTop) { top = last.bottom + gap; cx = last.left + last.width / 2; }
    top = Math.max(minTop, Math.min(maxTop, top));
    var left = Math.max(gap, Math.min(window.innerWidth - w - gap, cx - w / 2));
    selBtn.style.top = Math.round(top) + "px"; selBtn.style.left = Math.round(left) + "px";
  }
  document.addEventListener("mouseup", function () { setTimeout(selCheck, 0); });
  document.addEventListener("keyup", function (e) { if (e.shiftKey || e.key === "Escape") setTimeout(selCheck, 0); });
  document.addEventListener("keydown", function (e) { // selection bar by keyboard: Esc hides it, Tab enters it, arrows move inside
    if (!selBtn) return;
    if (e.key === "Escape") {
      e.preventDefault(); e.stopPropagation();
      selHide(); try { window.getSelection().removeAllRanges(); } catch (x) { /* ignore */ }
      return;
    }
    var ae = document.activeElement, inBar = selBtn.contains(ae), bs = selBtn.querySelectorAll("button");
    if (e.key === "Tab" && !e.shiftKey && !inBar && (!ae || ae === document.body || (ae.closest && ae.closest(".bubble, .sp-ans")))) {
      e.preventDefault(); bs[0].focus();
    } else if (inBar && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault(); bs[ae === bs[0] ? 1 : 0].focus();
    }
  }, true);
  messagesEl.addEventListener("scroll", selHide, { passive: true });
  window.addEventListener("resize", selHide);

  /* ---------- messages ---------- */
  /* Answers glide in at a steady pace (fast replies used to land in big jumps). The text catches up quickly
     when a lot arrives at once, so it never falls far behind. */
  function smoothRender(el, text) {
    text = String(text || ""); el._target = text; el._raw = text;
    if (calmMotion || document.hidden) { renderRich(el, text); el._raw = text; el._shown = text.length; return; }
    if (el._anim) return;
    function step() {
      if (!el.isConnected) { el._anim = 0; return; }
      var t = el._target, shown = el._shown || 0;
      if (shown > t.length) shown = 0;
      var rem = t.length - shown;
      if (rem <= 0) { el._anim = 0; var q = el._after || []; el._after = []; q.forEach(function (f) { f(); }); return; }
      shown = Math.min(t.length, shown + Math.max(2, Math.ceil(rem / 9)));
      el._shown = shown;
      renderRich(el, t.slice(0, shown)); el._raw = t;
      var lp = el.querySelectorAll(".code pre"); if (lp.length) lp[lp.length - 1].scrollTop = 1e9;
      followAnswer(el);
      el._anim = requestAnimationFrame(step);
    }
    el._anim = requestAnimationFrame(step);
  }
  function whenRendered(el, f) { if (el && el._anim) (el._after = el._after || []).push(f); else f(); }
  window.__testRender = function (el, t) { renderRich(el, t); }; window.__testSmooth = smoothRender;   // for the smoothness test
  function addBubble(role, text, kind) {
    var wrap = document.createElement("div");
    wrap.className = "msg " + role;
    if (role === "assistant") {
      var badge = document.createElement("div");
      badge.className = "badge";
      badge.textContent = "Atlas";
      wrap.appendChild(badge);
    }
    var b = document.createElement("div");
    b.className = "bubble" + (kind ? " " + kind : "");
    if (role === "assistant" && !kind) renderRich(b, text); else { b.textContent = text; b._raw = text; }
    if (role === "user" && !kind && !userPastes(b, text)) { userQuotes(b, text); userFiles(b, text); linkifyUser(b); }
    wrap.appendChild(b);
    if (!kind) { // copy button that appears on hover (Hermes style)
      var acts = document.createElement("div"); acts.className = "msg-actions";
      acts.appendChild(copyButton("act", "Copy message", "", function () { return rawOf(b); }));
      extraActions(acts, b, role);
      wrap.appendChild(acts);
    }
    messagesEl.appendChild(wrap);
    if (role === "user") scrollDown(true); else followAnswer(b);
    return b;
  }
  function addChip(text) {
    var c = document.createElement("div");
    c.className = "chip"; c.textContent = text;
    messagesEl.appendChild(c);
  }

  /* Status line like Claude's: animated symbol, shimmering word that fits the phase, live timer. */
  var GLYPHS = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
  var STATUS = {
    think:  { seq: false, words: ["Honing", "Pondering", "Mulling", "Musing", "Simmering", "Brewing", "Cooking", "Weaving", "Sketching", "Untangling", "Percolating", "Noodling", "Crafting", "Tinkering", "Conjuring", "Distilling", "Ruminating", "Churning", "Forging", "Marinating", "Spinning up", "Connecting dots"] },   // like Claude Code: a new word every ~3 s
    look:   { seq: false, words: ["Looking at the picture"] },
    read:   { seq: false, words: ["Reading files"] },
    search: { seq: false, words: ["Searching"] },
    edit:   { seq: false, words: ["Editing files"] },
    work:   { seq: false, words: ["Working"] },
    run:    { seq: false, words: ["Running a command"] },
    build:  { seq: false, words: ["Building and testing"] },
    web:    { seq: false, words: ["Looking it up"] },
    plan:   { seq: false, words: ["Planning"] },
    write:  { seq: false, words: ["Writing the answer"] },
    big:    { seq: true,  words: ["Planning", "Splitting the job", "Building the pieces", "Testing the pieces", "Connecting everything", "Checking the result"] },
    polish: { seq: true,  words: ["Reviewing", "Looking for rough edges", "Polishing", "Refining the details", "Final checks"] },
    wait:   { seq: false, words: ["Waiting for the other chat"] },
    using:  { seq: false, words: ["Using"] },
    stop:   { seq: true,  words: ["Stopping"] }
  };
  var CHIP_PREFIX = "";
  var CHIP = { read: "Read files", search: "Searched", edit: "Edited files", run: "Ran a command", work: "Completed a task",
               build: "Built and tested", web: "Looked something up", plan: "Planned the steps" };

  function ownMode() { return !window.atlasCloud && mode !== "atlas" && mode !== "polish" && mode !== "big"; } // every model except Atlas is shown as itself (an online-only copy has only Atlas)

  /* Creates the status line at the bottom of the chat. Returns { el, phase(p), stop() }.
     sinceMs: how long the work has already been running (when coming back to a chat that is still working). */
  function startStatus(phase, sinceMs) {
    messagesEl.querySelectorAll(".working").forEach(function (o) { o.remove(); }); // never show two
    var w = document.createElement("div");
    w.className = "working";
    w.setAttribute("role", "status");
    var g = document.createElement("span"); g.className = "st-glyph ld"; g.setAttribute("aria-hidden", "true");
    var isOwn = ownMode();
    if (isOwn) w.classList.add("own");
    var stopLoader = window.auraLoader ? window.auraLoader(g) : null;
    if (!stopLoader) g.textContent = GLYPHS[4];
    var v = document.createElement("span"); v.className = "st-verb";
    var m = document.createElement("span"); m.className = "st-meta";
    w.appendChild(g); w.appendChild(v); w.appendChild(m);
    messagesEl.appendChild(w);
    scrollDown();

    var cur = STATUS[phase] ? phase : "think", idx = -1, last = "", t0 = Date.now() - (sinceMs || 0), gi = 4, ticks = 0, nextWord = 0, fixed = "";
    function pick() {
      if (fixed) { v.textContent = fixed + "…"; nextWord = Date.now() + 3200; return; } // a specific step is shown
      var list = STATUS[cur] || STATUS.think, word;
      if (list.seq) { idx = Math.min(idx + 1, list.words.length - 1); word = list.words[idx]; }
      else { do { word = list.words[Math.floor(Math.random() * list.words.length)]; } while (word === last && list.words.length > 1); }
      if (cur === "think" && thinkIsOff()) word = "Working";
      if (isOwn) word = ownWord();
      last = word; v.textContent = word + "…";
      nextWord = Date.now() + 3200 + Math.random() * 1200;
    }
    var started = false;
    function ownWord() {
      if (cur === "stop") return "Stopping";
      if (cur === "using") return "Using";
      if (cur === "write") return "Writing";
      if (cur === "think") { if (started) return "Thinking"; var ml = $("modeLabel"); return "Waiting for " + (ml ? ml.textContent.replace(/^Claude /, "").trim() : "the model"); }
      return "Reviewing tool output";
    }
    function meta() {
      var s = Math.floor((Date.now() - t0) / 1000);
      var time = s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
      var text = time + (!isOwn && document.body.classList.contains("can-stop") ? " · esc to stop" : "");
      if (m.textContent !== text) m.textContent = text;
    }
    pick(); meta();
    // One timer drives everything: glyph every 140 ms, timer text and word changes when due.
    var timer = setInterval(function () {
      if (!calmMotion && !stopLoader) { gi = (gi + 1) % GLYPHS.length; g.textContent = GLYPHS[gi]; }
      if (calmMotion || ++ticks % 7 === 0) meta();
      if (Date.now() >= nextWord) pick();
    }, calmMotion ? 1000 : 140);
    return {
      el: w,
      phase: function (p) { w.classList.toggle("stopping", p === "stop"); if (p === "act") p = "work"; if (p !== cur && STATUS[p]) { if (p !== "think") started = true; cur = p; idx = -1; fixed = ""; pick(); } },
      say: function (text) { fixed = String(text || ""); pick(); },
      go: function () { if (!started) { started = true; pick(); } },   // the model has started (thinking counts)
      stop: function () { clearInterval(timer); if (stopLoader) stopLoader(); w.remove(); }
    };
  }

  /* Progress block for Local/Quick/Big/Polish (Claude-style): ONE quiet line with the current step and a timer;
     a chevron shows the steps done so far (no repeats, newest last). When the answer arrives it folds into
     "Worked for 14 s · 5 steps" above it (nothing at all when there were no steps).
     Returns { el, phase(p), step(it), settle(), stop() }. */
  var PG_PHASE = { think: "Thinking", look: "Looking at the picture", write: "Writing the answer",
                   wait: "Waiting for the other chat", stop: "Stopping", big: "Working on the project", polish: "Polishing" };
  var PG_FILLER = /^(working on (it|this)|completed a task|on it)\.*$/i, PG_MAX = 12, pgSeq = 0;
  function fmtSecs(s) { return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + (s % 60) + " s"; }
  var PG_VERBS = ["Honing", "Pondering", "Mulling", "Musing", "Simmering", "Brewing", "Cooking", "Weaving", "Sketching", "Untangling", "Percolating", "Noodling", "Crafting", "Tinkering", "Conjuring", "Distilling", "Ruminating", "Churning", "Forging", "Marinating", "Spinning up", "Connecting dots"], pgVerbAt = Math.floor(Math.random() * PG_VERBS.length), pgVerbT = 0;
  function pgVerb() {
    var now = Date.now(); if (now - pgVerbT > 3000) { pgVerbT = now; pgVerbAt = (pgVerbAt + 1) % PG_VERBS.length; }
    return PG_VERBS[pgVerbAt];
  }
  function startProgress(phase, sinceMs) {
    messagesEl.querySelectorAll(".working, .progress.live").forEach(function (o) { o.remove(); }); // never show two
    var w = document.createElement("div"); w.className = "progress live";
    var head = document.createElement("button"); head.type = "button"; head.className = "pg-head";
    var listId = "pg-list-" + (++pgSeq);
    head.setAttribute("aria-expanded", "false"); head.setAttribute("aria-controls", listId); head.disabled = true;
    var g = document.createElement("span"); g.className = "pg-glyph"; g.setAttribute("aria-hidden", "true");
    var stopLoader = window.auraLoader ? window.auraLoader(g) : null;
    if (!stopLoader) g.classList.add("dot");
    var t = document.createElement("span"); t.className = "pg-text"; t.setAttribute("aria-live", "polite");
    var m = document.createElement("span"); m.className = "pg-time";
    var c = document.createElement("span"); c.className = "pg-chev"; c.setAttribute("aria-hidden", "true");
    head.appendChild(g); head.appendChild(t); head.appendChild(m); head.appendChild(c);
    var list = document.createElement("ol"); list.className = "pg-list"; list.id = listId; list.hidden = true;
    w.appendChild(head); w.appendChild(list);
    messagesEl.appendChild(w);
    scrollDown();
    head.addEventListener("click", function () {
      var open = head.getAttribute("aria-expanded") !== "true";
      head.setAttribute("aria-expanded", open ? "true" : "false");
      list.hidden = !open; w.classList.toggle("open", open);
    });
    var steps = [], latest = "", cur = PG_PHASE[phase] ? phase : "think", showStep = false, settled = false;
    var t0 = Date.now() - (sinceMs || 0);
    function secs() { return Math.floor((Date.now() - t0) / 1000); }
    function paint() {
      var txt = showStep ? latest : ((cur === "think" && thinkIsOff()) ? "Working" : (cur === "think" && !ownMode() ? pgVerb() : PG_PHASE[cur])) + "…";
      if (t.textContent !== txt) t.textContent = txt;
    }
    function meta() {
      var txt = fmtSecs(secs()) + (document.body.classList.contains("can-stop") ? " · esc to stop" : "");
      if (m.textContent !== txt) m.textContent = txt;
    }
    paint(); meta();
    var timer = setInterval(function () { meta(); if (!showStep && cur === "think" && !settled) paint(); }, calmMotion ? 1000 : 500);
    function quiet() { clearInterval(timer); if (stopLoader) { stopLoader(); stopLoader = null; } }
    return {
      el: w,
      phase: function (p) {
        if (settled || !PG_PHASE[p]) return;          // step kinds (read, run...) come with their own text
        if (p === "think" && latest) return;          // thinking between steps: keep showing the last step
        cur = p; showStep = false; paint();
      },
      step: function (it) {
        var txt = String((it && it.text) || "").replace(/\s+/g, " ").trim();
        if (settled || !txt || PG_FILLER.test(txt)) return;
        latest = txt; showStep = true; paint();
        if (steps.indexOf(txt) === -1) {
          steps.push(txt);
          var li = document.createElement("li"); li.textContent = txt; li.title = txt;
          list.appendChild(li);
          while (list.children.length > PG_MAX) list.removeChild(list.firstChild);
          head.disabled = false; w.classList.add("has-steps");
        }
      },
      settle: function () {                           // the answer is here: fold into one summary line
        if (settled) return;
        settled = true; quiet();
        if (!steps.length) { w.remove(); return; }
        w.classList.remove("live"); w.classList.add("done");
        t.removeAttribute("aria-live"); g.textContent = ""; g.className = "pg-glyph ok";
        t.textContent = "Worked for " + fmtSecs(secs()) + " · " + steps.length + (steps.length === 1 ? " step" : " steps");
        m.textContent = "";
        head.setAttribute("aria-expanded", "false"); list.hidden = true; w.classList.remove("open");
      },
      stop: function () { if (!settled) { settled = true; quiet(); w.remove(); } }
    };
  }

  /* ---------- chats work on their own: the page only watches the open one ---------- */
  var running = {}, view = null; // running: chat id -> working; view: the live work shown for the open chat
  function anyRunning() { return Object.keys(running).length > 0; }
  function paintBusy() {
    busy = !!(currentId && running[currentId]);
    var mine = !!(busy && view && view.sid === currentId);
    sendBtn.disabled = false; // while busy, Send queues the message
    stopFn = mine ? view.stop : null;
    document.body.classList.toggle("can-stop", mine);
    document.body.classList.toggle("busy", busy);
  }
  function paintRunDots() {
    Array.prototype.forEach.call($("sessionList").querySelectorAll(".session"), function (r) {
      var on = !!running[r.dataset.id];
      r.classList.toggle("working", on);
      r.setAttribute("aria-label", (r.title || "Chat") + (on ? " (Atlas is working on it)" : ""));
    });
  }
  function setRunning(sid, on) {
    if (sid && !!running[sid] !== !!on) {
      if (on) running[sid] = true; else delete running[sid];
      paintRunDots();
    }
    paintBusy();
  }
  /* Only for things that must wait for every chat (update, delete all). */
  function guardBusy() {
    if (!anyRunning()) return false;
    toast("Atlas is still working on a chat. Wait for it to finish, or press Stop.");
    return true;
  }
  /* Which chats work right now on the Python side: dots in the chat list, and a safety net if the open
     chat's answer finished without the page noticing (it then reloads the chat, which shows the answer). */
  var RUN_WORDS = { think: "Thinking", look: "Looking at the picture", write: "Writing the answer", read: "Reading files", search: "Searching",
                    edit: "Editing files", run: "Running a command", build: "Building and testing", web: "Looking it up", plan: "Planning",
                    work: "Working", wait: "Waiting for the other chat", stop: "Stopping", big: "Working on the project", polish: "Polishing" };
  var busyInfo = {};
  function subText(sid) {
    var i = busyInfo[sid]; if (!i) return "";
    var t = (i.step || "") || RUN_WORDS[i.phase] || "Working";
    t = t.replace(/\.+$/, "");
    var s = i.secs || 0, time = s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
    return t + " · " + time + (i.bg > 0 ? " · background job" : "");
  }
  function paintRunSubs() {
    Array.prototype.forEach.call($("sessionList").querySelectorAll(".session"), function (r) {
      var sub = r.querySelector(".run-sub"), txt = running[r.dataset.id] ? subText(r.dataset.id) : "";
      if (!txt) { if (sub) sub.remove(); return; }
      if (!sub) { sub = document.createElement("small"); sub.className = "run-sub"; r.appendChild(sub); }
      if (sub.textContent !== txt) sub.textContent = txt;
    });
  }
  function pollBusy() {
    (api.busy_info ? api.busy_info() : api.busy_chats().then(function (l) { var o = {}; (l || []).forEach(function (id) { o[id] = {}; }); return o; })).then(function (info) {
      var now = info || {}; busyInfo = now;
      Object.keys(running).forEach(function (id) { if (!now[id] && !(view && view.sid === id)) delete running[id]; });
      Object.keys(now).forEach(function (id) { running[id] = true; });
      if (view && view.live && !now[view.sid]) { if (++view.lost >= 3) view.resync(); }
      else if (view) view.lost = 0;
      paintRunDots(); paintRunSubs(); paintBusy();
    }).catch(noop).then(function () { setTimeout(pollBusy, 2000); });
  }

  /* ---------- chats list (latest 7, then "Show all") ---------- */
  var RECENT = 7, showAllChats = false;
  function sessionRow(s) {
    var row = document.createElement("div");
    var active = s.id === currentId, title = s.title || "New chat", working = !!running[s.id];
    row.className = "session" + (active ? " active" : "") + (working ? " working" : "");
    row.tabIndex = 0;
    row.dataset.id = s.id;
    row.setAttribute("role", "button");
    if (active) row.setAttribute("aria-current", "true");
    row.title = title;
    row.setAttribute("aria-label", title + (working ? " (Atlas is working on it)" : ""));
    var span = document.createElement("span");
    span.textContent = title;
    var dot = document.createElement("i");
    dot.className = "run-dot"; dot.setAttribute("aria-hidden", "true"); dot.title = "Atlas is working on this chat";
    var del = document.createElement("button");
    del.type = "button"; del.className = "del"; del.textContent = "×";
    del.title = "Delete chat";
    del.setAttribute("aria-label", "Delete chat " + title);
    del.addEventListener("click", function (e) { e.stopPropagation(); deleteChat(s); });
    var sag = s.agent ? agentById(s.agent) : null;   // a chat with an agent shows its picture
    if (sag) { row.classList.add("has-agent"); span.insertBefore(agentAvatar(sag, "xs"), span.firstChild); }
    if (s.pinned) { row.classList.add("pinned"); span.insertAdjacentHTML("afterbegin", ICO_PIN.replace("<svg ", '<svg class="pin-mark" ')); }
    row.appendChild(span);
    row.appendChild(dot);
    row.appendChild(rowBtn("pin-b", s.pinned ? "Unpin chat" : "Pin chat to the top", ICO_PIN, function () { pinChat(s); }));
    row.appendChild(rowBtn("ren-b", "Rename chat (F2)", ICO_REN, function () { renameInline(row, span, s); }));
    row.appendChild(del);
    if (working && subText(s.id)) { var sb = document.createElement("small"); sb.className = "run-sub"; sb.textContent = subText(s.id); row.appendChild(sb); }
    row.addEventListener("dblclick", function (e) { if (s.id === currentId && !row.classList.contains("renaming")) { e.preventDefault(); renameInline(row, span, s); } });
    row.addEventListener("click", function () {   // also the chat already open: it leaves Agents/Connections and shows it
      if (s.id !== currentId) openSession(s.id); else { agentsClose(true); histClose(true); focusInput(); }
    });
    row.addEventListener("keydown", function (e) {
      if (e.target === row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); row.click(); }
      if (e.target === row && e.key === "F2") { e.preventDefault(); renameInline(row, span, s); }
    });
    return row;
  }
  /* ---------- pin + rename chats ---------- */
  var renamingId = null;
  var ICO_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3zM12 14v6"/></svg>';
  var ICO_REN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10z"/></svg>';
  function rowBtn(cls, label, svg, fn) {
    var b = document.createElement("button"); b.type = "button"; b.className = "row-act " + cls; b.title = label; b.setAttribute("aria-label", label);
    b.innerHTML = svg; b.addEventListener("click", function (e) { e.stopPropagation(); fn(); });
    return b;
  }
  function curSession() { return sessions.filter(function (x) { return x.id === currentId; })[0] || null; }
  function pinChat(s) {
    if (!api || !api.set_pinned) { toast("One moment, still loading."); return; }
    api.set_pinned(s.id, !s.pinned).then(function (r) {
      if (!r || !r.ok) { toast("Could not pin this chat."); return; }
      toast(r.pinned ? "Pinned to the top." : "Unpinned.");
      refreshSessions();
    }).catch(function () { toast("Could not pin this chat."); });
  }
  function renameChat(sid, name) {
    if (!api || !api.rename_chat) { toast("One moment, still loading."); return Promise.resolve(false); }
    return api.rename_chat(sid, name).then(function (r) {
      if (!r || !r.ok) { toast((r && r.status) || "Could not rename the chat."); renderSessions(); return false; }
      return refreshSessions().then(function () { return true; });
    }).catch(function () { toast("Could not rename the chat."); renderSessions(); return false; });
  }
  function renameInline(row, span, s) {
    if (!api || !api.rename_chat || renamingId) return;
    renamingId = s.id;
    var box = document.createElement("input");
    box.type = "text"; box.className = "ren-input"; box.value = s.title || ""; box.maxLength = 60; box.spellcheck = false;
    box.setAttribute("aria-label", "New name for this chat");
    span.hidden = true; row.classList.add("renaming");
    row.insertBefore(box, span.nextSibling);
    var done = false;
    function finish(save) {
      if (done) return;
      done = true; renamingId = null;
      var v = box.value.replace(/\s+/g, " ").trim();
      if (save && v && v !== s.title) renameChat(s.id, v); else renderSessions();
    }
    box.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    box.addEventListener("blur", function () { finish(true); });
    box.addEventListener("click", function (e) { e.stopPropagation(); });
    box.addEventListener("dblclick", function (e) { e.stopPropagation(); });
    box.focus(); box.select();
  }
  function renderSessions() {
    if (renamingId) return; // never rebuild the list under the rename box
    var list = $("sessionList"), frag = document.createDocumentFragment();
    var lbl = document.querySelector(".side-label");
    // remember which chat row had keyboard focus, so a refresh does not throw the focus away
    var fa = document.activeElement, focusId = null;
    if (fa && list.contains(fa) && fa.closest(".session")) focusId = fa.closest(".session").dataset.id;
    if (lbl) lbl.textContent = "Recent";
    if (!sessions.length) {
      var e = document.createElement("div");
      e.className = "empty"; e.textContent = "No chats yet";
      frag.appendChild(e);
    } else {
      var pins = sessions.filter(function (x) { return x.pinned; }), rest = sessions.filter(function (x) { return !x.pinned; });
      var visible = pins.concat(showAllChats ? rest : rest.slice(0, RECENT));
      if (!showAllChats) { // keep the open chat visible even if it is an older one
        for (var k = RECENT; k < rest.length; k++) if (rest[k].id === currentId) { visible = visible.concat([rest[k]]); break; }
      }
      visible.forEach(function (s) { frag.appendChild(sessionRow(s)); });
      if (sessions.length > 0) frag.appendChild(moreButton(list));
    }
    list.textContent = "";
    list.appendChild(frag);
    if (focusId) {
      var again = Array.prototype.filter.call(list.querySelectorAll(".session"), function (r) { return r.dataset.id === focusId; })[0];
      if (again) again.focus();
    }
  }
  function moreButton(list) {
    var more = document.createElement("button"), older = sessions.length - RECENT;
    more.type = "button"; more.className = "more-chats";
    more.setAttribute("aria-haspopup", "dialog");
    more.title = "Open the full chat history";
    var label = document.createElement("span");
    label.textContent = "All chats";
    more.appendChild(label);
    more.insertAdjacentHTML("beforeend", '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'
      + "M9 6l6 6-6 6" + '"/></svg>');
    more.addEventListener("click", histOpen);
    return more;
  }
  /* ---------- full chat history page (like Claude's "Chats" page), opened from "All chats" in the sidebar ---------- */
  var hvw = null;
  function ago(ms) {
    var s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return "just now";
    var m = Math.floor(s / 60); if (m < 60) return m + (m === 1 ? " minute ago" : " minutes ago");
    var h = Math.floor(m / 60); if (h < 24) return h + (h === 1 ? " hour ago" : " hours ago");
    var d = Math.floor(h / 24); if (d < 30) return d + (d === 1 ? " day ago" : " days ago");
    var mo = Math.floor(d / 30); if (mo < 12) return mo + (mo === 1 ? " month ago" : " months ago");
    var y = Math.floor(d / 365); return y + (y === 1 ? " year ago" : " years ago");
  }
  function histGroup(ms) {
    var n = new Date(), t0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(), D = 86400000;
    if (!ms) return "Older";
    if (ms >= t0) return "Today";
    if (ms >= t0 - D) return "Yesterday";
    if (ms >= t0 - 6 * D) return "Previous 7 days";
    if (ms >= t0 - 29 * D) return "Previous 30 days";
    return "Older";
  }
  function histRender() {
    if (!hvw) return;
    var q = hvw.q.value.trim().toLowerCase(), list = hvw.list;
    var hits = (hvw.hitsQ === q && hvw.hits) || {};
    projPaint();
    var pf = projFilter;
    var rows = sessions.filter(function (s) {
      if (pf === NOPROJ ? s.project : (pf && s.project !== pf)) return false;
      return !q || (s.title || "").toLowerCase().indexOf(q) >= 0 || hits[s.id];
    });
    rows = rows.filter(function (x) { return x.pinned; }).concat(rows.filter(function (x) { return !x.pinned; }));
    hvw.count.textContent = q ? rows.length + " of " + sessions.length + " chats" : sessions.length + (sessions.length === 1 ? " chat" : " chats");
    list.textContent = "";
    if (!rows.length) {
      var e = document.createElement("div"); e.className = "hv-empty";
      e.textContent = sessions.length ? "No chats match your search." : "No chats yet. Start one and it shows up here.";
      list.appendChild(e); return;
    }
    var lastGroup = "";
    rows.forEach(function (s, i) {
      var title = s.title || "New chat", ms = s.updated ? s.updated / 1e6 : 0, g = s.pinned ? "Pinned" : histGroup(ms);
      if (g !== lastGroup) {
        lastGroup = g;
        var gh = document.createElement("div"); gh.className = "hv-group"; gh.textContent = g; list.appendChild(gh);
      }
      var r = document.createElement("div");
      r.className = "hv-row" + (s.id === currentId ? " active" : ""); r.tabIndex = 0; r.setAttribute("role", "button");
      r.setAttribute("aria-label", title);
      r.style.animationDelay = Math.min(i, 12) * 18 + "ms";
      var main = document.createElement("div"); main.className = "hv-main";
      var t = document.createElement("span"); t.className = "hv-title"; t.textContent = title; t.title = title;
      var tm = document.createElement("span"); tm.className = "hv-time";
      tm.textContent = ms ? "Last message " + ago(ms) : "";
      main.appendChild(t); main.appendChild(tm);
      if (s.project) { var tg = document.createElement("span"); tg.className = "hv-tag"; tg.textContent = s.project; main.appendChild(tg); }
      if (q && hits[s.id]) { var sn = document.createElement("span"); sn.className = "hv-snip"; sn.textContent = hits[s.id]; main.appendChild(sn); }
      r.appendChild(main);
      if (running[s.id]) { var dot = document.createElement("i"); dot.className = "hv-dot"; dot.title = "Atlas is working on this chat"; r.appendChild(dot); }
      var mv = document.createElement("button"); mv.type = "button"; mv.className = "hv-mv"; mv.title = "Move to a project";
      mv.setAttribute("aria-label", "Move " + title + " to a project");
      mv.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
      mv.addEventListener("click", function (ev) { ev.stopPropagation(); askProject(s.id, s.project); });
      r.appendChild(mv);
      var pn = document.createElement("button"); pn.type = "button"; pn.className = "hv-mv hv-pin" + (s.pinned ? " on" : "");
      pn.title = s.pinned ? "Unpin" : "Pin to the top"; pn.setAttribute("aria-label", (s.pinned ? "Unpin " : "Pin ") + title); pn.innerHTML = ICO_PIN;
      pn.addEventListener("click", function (ev) { ev.stopPropagation(); pinChat(s); });
      r.appendChild(pn);
      var rn = document.createElement("button"); rn.type = "button"; rn.className = "hv-mv hv-ren"; rn.title = "Rename";
      rn.setAttribute("aria-label", "Rename " + title); rn.innerHTML = ICO_REN;
      rn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var v = window.prompt("New name for this chat", title);
        if (v !== null && v.trim() && v.trim() !== title) renameChat(s.id, v);
      });
      r.appendChild(rn);
      var del = document.createElement("button"); del.type = "button"; del.className = "hv-del"; del.textContent = "×";
      del.title = "Delete chat"; del.setAttribute("aria-label", "Delete chat " + title);
      del.addEventListener("click", function (ev) { ev.stopPropagation(); deleteChat(s); });
      r.appendChild(del);
      function go() { var id = s.id; histClose(true); if (id !== currentId) openSession(id); else { agentsClose(true); focusInput(); } }
      r.addEventListener("click", go);
      r.addEventListener("keydown", function (ev) { if (ev.target === r && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); go(); } });
      list.appendChild(r);
    });
  }
  var NOPROJ = "\u0000none", projFilter = "";
  function projNames() {
    var seen = {};
    sessions.forEach(function (s) { if (s.project) seen[s.project] = 1; });
    return Object.keys(seen).sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; });
  }
  function projPaint() { // the project filter on the history page
    if (!hvw || !hvw.pf) return;
    var names = projNames(), sel = hvw.pf;
    if (projFilter && projFilter !== NOPROJ && names.indexOf(projFilter) < 0) projFilter = "";
    sel.textContent = "";
    [["", "All chats"]].concat(names.map(function (n) { return [n, "Project: " + n]; }), names.length ? [[NOPROJ, "No project"]] : [])
      .forEach(function (o) { var op = document.createElement("option"); op.value = o[0]; op.textContent = o[1]; sel.appendChild(op); });
    sel.value = projFilter;
    sel.hidden = !names.length;
  }
  function askProject(sid, cur) {
    if (!api || !sid) return;
    var names = projNames();
    var v = window.prompt("Project name for this chat" + (names.length ? " (yours: " + names.join(", ") + ")" : "") +
      ". Leave empty to take it out of its project.", cur || "");
    if (v === null) return;
    api.set_project(sid, v).then(function (r) {
      toast(r && r.ok ? (r.name ? "Moved to project " + r.name + "." : "Taken out of its project.") : "Could not change the project.");
      refreshSessions();
    }).catch(function () { toast("Could not change the project."); });
  }
  function histSearch() { // titles filter at once; message text is searched by the app a moment later
    if (!hvw) return;
    var q = hvw.q.value.trim().toLowerCase();
    clearTimeout(hvw.st);
    histRender();
    if (!q || !api || !api.search_chats) return;
    hvw.st = setTimeout(function () {
      api.search_chats(q).then(function (r) {
        if (!hvw || hvw.q.value.trim().toLowerCase() !== q) return;
        hvw.hits = r || {}; hvw.hitsQ = q; histRender();
      }).catch(function () { /* titles only */ });
    }, 180);
  }
  function histOpen() {
    if (typeof agentsClose === "function") agentsClose(true);
    if (hvw) { hvw.q.focus(); return; }
    var main = $("main"); if (!main) return;
    var el = document.createElement("div"); el.id = "histView"; el.setAttribute("role", "region"); el.setAttribute("aria-label", "Chat history");
    el.innerHTML = '<div class="hv-in"><div class="hv-head"><h2>Chats</h2><button type="button" class="hv-new">+ New chat</button>' +
      '<button type="button" class="hv-x" aria-label="Close history" title="Close (Esc)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
      '<label class="hv-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>' +
      '<input class="hv-q" type="text" placeholder="Search your chats..." spellcheck="false" autocomplete="off" aria-label="Search your chats"></label>' +
      '<div class="hv-bar"><button type="button" class="set-btn hv-gal">Pictures</button><select class="hv-proj" aria-label="Show project"></select><div class="hv-count" role="status"></div></div><div class="hv-list"></div></div>';
    main.appendChild(el);
    hvw = { el: el, q: el.querySelector(".hv-q"), list: el.querySelector(".hv-list"), count: el.querySelector(".hv-count"), pf: el.querySelector(".hv-proj") };
    hvw.pf.value = projFilter;
    el.querySelector(".hv-gal").addEventListener("click", function () { openGallery(); });
    hvw.pf.addEventListener("change", function () { projFilter = hvw.pf.value; histRender(); });
    el.querySelector(".hv-x").addEventListener("click", function () { histClose(); });
    el.querySelector(".hv-new").addEventListener("click", function () {
      var proj = projFilter && projFilter !== NOPROJ ? projFilter : "";
      histClose(true);
      if (api) newChat().then(function () { freshStart(); if (proj && currentId) api.set_project(currentId, proj).catch(noop); });
    });
    hvw.q.addEventListener("input", histSearch);
    el.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      var items = [hvw.q].concat(Array.prototype.slice.call(hvw.list.querySelectorAll(".hv-row")));
      var i = items.indexOf(document.activeElement); if (i < 0) return;
      e.preventDefault();
      var n = Math.max(0, Math.min(items.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
      items[n].focus();
    });
    histRender();
    refreshSessions(); // fresh list and times
    hvw.q.focus();
  }
  function histClose(keepFocus) {
    if (!hvw) return;
    hvw.el.remove(); hvw = null;
    if (!keepFocus && !document.querySelector(".modal-back")) focusInput();
  }
  /* ---------- agents: named helpers with their own job (Researcher, Writer ...) and the ones you make yourself.
     A page lists them; one click starts a chat that belongs to that agent (its own instructions and model). ---------- */
  var AG_COLORS = [["#4f7cff", "#7a5cff"], ["#e0628f", "#ff9a62"], ["#2fb37c", "#1fc2c2"], ["#f0a43a", "#ff6a3d"],
                   ["#9a6bff", "#5b8cff"], ["#12b3c4", "#3ddc97"], ["#c471f5", "#fa71cd"], ["#5b6170", "#a3a9b8"]];
  var AG_CATS = [["all", "All"], ["mine", "Yours"], ["work", "Work"], ["learn", "Learn"], ["life", "Life"], ["create", "Create"]];
  var agents = [], chatAgent = {}, agv = null, agCat = "all", agQuery = "";
  /* ---------- agent art: every agent gets its own engraved celestial medallion (globe, rings, armillary sphere,
     moon, sun, orbits, spiral, constellation), drawn once on a canvas in its colours and kept as a picture. ---------- */
  var AG_MOTIFS = ["globe", "rings", "armillary", "moon", "sun", "orbits", "spiral", "stars"];
  var agArtCache = {};
  function agHash(s) { var h = 2166136261; s = String(s || ""); for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function agRng(seed) {
    var a = seed >>> 0 || 1;
    return function () { a = (a + 0x6D2B79F5) | 0; var t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function agRgb(h) { h = String(h || "#7c8cff").replace("#", ""); if (h.length === 3) h = h.replace(/./g, "$&$&"); var n = parseInt(h, 16) || 0; return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  function agMix(a, b, t) { return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t); }); }
  function agCss(c, al) { return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + (al == null ? 1 : al) + ")"; }
  function agSpec(a) { // what to draw for an agent: its motif + variant (built-in: from its id; yours: the one you picked)
    var m = /^art-(\d{1,4})$/.exec(a.icon || ""), n;
    if (m) n = +m[1]; else n = AG_BUILTIN_ART[a.id] != null ? AG_BUILTIN_ART[a.id] : agHash(a.id || a.name) % 2048;
    return { motif: AG_MOTIFS[n % AG_MOTIFS.length], seed: n, c1: a.color || "#7c8cff", c2: a.color2 || a.color || "#c86bff" };
  }
  var AG_BUILTIN_ART = { researcher: 7, writer: 6, planner: 5, "pc-helper": 2, tutor: 3, shopper: 4, email: 9, data: 10, career: 8,
                         coder: 13, language: 16, translator: 24, chef: 12, fitness: 17, money: 20, travel: 0, gifts: 15, social: 22 };
  // built-in agents: cybercore pictures in agents_art/ (<id>_o orb, _b banner, _bg artwork behind the page). DEMO art from Pinterest: replace before publishing.
  var AG_PIN = { researcher: 1, writer: 1, planner: 1, "pc-helper": 1, tutor: 1, shopper: 1, email: 1, data: 1, career: 1, coder: 1,
                 language: 1, translator: 1, chef: 1, fitness: 1, money: 1, travel: 1, gifts: 1, social: 1 };
  function agPin(a, kind) { return a && a.builtin && !a.image && AG_PIN[a.id] ? "agents_art/" + a.id + "_" + kind + ".jpg" : ""; }
  function agSetArt(url) {   // the big artwork painted behind the Agents page (dark look only, see CSS)
    if (!agv) return;
    agv.style.setProperty("--ag-art", url ? 'url("' + url + '")' : "none");
    agv.classList.toggle("has-art", !!url);
  }
  function agArt(spec, px) {
    var key = spec.motif + spec.seed + spec.c1 + spec.c2 + px;
    if (agArtCache[key]) return agArtCache[key];
    var S = px, cv = document.createElement("canvas"); cv.width = cv.height = S;
    var g = cv.getContext("2d"), R = S / 2, rnd = agRng(agHash(spec.motif) ^ (spec.seed * 2654435761));
    var c1 = agRgb(spec.c1), c2 = agRgb(spec.c2), K = [8, 9, 14], W = [255, 255, 255];
    var ink = agMix(agMix(c1, c2, .3), W, .82), ink2 = agMix(c2, W, .45), deep = agMix(c1, K, .5), deep2 = agMix(c2, K, .72);
    var lw = S / 260;
    g.translate(R, R);
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.clip();
    var bg = g.createRadialGradient(-R * .35, -R * .45, R * .05, 0, 0, R * 1.05);   // the night: lit top-left, deep at the rim
    bg.addColorStop(0, agCss(agMix(c1, K, .12))); bg.addColorStop(.55, agCss(deep)); bg.addColorStop(1, agCss(deep2));
    g.fillStyle = bg; g.fillRect(-R, -R, S, S);
    for (var i = 0; i < S * .9; i++) { // star dust
      var dx = (rnd() * 2 - 1) * R, dy = (rnd() * 2 - 1) * R, dr = rnd() * rnd() * lw * 2.2 + lw * .3;
      g.fillStyle = agCss(ink, .12 + rnd() * .5); g.beginPath(); g.arc(dx, dy, dr, 0, 6.2832); g.fill();
    }
    function line(w, al, c) { g.lineWidth = lw * w; g.strokeStyle = agCss(c || ink, al); }
    function circle(x, y, r) { g.beginPath(); g.arc(x, y, r, 0, 6.2832); }
    function ell(x, y, rx, ry, rot) { g.beginPath(); g.ellipse(x, y, Math.max(rx, .01), Math.max(ry, .01), rot || 0, 0, 6.2832); }
    function sphere(x, y, r, lightAng) { // a shaded ball: soft body, engraved hatching on the night side, a bright rim
      var lx = Math.cos(lightAng) * r * .45, ly = Math.sin(lightAng) * r * .45;
      var sg = g.createRadialGradient(x + lx, y + ly, r * .05, x, y, r);
      sg.addColorStop(0, agCss(agMix(c1, W, .35))); sg.addColorStop(.5, agCss(agMix(c1, K, .2))); sg.addColorStop(1, agCss(agMix(c2, K, .7)));
      g.fillStyle = sg; circle(x, y, r); g.fill();
      g.save(); circle(x, y, r); g.clip();
      g.beginPath(); g.rect(x - r * 2, y - r * 2, r * 4, r * 4); g.arc(x + lx * 1.5, y + ly * 1.5, r * 1.05, 0, 6.2832, true); g.clip("evenodd");
      var step = Math.max(lw * 2.4, r / 26), ang = lightAng + Math.PI / 2;
      g.translate(x, y); g.rotate(ang);
      for (var k = -r; k <= r; k += step) { line(.75, .55); g.beginPath(); g.moveTo(-r, k); g.lineTo(r, k); g.stroke(); }
      g.restore();
      line(1.1, .7); circle(x, y, r); g.stroke();
      for (var d = 0; d < r * 2.2; d++) { // stipple on the lit side
        var a2 = rnd() * 6.2832, rr = Math.sqrt(rnd()) * r * .8;
        var px2 = x + lx * .6 + Math.cos(a2) * rr * .55, py2 = y + ly * .6 + Math.sin(a2) * rr * .55;
        g.fillStyle = agCss(W, .25 + rnd() * .35); circle(px2, py2, lw * (.35 + rnd() * .5)); g.fill();
      }
    }
    function sparkle(x, y, s, al) {
      g.fillStyle = agCss(W, al == null ? .95 : al);
      g.beginPath(); g.moveTo(x, y - s); g.quadraticCurveTo(x, y, x + s, y); g.quadraticCurveTo(x, y, x, y + s); g.quadraticCurveTo(x, y, x - s, y); g.quadraticCurveTo(x, y, x, y - s); g.fill();
    }
    var tilt = (rnd() - .5) * .9, light = -2.2 + (rnd() - .5) * .8, M = spec.motif;
    if (M === "globe") {
      var r0 = R * .6; sphere(0, 0, r0, light);
      g.save(); circle(0, 0, r0); g.clip(); g.rotate(tilt);
      for (var m = 1; m < 6; m++) { line(.7, .55); ell(0, 0, r0 * Math.abs(Math.cos(m * Math.PI / 6)), r0, 0); g.stroke(); }
      for (var p = -2; p <= 2; p++) { var yy = p * r0 / 3; line(.7, .5); ell(0, yy, Math.sqrt(r0 * r0 - yy * yy), r0 * .09, 0); g.stroke(); }
      g.restore();
      g.save(); g.rotate(tilt); line(.9, .55, ink2); ell(0, 0, R * .8, R * .2, 0); g.stroke(); g.restore();
      line(1, .5); g.beginPath(); g.moveTo(Math.sin(tilt) * -R * .78, -Math.cos(tilt) * R * .78); g.lineTo(Math.sin(tilt) * R * .78, Math.cos(tilt) * R * .78); g.stroke();
    } else if (M === "rings") {
      var r1 = R * .4; g.save(); g.rotate(tilt - .35);
      for (var q = 0; q < 5; q++) { line(q % 2 ? .6 : 1.1, .7, q % 2 ? ink2 : ink); ell(0, 0, R * (.62 + q * .06), R * (.62 + q * .06) * .3, 0); g.stroke(); }
      g.restore();
      sphere(0, 0, r1, light);
      g.save(); g.rotate(tilt - .35); g.beginPath(); g.rect(-R, 0, R * 2, R); g.clip();
      for (var q2 = 0; q2 < 5; q2++) { line(q2 % 2 ? .6 : 1.1, .8, q2 % 2 ? ink2 : ink); ell(0, 0, R * (.62 + q2 * .06), R * (.62 + q2 * .06) * .3, 0); g.stroke(); }
      g.restore();
      for (var mo = 0; mo < 2; mo++) { var ma = rnd() * 6.28; sphere(Math.cos(ma) * R * .78, Math.sin(ma) * R * .62, R * (.045 + rnd() * .04), light); }
    } else if (M === "armillary") {
      line(1.2, .8); circle(0, 0, R * .8); g.stroke(); line(.6, .5); circle(0, 0, R * .74); g.stroke();
      for (var t = 0; t < 72; t++) { var ta = t * Math.PI / 36, tl = t % 6 ? .04 : .07; line(.6, .6); g.beginPath(); g.moveTo(Math.cos(ta) * R * .74, Math.sin(ta) * R * .74); g.lineTo(Math.cos(ta) * R * (.74 + tl), Math.sin(ta) * R * (.74 + tl)); g.stroke(); }
      for (var b = 0; b < 4; b++) { line(b === 0 ? 1.4 : .9, .75, b % 2 ? ink2 : ink); ell(0, 0, R * .7, R * .7 * (.18 + rnd() * .5), tilt + b * .8); g.stroke(); }
      sphere(0, 0, R * .2, light);
      line(1.1, .75); g.beginPath(); g.moveTo(-R * .62, R * .62); g.lineTo(R * .62, -R * .62); g.stroke();
      sparkle(R * .62, -R * .62, R * .07); sparkle(-R * .62, R * .62, R * .05, .7);
    } else if (M === "moon") {
      var r2 = R * .58; sphere(0, 0, r2, light);
      g.save(); circle(0, 0, r2); g.clip();
      for (var c = 0; c < 11; c++) { var ca = rnd() * 6.28, cr = Math.sqrt(rnd()) * r2 * .8, cs = r2 * (.05 + rnd() * .13);
        line(.7, .55); circle(Math.cos(ca) * cr, Math.sin(ca) * cr, cs); g.stroke();
        g.fillStyle = agCss(K, .18); circle(Math.cos(ca) * cr + cs * .2, Math.sin(ca) * cr + cs * .2, cs * .75); g.fill(); }
      g.restore();
      for (var s2 = 0; s2 < 5; s2++) sparkle((rnd() * 2 - 1) * R * .85, (rnd() * 2 - 1) * R * .85, R * (.03 + rnd() * .04), .85);
    } else if (M === "sun") {
      var n2 = 32; g.save(); g.rotate(rnd());
      for (var ray = 0; ray < n2; ray++) { var ra = ray * Math.PI * 2 / n2, long = ray % 2 === 0, rl = R * (long ? .82 : .66), wdt = long ? .055 : .035;
        g.fillStyle = agCss(long ? ink : ink2, long ? .85 : .6);
        g.beginPath(); g.moveTo(Math.cos(ra - wdt) * R * .36, Math.sin(ra - wdt) * R * .36); g.lineTo(Math.cos(ra) * rl, Math.sin(ra) * rl); g.lineTo(Math.cos(ra + wdt) * R * .36, Math.sin(ra + wdt) * R * .36); g.fill(); }
      g.restore();
      line(.8, .6); circle(0, 0, R * .4); g.stroke();
      sphere(0, 0, R * .32, light);
      line(.6, .45); circle(0, 0, R * .88); g.stroke();
    } else if (M === "orbits") {
      g.save(); g.rotate(tilt);
      for (var o = 1; o <= 4; o++) { var orx = R * (.22 + o * .15), ory = orx * .55;
        g.setLineDash(o % 2 ? [] : [lw * 3, lw * 3]); line(.8, .6, o % 2 ? ink : ink2); ell(0, 0, orx, ory, 0); g.stroke(); g.setLineDash([]);
        var oa = rnd() * 6.28; sphere(Math.cos(oa) * orx, Math.sin(oa) * ory, R * (.035 + rnd() * .045), light); }
      g.restore();
      var sg2 = g.createRadialGradient(0, 0, 0, 0, 0, R * .22); sg2.addColorStop(0, agCss(W, .9)); sg2.addColorStop(.35, agCss(ink2, .5)); sg2.addColorStop(1, agCss(ink2, 0));
      g.fillStyle = sg2; circle(0, 0, R * .22); g.fill(); sparkle(0, 0, R * .12);
    } else if (M === "spiral") {
      var arms = 2 + Math.floor(rnd() * 2), rot0 = rnd() * 6.28;
      for (var arm = 0; arm < arms; arm++) for (var j = 0; j < 260; j++) {
        var th = j * .045, rad = R * .04 * Math.exp(.21 * th); if (rad > R * .86) break;
        var aa = th + rot0 + arm * Math.PI * 2 / arms + (rnd() - .5) * .25, jit = (rnd() - .5) * rad * .18;
        g.fillStyle = agCss(rnd() < .3 ? ink2 : ink, .3 + rnd() * .6); circle(Math.cos(aa) * (rad + jit), Math.sin(aa) * (rad + jit), lw * (.4 + rnd() * 1.4 + rad / R * 1.2)); g.fill();
      }
      var cg = g.createRadialGradient(0, 0, 0, 0, 0, R * .3); cg.addColorStop(0, agCss(W, .95)); cg.addColorStop(.3, agCss(ink, .5)); cg.addColorStop(1, agCss(ink, 0));
      g.fillStyle = cg; circle(0, 0, R * .3); g.fill();
    } else { // stars: a constellation chart
      line(.5, .3); for (var cc = 1; cc <= 3; cc++) { circle(0, 0, R * cc * .27); g.stroke(); }
      for (var rl2 = 0; rl2 < 12; rl2++) { var la = rl2 * Math.PI / 6; g.beginPath(); g.moveTo(0, 0); g.lineTo(Math.cos(la) * R * .82, Math.sin(la) * R * .82); g.stroke(); }
      var pts = [], np = 6 + Math.floor(rnd() * 3), pa = rnd() * 6.28;
      for (var k2 = 0; k2 < np; k2++) { pa += .6 + rnd() * .9; var pr = R * (.2 + rnd() * .55); pts.push([Math.cos(pa) * pr, Math.sin(pa) * pr]); }
      line(1, .75, ink2); g.beginPath(); pts.forEach(function (pt, ii) { if (ii) g.lineTo(pt[0], pt[1]); else g.moveTo(pt[0], pt[1]); }); g.stroke();
      pts.forEach(function (pt, ii) { sparkle(pt[0], pt[1], R * (ii % 3 === 0 ? .09 : .055)); });
    }
    line(1.3, .55); circle(0, 0, R * .955); g.stroke();   // the medallion rim
    line(.6, .25); circle(0, 0, R * .915); g.stroke();
    var vg = g.createRadialGradient(0, 0, R * .55, 0, 0, R); vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,.45)");
    g.fillStyle = vg; g.fillRect(-R, -R, S, S);
    var sh = g.createLinearGradient(-R, -R, R * .2, R * .2); sh.addColorStop(0, "rgba(255,255,255,.16)"); sh.addColorStop(.5, "rgba(255,255,255,0)");
    g.fillStyle = sh; g.fillRect(-R, -R, S, S);
    var url = cv.toDataURL("image/png");
    agArtCache[key] = url;
    return url;
  }
  function agentsLoad() {
    if (!api || !api.agents_list) return Promise.resolve(agents);
    return api.agents_list().then(function (l) { if (l) agents = l; return agents; }).catch(function () { return agents; });
  }
  function agentById(id) { for (var i = 0; i < agents.length; i++) if (agents[i].id === id) return agents[i]; return null; }
  function agEl(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function agSvg(path) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + path + "</svg>"; }
  function agCatName(id) { for (var i = 0; i < AG_CATS.length; i++) if (AG_CATS[i][0] === id) return AG_CATS[i][1]; return ""; }
  function agModel(id) { return String(modeLabel(id) || id || "").replace(/^Claude /, ""); }
  function agentFor(sid) { // the agent of a chat: known from starting it, or from the chat list
    if (!sid) return null;
    if (chatAgent[sid]) return chatAgent[sid];
    var s = sessions.filter(function (x) { return x.id === sid; })[0];
    var a = s && s.agent ? agentById(s.agent) : null;
    if (a) chatAgent[sid] = a;
    return a;
  }
  function agentsOpen(id) {
    if (!api || !api.agents_list) { toast("One moment, still loading."); return; }
    histClose(true); if (cv) connClose(true);   // only one page on top, only one rail button lit
    if (!agv) {
      agv = agEl("div"); agv.id = "agentsView"; agv.setAttribute("role", "region"); agv.setAttribute("aria-label", "Agents"); agv.tabIndex = -1;
      agv.addEventListener("keydown", function (e) {   // ← → switch the agent in the slider on top of the list
        if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || !agv || !agv._slide || /^(INPUT|TEXTAREA)$/.test((e.target || {}).tagName || "")) return;
        e.preventDefault(); agv._slide(e.key === "ArrowRight" ? 1 : -1, true);
      });
      $("main").appendChild(agv);
      $("railAgents").classList.add("on");
      document.body.classList.add("ag-open");   // only Agents is highlighted in the rail while this page is open
    }
    agentsLoad().then(function () { if (!agv) return; if (id && agentById(id)) agentPage(agentById(id)); else agentsHome(); });
  }
  function agentsClose(keepFocus) {
    if (cv) connClose(true);
    if (!agv) return;
    agv.remove(); agv = null;
    $("railAgents").classList.remove("on");
    document.body.classList.remove("ag-open");
    if (!keepFocus && !document.querySelector(".modal-back")) focusInput();
  }
  // ---------- Connections: apps linked to the user's Claude account, so Atlas can use them in any chat ----------
  var cv = null, connApps = null, connBusy = false;
  var CONN = [   // apps that let Atlas sign in directly (Google, Slack, Asana, Box, Figma need an approved app first)
    ["Notes & projects", "Your notes, issues and plans.", [["Notion", "Search and update your notes.", "#d9d9d9"], ["Linear", "Follow issues and projects.", "#5e6ad2"]]],
    ["Design", "Make designs from a chat.", [["Canva", "Make designs straight from a chat.", "#00c4cc"]]],
    ["Money", "Payments and invoices.", [["Stripe", "See payments and customers.", "#635bff"], ["PayPal", "Check payments and invoices.", "#2a6ee8"]]]
  ];
  var connWait = {};
  var CONN_LOGO = { "Gmail": "gmail", "Google Calendar": "googlecalendar", "Google Drive": "googledrive", "Notion": "notion", "Box": "box", "Slack": "slack",
                    "Asana": "asana", "Linear": "linear", "Canva": "canva", "Figma": "figma", "PayPal": "paypal", "Stripe": "stripe" };
  function connState(name) {
    if (!connApps) return "";
    var k = Object.keys(connApps).filter(function (x) { return x.toLowerCase() === name.toLowerCase(); })[0];
    return k ? connApps[k] : "off";
  }
  function connLoad() {
    if (!api || !api.connections_status || connBusy) return;
    connBusy = true; if (cv) cv.classList.add("cn-checking");
    api.connections_status().then(function (r) { connApps = (r && r.apps) || {}; Object.keys(connWait).forEach(function (k) { if (connState(k) === "connected") delete connWait[k]; }); }).catch(noop)
      .then(function () { connBusy = false; if (cv) { cv.classList.remove("cn-checking"); connPaint(); } });
  }
  function connOpen() {
    histClose(true); agentsClose(true);
    if (!cv) {
      cv = agEl("div"); cv.id = "connView"; cv.className = "has-art"; cv.setAttribute("role", "region"); cv.setAttribute("aria-label", "Connections"); cv.tabIndex = -1;
      cv.style.setProperty("--ag-art", 'url("agents_art/conn_bg.jpg")');
      $("main").appendChild(cv);
      $("railConn").classList.add("on"); document.body.classList.add("ag-open");
    }
    connPaint(); connLoad();
    cv.focus({ preventScroll: true });
  }
  function connClose(keepFocus) {
    if (!cv) return;
    cv.remove(); cv = null;
    $("railConn").classList.remove("on"); if (!agv) document.body.classList.remove("ag-open");
    if (!keepFocus && !document.querySelector(".modal-back")) focusInput();
  }
  function connPaint() {
    if (!cv) return;
    var top = cv.scrollTop; cv.textContent = "";
    var inn = agEl("div", "ag-in");
    var head = agEl("header", "ag-head"), ht = agEl("div", "ag-htxt");
    ht.appendChild(agEl("h1", "ag-title", "Connections"));
    ht.appendChild(agEl("p", "ag-lead", "Link your apps once, then ask Atlas about them in any chat."));
    head.appendChild(ht);
    var acts = agEl("div", "ag-acts");
    var rf = agBtn("ag-btn", connBusy ? "Checking\u2026" : "Refresh", '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>', function () { connLoad(); connPaint(); });
    rf.classList.add("cn-refresh"); acts.appendChild(rf);
    var x = agEl("button", "ag-x"); x.type = "button"; x.title = "Close (Esc)"; x.setAttribute("aria-label", "Close connections");
    x.innerHTML = agSvg('<path d="M6 6l12 12M18 6L6 18"/>'); x.addEventListener("click", function () { connClose(); });
    acts.appendChild(x); head.appendChild(acts); inn.appendChild(head);
    var body = agEl("div", "ag-body");
    var on = CONN.reduce(function (n, g) { return n + g[2].filter(function (a) { return connState(a[0]) === "connected"; }).length; }, 0);
    if (connApps) inn.appendChild(agEl("p", "cn-sum", on ? on + " connected" : "Nothing connected yet"));
    CONN.forEach(function (g) {
      var cards = g[2].map(function (a, i) {
        var st = connState(a[0]);
        var row = agEl("div", "ag-item cn-item" + (st === "connected" ? " cn-on" : "")); row.setAttribute("role", "listitem"); row.style.animationDelay = Math.min(i * 16, 200) + "ms";
        var logo = agEl("span", "cn-logo"); logo.style.setProperty("--cn", a[2]); logo.setAttribute("aria-hidden", "true");
        if (CONN_LOGO[a[0]]) {
          logo.classList.add("cn-img");
          var im = agEl("img"); im.alt = ""; im.draggable = false; im.src = "conn_logos/" + CONN_LOGO[a[0]] + ".svg";
          im.onerror = function () { logo.classList.remove("cn-img"); logo.textContent = a[0].charAt(0); };
          logo.appendChild(im);
        } else logo.textContent = a[0].charAt(0);
        row.appendChild(logo);
        var tx = agEl("span", "ag-itxt"); tx.appendChild(agEl("span", "ag-name", a[0])); tx.appendChild(agEl("span", "ag-desc", a[1])); row.appendChild(tx);
        if (st === "connected") {
          row.appendChild(agEl("span", "cn-state", "Connected"));
          var d = agEl("button", "cn-off", "Disconnect"); d.type = "button";
          d.addEventListener("click", function () {
            askConfirm({ title: "Disconnect " + a[0] + "?", text: "Atlas will no longer use " + a[0] + ". You can connect it again any time.", ok: "Disconnect", danger: true }).then(function (yes) {
              if (!yes) return;
              api.disconnect_app(a[0]).then(function () { connLoad(); }).catch(noop);
            });
          });
          row.appendChild(d);
        } else {
          var waiting = !!connWait[a[0]];
          var b = agEl("button", "cn-btn", !connApps ? "\u2026" : waiting ? "Waiting\u2026" : st === "auth" ? "Sign in" : "Connect"); b.type = "button"; b.disabled = !connApps || waiting;
          b.addEventListener("click", function () {
            connWait[a[0]] = true; connPaint();
            api.connect_app(a[0]).then(function (r) {
              if (!r || !r.ok) { delete connWait[a[0]]; connPaint(); toast((r && r.status) || "Could not start the sign-in."); }
            }).catch(function () { delete connWait[a[0]]; connPaint(); });
            setTimeout(function () { if (connWait[a[0]]) { delete connWait[a[0]]; connPaint(); } }, 180000);
          });
          row.appendChild(b);
        }
        return row;
      });
      body.appendChild(agPanel(g[0], null, cards, "", g[1]));
    });
    inn.appendChild(body); cv.appendChild(inn); cv.scrollTop = top;
  }
  window.addEventListener("focus", function () { if (cv) connLoad(); });   // back from linking an app: show it at once
  window.atlasConnections = { toggle: function () { if (cv) connClose(); else connOpen(); }, isOpen: function () { return !!cv; }, close: function () { connClose(); },
                              refresh: function () { connWait = {}; if (cv) connLoad(); } };
  document.addEventListener("keydown", function (e) { if (cv && e.key === "Escape" && !document.querySelector(".modal-back")) { e.preventDefault(); connClose(); } });

  function agClose(back) {   // X: on the Agents page it closes it; on an agent's own pages (back) it returns to the Agents page
    var x = agEl("button", "ag-x"); x.type = "button"; x.title = back ? "Back to agents (Esc)" : "Close (Esc)"; x.setAttribute("aria-label", back ? "Back to agents" : "Close agents");
    x.innerHTML = agSvg('<path d="M6 6l12 12M18 6L6 18"/>');
    x.addEventListener("click", function () { if (back) back(); else agentsClose(); });
    return x;
  }
  function agentAvatar(a, size) { // the agent's picture: your own upload, else its engraved medallion (see agArt)
    var px = { xs: 18, sm: 28, md: 64, xl: 76, lg: 112, hero: 132 }[size] || 40;
    var s = document.createElement("span"); s.className = "ag-av" + (size ? " ag-" + size : ""); s.setAttribute("aria-hidden", "true");
    s.style.setProperty("--ag", a.color || "#7c8cff");
    var im = document.createElement("img"); im.alt = ""; im.draggable = false;
    im.src = a.image || agPin(a, "o") || agArt(agSpec(a), Math.round(px * Math.max(2, window.devicePixelRatio || 1)));
    s.appendChild(im);
    return s;
  }
  function agMeta(a) { return agModel(a.model) + " · " + (a.builtin ? agCatName(a.category) : "Yours"); }
  function agentRow(a, i) {
    var row = agEl("button", "ag-item"); row.type = "button"; row.setAttribute("role", "listitem"); row.style.animationDelay = Math.min(i * 16, 240) + "ms";
    row.setAttribute("aria-label", a.name + ": " + (a.desc || ""));
    row.appendChild(agentAvatar(a));
    var tx = agEl("span", "ag-itxt");
    tx.appendChild(agEl("span", "ag-name", a.name));
    tx.appendChild(agEl("span", "ag-desc", a.desc || "Your own agent."));
    row.appendChild(tx);
    row.appendChild(agEl("span", "ag-sig", agModel(a.model)));
    row.insertAdjacentHTML("beforeend", '<span class="ag-chev">' + agSvg('<path d="M9 6l6 6-6 6"/>') + "</span>");
    row.addEventListener("click", function () { agentPage(a); });
    return row;
  }
  function agPanel(title, count, rows, cls, tag) {
    var sec = agEl("section", "ag-section" + (cls ? " " + cls : ""));
    var h = agEl("h3", "ag-sec"); h.appendChild(agEl("span", "", title)); if (count != null) h.appendChild(agEl("span", "ag-count", String(count)));
    sec.appendChild(h);
    if (tag) sec.appendChild(agEl("p", "ag-tag", tag));
    var p = agEl("div", "ag-panel"); p.setAttribute("role", "list");
    rows.forEach(function (r) { p.appendChild(r); });
    sec.appendChild(p);
    return sec;
  }
  function agBtn(cls, label, icon, fn) {
    var b = agEl("button", cls); b.type = "button";
    if (icon) b.innerHTML = agSvg(icon);
    if (label) b.appendChild(agEl("span", "", label));
    if (fn) b.addEventListener("click", fn);
    return b;
  }
  var AG_ORDER = ["work", "learn", "life", "create"];
  function agSorted() {   // ready-made agents by category, then your own
    return agents.filter(function (a) { return a.builtin; }).sort(function (x, y) { return AG_ORDER.indexOf(x.category) - AG_ORDER.indexOf(y.category); })
      .concat(agents.filter(function (a) { return !a.builtin; }));
  }
  function agPortrait(a, w) { return a.image || agPin(a, "p") || agArt(agSpec(a), w || 480); }
  function agCatLabel(a) { return a.builtin ? agCatName(a.category) : "Yours"; }
  var agSlideId = null;
  function agSlider(list) {   // the top of the Agents page: one big agent, the next ones peek out on both sides
    var w = agEl("section", "ag-slider"); w.setAttribute("aria-label", "Agents slider");
    var ghost = agEl("div", "ag-ghost"); ghost.setAttribute("aria-hidden", "true");
    var stage = agEl("div", "ag-stage"), under = agEl("div", "ag-under");
    w.appendChild(ghost); w.appendChild(stage); w.appendChild(under);
    var i = Math.max(0, list.findIndex(function (a) { return a.id === agSlideId; })), n = list.length;
    function card(k, cls) {
      var a = list[(k + n) % n], c = agEl("button", "ag-scard " + cls); c.type = "button";
      c.setAttribute("aria-label", a.name); c.tabIndex = cls === "on" ? -1 : 0;
      var im = agEl("img"); im.alt = ""; im.draggable = false; im.src = agPortrait(a); c.appendChild(im);
      if (cls !== "on") c.addEventListener("click", function () { go(k - i); });
      return c;
    }
    function draw() {
      var a = list[i]; agSlideId = a.id;
      ghost.textContent = a.name;
      stage.textContent = "";
      if (n > 4) { stage.appendChild(card(i - 2, "l2")); stage.appendChild(card(i + 2, "r2")); }
      if (n > 1) { stage.appendChild(card(i - 1, "l")); stage.appendChild(card(i + 1, "r")); }
      stage.appendChild(card(i, "on"));
      if (n > 1) {
        stage.appendChild(agBtn("ag-sarr prev", "", '<path d="M15 6l-6 6 6 6"/>', function () { go(-1); }));
        stage.appendChild(agBtn("ag-sarr next", "", '<path d="M9 6l6 6-6 6"/>', function () { go(1); }));
        stage.querySelector(".prev").setAttribute("aria-label", "Previous agent"); stage.querySelector(".next").setAttribute("aria-label", "Next agent");
      }
      under.textContent = "";
      var box = agEl("div", "ag-utxt");
      box.appendChild(agEl("div", "ag-ukick", agCatLabel(a) + " agent \u00b7 " + agModel(a.model)));
      box.appendChild(agEl("h2", "ag-uname", a.name));
      box.appendChild(agEl("p", "ag-udesc", a.desc || "Your own agent."));
      var acts = agEl("div", "ag-uacts");
      acts.appendChild(agBtn("ag-btn ag-primary ag-pill", "Chat with " + a.name, "", function () { agentStart(a); }));
      acts.appendChild(agBtn("ag-btn ag-pill", "Settings", "", function () { agentPage(a); }));
      box.appendChild(acts); under.appendChild(box);
      agSetArt(agPin(a, "bg") || "agents_art/home_bg.jpg");
      if (agv) Array.prototype.forEach.call(agv.querySelectorAll(".ag-tile, .ag-nm"), function (t) { t.classList.toggle("on", t.dataset.id === a.id); });
    }
    function go(d) { i = ((i + d) % n + n) % n; draw(); }
    w._go = go; w._show = function (id) { var k = list.findIndex(function (a) { return a.id === id; }); if (k >= 0) { i = k; draw(); } };
    if (n) draw();
    return w;
  }
  function agentName(a, i) {   // one name under the slider; click = show it in the slider
    var b = agEl("button", "ag-item ag-nm" + (a.id === agSlideId ? " on" : ""), a.name); b.type = "button"; b.setAttribute("role", "listitem");
    b.dataset.id = a.id; b.style.animationDelay = Math.min(i * 18, 260) + "ms"; b.title = a.desc || "";
    b.addEventListener("click", function () { var sl = agv && agv.querySelector(".ag-slider"); if (sl && sl._show) sl._show(a.id); else agentPage(a); });
    return b;
  }
  function newName() { var b = agEl("button", "ag-item ag-nm ag-newrow", "+ Create agent"); b.type = "button"; b.addEventListener("click", function () { agentEdit(null); }); return b; }
  function agentTile(a, i) {   // one portrait card in the grid under the slider
    var c = agEl("button", "ag-item ag-tile" + (a.id === agSlideId ? " on" : "")); c.type = "button"; c.setAttribute("role", "listitem");
    c.dataset.id = a.id; c.style.animationDelay = Math.min(i * 14, 220) + "ms";
    c.setAttribute("aria-label", a.name + ": " + (a.desc || ""));
    var ph = agEl("span", "ag-tph"), im = agEl("img"); im.alt = ""; im.draggable = false; im.loading = "lazy"; im.src = agPortrait(a, 360);
    ph.appendChild(im); c.appendChild(ph);
    var box = agEl("span", "ag-tbox");   // the small box under the picture: name, a few words, model
    box.appendChild(agEl("span", "ag-name", a.name));
    box.appendChild(agEl("span", "ag-sig", agModel(a.model)));
    c.appendChild(box);
    c.addEventListener("click", function () {
      var sl = agv && agv.querySelector(".ag-slider");
      if (sl && sl._show) { sl._show(a.id); agv.scrollTo({ top: 0, behavior: "smooth" }); } else agentPage(a);
    });
    return c;
  }
  function agentsHome() {
    if (!agv) return;
    agv.textContent = ""; agv.scrollTop = 0;
    agSetArt("agents_art/home_bg.jpg");
    var inn = agEl("div", "ag-in ag-home");
    var head = agEl("header", "ag-head"), ht = agEl("div", "ag-htxt");
    ht.appendChild(agEl("h1", "ag-title", "Agents"));
    ht.appendChild(agEl("p", "ag-lead", "Every agent on this PC. Open one to chat with it or change how it works."));
    head.appendChild(ht);
    var acts = agEl("div", "ag-acts");
    var sl = agEl("label", "ag-search"); sl.innerHTML = agSvg('<circle cx="11" cy="11" r="6"/><path d="M16 16l4 4"/>');
    var q = agEl("input"); q.type = "text"; q.placeholder = "Search agents"; q.value = agQuery; q.setAttribute("aria-label", "Search agents"); q.spellcheck = false;
    sl.appendChild(q); acts.appendChild(sl);
    acts.appendChild(agBtn("ag-btn ag-create", "Create agent", '<path d="M12 5v14M5 12h14"/>', function () { agentEdit(null); }));
    acts.appendChild(agClose());
    head.appendChild(acts);
    inn.appendChild(head);
    var slider = agSlider(agSorted());
    inn.appendChild(slider);
    agv._slide = function (d) { if (slider.isConnected) slider._go(d); };
    var tabs = agEl("div", "ag-tabs"); tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "Show");
    AG_CATS.forEach(function (c) {
      var b = agEl("button", "ag-tab" + (agCat === c[0] ? " on" : ""), c[1]); b.type = "button"; b.dataset.c = c[0]; b.setAttribute("role", "tab");
      b.addEventListener("click", function () {
        agCat = c[0];
        Array.prototype.forEach.call(tabs.children, function (x) { x.classList.toggle("on", x.dataset.c === agCat); });
        fill();
      });
      tabs.appendChild(b);
    });
    var bar = agEl("div", "ag-catbar"); bar.appendChild(tabs);   // under the slider: category buttons and the agents' names (no pictures, the slider has them)
    inn.appendChild(bar);
    var body = agEl("div", "ag-body"); inn.appendChild(body);
    function newCard() {
      var nw = agEl("button", "ag-item ag-tile ag-newrow"); nw.type = "button";
      nw.innerHTML = '<span class="ag-newav">' + agSvg('<path d="M12 5v14M5 12h14"/>') + "</span>";
      var nb = agEl("span", "ag-tbox"); nb.appendChild(agEl("span", "ag-name", "Create agent")); nb.appendChild(agEl("span", "ag-tnew", "Give it a name, a job and a picture."));
      nw.appendChild(nb);
      nw.addEventListener("click", function () { agentEdit(null); });
      return nw;
    }
    function fill() {
      body.textContent = "";
      var words = agQuery.toLowerCase().split(/\s+/).filter(Boolean);
      function hit(a) { var hay = (a.name + " " + (a.desc || "") + " " + agCatLabel(a)).toLowerCase(); return words.every(function (w) { return hay.indexOf(w) >= 0; }); }
      function show(a) { return words.length || agCat === "all" || (agCat === "mine" ? !a.builtin : a.builtin && a.category === agCat); }   // a search looks everywhere
      var list = agSorted().filter(function (a) { return show(a) && hit(a); });
      var names = agEl("div", "ag-names"); names.setAttribute("role", "list");
      list.forEach(function (a, i) { names.appendChild(agentName(a, i)); });
      if (!words.length && agCat === "mine") names.appendChild(newName());
      if (names.children.length) body.appendChild(names);
      if (!list.length && words.length) body.appendChild(agEl("div", "ag-none", "No agent matches \u201c" + agQuery + "\u201d."));
    }
    q.addEventListener("input", function () { agQuery = q.value.trim(); fill(); });
    fill();
    agv.appendChild(inn);
    agv.focus({ preventScroll: true });   // keys (Tab, Esc) work at once, without a ring on a row
  }
  function agCrumbs(parts) { // Agents > Name > ...; every part but the last goes back
    var c = agEl("nav", "ag-crumb"); c.setAttribute("aria-label", "Path");
    parts.forEach(function (p, i) {
      if (i) c.insertAdjacentHTML("beforeend", agSvg('<path d="M9 6l6 6-6 6"/>'));
      if (p[1]) { var b = agEl("button", "ag-back", p[0]); b.type = "button"; b.addEventListener("click", p[1]); c.appendChild(b); }
      else c.appendChild(agEl("span", "", p[0]));
    });
    return c;
  }
  function agMenu(anchor, items) { // a small menu under a button (Make a copy, Edit, Delete / models)
    var old = document.querySelector(".ag-menu"); if (old) { old.remove(); if (old._for === anchor) return; }
    var m = agEl("div", "ag-menu"); m.setAttribute("role", "menu"); m._for = anchor;
    items.forEach(function (it) {
      if (it.group) { m.appendChild(agEl("div", "ag-mgroup", it.group)); return; }
      var b = agEl("button", "ag-mitem" + (it.danger ? " danger" : "") + (it.on ? " on" : ""), it.label); b.type = "button"; b.setAttribute("role", "menuitem");
      if (it.note) b.appendChild(agEl("span", "ag-mnote", it.note));
      b.addEventListener("click", function () { m.remove(); it.fn(); });
      m.appendChild(b);
    });
    agv.appendChild(m);
    var r = anchor.getBoundingClientRect(), vr = agv.getBoundingClientRect();
    var left = Math.min(r.right - vr.left - m.offsetWidth, vr.width - m.offsetWidth - 12);
    m.style.left = Math.max(12, left) + "px";
    var top = r.bottom - vr.top + agv.scrollTop + 6;
    if (r.bottom + m.offsetHeight + 12 > window.innerHeight) top = r.top - vr.top + agv.scrollTop - m.offsetHeight - 6;
    m.style.top = Math.max(8, top) + "px";
    setTimeout(function () {
      function off(e) { if (!m.contains(e.target) && e.target !== anchor) { m.remove(); document.removeEventListener("mousedown", off, true); } }
      document.addEventListener("mousedown", off, true);
    }, 0);
  }
  function agModelMenu(a, anchor) {
    var items = [], last = "";
    MODES.forEach(function (m) {
      if (m.id === "polish" || m.id === "big") return;
      var g = m.group || "Models"; if (g !== last) { items.push({ group: g }); last = g; }
      items.push({ label: (m.full || m.label || m.id).replace(/^Claude /, ""), on: m.id === a.model, fn: function () {
        api.agent_set_model(a.id, m.id).then(function (r) {
          if (!r || !r.ok) { toast("Could not change the model."); return; }
          agentsLoad().then(function () { var x = agentById(a.id) || r.agent; if (agv) agentPage(x); toast(x.name + " now uses " + agModel(x.model) + "."); });
        });
      } });
    });
    agMenu(anchor, items);
  }
  function agentPage(a) {   // the agent's own page = one glass sheet: its portrait with name and buttons on the left, settings on the right
    if (!agv) return;
    agv.textContent = ""; agv.scrollTop = 0;
    agSetArt(agPin(a, "bg") || "agents_art/home_bg.jpg");
    var inn = agEl("div", "ag-in ag-detail ag-sheetpage"); inn.style.setProperty("--ag", a.color || "#7c8cff");
    var top = agEl("div", "ag-top");
    top.appendChild(agCrumbs([["Agents", agentsHome], [a.name]]));
    top.appendChild(agClose(function () { agSlideId = a.id; agentsHome(); }));
    inn.appendChild(top);
    var sheet = agEl("div", "ag-sheet"), left = agEl("div", "ag-sleft"), right = agEl("div", "ag-sright");
    var pim = agEl("img"); pim.alt = ""; pim.draggable = false; pim.src = agPortrait(a, 720); left.appendChild(pim);
    var hero = agEl("div", "ag-hero"), txt = agEl("div", "ag-htxt");
    var kick = agEl("p", "ag-sigline", (a.builtin ? agCatName(a.category) + " agent" : "Your agent") + " \u00b7 ");
    kick.appendChild(agEl("span", "ag-badge" + (a.builtin ? "" : " mine"), a.builtin ? "Ready to use" : "Yours"));
    txt.appendChild(kick);
    txt.appendChild(agEl("h1", "ag-title", a.name));
    txt.appendChild(agEl("p", "ag-lead", a.desc || "Your own agent."));
    hero.appendChild(txt);
    var acts = agEl("div", "ag-hacts");
    acts.appendChild(agBtn("ag-btn ag-primary ag-pill", "Chat with " + a.name, "", function () { agentStart(a); }));
    var more = agBtn("ag-btn ag-sq ag-pill", a.builtin ? "Make a copy" : "", a.builtin ? "" : '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>');
    more.title = "More"; more.setAttribute("aria-label", "More"); more.setAttribute("aria-haspopup", "menu");
    more.addEventListener("click", function () {
      agMenu(more, a.builtin ? [{ label: "Make a copy", note: "to change it", fn: function () { agentEdit(a, true); } }]
        : [{ label: "Edit", fn: function () { agentEdit(a); } }, { label: "Make a copy", fn: function () { agentEdit(a, true); } }, { label: "Delete", danger: true, fn: function () { agentDelete(a); } }]);
    });
    acts.appendChild(more);
    hero.appendChild(acts);
    left.appendChild(hero);
    function setRow(label, sub, value, onClick) {
      var r = agEl(onClick ? "button" : "div", "ag-row" + (onClick ? " ag-ask" : "")); if (onClick) { r.type = "button"; r.addEventListener("click", function () { onClick(r); }); }
      var l = agEl("span", "ag-rl"); l.appendChild(agEl("span", "ag-rt", label)); if (sub) l.appendChild(agEl("span", "ag-rs", sub));
      r.appendChild(l);
      if (value) r.appendChild(agEl("span", "ag-rv", value));
      if (onClick) r.insertAdjacentHTML("beforeend", agSvg('<path d="M9 6l6 6-6 6"/>'));
      return r;
    }
    var edit = a.builtin ? function () { agentEdit(a, true); } : function () { agentEdit(a); };
    right.appendChild(agPanel("How it thinks", null, [
      setRow("AI model", "Its new chats start on this", agModel(a.model), function (r) { agModelMenu(a, r.querySelector(".ag-rv") || r); }),
      setRow("Memory", "What Atlas knows about you is shared with every agent", "Shared")]));
    right.appendChild(agPanel("Who it is", null, [
      setRow("Instructions", "What it is told at the start of every chat", "", function () { agentInstr(a); }),
      setRow("Name and picture", a.builtin ? "Make a copy to change it" : "", a.name, edit)]));
    var full = typeof isChatMode !== "function" || isChatMode(a.model);
    right.appendChild(agPanel("What it can use", null, [full ? setRow("Everything Atlas can do", "Web, files and commands, the preview panel, pictures and reminders", "On")
                                                           : setRow("Chat", "This model answers in the chat. Pick a Claude model for web, files and PC work", "Chat only")]));
    if (a.starters && a.starters.length) {   // the questions as ice glass pills; one click starts the chat
      var sec = agEl("section", "ag-section ag-asks"), h = agEl("h3", "ag-sec"); h.appendChild(agEl("span", "", "Try asking")); sec.appendChild(h);
      var pl = agEl("div", "ag-askpills");
      a.starters.forEach(function (t) { var b = agEl("button", "ag-row ag-askpill", t.trim()); b.type = "button"; b.addEventListener("click", function () { agentStart(a, t); }); pl.appendChild(b); });
      sec.appendChild(pl); right.appendChild(sec);
    }
    sheet.appendChild(left); sheet.appendChild(right);
    inn.appendChild(sheet);
    agv.appendChild(inn);
    agv.focus({ preventScroll: true });
  }
  function agentInstr(a) { // its instructions on their own page (like Hermes): read for ready-made agents, edit for yours
    if (!agv) return;
    agv.textContent = ""; agv.scrollTop = 0;
    var inn = agEl("div", "ag-in ag-detail");
    var top = agEl("div", "ag-top");
    top.appendChild(agCrumbs([["Agents", agentsHome], [a.name, function () { agentPage(agentById(a.id) || a); }], ["Instructions"]]));
    top.appendChild(agClose(function () { agSlideId = a.id; agentsHome(); }));
    inn.appendChild(top);
    inn.appendChild(agEl("h1", "ag-title", "Instructions"));
    inn.appendChild(agEl("p", "ag-lead", "What " + a.name + " is told at the start of every chat. Changes apply to new chats."));
    var box = agEl("div", "ag-panel ag-editor");
    var ta = agEl("textarea"); ta.value = a.instructions || ""; ta.spellcheck = true; ta.setAttribute("aria-label", "Instructions");
    ta.placeholder = "How it should work, in your own words. Empty = it simply follows its description.";
    if (a.builtin) ta.readOnly = true;
    box.appendChild(ta);
    var foot = agEl("div", "ag-efoot");
    var cnt = agEl("span", "ag-sig"); foot.appendChild(cnt);
    function count() { cnt.textContent = "Characters: " + ta.value.length; }
    ta.addEventListener("input", count); count();
    if (a.builtin) foot.appendChild(agBtn("ag-btn", "Make a copy to change it", "", function () { agentEdit(a, true); }));
    else {
      var save = agBtn("ag-btn ag-primary", "Save", "", function () {
        save.disabled = true;
        api.agent_update(a.id, { instructions: ta.value.trim() }).then(function (r) {
          save.disabled = false;
          if (!r || !r.ok) { toast((r && r.error) || "Could not save."); return; }
          agentsLoad().then(function () { a = agentById(a.id) || r.agent; toast("Saved. New chats use it."); });
        });
      });
      foot.appendChild(save);
    }
    box.appendChild(foot);
    inn.appendChild(box);
    agv.appendChild(inn);
    if (!a.builtin) ta.focus(); else agv.focus({ preventScroll: true });
  }
  /* Create / edit an agent (like Hermes' New agent): picture (artwork in a colour, or your own upload), name,
     what it does, and under Advanced the instructions and the model. A ready-made agent can be copied, then changed. */
  function agentEdit(a, copy) {
    var isNew = !a || copy, prev = document.activeElement;
    var st = { color: a ? a.color : AG_COLORS[0][0], color2: a ? (a.color2 || a.color) : AG_COLORS[0][1],
               icon: "art-" + (a ? agSpec(a).seed : Math.floor(Math.random() * 2048)), image: a ? (a.image || "") : "", tab: a && a.image ? "up" : "art" }, page = 0;
    if (typeof ovSuspend === "function") ovSuspend();
    var back = agEl("div", "modal-back ag-dlg-back");
    var card = agEl("div", "ag-dlg"); card.setAttribute("role", "dialog"); card.setAttribute("aria-modal", "true"); card.setAttribute("aria-labelledby", "agDlgT");
    var hd = agEl("div", "ag-dhead");
    var ttl = agEl("h2", "ag-title", isNew ? (copy ? "Copy " + a.name : "New agent") : "Edit agent"); ttl.id = "agDlgT";
    hd.appendChild(ttl);
    hd.appendChild(agEl("p", "", "A named helper with its own job, instructions and model."));
    var xb = agEl("button", "ag-x"); xb.type = "button"; xb.setAttribute("aria-label", "Close"); xb.innerHTML = agSvg('<path d="M6 6l12 12M18 6L6 18"/>');
    hd.appendChild(xb);
    card.appendChild(hd);
    var bodyEl = agEl("div", "ag-dbody");
    var prevWrap = agEl("div", "ag-prev"); bodyEl.appendChild(prevWrap);
    var look = agEl("div", "ag-look");
    var seg = agEl("div", "ag-seg"); seg.setAttribute("role", "tablist");
    var tArt = agEl("button", "", "Artwork"), tUp = agEl("button", "", "Upload");
    [tArt, tUp].forEach(function (b) { b.type = "button"; b.setAttribute("role", "tab"); seg.appendChild(b); });
    tArt.addEventListener("click", function () { st.tab = "art"; st.image = ""; paint(true); });
    tUp.addEventListener("click", function () { st.tab = "up"; paint(); });
    look.appendChild(seg);
    var artBox = agEl("div", "ag-artbox");
    var sw = agEl("div", "ag-sw"); sw.setAttribute("role", "radiogroup"); sw.setAttribute("aria-label", "Colours");
    AG_COLORS.forEach(function (c) {
      var b = agEl("button", "ag-swb"); b.type = "button"; b.setAttribute("role", "radio"); b.title = "Colour";
      b.style.setProperty("--ag", c[0]); b.style.setProperty("--ag2", c[1]);
      b.addEventListener("click", function () { st.color = c[0]; st.color2 = c[1]; paint(true); });
      b._c = c; sw.appendChild(b);
    });
    var shuf = agBtn("ag-btn ag-small", "Shuffle", '<path d="M4 7h3.5c4 0 5 10 9 10H20M4 17h3.5c1.6 0 2.7-1.6 3.6-3.5M14 9.5c.8-1.4 1.6-2.5 2.5-2.5H20M17.5 4.5L20 7l-2.5 2.5M17.5 14.5L20 17l-2.5 2.5"/>', function () { page++; paint(true); });
    shuf.title = "Show other pictures";
    var row1 = agEl("div", "ag-picktop"); row1.appendChild(sw); row1.appendChild(shuf);
    artBox.appendChild(row1);
    var ic = agEl("div", "ag-arts"); ic.setAttribute("role", "radiogroup"); ic.setAttribute("aria-label", "Picture");
    artBox.appendChild(ic);
    look.appendChild(artBox);
    var upBox = agEl("div", "ag-upbox");
    var file = agEl("input"); file.type = "file"; file.accept = "image/png,image/jpeg,image/webp"; file.hidden = true;
    var drop = agEl("button", "ag-drop"); drop.type = "button";
    drop.innerHTML = agSvg('<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15"/>');
    drop.appendChild(agEl("span", "ag-dt", "Choose a picture"));
    drop.appendChild(agEl("span", "ag-ds", "PNG, JPG or WebP. It is cropped to a circle."));
    drop.addEventListener("click", function () { file.click(); });
    var upErr = agEl("div", "ag-err");
    var rm = agBtn("ag-btn ag-small", "Remove picture", "", function () { st.image = ""; paint(); });
    upBox.appendChild(file); upBox.appendChild(drop); upBox.appendChild(upErr); upBox.appendChild(rm);
    look.appendChild(upBox);
    function takeFile(f) {
      upErr.textContent = "";
      if (!f) return;
      if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { upErr.textContent = "Use a PNG, JPG or WebP picture."; return; }
      if (f.size > 25 * 1024 * 1024) { upErr.textContent = "That picture is too big (over 25 MB)."; return; }
      var rd = new FileReader();
      rd.onload = function () {
        var img = new Image();
        img.onload = function () { // square crop from the middle, 256 px, as a small JPG
          var c = document.createElement("canvas"); c.width = c.height = 256;
          var s = Math.min(img.naturalWidth, img.naturalHeight), x = (img.naturalWidth - s) / 2, y = (img.naturalHeight - s) / 2;
          var g = c.getContext("2d"); g.fillStyle = "#000"; g.fillRect(0, 0, 256, 256); g.drawImage(img, x, y, s, s, 0, 0, 256, 256);
          st.image = c.toDataURL("image/jpeg", .86); st.tab = "up"; paint();
        };
        img.onerror = function () { upErr.textContent = "That picture could not be read."; };
        img.src = rd.result;
      };
      rd.readAsDataURL(f);
    }
    file.addEventListener("change", function () { takeFile(file.files && file.files[0]); file.value = ""; });
    drop.addEventListener("dragover", function (e) { e.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", function () { drop.classList.remove("over"); });
    drop.addEventListener("drop", function (e) { e.preventDefault(); drop.classList.remove("over"); takeFile(e.dataTransfer.files && e.dataTransfer.files[0]); });
    bodyEl.appendChild(look);
    function field(label, el, hint) {
      var w = agEl("label", "ag-field"); w.appendChild(agEl("span", "ag-flabel", label)); w.appendChild(el);
      if (hint) w.appendChild(agEl("span", "ag-hint", hint));
      return w;
    }
    var nameIn = agEl("input"); nameIn.type = "text"; nameIn.maxLength = 40; nameIn.placeholder = "e.g. Chef, Study buddy, Inbox helper"; nameIn.value = a ? (copy ? a.name + " (mine)" : a.name).slice(0, 40) : "";
    var descIn = agEl("textarea"); descIn.rows = 2; descIn.maxLength = 200; descIn.placeholder = "What should this agent help with?"; descIn.value = a ? (a.desc || "") : "";
    bodyEl.appendChild(field("Name", nameIn, "Shown in your chats and agent list."));
    bodyEl.appendChild(field("Description", descIn));
    var more = agEl("details", "ag-more"); if (copy || (a && a.instructions)) more.open = true;
    var sm = agEl("summary", "", "Advanced"); more.appendChild(sm);
    var insIn = agEl("textarea"); insIn.rows = 5; insIn.maxLength = 4000; insIn.placeholder = "How it should work, in your own words. Leave empty and it simply follows the description.";
    insIn.value = a ? (a.instructions || "") : "";
    more.appendChild(field("Instructions", insIn));
    var sel = agEl("select", "ag-sel");
    var groups = {};
    MODES.forEach(function (m) {
      if (m.id === "polish" || m.id === "big") return;
      var gname = m.group || "Models", g = groups[gname];
      if (!g) { g = groups[gname] = agEl("optgroup"); g.label = gname; sel.appendChild(g); }
      var o = agEl("option", "", (m.full || m.label || m.id).replace(/^Claude /, "")); o.value = m.id; g.appendChild(o);
    });
    var want = a ? a.model : "claude";
    if (!MODES.some(function (m) { return m.id === want; })) { var o2 = agEl("option", "", want); o2.value = want; sel.insertBefore(o2, sel.firstChild); }
    sel.value = want;
    more.appendChild(field("AI model", sel, "The model its new chats start with. You can still switch inside a chat."));
    bodyEl.appendChild(more);
    var err = agEl("div", "ag-err"); err.setAttribute("role", "alert"); bodyEl.appendChild(err);
    card.appendChild(bodyEl);
    var ft = agEl("div", "ag-dfoot");
    var no = agBtn("ag-btn", "Cancel", "", null);
    var ok = agBtn("ag-btn ag-primary", isNew ? "Create agent" : "Save", "", null);
    ft.appendChild(no); ft.appendChild(ok);
    card.appendChild(ft);
    back.appendChild(card); document.body.appendChild(back);
    requestAnimationFrame(function () { back.classList.add("show"); });
    function paint(grid) {
      prevWrap.textContent = "";
      prevWrap.appendChild(agentAvatar({ id: "x", color: st.color, color2: st.color2, icon: st.icon, image: st.image }, "md"));
      tArt.classList.toggle("on", st.tab === "art"); tUp.classList.toggle("on", st.tab === "up");
      tArt.setAttribute("aria-selected", st.tab === "art" ? "true" : "false"); tUp.setAttribute("aria-selected", st.tab === "up" ? "true" : "false");
      artBox.hidden = st.tab !== "art"; upBox.hidden = st.tab !== "up"; rm.hidden = !st.image;
      drop.querySelector(".ag-dt").textContent = st.image ? "Choose another picture" : "Choose a picture";
      Array.prototype.forEach.call(sw.children, function (b) { var on = b._c[0] === st.color && b._c[1] === st.color2; b.classList.toggle("on", on); b.setAttribute("aria-checked", on ? "true" : "false"); });
      if (grid || !ic.children.length) {
        ic.textContent = "";
        var cur = +st.icon.slice(4), ns = [];
        for (var k = 0; k < 24; k++) ns.push(((page * 3 + Math.floor(k / 8)) * 8 + (k % 8)) % 2048);   // each row: all 8 kinds, a new variant per row
        if (page === 0 && ns.indexOf(cur) < 0) ns[cur % 8] = cur;   // the current picture is always on the first page
        ns.forEach(function (n) {
          var b = agEl("button", "ag-artb"); b.type = "button"; b.setAttribute("role", "radio"); b.title = "Picture"; b._n = n;
          b.appendChild(agentAvatar({ id: "x", color: st.color, color2: st.color2, icon: "art-" + n }, "sm"));
          b.addEventListener("click", function () { st.icon = "art-" + n; st.image = ""; paint(); });
          ic.appendChild(b);
        });
      }
      Array.prototype.forEach.call(ic.children, function (b) { var on = !st.image && "art-" + b._n === st.icon; b.classList.toggle("on", on); b.setAttribute("aria-checked", on ? "true" : "false"); });
      ok.disabled = !nameIn.value.trim();
    }
    var closed = false;
    function close() {
      if (closed) return; closed = true;
      document.removeEventListener("keydown", onKey, true);
      back.classList.remove("show");
      setTimeout(function () {
        back.remove();
        if (typeof ovResume === "function") ovResume();
        if (prev && prev.focus && document.contains(prev)) { try { prev.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
      }, 180);
    }
    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === "Enter" && e.target === nameIn) { e.preventDefault(); save(); }
    }
    function save() {
      if (ok.disabled) return;
      err.textContent = "";
      var data = { name: nameIn.value.trim(), desc: descIn.value.trim(), instructions: insIn.value.trim(), model: sel.value,
                   color: st.color, color2: st.color2, icon: st.icon, image: st.image || "" };
      if (isNew && copy && a.starters) data.starters = a.starters.slice(0, 4);
      ok.disabled = true;
      (isNew ? api.agent_create(data) : api.agent_update(a.id, data)).then(function (r) {
        if (!r || !r.ok) { err.textContent = (r && r.error) || "Could not save the agent."; ok.disabled = false; return; }
        close();
        agentsLoad().then(function () {
          Object.keys(chatAgent).forEach(function (k) { if (chatAgent[k] && chatAgent[k].id === r.agent.id) chatAgent[k] = agentById(r.agent.id) || r.agent; });
          if (agv) agentPage(agentById(r.agent.id) || r.agent);
          agentPaint(); renderSessions();
          toast(isNew ? r.agent.name + " is ready." : "Saved.");
        });
      }).catch(function () { err.textContent = "Could not save the agent."; ok.disabled = false; });
    }
    document.addEventListener("keydown", onKey, true);
    nameIn.addEventListener("input", paint);
    xb.addEventListener("click", close); no.addEventListener("click", close); ok.addEventListener("click", save);
    back.addEventListener("mousedown", function (e) { if (e.target === back) close(); });
    paint();
    setTimeout(function () { nameIn.focus(); if (copy) nameIn.select(); }, 30);
  }
  function agentDelete(a) {
    askConfirm({ title: "Delete " + a.name + "?", text: "The agent is removed. Its chats stay, as normal chats.", ok: "Delete", danger: true }).then(function (yes) {
      if (!yes) return;
      api.agent_delete(a.id).then(function (r) {
        if (!r || !r.ok) { toast("Could not delete this agent."); return; }
        Object.keys(chatAgent).forEach(function (k) { if (chatAgent[k] && chatAgent[k].id === a.id) delete chatAgent[k]; });
        agentsLoad().then(function () { if (agv) agentsHome(); agentPaint(); renderSessions(); toast(a.name + " was deleted."); });
      });
    });
  }
  function agentStart(a, text) {
    agentsClose(true);
    return newChat().then(function () {
      var sid = currentId; if (!sid) return;
      return api.agent_bind(sid, a.id).then(function (r) {
        if (!r || !r.ok) { toast("Could not start a chat with " + a.name + "."); return; }
        chatAgent[sid] = a;
        var m = MODES.filter(function (x) { return x.id === a.model; })[0];
        if (m && !window.atlasCloud && currentId === sid) { setMode(m); keepMode(sid, m.id); }
        if (currentId !== sid) return;
        freshStart(); agentPaint();
        if (text) putInInput(text);
      });
    });
  }
  function agentFlyRect() { var av = document.querySelector("#main.agent-chat #agentHello .ag-av"); return av && av.offsetWidth ? av.getBoundingClientRect() : null; }
  function agentStage(empty, from) {   // an agent chat: its background behind the empty chat; once you write, the background fades and its picture moves to a corner
    var main = $("main"); if (!main) return;
    var a = agentFor(currentId), bg = $("agentBg"), fl = $("agentFloat");
    if (!bg) { bg = agEl("div"); bg.id = "agentBg"; bg.setAttribute("aria-hidden", "true"); main.insertBefore(bg, main.firstChild); }
    if (!fl) {
      fl = agEl("button"); fl.id = "agentFloat"; fl.type = "button"; fl.hidden = true;
      fl.addEventListener("click", function () { var x = agentFor(currentId); if (x) agentsOpen(x.id); });
      main.appendChild(fl);
    }
    var art = a ? agPin(a, "bg") || a.image || "" : "";
    if (a && bg.dataset.id !== a.id) { bg.dataset.id = a.id; bg.style.setProperty("--agbg", art ? 'url("' + art + '")' : "none"); }
    main.classList.toggle("ag-bg-on", !!(a && empty && art));
    var show = !!(a && !empty);
    if (!show) { fl.hidden = true; fl.classList.remove("in"); return; }
    if (fl.dataset.id !== a.id) {
      fl.dataset.id = a.id; fl.textContent = ""; fl.appendChild(agentAvatar(a, "md"));
      fl.title = a.name + ": see what it does"; fl.setAttribute("aria-label", a.name + " agent");
    }
    var was = !fl.hidden; fl.hidden = false;
    if (was || calmMotion) return;
    if (from) {   // fly from the big picture in the middle to the corner
      var to = fl.getBoundingClientRect(), sc = from.width / (to.width || 1);
      fl.style.transition = "none"; fl.style.transformOrigin = "0 0";
      fl.style.transform = "translate(" + (from.left - to.left) + "px," + (from.top - to.top) + "px) scale(" + sc + ")";
      void fl.offsetWidth;
      fl.style.transition = "transform .6s cubic-bezier(.2,.75,.15,1)"; fl.style.transform = "";
      setTimeout(function () { fl.style.transition = ""; fl.style.transformOrigin = ""; }, 650);
    } else { fl.classList.remove("in"); void fl.offsetWidth; fl.classList.add("in"); }   // an older agent chat: a small pop
  }
  function agentPaint() { // this chat's agent: name in the message box, its own welcome and ideas while the chat is empty
    var a = agentFor(currentId), main = $("main");
    main.classList.toggle("agent-chat", !!a);
    var chip = $("agentChip");
    if (!chip) {
      chip = agEl("button"); chip.id = "agentChip"; chip.type = "button";
      chip.addEventListener("click", function () { var x = agentFor(currentId); if (x) agentsOpen(x.id); });
      var tools = document.querySelector("#composer .cmp-tools .mode-pick:not(.att-pick)");
      if (tools) tools.parentNode.insertBefore(chip, tools);
    }
    chip.hidden = !a; chip.textContent = "";
    if (a) { chip.appendChild(agentAvatar(a, "xs")); chip.appendChild(agEl("span", "", a.name)); chip.title = a.name + " agent: see what it does"; }
    var hello = $("agentHello");
    if (!hello) { hello = agEl("div"); hello.id = "agentHello"; var w = $("welcome"); if (w) w.appendChild(hello); }
    hello.textContent = "";
    var chips = $("agentChips");
    if (!chips) {
      chips = agEl("div"); chips.id = "agentChips"; chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Ideas");
      var sc = $("startChips"); if (sc) sc.parentNode.insertBefore(chips, sc.nextSibling);
    }
    chips.textContent = "";
    paintPlaceholder();
    agentStage(main.classList.contains("is-empty"), null);
    if (!a) return;
    hello.style.setProperty("--ag", a.color || "#7c8cff"); hello.style.setProperty("--ag2", a.color2 || a.color || "#c86bff");
    hello.appendChild(agentAvatar(a, "hero"));
    hello.appendChild(agEl("h1", "ag-hname-c", a.name));
    hello.appendChild(agEl("p", "ag-hdesc", a.desc || "Your own agent."));
    (a.starters || []).forEach(function (t) {
      var b = agEl("button", "start-chip ag-idea", t.trim()); b.type = "button"; b.title = t.trim();
      b.addEventListener("click", function () { putInInput(t); });
      chips.appendChild(b);
    });
  }
  // mouse back/forward buttons (and the browser Back key): over the preview they move through its pages,
  // elsewhere Back closes what is open on top (agent page > Agents > All chats) or returns to the chat you were in before
  function navGo(dir) {
    if (dir < 0) {
      if (cv) { connClose(); return; }
      if (agv) { if (agv.querySelector(".ag-back")) agentsHome(); else agentsClose(); return; }
      if ($("histView")) { histClose(); return; }
      var to = navBack.pop(); while (to && !sessions.some(function (x) { return x.id === to; })) to = navBack.pop();
      if (to) { if (currentId) navFwd.push(currentId); navStep = true; try { openSession(to); } finally { navStep = false; } }
    } else {
      var fw = navFwd.pop(); while (fw && !sessions.some(function (x) { return x.id === fw; })) fw = navFwd.pop();
      if (fw) { if (currentId) navBack.push(currentId); navStep = true; try { openSession(fw); } finally { navStep = false; } }
    }
  }
  function navButton(e, dir) {
    var pv = $("preview");
    if (pv && pv.contains(e.target) && $("pvBack")) { (dir < 0 ? $("pvBack") : $("pvFwd")).click(); return; }
    if (document.querySelector(".modal-back")) return;
    navGo(dir);
  }
  document.addEventListener("mouseup", function (e) {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault(); navButton(e, e.button === 3 ? -1 : 1);
  });
  document.addEventListener("mousedown", function (e) { if (e.button === 3 || e.button === 4) e.preventDefault(); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "BrowserBack" || e.key === "BrowserForward") { e.preventDefault(); navButton(e, e.key === "BrowserBack" ? -1 : 1); }
  });
  window.atlasAgents = { toggle: function () { if (agv && !agv.querySelector(".ag-back")) agentsClose(); else agentsOpen(); },
                         isOpen: function () { return !!agv || !!cv; }, close: function () { agentsClose(); connClose(); } };
  document.addEventListener("keydown", function (e) {
    if (!agv || e.key !== "Escape" || document.querySelector(".modal-back")) return;
    e.preventDefault(); e.stopPropagation(); // Esc closes the agents page first; it must not stop a running answer
    if (agv.querySelector(".ag-back")) agentsHome(); else agentsClose();
  }, true);
  var searchBtn = $("searchChat");
  if (searchBtn) searchBtn.addEventListener("click", function () { if (!api) { toast("One moment, still loading."); return; } histOpen(); });
  document.addEventListener("keydown", function (e) { /* Ctrl+K: search your chats */
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      if (api && !document.querySelector(".modal-back")) histOpen();
    }
  });
  document.addEventListener("keydown", function (e) {
    if (!hvw || e.key !== "Escape" || document.querySelector(".modal-back")) return;
    e.preventDefault(); e.stopPropagation(); /* Esc closes the history first; it must not stop a running answer */
    if (document.activeElement === hvw.q && hvw.q.value) { hvw.q.value = ""; histRender(); } else histClose();
  }, true);
  function deleteChat(s) {
    var text = "“" + (s.title || "New chat") + "” and all its messages will be removed. This can’t be undone.";
    if (running[s.id]) text = "Atlas is still working on this chat; that work stops. " + text;
    askConfirm({ title: "Delete this chat?", text: text, ok: "Delete", danger: true }).then(function (yes) {
      if (!yes) return;
      if (view && view.sid === s.id) view.detach();
      return api.delete_session(s.id).then(function (ok) {
        if (!ok) toast("Could not delete this chat.");
        else {
          setRunning(s.id, false); chatGone(s.id);
          if (currentId === s.id) { currentId = null; messagesEl.textContent = ""; }
        }
        return refreshSessions();
      }).then(function () {
        if (!currentId) return sessions.length ? openSession(sessions[0].id) : newChat();
      });
    }).catch(function () { toast("Could not delete this chat."); });
  }
  function refreshSessions() {
    return api.list_sessions().then(function (list) {
      sessions = list || [];
      renderSessions();
      histRender();
    }).catch(function () { toast("Could not load your chats."); });
  }
  /* A saved message. The internal [Who] tag is dropped; [App] = an error Atlas showed, [Note] = "Stopped." */
  function showStored(m) {
    var raw = m.text || "";
    if (m.role === "user") {
      var pm = /\s*\[(\d+) picture\(s\)(?::\s*([^\]]*))?\]\s*$/.exec(raw);   // pictures you sent: show them, not a tag
      if (!pm) { addBubble("user", raw); return; }
      var ub = addBubble("user", raw.slice(0, pm.index)), names = (pm[2] || "").split("|").filter(Boolean), first = ub.firstChild;
      if (names.length && api && api.chat_picture) names.forEach(function (n) {
        var im = document.createElement("img"); im.alt = "Sent picture"; ub.insertBefore(im, first);
        api.chat_picture(n).then(function (r) { if (r && r.url) im.src = r.url; else im.remove(); }).catch(function () { im.remove(); });
      });
      else { var c = document.createElement("span"); c.className = "u-file"; c.textContent = pm[1] + (pm[1] === "1" ? " picture" : " pictures"); ub.appendChild(c); }
      return;
    }
    var tag = (/^\[([A-Za-z]+)\]\s?/.exec(raw) || [])[1];
    addBubble("assistant", raw.replace(/^\[[A-Za-z]+\]\s?/, ""), tag === "App" ? "error" : tag === "Note" ? "note" : null);
  }
  /* A long chat: the older messages are drawn in small batches above, so opening never freezes the window
     and what you are looking at does not move. */
  function olderIn(id, older) {
    var end = older.length;
    (function step() {
      if (currentId !== id) return;
      var from = Math.max(0, end - 40), live = messagesEl, box = document.createElement("div");
      messagesEl = box;
      try { older.slice(from, end).forEach(showStored); } finally { messagesEl = live; }
      var h = live.scrollHeight, frag = document.createDocumentFragment();
      while (box.firstChild) frag.appendChild(box.firstChild);
      live.insertBefore(frag, live.firstChild);
      live.scrollTop += live.scrollHeight - h;
      end = from;
      if (end > 0) setTimeout(step, 16); else { workRestore(id); whoRestore(id); changesRestore(id); }
    })();
  }
  /* Open a chat. If it is still working (maybe started before you switched away), its live state comes back:
     text so far, step lines and the running timer. The work of the chat you leave keeps going. */
  var navBack = [], navFwd = [], navStep = false;   // chats you were in, for the mouse back/forward buttons
  /* incognito: this chat is never listed or searchable and is deleted (by app.py) once you leave it */
  var incogId = "";
  function incogPaint() {
    var on = !!incogId && currentId === incogId;
    document.body.classList.toggle("incog", on);
    var b = $("incogChat"); if (b) b.setAttribute("aria-pressed", on ? "true" : "false");
    var pl = $("incogPill"); if (pl) pl.hidden = !on;
    var ic = $("incogClose"); if (ic) ic.hidden = !on;
    paintPlaceholder();
  }
  var openSeq = 0;
  function openSession(id) {
    if (currentId && currentId === incogId && id !== incogId) { navBack = navBack.filter(function (x) { return x !== incogId; }); chatGone(incogId); incogId = ""; }
    if (!navStep && currentId && currentId !== id && currentId !== incogId) { navBack.push(currentId); if (navBack.length > 50) navBack.shift(); navFwd = []; }
    histClose(true); agentsClose(true);
    if (view) view.detach();
    currentId = id;
    incogPaint();
    modeFor(id);
    trayKey = ""; trayPaint(null); setTimeout(trayPoll, 0);
    sideSwitch(id);
    agentPaint();
    messagesEl.textContent = "";
    messagesEl.classList.add("loading"); // no front-page flash while the chat loads
    stick = true; settle();
    renderSessions(); paintBusy();
    var n = ++openSeq;   // coming back to a chat before its first load is done: only the newest load may draw
    return api.open_chat(id).then(function (data) {
      if (currentId !== id || n !== openSeq) return;
      if (!data || data.error) { addBubble("assistant", "This chat could not be opened.", "error"); return; }
      var all = data.messages || [], cut = Math.max(0, all.length - 40);
      all.slice(cut).forEach(showStored); // what you see first is drawn at once
      if (cut) olderIn(id, all.slice(0, cut)); else { workRestore(id); whoRestore(id); changesRestore(id); }
      if (data.run) attachRun(id, data.run).start(); else setRunning(id, false);
      qPaint();
      scrollDown(true);
    }).catch(function () {
      if (currentId === id && n === openSeq) addBubble("assistant", "This chat could not be opened.", "error");
    }).then(function () { if (currentId === id && n === openSeq) messagesEl.classList.remove("loading"); }); // an older, slower load must not end a newer one
  }
  /* ---------- slash commands (like the terminal): type / to see them ---------- */
  /* ---------- export + saved prompts (templates) ---------- */
  function exportChatAs(fmt) {
    if (!api || !currentId) { toast("Open a chat first."); return; }
    fmt = String(fmt || "").toLowerCase().trim();
    if (fmt && ["pdf", "word", "docx", "text", "txt"].indexOf(fmt) < 0) { toast("Use /export pdf, /export word or /export text."); return; }
    api.export_chat(currentId, fmt).then(function (r) { toast((r && r.status) || "Could not save the chat."); })
      .catch(function () { toast("Could not save the chat."); });
  }
  var tpls = [], tplLoaded = false, tplCardBody = null;
  function tplLoad(force) {
    if (!api || !api.templates_list || (tplLoaded && !force)) return;
    tplLoaded = true;
    api.templates_list().then(function (l) {
      tpls = l || [];
      if (slashEl) slashShow();
      if (tplCardBody) tplPaint();
    }).catch(function () { tplLoaded = false; });
  }
  function tplFind(name) {
    name = String(name || "").toLowerCase();
    return tpls.filter(function (t) { return t.name === name; })[0] || null;
  }
  function cleanSent(t) { return String(t || "").replace(/^\(edited\) /, "").replace(/\nAttached: [^\n]*$/, "").trim(); }
  function tplSave(name, text) {
    if (!api || !api.template_add) { toast("One moment, still loading."); return Promise.resolve(false); }
    return api.template_add(name, text).then(function (r) {
      if (!r || !r.ok) { toast((r && r.status) || "Could not save the prompt."); return false; }
      tpls = r.list || tpls; tplLoaded = true;
      if (tplCardBody) tplPaint();
      toast("Saved. Type /" + r.name + " to use it again.");
      return true;
    }).catch(function () { toast("Could not save the prompt."); return false; });
  }
  function saveAsTemplate(text) {
    text = cleanSent(text);
    if (!text) { toast("Nothing to save."); return; }
    var guess = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim().split(/\s+/).slice(0, 3).join("-");
    var name = window.prompt("Name for this prompt. Later, type /name to put it in the box again.", guess || "my-prompt");
    if (name === null) return;
    tplSave(name, text);
  }
  function tplCard() {
    tplLoad(true);
    tplCardBody = showCard("Saved prompts", function (b) { b.classList.add("tpl-body"); });
    tplPaint();
  }
  function tplPaint() {
    var b = tplCardBody;
    if (!b || !b.isConnected) { tplCardBody = null; return; }
    b.textContent = "";
    if (!tpls.length) {
      var e = document.createElement("div"); e.className = "tpl-empty";
      e.textContent = "No saved prompts yet. Add one below, or type /save <name> to save your last message.";
      b.appendChild(e);
    }
    tpls.forEach(function (t) {
      var row = document.createElement("div"); row.className = "tpl-row";
      var use = document.createElement("button"); use.type = "button"; use.className = "tpl-use"; use.title = "Put this prompt in the box";
      var n = document.createElement("span"); n.className = "sl-n"; n.textContent = "/" + t.name;
      var d = document.createElement("span"); d.className = "tpl-txt"; d.textContent = t.text.replace(/\s+/g, " ");
      use.appendChild(n); use.appendChild(d);
      use.addEventListener("click", function () { cardClose(); tplCardBody = null; putInInput(t.text); });
      var x = document.createElement("button"); x.type = "button"; x.className = "tpl-x"; x.textContent = "×";
      x.title = "Delete this prompt"; x.setAttribute("aria-label", "Delete prompt " + t.name);
      x.addEventListener("click", function () {
        api.template_remove(t.name).then(function (r) { tpls = (r && r.list) || tpls; tplPaint(); }).catch(noop);
      });
      row.appendChild(use); row.appendChild(x); b.appendChild(row);
    });
    var f = document.createElement("form"); f.className = "tpl-form";
    f.innerHTML = '<input class="tpl-name" type="text" maxlength="30" placeholder="Name, like blog-post" aria-label="Prompt name" spellcheck="false" autocomplete="off">' +
      '<textarea class="tpl-text" rows="2" maxlength="4000" placeholder="The prompt you want to reuse" aria-label="Prompt text"></textarea>' +
      '<button type="submit" class="set-btn">Save prompt</button>';
    f.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Escape") { cardClose(); tplCardBody = null; focusInput(); } });
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      tplSave(f.querySelector(".tpl-name").value, f.querySelector(".tpl-text").value);
    });
    b.appendChild(f);
  }
  var SLASH = [
    { n: "btw", a: "<question>", d: "Ask a quick side question. Your chat and any running work stay untouched.", args: true },
    { n: "new", al: ["clear"], d: "Start a new chat" },
    { n: "mode", a: "fable | opus | sonnet | haiku | qwen | <model name>", d: "Switch model", args: true },
    { n: "effort", al: ["think"], a: "low | medium | high | max | on | off", d: "Change how hard the model works", args: true },
    { n: "files", d: "Open the Files tab" },
    { n: "terminal", al: ["shell"], d: "Open the Terminal tab" },
    { n: "browser", d: "Open the Browser tab" },
    { n: "chats", al: ["resume", "search"], d: "Open your chat history" },
    { n: "copy", d: "Copy Atlas's last answer" },
    { n: "project", a: "<name>", d: "Put this chat in a project (empty = take it out)", args: true },
    { n: "schedule", al: ["remind"], d: "See or add reminders and scheduled tasks" },
    { n: "pictures", al: ["gallery", "images"], d: "See all pictures Atlas made" },
    { n: "undo", d: "Undo the file changes of Atlas's last task" },
    { n: "export", a: "pdf | word | text", d: "Save this chat as PDF, Word or text", args: true },
    { n: "rename", a: "<new name>", d: "Rename this chat", args: true },
    { n: "pin", d: "Pin this chat to the top (or unpin it)" },
    { n: "templates", al: ["prompts", "template"], d: "Your saved prompts: use, add or delete them" },
    { n: "save", a: "<name>", d: "Save your last message as a reusable prompt", args: true },
    { n: "preview", d: "Open a Preview tab" },
    { n: "overview", d: "Open or close the overview panel" },
    { n: "settings", d: "Open settings" },
    { n: "stop", d: "Stop what Atlas is doing" },
    { n: "help", d: "Show all commands" }
  ];
  function slashFind(name) {
    name = String(name).toLowerCase();
    for (var i = 0; i < SLASH.length; i++) { var c = SLASH[i]; if (c.n === name || (c.al && c.al.indexOf(name) >= 0)) return c; }
    return null;
  }

  /* a small card above the box (used by /btw and /help); it is not part of the chat */
  var cardEl = null;
  function cardClose() { if (cardEl) { cardEl.remove(); cardEl = null; } }
  function showCard(title, build) {
    cardClose();
    var wrap = $("composerWrap"); if (!wrap) return null;
    var c = document.createElement("div"); c.className = "side-card"; c.setAttribute("role", "region"); c.setAttribute("aria-label", title);
    var h = document.createElement("div"); h.className = "sc-head";
    var tt = document.createElement("span"); tt.textContent = title;
    var x = document.createElement("button"); x.type = "button"; x.className = "sc-x"; x.textContent = "×"; x.title = "Close"; x.setAttribute("aria-label", "Close");
    x.addEventListener("click", function () { cardClose(); focusInput(); });
    h.appendChild(tt); h.appendChild(x);
    var body = document.createElement("div"); body.className = "sc-body"; build(body);
    c.appendChild(h); c.appendChild(body);
    wrap.insertBefore(c, wrap.firstChild); cardEl = c;
    return body;
  }
  function btwAsk(q) {
    if (!api || !api.btw) { toast("One moment, still loading."); return; }
    var body = showCard("BTW · side question", function (b) {
      var qq = document.createElement("div"); qq.className = "sc-q"; qq.textContent = q;
      var aa = document.createElement("div"); aa.className = "sc-a wait"; aa.textContent = "One moment";
      b.appendChild(qq); b.appendChild(aa);
    });
    if (!body) return;
    var ans = body.querySelector(".sc-a"), mine = cardEl;
    api.btw(currentId, q).then(function (r) {
      if (cardEl !== mine) return;
      ans.classList.remove("wait");
      if (r && r.ok) renderRich(ans, r.text || "No answer."); else ans.textContent = (r && r.error) || "Could not answer right now.";
    }).catch(function () { if (cardEl === mine) { ans.classList.remove("wait"); ans.textContent = "Could not answer right now."; } });
  }
  function helpCard() {
    showCard("Commands", function (b) {
      SLASH.forEach(function (c) {
        var row = document.createElement("div"); row.className = "sc-row";
        var n = document.createElement("span"); n.className = "sl-n"; n.textContent = "/" + c.n + (c.a ? " " + c.a : "");
        var d = document.createElement("span"); d.className = "sl-d2"; d.textContent = c.d;
        row.appendChild(n); row.appendChild(d); b.appendChild(row);
      });
    });
  }
  var SLASH_RUN = {
    btw: function (q) { cardClose(); sideOpen({ ask: q }); },
    "new": function () { if (!api) { toast("One moment, still loading."); return; } newChat().then(freshStart); },
    mode: function (arg) {
      var q = String(arg).toLowerCase().trim(), picked = null;
      var alias = { aura: "atlas", atlas: "atlas", sonnet: "claude", quick: "auto", haiku: "auto", local: "qwen", opus: "opus", fable: "fable" }[q];
      MODES.forEach(function (m) {
        if (picked) return;
        if (m.id === q || m.id === alias) picked = m;
      });
      if (!picked && q) MODES.forEach(function (m) { if (!picked && m.label.toLowerCase().indexOf(q) >= 0) picked = m; });
      if (!picked) { toast("Pick a model from the list under the box, or type /mode fable, opus, sonnet, haiku or part of a model name."); return; }
      setMode(picked); if (!window.atlasCloud) keepMode(currentId, picked.id); toast("Model: " + picked.label + ".");
    },
    effort: function (arg) {
      var lv = String(arg).toLowerCase().replace(/[\s-]+/g, ""); if (lv === "xhigh" || lv === "extra" || lv === "extrahigh") lv = "high";
      if (lv === "on" || lv === "off") {
        if (thinkLocked()) { toast("This model has no thinking switch."); return; }
        thinkOn = lv === "on"; try { localStorage.setItem("auraThinkOn", thinkOn ? "1" : "0"); } catch (e) { /* ignore */ }
        paintThink(); pushThink(); toast("Thinking " + lv + "."); return;
      }
      if (effortLocked() && mode !== "polish") { toast("This model has no effort levels."); return; }
      if (mode === "polish") { toast("Polish always works at full strength."); return; }
      if (THINK_STEPS.indexOf(lv) < 0) { toast("Effort is " + EFFORT_NAME[thinkLevel] + ". Use /effort low, medium, high or max (or on / off for thinking)."); return; }
      thinkLevel = lv;
      try { localStorage.setItem("auraEffort", lv); } catch (e) { /* ignore */ }
      paintThink(); pushThink(); toast("Effort: " + EFFORT_NAME[lv] + ".");
    },
    files: function () { openPaneTab("files"); },
    terminal: function () { openPaneTab("term"); },
    browser: function () { openPaneTab("browser"); },
    chats: function () { histOpen(); },
    project: function (arg) {
      if (!api || !currentId) { toast("Open a chat first."); return; }
      api.set_project(currentId, arg || "").then(function (r) {
        toast(r && r.ok ? (r.name ? "This chat is now in project " + r.name + "." : "This chat is in no project.") : "Could not change the project.");
        refreshSessions();
      }).catch(noop);
    },
    schedule: function () { openSettings(); setTimeout(function () { var s = document.getElementById("setSched"); if (s) s.scrollIntoView({ block: "center" }); }, 120); },
    pictures: function () { openGallery(); },
    undo: function () {
      if (!api || !currentId) { toast("Open a chat first."); return; }
      api.undo_turn(currentId, "").then(function (r) {
        toast((r && r.status) || "Could not undo.");
        if (r && r.ok) document.querySelectorAll(".undo-row:not(.done) .undo-btn").forEach(function (b) { b.disabled = true; });
      }).catch(function () { toast("Could not undo."); });
    },
    copy: function () {
      var all = messagesEl.querySelectorAll(".msg.assistant .bubble:not(.error):not(.note)"), b = all[all.length - 1];
      if (!b) { toast("Nothing to copy yet."); return; }
      copyText(rawOf(b)).then(function () { toast("Copied Atlas's last answer."); });
    },
    "export": function (arg) { exportChatAs(arg); },
    rename: function (arg) {
      if (!api || !currentId || !curSession()) { toast("Send a message first, then you can rename the chat."); return; }
      if (!arg) { toast("Type the new name after /rename."); return; }
      renameChat(currentId, arg).then(function (ok) { if (ok) toast("Chat renamed."); });
    },
    pin: function () { var s = curSession(); if (!s) { toast("Send a message first, then you can pin the chat."); return; } pinChat(s); },
    templates: function () { tplCard(); },
    save: function (arg) {
      var all = messagesEl.querySelectorAll(".msg.user .bubble"), b = all[all.length - 1];
      if (!b) { toast("Send a message first; /save keeps your last message."); return; }
      if (!arg) { toast("Type a name after /save, like: /save blog-post"); return; }
      tplSave(arg, cleanSent(rawOf(b)));
    },
    preview: function () { openPaneTab("preview"); },
    overview: function () { $("paneToggle").click(); },
    settings: function () { openSettings(); },
    stop: function () { if (stopFn) stopFn(); else toast("Nothing is running."); },
    help: function () { helpCard(); }
  };
  function slashGuess(name) { // closest command: starts the same way, or is one or two letters away
    name = String(name).toLowerCase();
    function dist(a, b) {
      var d = [], i, j;
      for (i = 0; i <= a.length; i++) { d[i] = [i]; }
      for (j = 1; j <= b.length; j++) { d[0][j] = j; }
      for (i = 1; i <= a.length; i++) for (j = 1; j <= b.length; j++)
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      return d[a.length][b.length];
    }
    var best = null, bestD = 99;
    SLASH.forEach(function (c) {
      [c.n].concat(c.al || []).forEach(function (w) {
        var k = (name.indexOf(w) === 0 || w.indexOf(name) === 0) ? 1 : dist(name, w);
        if (k < bestD) { bestD = k; best = c; }
      });
    });
    return bestD <= 2 ? best : null;
  }
  /* returns true when the text was a command (it is then never sent as a message) */
  function slashRun(text) {
    var tm = /^\/([A-Za-z0-9_-]+)\s*$/.exec(text), tp = tm && !slashFind(tm[1]) ? tplFind(tm[1]) : null;
    if (tp) { slashHide(); putInInput(tp.text); toast("Your prompt /" + tp.name + " is in the box. Change it if you like, then press Enter."); return true; }
    var m = /^\/([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!m) return false; // "/usr/bin ..." and normal text go through as messages
    if (m[1].toLowerCase() === "updatedemo") { input.value = ""; autoGrow(); slashHide(); updDemoRun(); return true; }
    var c = slashFind(m[1]), arg = (m[2] || "").trim();
    if (!c) {
      var g = slashGuess(m[1]);
      toast("Unknown command /" + m[1] + "." + (g ? " Did you mean /" + g.n + "?" : " Type /help to see them."));
      return true;
    }
    if (c.n === "btw" && !arg) { toast("Type your question after /btw, like: /btw what does that mean?"); return true; }
    input.value = ""; autoGrow(); slashHide();
    SLASH_RUN[c.n](arg);
    return true;
  }

  /* the menu that opens while you type "/" */
  var slashEl = null, slashItems = [], slashSel = 0;
  function slashHide() { if (slashEl) { slashEl.remove(); slashEl = null; } slashItems = []; slashSel = 0; }
  function slashPick(c) { // fills the command; runs it straight away when it needs no extra words
    if (c.tpl) { slashHide(); putInInput(c.tpl.text); return; }
    if (c.args) { input.value = "/" + c.n + " "; input.dispatchEvent(new Event("input")); focusInput(); }
    else { input.value = "/" + c.n; slashHide(); send(); }
  }
  function slashShow() {
    var m = /^\/([A-Za-z0-9_-]*)$/.exec(input.value);
    if (!m) { slashHide(); return; }
    var q = m[1].toLowerCase();
    slashItems = SLASH.filter(function (c) { return !q || c.n.indexOf(q) === 0 || (c.al || []).some(function (a) { return a.indexOf(q) === 0; }); });
    tplLoad();
    slashItems = slashItems.concat(tpls.filter(function (t) { return !q || t.name.indexOf(q) === 0; }).map(function (t) {
      return { n: t.name, d: "Saved prompt · " + t.text.replace(/\s+/g, " ").slice(0, 70), tpl: t };
    }));
    if (!slashItems.length) { slashHide(); return; }
    if (slashSel >= slashItems.length) slashSel = 0;
    if (!slashEl) {
      slashEl = document.createElement("div"); slashEl.id = "slashMenu"; slashEl.setAttribute("role", "listbox"); slashEl.setAttribute("aria-label", "Commands");
      document.body.appendChild(slashEl);
    }
    slashEl.textContent = "";
    slashItems.forEach(function (c, i) {
      var row = document.createElement("div"); row.className = "sl-item" + (i === slashSel ? " sel" : ""); row.setAttribute("role", "option");
      var n = document.createElement("span"); n.className = "sl-n"; n.textContent = "/" + c.n + (c.a ? " " + c.a : "");
      var d = document.createElement("span"); d.className = "sl-d"; d.textContent = c.d;
      row.appendChild(n); row.appendChild(d);
      row.addEventListener("mousedown", function (e) { e.preventDefault(); slashPick(c); });
      slashEl.appendChild(row);
    });
    var r = input.getBoundingClientRect();
    slashEl.style.left = r.left + "px"; slashEl.style.width = r.width + "px"; slashEl.style.bottom = (window.innerHeight - r.top + 10) + "px";
    var sel = slashEl.querySelector(".sel"); if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: "nearest" });
  }
  input.addEventListener("input", slashShow);
  input.addEventListener("keydown", function (e) { // runs before the normal Enter handling
    if (!slashEl) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopImmediatePropagation();
      slashSel = (slashSel + (e.key === "ArrowDown" ? 1 : -1) + slashItems.length) % slashItems.length; slashShow();
    } else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.isComposing)) {
      e.preventDefault(); e.stopImmediatePropagation(); slashPick(slashItems[slashSel]);
    } else if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); slashHide(); }
  }, true);
  input.addEventListener("blur", function () { setTimeout(slashHide, 150); });
  window.addEventListener("resize", slashHide);

  /* ---------- empty chat: the box sits in the middle of the screen (like Claude) and moves down once you send ---------- */
  (function () {
    var mainEl = $("main"), wrap = $("composerWrap");
    if (!mainEl || !wrap) return;
    var lastTop = -1; // where the box sat in the layout before the chat changed (offsetTop ignores the glide itself)
    function remember() { lastTop = wrap.offsetTop; }
    function sync() {
      var empty = messagesEl.childElementCount === 0 && !messagesEl.classList.contains("loading") && !(typeof termVisible === "function" && termVisible());
      if (empty === mainEl.classList.contains("is-empty")) return;
      var before = lastTop >= 0 ? lastTop : wrap.offsetTop;
      var agFrom = !empty ? agentFlyRect() : null;   // where the agent's big picture was, so its small one can fly from there
      mainEl.classList.toggle("is-empty", empty);
      agentStage(empty, agFrom);
      var after = wrap.offsetTop;
      lastTop = after;
      var d = before - after;
      if (calmMotion || !d) return;
      wrap.style.transition = "none"; wrap.style.transform = "translateY(" + d + "px)";
      void wrap.offsetWidth;
      wrap.style.transition = "transform .45s cubic-bezier(.2,.7,.2,1)"; wrap.style.transform = "";
      setTimeout(function () { wrap.style.transition = ""; }, 520);
    }
    if (window.MutationObserver) new MutationObserver(sync).observe(messagesEl, { childList: true, attributes: true, attributeFilter: ["class"] });
    if (window.ResizeObserver) new ResizeObserver(function () { if (!wrap.style.transition) remember(); }).observe(mainEl);
    window.addEventListener("resize", remember);
    sync(); remember();
  })();

  /* ---------- start page: greeting + a few ideas under the box (like Claude's home screen) ---------- */
  var STARTS = [
    { label: "Build", text: "Build me a website about ", icon: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16"/>' },
    { label: "Learn", text: "Explain to me in simple words: ", icon: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H11v15H5.5A1.5 1.5 0 0 0 4 20.5zM20 5.5A1.5 1.5 0 0 0 18.5 4H13v15h5.5a1.5 1.5 0 0 1 1.5 1.5z"/>' },
    { label: "Organize", text: "Show me what is in my Downloads folder and help me tidy it up.", icon: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>' },
    { label: "Write", text: "Help me write ", icon: '<path d="M4 20l1-4L16 5a2 2 0 0 1 3 3L8 19zM14 7l3 3"/>' },
    { label: "Fix my PC", text: "My PC feels slow. Find out why and tell me what you see.", icon: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>' }
  ];
  function greetWord() { var h = new Date().getHours(); return h < 5 ? "Hello" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; }
  function paintGreeting() {
    var g = $("startGreet"), t = document.querySelector(".wl-title");
    if (g) g.querySelector("h1").textContent = greetWord();
    if (t) {
      t.textContent = "";
      var a = document.createElement("span"); a.className = "wl-hi"; a.textContent = greetWord();
      var b = document.createElement("span"); b.className = "wl-sub"; b.textContent = "What are we building today?";
      t.appendChild(a); t.appendChild(b);
    }
  }
  (function buildStartPage() {
    var wrap = $("composerWrap"); if (!wrap || $("startGreet")) return;
    var g = document.createElement("div"); g.id = "startGreet";
    g.innerHTML = "<h1></h1><p>What are we building today?</p>";
    wrap.insertBefore(g, wrap.firstChild);
    var chips = document.createElement("div"); chips.id = "startChips"; chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Ideas");
    STARTS.forEach(function (s) {
      var b = document.createElement("button"); b.type = "button"; b.className = "start-chip";
      b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + s.icon + "</svg>";
      var l = document.createElement("span"); l.textContent = s.label; b.appendChild(l);
      b.addEventListener("click", function () { putInInput(s.text); });
      chips.appendChild(b);
    });
    wrap.appendChild(chips);
    paintGreeting();
  })();

  /* A new chat looks like the first start: nothing left from the last chat, the opening screen plays again. */
  var introT = 0;
  function freshStart() {
    cardClose(); paintGreeting();
    try { if (paneOpen()) closeBrowser(); } catch (x) { /* ignore */ }
    pics = []; docs = []; renderThumbs(); quotes = []; renderQuotes();
    editing = false; input.value = ""; autoGrow();
    messagesEl.classList.remove("intro"); void messagesEl.offsetWidth; messagesEl.classList.add("intro");
    clearTimeout(introT); introT = setTimeout(function () { messagesEl.classList.remove("intro"); }, 1000);
    focusInput();
  }
  function newChat(incog) {
    histClose(true); agentsClose(true);
    return (incog ? api.new_incognito() : api.new_session()).then(function (id) {
      if (!id) throw new Error("no id");
      if (view) view.detach();
      if (currentId && currentId === incogId) navBack = navBack.filter(function (x) { return x !== incogId; });
      if (incogId && incogId !== id) chatGone(incogId);
      currentId = id;
      incogId = incog ? id : "";
      incogPaint(); qPaint(); sideSwitch(id);
      delete chatAgent[id];   // a brand-new chat belongs to no agent (until one is picked for it)
      agentPaint();
      if (window.trayPaintNull) window.trayPaintNull();
      messagesEl.textContent = "";
      messagesEl.classList.remove("loading");
      stick = true;
      paintBusy();
      return refreshSessions();
    }).catch(function () { toast("Could not start a new chat. Please try again."); });
  }

  /* ---------- pictures: attach, paste, drag and drop ---------- */
  var pics = [], docs = [], MAX_PIC = 8 * 1024 * 1024, MAX_DOC = 300 * 1024 * 1024;
  function focusInput() { input.focus(); }
  function typingElsewhere() { // the cursor is in another field (side chat, search, code, terminal, a page): leave it there
    var a = document.activeElement;
    return !!a && a !== input && (/^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(a.tagName) || a.isContentEditable);
  }
  function focusInputSoon() { setTimeout(focusInput, 0); setTimeout(focusInput, 150); }
  function picUrl(p) { return "data:" + p.media_type + ";base64," + p.data; }
  function renderThumbs() {
    var el = $("thumbs"); el.textContent = "";
    $("composer").classList.toggle("has-att", !!(pics.length || docs.length));   // a picture or file alone can be sent too
    pics.forEach(function (p, i) {
      var d = document.createElement("div"); d.className = "th";
      var im = document.createElement("img"); im.src = picUrl(p); im.alt = "Picture " + (i + 1);
      var x = document.createElement("button"); x.type = "button"; x.textContent = "×";
      x.title = "Remove picture";
      x.setAttribute("aria-label", "Remove picture " + (i + 1));
      x.addEventListener("click", function () { pics.splice(i, 1); renderThumbs(); focusInput(); });
      d.appendChild(im); d.appendChild(x); el.appendChild(d);
    });
    docs.forEach(function (f, i) {
      if (f.paste != null) { el.appendChild(pasteCard(f.paste, function () { docs.splice(docs.indexOf(f), 1); renderThumbs(); focusInput(); })); return; }
      var kind = f.folder ? "folder" : f.link ? "link" : "file";
      var ext = kind === "file" ? (String(f.name).split(".").length > 1 ? String(f.name).split(".").pop().slice(0, 4).toUpperCase() : "FILE") : kind === "folder" ? "Folder" : "Link";
      var d = document.createElement("div"); d.className = "th doc " + kind;
      var ic = document.createElement("span"); ic.className = "doc-ic"; ic.setAttribute("aria-hidden", "true");
      ic.innerHTML = '<svg viewBox="0 0 24 24">' + ({ file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
        folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
        link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>' })[kind] + '</svg>';
      var t = document.createElement("span"); t.className = "doc-t"; t.title = f.path;
      var n = document.createElement("b"); n.textContent = f.name; var sub = document.createElement("small"); sub.textContent = ext;
      t.appendChild(n); t.appendChild(sub);
      var x = document.createElement("button"); x.type = "button"; x.textContent = "\u00d7";
      x.title = "Remove"; x.setAttribute("aria-label", "Remove " + f.name);
      x.addEventListener("click", function () { docs.splice(i, 1); renderThumbs(); focusInput(); });
      d.appendChild(ic); d.appendChild(t); d.appendChild(x); el.appendChild(d);
    });
  }
  /* A long paste becomes one card ("Pasted 48 lines of text"): click it to read, × to remove. The model gets all of it. */
  var PASTE_RE = /<pasted_text>\n([\s\S]*?)\n<\/pasted_text>\n*/g;
  function pasteBlock(t) { return "<pasted_text>\n" + t.replace(/<(\/?)pasted_text>/g, "<$1pasted text>") + "\n</pasted_text>"; }
  function pasteLabel(t) { var n = t.replace(/\n+$/, "").split("\n").length; return "Pasted " + (n > 1 ? n + " lines" : t.length + " characters") + " of text"; }
  function pasteCard(text, remove) {
    var w = document.createElement("div"); w.className = "th paste";
    var card = document.createElement("div"); card.className = "th doc";
    var open = document.createElement("button"); open.type = "button"; open.className = "paste-open"; open.setAttribute("aria-expanded", "false");
    open.innerHTML = '<span class="doc-ic" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M9 3.500h6V7H9zM9 5H6v15.500h12V5h-3M9 12h6M9 16h4"/></svg></span><span class="doc-t"><b></b><small></small></span>';
    open.querySelector("b").textContent = pasteLabel(text);
    open.querySelector("small").textContent = text.trim().split("\n")[0].slice(0, 80);
    var pre = document.createElement("pre"); pre.className = "paste-text"; pre.hidden = true; pre.textContent = text;
    open.addEventListener("click", function () { pre.hidden = !pre.hidden; open.setAttribute("aria-expanded", String(!pre.hidden)); });
    card.appendChild(open);
    if (remove) { var x = document.createElement("button"); x.type = "button"; x.className = "paste-x"; x.textContent = "\u00d7"; x.title = "Remove"; x.setAttribute("aria-label", "Remove pasted text"); x.addEventListener("click", remove); card.appendChild(x); }
    w.appendChild(card); w.appendChild(pre);
    return w;
  }
  function userPastes(b, text) { // in your message the pastes are cards above your own words
    var list = [], rest = String(text).replace(PASTE_RE, function (m, t) { list.push(t); return ""; }).trim();
    if (!list.length) return false;
    b.textContent = rest; b._raw = rest; b._pastes = list;
    userQuotes(b, rest); userFiles(b, rest); linkifyUser(b);
    var box = document.createElement("div"); box.className = "u-pastes";
    list.forEach(function (t) { box.appendChild(pasteCard(t)); });
    b.insertBefore(box, b.firstChild);
    return true;
  }
  /* every way text gets into the message box (Ctrl+V, right click, the Edit menu, dragging) comes through here: true = it became a card */
  function pasteLong(el, text) {
    var t = String(text || "").replace(/\r\n?/g, "\n");
    if (el !== input || (t.length < 800 && t.replace(/\n+$/, "").split("\n").length < 8)) return false; // short: normal typing
    docs.push({ name: pasteLabel(t), paste: t }); renderThumbs(); focusInput();
    return true;
  }
  window.atlasPasteLong = pasteLong;
  input.addEventListener("paste", function (e) { // Word and Excel put a picture of the text next to the text: a long text wins
    if (e.clipboardData && pasteLong(input, e.clipboardData.getData("text/plain"))) { e.preventDefault(); e.stopPropagation(); }
  });
  input.addEventListener("drop", function (e) {
    var d = e.dataTransfer; if (!d || (d.files && d.files.length)) return;
    if (pasteLong(input, d.getData("text/plain"))) e.preventDefault();
  });
  /* Any other file (text, code, PDF, zip...): remember where it is; the assistant reads it from that path. */
  function addDoc(f) {
    function keep(p) { docs.push({ name: f.name, path: p }); renderThumbs(); focusInput(); }
    if (f.pywebviewFullPath) { keep(f.pywebviewFullPath); return; }
    if (f.size > MAX_DOC) { toast("That file is too big (max 300 MB)."); return; }
    if (!api) { toast("One moment, still loading."); return; }
    var r = new FileReader();
    r.onload = function () {
      var s = String(r.result);
      api.save_dropped(f.name, s.slice(s.indexOf(",") + 1)).then(function (res) {
        if (res && res.path) keep(res.path); else toast("Could not add that file.");
      }).catch(function () { toast("Could not add that file."); });
    };
    r.onerror = function () { toast("Could not read that file."); };
    r.readAsDataURL(f);
  }
  function addFiles(files) {
    Array.prototype.forEach.call(files, function (f) {
      if (!f.type || f.type.indexOf("image/") !== 0) { addDoc(f); return; }
      if (f.size > MAX_PIC) { toast("That picture is too big (max 8 MB)."); return; }
      var r = new FileReader();
      r.onload = function () {
        var s = String(r.result);
        pics.push({ media_type: f.type, data: s.slice(s.indexOf(",") + 1) });
        renderThumbs();
        focusInput();
      };
      r.onerror = function () { toast("Could not read that picture."); };
      r.readAsDataURL(f);
    });
  }
  function hasFiles(e) {
    var t = e.dataTransfer && e.dataTransfer.types;
    return !!t && Array.prototype.indexOf.call(t, "Files") !== -1;
  }

  /* ---------- sending ---------- */
  /* While Atlas works, look for a website it creates or changes (only while busy, no overlapping calls). */
  function watchSites(since) {
    var timer = setInterval(function () { checkSite(since); }, 4000);
    return function () { clearInterval(timer); checkSite(since); setTimeout(function () { refreshShownSite(true); }, 1500); };
  }

  /* ---------- Details: a terminal-style log of what Atlas really runs (opens only when you press it) ---------- */
  function detailsWidget() {
    var rows = [], seq = 0, open = false, MAXROWS = 200;
    var root = document.createElement("div"); root.className = "dt-root";
    var btn = document.createElement("button"); btn.type = "button"; btn.className = "dt-btn"; btn.setAttribute("aria-expanded", "false");
    var panel = document.createElement("div"); panel.className = "dt-panel"; panel.hidden = true;
    var bar = document.createElement("div"); bar.className = "dt-bar";
    var ttl = document.createElement("span"); ttl.textContent = "What Atlas is doing";
    var copy = document.createElement("button"); copy.type = "button"; copy.className = "dt-copy"; copy.textContent = "Copy log";
    bar.appendChild(ttl); bar.appendChild(copy);
    var list = document.createElement("div"); list.className = "dt-list"; list.setAttribute("role", "log"); list.tabIndex = 0;
    panel.appendChild(bar); panel.appendChild(list);
    root.appendChild(btn); root.appendChild(panel);
    function label() { btn.textContent = "Details · " + rows.length + (rows.length === 1 ? " step" : " steps"); }
    function atBottom() { return list.scrollHeight - list.scrollTop - list.clientHeight < 28; }
    function toBottom() { list.scrollTop = list.scrollHeight; }
    btn.addEventListener("click", function () {
      open = !open; panel.hidden = !open; root.classList.toggle("open", open);
      btn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) { toBottom(); try { root.scrollIntoView({ block: "nearest" }); } catch (x) { /* ignore */ } }
    });
    copy.addEventListener("click", function () {
      var text = rows.map(function (r) { return r.n + ". " + r.text + (r.detail ? "\n" + r.detail : "") + (r.out ? "\n" + r.out : ""); }).join("\n\n");
      copyText(text).then(function () { toast("Log copied."); });
    });
    function paintOut(r) {
      if (!r.out) return;
      if (!r.outEl) { r.outEl = document.createElement("pre"); r.outEl.className = "dt-out"; r.el.appendChild(r.outEl); }
      r.outEl.textContent = r.out;
    }
    return {
      root: root,
      mount: function (parent) { parent.appendChild(root); },
      detach: function () { if (root.parentNode) root.parentNode.removeChild(root); return root; },
      count: function () { return rows.length; },
      getScroll: function () { return list.scrollTop; },
      setScroll: function (v) { list.scrollTop = v; },
      add: function (it) {
        var stick = !open || atBottom();
        var r = { n: ++seq, text: String(it.text || "Step"), detail: String(it.detail || ""), out: "" };
        r.el = document.createElement("div"); r.el.className = "dt-item";
        var line = document.createElement("div"); line.className = "dt-line";
        var n = document.createElement("span"); n.className = "dt-n"; n.textContent = String(r.n);
        var t = document.createElement("span"); t.className = "dt-t"; t.textContent = r.text;
        line.appendChild(n); line.appendChild(t); r.el.appendChild(line);
        if (r.detail) { var c = document.createElement("pre"); c.className = "dt-cmd"; c.textContent = r.detail; r.el.appendChild(c); }
        list.appendChild(r.el); rows.push(r);
        if (rows.length > MAXROWS) { var old = rows.shift(); if (old.el.parentNode) old.el.remove(); }
        label();
        if (open && stick) toBottom();
      },
      result: function (out) {
        var r = rows[rows.length - 1]; if (!r) return;
        var stick = !open || atBottom();
        r.out = (r.out ? r.out + "\n" + out : String(out)).slice(0, 1500);
        paintOut(r);
        if (open && stick) toBottom();
      }
    };
  }

  /* The live work of the open chat: status line with timer, streamed text (Atlas mode), step lines
     ("Reading notes.pdf", "Saving index.html"...), then the answer. run = { kind: "aura"|"job", phase,
     elapsed (s), items (what already happened, when coming back to the chat) }. Returns a view:
     start() begins polling, stop() asks Python to stop, detach() only stops watching (the work goes on),
     fail(msg) shows a start error, resync() reloads the chat from what Python saved. */
  function addUndo(sid, u) { // "Undo changes" under an answer that changed files on the PC
    if (!api || !u || !u.turn || sid !== currentId) return;
    var n = (+u.changed || 0) + (+u.created || 0);
    var row = document.createElement("div"); row.className = "undo-row";
    var b = document.createElement("button"); b.type = "button"; b.className = "undo-btn";
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
    var label = document.createElement("span");
    label.textContent = "Undo changes (" + n + " file" + (n === 1 ? "" : "s") + ")";
    b.appendChild(label);
    b.addEventListener("click", function () {
      if (b.disabled) return;
      b.disabled = true; label.textContent = "Undoing...";
      api.undo_turn(sid, u.turn).then(function (r) {
        label.textContent = (r && r.ok) ? "Changes undone" : ((r && r.status) || "Could not undo.");
        row.classList.add("done"); toast((r && r.status) || "Could not undo.");
        var shown = row.previousElementSibling;
        if (r && r.ok && shown && shown.classList.contains("changes")) {
          shown.classList.add("undone");
          shown.querySelectorAll(".diff-info").forEach(function (x) { x.textContent += " · undone"; });
        }
      }).catch(function () { b.disabled = false; label.textContent = "Undo changes"; toast("Could not undo."); });
    });
    row.appendChild(b); messagesEl.appendChild(row);
  }
  /* ---------- a model working, shown like Hermes but tidier: steps between two things it SAYS fold into one line
     ("Explored 3 files, ran 6 commands, edited index.html"); the open group shows its steps live ---------- */
  var OWN_VERB = { Write: ["Writing", "Wrote"], Edit: ["Editing", "Edited"], MultiEdit: ["Editing", "Edited"], NotebookEdit: ["Editing", "Edited"], Read: ["Reading", "Read"], read_file: ["Reading", "Read"],
    Bash: ["Running", "Ran"], PowerShell: ["Running", "Ran"], run_powershell: ["Running", "Ran"],
    WebSearch: ["Searching the web", "Searched the web"], WebFetch: ["Reading", "Read"], Grep: ["Searching", "Searched"], Glob: ["Finding files", "Found files"], LS: ["Listing", "Listed"], list_files: ["Listing", "Listed"],
    Skill: ["Loading skill", "Loaded skill"], open_preview: ["Opening preview", "Opened preview"], Task: ["Delegating", "Delegated"], Agent: ["Delegating", "Delegated"] };
  var CAT = {   // [present, past, singular noun, plural noun]
    explore: ["Exploring", "Explored", "file", "files"], search: ["Searching", "Searched", "search", "searches"], web: ["Reading", "Read", "page", "pages"],
    edit: ["Editing", "Edited", "file", "files"], run: ["Running", "Ran", "command", "commands"], preview: ["Opening", "Opened", "the preview", "the preview"],
    shot: ["Looking at", "Looked at", "the Atlas window", "the Atlas window"], helper: ["Asking", "Asked", "the local helper", "the local helper"],
    skill: ["Loading", "Loaded", "a skill", "skills"], look: ["Looking at", "Looked at", "picture", "pictures"], other: ["Using", "Used", "tool", "tools"] };
  var CAT_ORDER = ["explore", "look", "search", "web", "edit", "run", "helper", "preview", "shot", "skill", "other"];
  function fmtDur(s) { return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s"; }
  function baseName(p) { return String(p || "").replace(/^["']|["']$/g, "").split(/[\\\/]/).pop(); }
  /* `cd C:/x && grep -n "h1" index.html | head -5` -> `grep -n "h1" index.html` (display only; the full command stays in the row) */
  function shortCmd(raw) {
    var s = String(raw || "").trim().replace(/^(?:\S*[\\\/])?(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?!c(?:ommand)?\b)\w+(?:\s+(?:Bypass|Hidden))?\s+)*-c(?:ommand)?\s+(["'])([\s\S]+?)\1(?=[\s;&|]|$)/i, "$2"), segs = [], buf = "", qt = "";
    var hd = /<<-?\s*['"]?(\w+)['"]?/.exec(s);   // a script written inline (heredoc): drop its body, keep what runs it
    if (hd) {
      var ls = s.split("\n"), keep = [], skip = false;
      ls.forEach(function (l) { if (skip) { if (l.trim() === hd[1]) skip = false; return; } keep.push(l); if (/<<-?\s*['"]?\w+['"]?/.test(l)) skip = true; });
      s = keep.join("\n");
    }
    if (/^(python|python3|py|node)(\.exe)?["']?\s+-c\s/i.test(s.replace(/^.*[\\\/]/, "")) && s.indexOf("\n") > 0) s = s.split("\n")[0] + " …";
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (qt) { buf += ch; if (ch === qt && s.charAt(i - 1) !== "\\") qt = ""; continue; }
      if (ch === '"' || ch === "'") { qt = ch; buf += ch; continue; }
      if (s.substr(i, 2) === "&&" || s.substr(i, 2) === "||") { segs.push(buf); buf = ""; i++; continue; }
      if (ch === ";" || ch === "\n") { segs.push(buf); buf = ""; continue; }
      buf += ch;
    }
    segs.push(buf);
    var SILENT = /^(cd|pushd|popd|export|set|unset|source|\.|true|false|:|Set-Location|\$ErrorActionPreference\b.*|\$[A-Za-z_]\w*\s*=.*)$/i;
    var real = segs.map(function (g) {
      g = g.trim().replace(/^\$\s+/, "").replace(/\s*\|\s*(head|tail|wc|sort|uniq|Select-Object|Out-Null|out-string)\b.*$/i, "").replace(/\s+\d?>&?\d?\s*(\/dev\/null|\$null|nul)\b/gi, "").replace(/\s+2>&1/g, "").trim();
      return g;
    }).filter(function (g) {
      if (!g) return false;
      var head = g.split(/\s+/)[0];
      if (SILENT.test(head) || SILENT.test(g) || /^[A-Za-z_]\w*=("[^"]*"|'[^']*'|\S*)$/.test(g)) return false;   // also a line that only sets a variable
      if (/^echo\b/i.test(g) && /-{2,}|exit=|\$\?|PIPESTATUS/.test(g)) return false;
      return true;
    });
    if (real.length > 1) { var runs = real.filter(function (g) { return !/^cat\s*>.*<</.test(g); }); if (runs.length) real = runs; }   // writing the script is setup; running it is the command
    if (!real.length) real = [s];
    var urls = [], first = real[0].replace(/[a-z]+:\/\/[^\s"']+/gi, function (u) { urls.push(u.replace(/^https?:\/\/(www\.)?/i, "").split(/[\/?#]/)[0]); return "\u0001" + (urls.length - 1) + "\u0001"; });
    first = first.replace(/(["'])(?:[A-Za-z]:|\/[a-zA-Z](?=\/))[\\\/]+(?:[^"'\\\/\n]+[\\\/]+)+([^"'\\\/\n]+)\1/g, function (m, q, name) { return name; })   // "C:\some dir\file" -> file
      .replace(/(?:[A-Za-z]:|\/[a-zA-Z](?=\/))[\\\/]+(?:[^\s"'\\\/]+[\\\/]+)+([^\s"'\\\/]+)/g, function (m, name) { return name; });   // C:/x/y/file or /c/x/file -> file   // long paths -> file names
    first = first.replace(/\u0001(\d+)\u0001/g, function (m, i) { return urls[+i]; });   // web addresses: just the site
    first = first.replace(/^(?:\S*[\\\/])?(python|python3|py|node|npm|npx|git|pip)(?:\.exe)?\b/i, "$1");
    if (first.length > 90) first = first.slice(0, 88) + "…";
    return first + (real.length > 1 ? "  +" + (real.length - 1) : "");
  }
  function stepInfo(own) {   // what a step is, in plain words: category, row label, row hint
    var name = String(own[0] || ""), arg = String(own[1] || ""), full = String(own[2] || own[1] || ""), say = String(own[4] || "");
    if (say) return { cat: "run", label: [say, say], hint: "", say: say };   // the model's own words for this command
    if (/open_preview\.py/.test(full)) return { cat: "preview", label: ["Opening the preview", "Opened the preview"], hint: baseName((full.match(/open_preview\.py["']?\s+["']?([^"']+)/) || [])[1] || "") };
    if (/aura_shot\.py/.test(full)) return { cat: "shot", label: ["Looking at the Atlas window", "Looked at the Atlas window"], hint: "" };
    if (/do\.bat\b/i.test(full)) return { cat: "helper", label: ["Asking the local helper", "Asked the local helper"], hint: ((full.match(/do\.bat["']?\s+"([^"]+)"/i) || [])[1] || "").slice(0, 90) };
    var verb = OWN_VERB[name], cat = "other", hint = arg;
    if (/^(Bash|PowerShell|run_powershell)$/.test(name)) { cat = "run"; hint = shortCmd(full); }
    else if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) cat = "edit";
    else if (/^(Read|read_file)$/.test(name) && /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(arg)) { cat = "look"; verb = ["Looking at", "Looked at"]; }
    else if (/^(Read|read_file|Glob|Grep|LS|list_files)$/.test(name)) cat = "explore";
    else if (name === "WebSearch") cat = "search";
    else if (name === "WebFetch") { cat = "web"; hint = String(arg).replace(/^https?:\/\/(www\.)?/, "").split(/[\/?#]/)[0]; }
    else if (name === "Skill") cat = "skill";
    if (!verb) { var nice = name.replace(/^mcp__.*__/, "").replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2"); nice = nice.charAt(0).toUpperCase() + nice.slice(1); verb = [nice, nice]; }
    return { cat: cat, label: verb, hint: hint };
  }
  var STEP_ICON = { think: '<path d="M12 4v3M12 17v3M4 12h3M17 12h3M6.5 6.5l2 2M15.5 15.5l2 2M17.5 6.5l-2 2M8.5 15.5l-2 2"/>', run: '<path d="M5 7l5 5-5 5M13 17h6"/>', edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
    explore: '<path d="M6 3h8l4 4v14H6zM14 3v4h4"/>', search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>', web: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c5 5 5 11 0 16M12 4c-5 5-5 11 0 16"/>',
    look: '<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.5"/>', other: '<circle cx="12" cy="12" r="3"/>' };
  STEP_ICON.shot = STEP_ICON.preview = STEP_ICON.look;
  function stepIcon(cat) { var e = document.createElement("span"); e.className = "hw-i"; e.setAttribute("aria-hidden", "true"); e.innerHTML = '<svg viewBox="0 0 24 24">' + (STEP_ICON[cat] || STEP_ICON.other) + "</svg>"; return e; }
  function workFold() {
    var root = document.createElement("div"); root.className = "hw live";
    var head = document.createElement("button"); head.type = "button"; head.className = "hw-head"; head.hidden = true;
    var body = document.createElement("div"); body.className = "hw-body";
    root.appendChild(head); root.appendChild(body);
    head.addEventListener("click", function () { body.hidden = !body.hidden; root.classList.toggle("open", !body.hidden); });
    var items = [], live = null, timer = 0, grp = null;
    function span(cls, text) { var e = document.createElement("span"); e.className = cls; e.textContent = text || ""; return e; }
    function group() {   // the steps since the model last said something
      if (grp) return grp;
      var d = document.createElement("details"); d.className = "hw-grp now"; d.open = true;
      var sm = document.createElement("summary"); sm.className = "hw-line hw-gsum"; sm.hidden = true;
      sm.appendChild(span("hw-l", "")); sm.appendChild(span("hw-b", "")); sm.appendChild(span("hw-t", "")); d.appendChild(sm);
      sm.addEventListener("click", function (ev) { if (d.classList.contains("now")) { ev.preventDefault(); d.classList.toggle("all"); } });
      var gb = document.createElement("div"); gb.className = "hw-gbody"; d.appendChild(gb);
      body.appendChild(d);
      grp = { el: d, body: gb, its: [] };
      return grp;
    }
    function sumBad(g) {   // a folded group says when something in it did not work
      var n = g.its.filter(function (it) { return it.bad; }).length;
      g.el.querySelector(".hw-gsum .hw-b").textContent = !n ? "" : g.its.filter(function (it) { return it.info; }).length === 1 ? "did not work" : n + " did not work";
    }
    function tidy() {   // while it works: only the last steps, finished thoughts step aside
      if (!grp) return;
      var rows = Array.prototype.filter.call(grp.body.children, function (r) {
        var done = r.classList.contains("own-think") && !r.classList.contains("live"); r.classList.toggle("old", done); return !done;
      }), more = Math.max(0, rows.length - 4);
      rows.forEach(function (r, i) { r.classList.toggle("old", i < more); });
      var sm = grp.el.querySelector(".hw-gsum"); sm.hidden = !more;
      if (more) q(sm, "hw-l").textContent = more + (more === 1 ? " earlier step" : " earlier steps");
    }
    function gsum(g, liveNow) {   // "Explored 3 files, ran 6 commands"
      var think = 0, thinks = 0, by = {}, last = null;
      g.its.forEach(function (it) {
        if (it.k === "think") { thinks++; think += it.secs || 0; return; }
        if (!it.info) return;
        (by[it.info.cat] = by[it.info.cat] || []).push(it); last = it.info.cat;
      });
      var parts = [];
      if (thinks && !last) parts.push(think >= 2 ? "Thought for " + fmtDur(think) : "Thought");
      var alone = Object.keys(by).length === 1;
      CAT_ORDER.forEach(function (c) {
        var list = by[c]; if (!list) return;
        if (c === "run" && list.length === 1) { var one = list[0].info; parts.push(alone && one.say ? one.say : alone && one.hint ? "Ran " + one.hint : "Ran a command"); return; }
        var w = CAT[c], pres = liveNow && c === last, verb = pres ? w[0] : w[1], n = list.length;
        if (c === "edit" || c === "explore" || c === "look") {   // the same file twice counts once
          var seen = {}; list = list.filter(function (it) { var k = baseName(it.info.hint) || Math.random(); if (seen[k]) return false; seen[k] = 1; return true; }); n = list.length;
        }
        if (c === "preview" || c === "shot" || c === "helper") { parts.push(verb + " " + w[2] + (n > 1 && c === "helper" ? " " + n + " times" : "")); return; }
        if (n === 1 && c !== "other" && list[0].info.hint) { parts.push(verb + " " + (c === "search" ? "\u201c" + list[0].info.hint + "\u201d" : baseName(list[0].info.hint))); return; }
        parts.push(verb + " " + n + " " + (n === 1 ? w[2] : w[3]));
      });
      return parts.map(function (p, i) { return i ? p.charAt(0).toLowerCase() + p.slice(1) : p; }).join(", ");
    }
    function paintGroup(liveNow) {
      if (!grp) return;
      tidy();
    }
    function closeGroup() {
      if (!grp) return;
      var g = grp; grp = null;
      g.el.classList.remove("now", "all");
      Array.prototype.forEach.call(g.body.children, function (r) { r.classList.remove("old"); });
      g.el.querySelector(".hw-gsum").hidden = false;
      var took = g.its.reduce(function (n, it) { return n + (it.secs || 0); }, 0), thought = !g.its.some(function (it) { return it.info; });
      g.el.querySelector(".hw-gsum .hw-t").textContent = took >= 5 && !thought ? fmtDur(took) : "";
      if (g.its.length <= 1) {   // a lone step needs no group around it
        while (g.body.firstChild) g.el.parentNode.insertBefore(g.body.firstChild, g.el);
        g.el.remove(); return;
      }
      g.el.open = false;
      g.el.querySelector(".hw-gsum .hw-l").textContent = gsum(g, false); sumBad(g); g.shut = true;
    }
    function row(cls, label, hint, text, code, cat) {
      var d = document.createElement(text ? "details" : "div"); d.className = "hw-row " + cls;
      var sm = document.createElement(text ? "summary" : "div"); sm.className = "hw-line";
      sm.appendChild(stepIcon(cat || "think")); sm.appendChild(span("hw-l", label)); sm.appendChild(span("hw-h", hint)); sm.appendChild(span("hw-t", ""));
      d.appendChild(sm);
      if (text) { var b = document.createElement(code ? "pre" : "div"); b.className = code ? "hw-code" : "hw-text"; b.textContent = text; d.appendChild(b); }
      group().body.appendChild(d); return d;
    }
    function q(el, c) { return el.querySelector("." + c); }
    function snippet(t) { return String(t || "").replace(/[*#`]/g, "").replace(/\s+/g, " ").trim().slice(0, 220); }
    function end() {
      if (!live) return;
      var it = live.it, s = live.t0 ? Math.round((Date.now() - live.t0) / 1000) : (it.secs || 0); it.secs = s;
      live.el.classList.remove("live");
      if (it.k === "think") q(live.el, "hw-l").textContent = !s ? "Thought" : s < 2 ? "Thought briefly" : "Thought for " + fmtDur(s);
      else { q(live.el, "hw-l").textContent = live.verb[1]; if (live.el.open) live.el.open = false; }
      q(live.el, "hw-t").textContent = it.k !== "think" && s && live.t0 ? fmtDur(s) : "";
      clearInterval(timer); live = null;
      paintGroup(false);
    }
    function begin(el, it, verb, old) {
      live = { el: el, it: it, verb: verb, t0: old ? 0 : Date.now() };
      el.classList.add("live");
      timer = setInterval(function () { if (live && live.t0) q(live.el, "hw-t").textContent = fmtDur(Math.round((Date.now() - live.t0) / 1000)); }, 1000);
    }
    var api_ = {
      root: root, items: items, end: end,
      think: function (e, old, secs) {
        if (!live || live.it.k !== "think" || e.first) {
          end();
          var it = { k: "think", text: "", secs: secs || 0 }; items.push(it); group().its.push(it);
          begin(row("own-think", "Thinking", "", " ", false), it, null, old);
        }
        live.it.text = String(e.text || "");
        q(live.el, "hw-h").textContent = snippet(live.it.text);
        q(live.el, "hw-text").textContent = live.it.text;
        paintGroup(!old);
      },
      draft: function (e) {
        if (!live || !live.it.draft) {
          end();
          var d = row("own-step", "Writing", "", " ", true, "edit"); d.open = true;
          begin(d, { draft: true }, ["Writing", "Wrote"], false);
        }
        q(live.el, "hw-h").textContent = e.name || "";
        var pre = q(live.el, "hw-code"); pre.textContent = e.text || ""; pre.scrollTop = pre.scrollHeight;
      },
      failed: function (id) {
        for (var i = items.length - 1; i >= 0; i--) {
          var it = items[i]; if (it.k !== "step" || (id && it.id !== id)) continue;
          if (it.bad) return;
          it.bad = 1; it.el.classList.add("bad");
          it.el.querySelector(".hw-i").innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
          q(it.el, "hw-t").before(span("hw-b", "did not work"));
          if (it.g.shut) sumBad(it.g);
          return;
        }
      },
      step: function (own, old, secs, id) {
        if (live && live.it.draft) { clearInterval(timer); live.el.remove(); live = null; }
        end();
        var info = stepInfo(own);
        var it = { k: "step", own: own, info: info, secs: secs || 0, id: id || "" }; items.push(it); it.g = group(); it.g.its.push(it);
        var txt = String(own[2] || ""), d = row("own-step" + (info.say ? " said" : ""), info.label[0], info.hint, txt, true, info.cat);
        it.el = d;
        if (txt && !old && /^(Write|Edit|MultiEdit)$/.test(String(own[0]))) d.open = true;
        begin(d, it, info.label, old);
        paintGroup(!old);
      },
      text: function (t) {
        end(); closeGroup(); items.push({ k: "text", text: t });
        var d = document.createElement("div"); d.className = "hw-say"; renderRich(d, t); body.appendChild(d);
      },
      settle: function (secs) {
        if (live && live.it.draft) { clearInterval(timer); live.el.remove(); live = null; }
        end(); closeGroup();
        root.classList.remove("live"); body.hidden = true; head.hidden = false;
        head.textContent = secs ? "Worked for " + fmtDur(secs) : "Worked";
      }
    };
    return api_;
  }
  function fileCards(bubble, items) { // the files it made: name, open folder, open preview
    if (!bubble || bubble.querySelector(".file-card")) return;
    var seen = {}, paths = [];
    items.forEach(function (it) { var p = it.own && it.own[3]; if (p && !seen[p]) { seen[p] = 1; paths.push(p); } });
    var ref = bubble.firstElementChild;
    paths.slice(0, 3).forEach(function (p) {
      var c = document.createElement("div"); c.className = "file-card";
      c.innerHTML = FILE_ICON; var n = document.createElement("span"); n.className = "fc-name"; n.textContent = p.split(/[\\\/]/).pop(); n.title = p; c.appendChild(n);
      function btn(label, fn) { var b = document.createElement("button"); b.type = "button"; b.textContent = label; b.addEventListener("click", fn); c.appendChild(b); }
      var full = p.replace(/\//g, "\\");
      btn("Open containing folder", function () { if (api) api.file_reveal(full).catch(noop); });
      btn(/\.html?$/i.test(p) ? "Open preview" : "Open", function () {
        if (!api) return;
        api.file_open(full).then(function (o) { if (o && o.status === "show" && o.url) openInPane(o.url); else if (o && o.status) toast(o.status); }).catch(noop);
      });
      if (ref) { ref.after(c); ref = c; } else bubble.appendChild(c);
    });
  }
  var workStore = {};
  try { workStore = JSON.parse(localStorage.getItem("auraWork") || "{}") || {}; } catch (e) { workStore = {}; }
  function workKeep() { // to disk, without anything of an incognito chat
    var out = workStore;
    if (incogId && workStore[incogId]) { out = {}; Object.keys(workStore).forEach(function (k) { if (k !== incogId) out[k] = workStore[k]; }); }
    try { localStorage.setItem("auraWork", JSON.stringify(out)); } catch (e) { /* ignore */ }
    if (api && api.ui_set) api.ui_set("work", out).catch(noop);
  }
  function workSave(sid, turn, secs, items) {
    if (goneChats[sid]) return;
    var c = workStore[sid] || {}; delete workStore[sid]; workStore[sid] = c;
    c[turn] = { secs: secs, items: items.map(function (it) {
      return it.own ? { own: [it.own[0], it.own[1], String(it.own[2] || "").slice(0, 1500), it.own[3] || "", it.own[4] || ""], secs: it.secs, bad: it.bad } : { k: it.k, text: String(it.text || "").slice(0, 2500), secs: it.secs };
    }) };
    var ks = Object.keys(workStore);
    while (ks.length > 1 && (ks.length > 80 || JSON.stringify(workStore).length > 2500000)) delete workStore[ks.shift()];
    workKeep();
  }
  function workRestore(sid) { // coming back to a chat: the folded work and the file cards are still there
    var c = workStore[sid]; if (!c) return;
    var users = messagesEl.querySelectorAll(".msg.user");
    Object.keys(c).forEach(function (k) {
      var u = users[+k]; if (!u) return;
      var w = workFold();
      (c[k].items || []).forEach(function (it) {
        if (it.own) { w.step(it.own, true, it.secs); if (it.bad) w.failed(); } else if (it.k === "think") w.think({ first: true, text: it.text }, true, it.secs); else w.text(it.text);
      });
      w.settle(c[k].secs);
      u.after(w.root);
      var n = w.root.nextElementSibling;
      while (n && !(n.classList.contains("msg"))) n = n.nextElementSibling;
      if (n && n.classList.contains("assistant")) {
        var bub = n.querySelector(".bubble"), raw = bub ? String(bub._raw || "") : "", left = raw;
        (c[k].items || []).forEach(function (it) {   // what it said along the way lives in the fold, not again in the answer
          var tx = it.k === "text" ? String(it.text || "").trim() : "";
          if (tx && left.indexOf(tx) >= 0) left = left.replace(tx, "");
        });
        left = left.replace(/\n{3,}/g, "\n\n").trim();
        if (bub && left && left !== raw.trim()) renderRich(bub, left);
        fileCards(bub, c[k].items || []);
      }
    });
  }
  function attachRun(sid, run) {
    if (view) view.detach();
    var kind = run.kind === "aura" ? "aura" : "job", finished = false, timer = 0, delay = 80;
    var runMode = run.mode || mode, askedIn = messagesEl.querySelectorAll(".msg.user .bubble");
    if (askedIn.length && runMode !== "polish") whoLine(askedIn[askedIn.length - 1], runMode);
    var cur = null, pending = null, raf = 0, stopAsked = 0, elapsed = Math.max(0, +run.elapsed || 0);
    var own = ownMode(), runT0 = Date.now() - elapsed * 1000;
    var st = kind === "job" && !own ? startProgress(run.phase || "think", elapsed * 1000) : startStatus(run.phase || "think", elapsed * 1000);
    var stopWatch = watchSites(Date.now() / 1000 - 1 - elapsed);
    var v = { sid: sid, kind: kind, live: false, lost: 0 };
    function flush() {
      raf = 0;
      if (pending) smoothRender(pending.el, pending.text);
      pending = null;
    }
    function turnAnchor() { // your last message, or the model line right under it
      var u = messagesEl.querySelectorAll(".msg.user"); if (!u.length) return null;
      var a = u[u.length - 1], n = a.nextElementSibling; return n && n.classList.contains("who-line") ? n : a;
    }
    function keepStatusLast() { // the activity block sits at the TOP of the turn: right under your message, above the answer
      if (own) { if (!finished && messagesEl.lastElementChild !== st.el) messagesEl.appendChild(st.el); scrollDown(); return; } // a model as itself: the line stays where it is working
      var a = turnAnchor();
      if (a ? a.nextElementSibling !== st.el : messagesEl.firstElementChild !== st.el) {
        var sc = dt ? dt.getScroll() : 0;
        if (a) a.after(st.el); else messagesEl.insertBefore(st.el, messagesEl.firstChild);
        if (dt) dt.setScroll(sc);
      }
      scrollDown();
    }
    var dt = null; // the Details log of this run; created with the first step
    function dtAdd(it) {
      if (!it || (!it.detail && !it.text)) return;
      if (!dt) { dt = detailsWidget(); dt.mount(st.el); }
      dt.add(it);
    }
    function dtResult(out) { if (dt && out) dt.result(out); }
    var base = "";   // text already in this bubble from earlier blocks
    function newBubble() {   // a new text block right after the last one (nothing shown in between): same bubble, one paragraph gap
      var had = cur ? (pending && pending.el === cur ? pending.text : cur._target || cur._raw || "") : "";
      if (cur && had.trim()) { base = had.replace(/\s+$/, "") + "\n\n"; return; }
      base = ""; cur = addBubble("assistant", ""); keepStatusLast();
    }
    var hw = null; // the work of a model shown as itself (thinking, steps, what it said in between)
    function work() {
      if (!hw) {
        hw = workFold(); st.el.classList.add("quiet");   // the steps say what it does: the line below only needs the time
        var a = turnAnchor(); if (a) a.after(hw.root); else messagesEl.appendChild(hw.root);
      }
      // anything it already said was not the final answer: it goes into the work
      var n = hw.root.nextElementSibling;
      while (n) {
        var nx = n.nextElementSibling;
        if (n.classList.contains("msg") && n.classList.contains("assistant")) {
          var bb = n.querySelector(".bubble");
          if (pending && bb === pending.el) { if (raf) cancelAnimationFrame(raf); flush(); }
          var said = bb ? (bb._raw || bb.textContent) : "";
          if (said && said.trim()) hw.text(said);
          n.remove();
        }
        n = nx;
      }
      cur = null;
      return hw;
    }
    function think(e, old) { work().think(e, old); keepStatusLast(); }
    function ownStep(it) { var w = work(); w.step(it.own, !!it.old, 0, it.id); if (it.bad) w.failed(it.id); }
    function endThink() { if (hw) hw.end(); }
    function settleWork(ok) {
      if (!hw) return;
      var a = turnAnchor(), ans = null, n = hw.root.nextElementSibling;
      while (n) { if (n.classList.contains("msg") && n.classList.contains("assistant")) ans = n.querySelector(".bubble"); n = n.nextElementSibling; }
      if (!ans) { // it said its answer first and used a tool last (or was stopped): its last words stay visible
        for (var i = hw.items.length - 1; i >= 0; i--) if (hw.items[i].k === "text") {
          ans = addBubble("assistant", hw.items[i].text); hw.items.splice(i, 1);
          var says = hw.root.querySelectorAll(".hw-say"); if (says.length) says[says.length - 1].remove();
          break;
        }
      }
      var secs = Math.round((Date.now() - runT0) / 1000);
      hw.settle(secs);
      if (ans) { var its = hw.items; whenRendered(ans, function () { fileCards(ans, its); }); }
      if (a && sid === currentId) workSave(sid, messagesEl.querySelectorAll(".msg.user").length - 1, secs, hw.items);
    }
    function chip(it) { if (it.own) { ownStep(it); keepStatusLast(); return; } dtAdd(it); if (kind === "job" && st.step) { st.step(it); return; } if (st.say && it.text && !PG_FILLER.test(it.text)) st.say(it.text); cur = null; }
    function close(keepRunning) {
      if (finished) return false;
      finished = true; v.live = false;
      endThink();
      clearTimeout(timer);
      if (raf) { cancelAnimationFrame(raf); flush(); }
      st.stop(); stopWatch();
      if (view === v) view = null;
      if (keepRunning) paintBusy(); else setRunning(sid, false);
      return true;
    }
    function finish(e) {
      if (finished) return;
      if (raf) { cancelAnimationFrame(raf); flush(); } // draw the last text first
      if (cur && !String(cur._target || cur.textContent).trim() && cur.parentNode) cur.parentNode.remove(); // never leave an empty bubble (text that is still gliding in counts)
      if (kind === "aura") settleWork(e.t === "done" && !e.error && !e.note);
      // a job that streamed its answer (OpenRouter models) already shows it: put the final text into THAT bubble, do not add a second one
      var streamed = !!(kind === "job" && cur && cur.parentNode && String(cur._target || cur.textContent).trim() && e.t === "done" && !e.error && !e.note && e.text);
      if (streamed) smoothRender(cur, e.text);
      if (kind === "job" && st.settle) st.settle(); // the progress block stays as one quiet summary line above the answer
      var keepDt = (kind === "aura" && dt && dt.count()) ? dt.detach() : null; // Atlas mode: the log stays under the answer
      close(false);
      if (runMode !== "polish" && sid === currentId) whoSave(sid, messagesEl.querySelectorAll(".msg.user").length - 1, runMode);
      if (e.t === "closed") addBubble("assistant", "Atlas stopped unexpectedly. Please send your message again.", "error");
      else if (e.note) addBubble("assistant", e.text || "Stopped.", "note");
      else if (e.error) addBubble("assistant", e.text || "Something went wrong. Please try again.", "error");
      else if (kind === "job" && !streamed) smoothRender(addBubble("assistant", ""), e.text || "No answer.");
      if (kind === "job") settleWork(!e.error && !e.note);
      if (keepDt) { var ua = turnAnchor(); if (ua) ua.after(keepDt); else messagesEl.insertBefore(keepDt, messagesEl.firstChild); }
      if (kind === "aura") bgWatchAdd(sid); // a background job may still run: watch for Atlas's reaction
      if (e.undo && !e.error && e.t === "done") {
        if (sid === currentId && e.undo.files && e.undo.files.length) messagesEl.appendChild(changesBlock(e.undo.files));
        addUndo(sid, e.undo);
      }
      if (settings.speak && e.t === "done" && !e.error && !e.note && sid === currentId) {
        var said = messagesEl.querySelectorAll(".msg.assistant .bubble:not(.error):not(.note)");
        if (said.length) speakText(rawOf(said[said.length - 1]), null);
      }
      if (cur && cur.parentNode) followAnswer(cur); else scrollDown(); // only moves while a short answer is being followed
      refreshSessions();
      if (!document.querySelector(".modal-back") && !termVisible() && !typingElsewhere()) focusInput();
    }
    function handle(e) {
      if (e.t === "new_bubble") newBubble();
      else if (e.t === "think") { st.phase("think"); if (st.go) st.go(); think(e, false); }
      else if (e.t === "draft") { work().draft(e); keepStatusLast(); }
      else if (e.t === "text") {
        endThink(); st.phase("write");
        if (!cur) newBubble();
        pending = { el: cur, text: base + (e.text || "") };
        if (!raf) raf = requestAnimationFrame(flush);
      } else if (e.t === "tool" || e.t === "step") { st.phase(e.kind || "work"); chip(e); keepStatusLast(); }
      else if (e.t === "failed") { if (hw) hw.failed(e.id); }
      else if (e.t === "result") dtResult(e.out);
      else if (e.t === "phase") { if (!stopAsked) { if (e.kind === "using") endThink(); st.phase(e.kind || "think"); } }
      else if (e.t === "done" || e.t === "closed") { finish(e); return true; }
      return false;
    }
    function poll() {
      if (finished) return;
      (kind === "aura" ? api.chat_poll(sid) : api.job_poll(sid)).then(function (lines) {
        if (finished) return;
        lines = lines || [];
        for (var k = 0; k < lines.length; k++) {
          var e; try { e = JSON.parse(lines[k]); } catch (x) { continue; }
          if (handle(e)) return;
        }
        if (stopAsked && Date.now() - stopAsked > 6000) { finish({ t: "done", note: true, text: "Stopped." }); return; }
        delay = lines.length ? 80 : Math.min(delay + 40, 400); // fast while text flows, calmer while waiting
        timer = setTimeout(poll, delay);
      }).catch(function () { if (!finished) timer = setTimeout(poll, 600); });
    }
    (run.items || []).forEach(function (it) { if (it.k === "think") think({ first: true, text: it.text }, true); else if (it.k === "text") cur = addBubble("assistant", it.text || ""); else { if (it.own) it.old = true; chip(it); if (it.out) dtResult(it.out); } });   // coming back: what already happened is shown as done
    keepStatusLast();
    v.start = function () { if (!finished && !v.live) { v.live = true; poll(); } return v; };
    v.stopped = function () { return !!stopAsked; };
    v.fail = function (msg) {
      if (close(false)) { addBubble("assistant", msg || "Atlas could not start. Please try again.", "error"); refreshSessions(); }
    };
    v.detach = function () { close(true); };
    v.stop = function () {
      if (finished || stopAsked) return;
      stopAsked = Date.now();
      qCancelAll(sid); // Stop also drops the messages waiting for this work (they go back into the box)
      st.phase("stop");
      api.chat_stop(sid).catch(noop);
      v.start(); // keep listening: Python answers with "Stopped." (or the reply, if it was just finishing)
    };
    v.resync = function () {
      if (!close(true)) return;
      delete running[sid];
      if (currentId === sid) openSession(sid);
    };
    view = v;
    setRunning(sid, true);
    return v;
  }

  /* ---------- queued messages: held only while the chat is answering (background jobs do not hold them) ---------- */
  var queue = [], qTimer = 0, qBar = null, sendChecking = {}, qHold = {}, bgWatch = {}, bgTurns = {}, goneChats = {};
  function chatState(sid) {
    if (!api || !api.chat_state) return Promise.resolve(null);
    return api.chat_state(sid).catch(function () { return null; });
  }
  function stateBusy(sid, s) { return !!(running[sid] || (s && (s.busy || s.auto))); }
  function qLabel() { return "Waiting for Atlas to finish"; }
  function modeLabel(id) { for (var i = 0; i < MODES.length; i++) if (MODES[i].id === id) return MODES[i].label; return id; }
  function qPaint() {
    if (!qBar) {
      qBar = document.createElement("div"); qBar.id = "queueBar"; qBar.setAttribute("aria-live", "polite");
      $("tray").querySelector(".tr-in").appendChild(qBar);   // waiting messages live in the status tray, with everything else this chat is doing
    }
    qBar.textContent = "";
    queue.forEach(function (q) {
      if (q.sid !== currentId) return;
      var row = document.createElement("div"); row.className = "q-row";
      row.innerHTML = '<span class="q-dot" aria-hidden="true"></span><span class="q-body"><span class="q-msg"></span>' +
        '<span class="q-txt"></span></span><button type="button" class="q-now" title="Send it now without waiting (Enter)">Send now</button>' +
        '<button type="button" class="q-x" title="Cancel (puts it back in the box)" aria-label="Cancel this queued message">&times;</button>';
      row.querySelector(".q-msg").textContent = (q.shown || "").replace(PASTE_RE, function (m, t) { return "[" + pasteLabel(t) + "] "; }).trim() || "(pictures)";
      row.querySelector(".q-txt").textContent = q.label + " · then " + modeLabel(q.mode);
      row.querySelector(".q-x").addEventListener("click", function () { qCancel(q); });
      row.querySelector(".q-now").addEventListener("click", function () { qNow(q); });
      qBar.appendChild(row);
    });
    qBar.hidden = !qBar.firstChild;
    trayShow();
  }
  /* ---------- the status tray: compact, calm, and only redrawn when something really changed ---------- */
  var trayData = null, trayOpen = {}, traySiteHidden = {}, trayKey = "";
  var TRAY_IC = {
    agent: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.5 3.6-5.5 7-5.5s6.2 2 7 5.5"/></svg>',
    run: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M7 10l3 2.5L7 15M12.5 15H17"/></svg>',
    page: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
    chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>'
  };
  function trayShow() {
    var t = $("tray"); if (!t) return;
    var on = !!($("trayRows").firstChild || (qBar && !qBar.hidden));
    t.classList.toggle("on", on); t.setAttribute("aria-hidden", on ? "false" : "true");
    t.hidden = false;
    $("composerWrap").classList.toggle("has-tray", on);   // the tray and the message box become one card
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function ring(done, total) {   // a small progress ring: how much of the plan is done
    var r = 6, c = 2 * Math.PI * r, f = total ? done / total : 0;
    return '<svg class="tr-ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="' + r + '" class="tr-ring-bg"/>' +
      '<circle cx="8" cy="8" r="' + r + '" class="tr-ring-fg" stroke-dasharray="' + (c * f).toFixed(2) + ' ' + c.toFixed(2) + '" transform="rotate(-90 8 8)"/></svg>';
  }
  function rowHead(key, lead, label, meta, opts) {   // one tidy line: [chevron or icon] label ... meta [button]
    opts = opts || {};
    var r = el("div", "tr-row" + (opts.cls ? " " + opts.cls : "")); r.dataset.key = key;
    var lb = el("span", "tr-lead"); lb.innerHTML = lead; r.appendChild(lb);
    var l = el("span", "tr-l", label); if (opts.title) l.title = opts.title; r.appendChild(l);
    var m = el("span", "tr-m", meta || ""); r.appendChild(m);
    if (opts.toggle) {
      r.classList.add("tg"); r.setAttribute("role", "button"); r.tabIndex = 0; r.setAttribute("aria-expanded", trayOpen[key] ? "true" : "false");
      var go = function () { trayOpen[key] = !trayOpen[key]; trayKey = ""; trayPaint(trayData); };
      r.addEventListener("click", go);
      r.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
    }
    return r;
  }
  function trayBtn(r, label, fn, icon) {
    var b = el("button", "tr-btn" + (icon ? " ic" : "")); b.type = "button";
    if (icon) { b.innerHTML = TRAY_IC[icon]; b.setAttribute("aria-label", label); b.title = label; } else b.textContent = label;
    b.addEventListener("click", function (e) { e.stopPropagation(); fn(b); }); r.appendChild(b); return b;
  }
  function trayView(s) {   // what to show, without the ticking seconds (so the tray is only rebuilt when this changes)
    if (!s) return null;
    var todos = s.todos || [], left = todos.filter(function (t) { return t.status !== "completed"; });
    return {
      todos: (todos.length && (s.busy || left.length)) ? todos.map(function (t) { return [t.text, t.doing, t.status]; }) : [],
      agents: (s.agents || []).map(function (a) { return [a.id, a.label, a.done]; }),
      bg: (s.bg || []).map(function (j) { return [j.id, j.label, j.cmd]; }),
      site: s.site && traySiteHidden[currentId] !== s.site.path ? [s.site.path, s.site.name, s.site.folder] : null
    };
  }
  function trayTick(s) {   // only the timers change: update their text, touch nothing else
    var box = $("trayRows"); if (!box || !s) return;
    (s.bg || []).forEach(function (j) { var m = box.querySelector('[data-key="bg:' + j.id + '"] .tr-m'); if (m) m.textContent = fmtDur(j.secs || 0); });
    (s.agents || []).forEach(function (a) { var m = box.querySelector('[data-key="ag:' + a.id + '"] .tr-m'); if (m && !a.done) m.textContent = fmtDur(a.secs || 0); });
  }
  function trayPaint(s) {
    var box = $("trayRows"); if (!box) return;
    trayData = s;
    var v = trayView(s), key = JSON.stringify([currentId, v, trayOpen]);
    if (key === trayKey) { trayTick(s); return; }   // nothing new: no flicker
    trayKey = key; box.textContent = "";
    if (!v) { trayShow(); return; }
    var sid = currentId;
    if (v.todos.length) {   // the plan: current step, a progress ring, click for every step
      var todos = s.todos, done = todos.filter(function (t) { return t.status === "completed"; }).length;
      var cur = todos.filter(function (t) { return t.status === "in_progress"; })[0] || todos.filter(function (t) { return t.status !== "completed"; })[0];
      var open = !!trayOpen["plan:" + sid];
      var head = rowHead("plan:" + sid, ring(done, todos.length), cur ? (cur.status === "in_progress" ? (cur.doing || cur.text) : cur.text) : "All done",
        done + "/" + todos.length, { toggle: true, cls: "plan" + (open ? " open" : "") });
      var ch = el("span", "tr-chev"); ch.innerHTML = TRAY_IC.chev; head.appendChild(ch);
      box.appendChild(head);
      if (open) {
        var ul = el("ul", "tr-list");
        todos.forEach(function (t) {
          var li = el("li", "tr-it " + (t.status === "completed" ? "done" : t.status === "in_progress" ? "doing" : "todo"));
          li.appendChild(el("span", "tr-mk")); li.appendChild(el("span", null, t.status === "in_progress" ? (t.doing || t.text) : t.text));
          ul.appendChild(li);
        });
        box.appendChild(ul);
      }
    }
    function group(kind, list, one, many, rowOf) {   // one line for a kind; open it to see each
      if (!list.length) return;
      if (list.length === 1) { box.appendChild(rowOf(list[0])); return; }
      var gk = kind + ":" + sid, open = !!trayOpen[gk];
      var h = rowHead(gk, TRAY_IC[kind === "bg" ? "run" : "agent"], list.length + " " + many, "", { toggle: true, cls: "grp" + (open ? " open" : "") });
      var ch = el("span", "tr-chev"); ch.innerHTML = TRAY_IC.chev; h.appendChild(ch); box.appendChild(h);
      if (open) { var sub = el("div", "tr-sub"); list.forEach(function (x) { sub.appendChild(rowOf(x)); }); box.appendChild(sub); }
    }
    group("ag", s.agents || [], "helper", "helpers working", function (a) {
      var r = rowHead("ag:" + a.id, TRAY_IC.agent, a.label, a.done ? "Done" : fmtDur(a.secs || 0), { cls: a.done ? "done" : "busy", title: a.label });
      return r;
    });
    group("bg", s.bg || [], "job", "running", function (j) {
      var r = rowHead("bg:" + j.id, TRAY_IC.run, j.label, fmtDur(j.secs || 0), { cls: "busy", title: j.cmd || j.label });
      trayBtn(r, "Stop", function (b) {
        b.disabled = true; b.textContent = "Stopping…";
        api.bg_stop(sid, j.id).then(function (res) { toast((res && res.status) || "Could not stop that job."); trayKey = ""; trayPoll(); })
          .catch(function () { b.disabled = false; b.textContent = "Stop"; });
      });
      return r;
    });
    if (v.site) {   // the page this chat made
      var r2 = rowHead("site:" + sid, TRAY_IC.page, s.site.title || s.site.folder, s.site.name, { cls: "page", title: s.site.path });
      trayBtn(r2, "Open", function () {
        api.open_site(s.site.path).then(function (o) { if (o && o.found) { setPaneOpen(true); ensureBrowserTab(); showSite(o, true); } else toast("That page is not there any more."); }).catch(noop);
      });
      trayBtn(r2, "Hide", function () { traySiteHidden[sid] = s.site.path; trayKey = ""; trayPaint(trayData); }, "x");
      box.appendChild(r2);
    }
    trayShow();
  }
  var trayAsk = 0;
  function trayPoll() {
    if (!api || !api.chat_status || !currentId) return;
    var sid = currentId, n = ++trayAsk;
    api.chat_status(sid).then(function (s) { if (n === trayAsk && sid === currentId) trayPaint(s); }).catch(noop);
  }
  setInterval(function () { if (!document.hidden) trayPoll(); }, 2000);
  window.trayPaintNull = function () { trayKey = ""; trayPaint(null); };
  function qAdd(q, s) {
    q.label = qLabel(q.sid, s);
    queue.push(q); qPaint(); qSchedule(1200);
  }
  /* a button sends its own message: what you were typing (and pictures, files, quotes) stays in the box */
  function sendAs(text, shots) {
    var keep = input.value, kp = pics, kd = docs, kq = quotes, ke = editing;
    pics = shots || []; docs = []; quotes = []; editing = false;
    input.value = text; autoGrow(); send();
    var sent = !input.value.trim();
    input.value = sent ? keep : [text, keep].filter(function (x) { return x.trim(); }).join("\n\n");
    pics = (sent ? [] : pics).concat(kp); docs = kd; quotes = kq; editing = ke && sent;
    renderThumbs(); renderQuotes(); input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function addToDraft(text) { // a button prepares a message: after what you already typed, not over it
    var keep = input.value.replace(/\s+$/, "");
    input.value = keep ? keep + "\n\n" + text : text;
    input.dispatchEvent(new Event("input", { bubbles: true })); input.focus(); input.setSelectionRange(input.value.length, input.value.length);
  }
  function qRemove(q) { var i = queue.indexOf(q); if (i >= 0) queue.splice(i, 1); qPaint(); }
  function qCancel(q) {
    qRemove(q);
    if (q.sid === currentId) {   // back into the box, in front of what is already there
      input.value = [q.raw, input.value].filter(function (x) { return String(x || "").trim(); }).join("\n\n"); pics = q.pics.concat(pics); docs = q.docs.concat(docs); renderThumbs();
      quotes = (q.quotes || []).concat(quotes); renderQuotes(); autoGrow(); focusInput();
    }
  }
  function qCancelAll(sid) { queue.slice().reverse().forEach(function (q) { if (q.sid === sid) qCancel(q); }); }
  function chatGone(sid) { // deleted, or an incognito chat you left: nothing may be sent to it or kept of it any more
    if (!sid) return;
    goneChats[sid] = true;
    for (var i = queue.length - 1; i >= 0; i--) if (queue[i].sid === sid) queue.splice(i, 1);
    delete bgWatch[sid]; delete bgTurns[sid]; delete qHold[sid];
    if (workStore[sid]) { delete workStore[sid]; workKeep(); }
    qPaint();
  }
  function qNow(q) { // send it right away: the answer in progress is interrupted (background jobs keep running)
    if (queue.indexOf(q) < 0) return;
    q.now = true; qRemove(q); qGo(q);
  }
  function qGo(q) {
    qHold[q.sid] = Date.now() + 3000; // the next queued message of this chat waits until this one has really started
    if (q.sid === currentId) {
      var ub = addBubble("user", q.shown);
      var ubFirst = ub.firstChild;   // pictures in the order you added them
      q.images.forEach(function (p) {
        var im = document.createElement("img"); im.src = picUrl(p); im.alt = "Sent picture";
        ub.insertBefore(im, ubFirst);
      });
      startWork(q.sid, q.mode, q.text, q.images, q.now);
    } else { // the chat is not on screen: start it quietly (the dot in the chat list shows it works)
      pushThink();
      var m = q.mode, imgs = q.images.length ? q.images : null;
      (isChatMode(m) ? api.chat_send(q.sid, q.text, imgs, m, !!q.now) : api.job_start(q.sid, q.text, m, imgs, !!q.now)).then(function (r) {
        if (r && r.ok) setRunning(q.sid, true); else toast((r && r.error) || "A queued message could not start.");
      }).catch(noop);
    }
    setTimeout(refreshSessions, 700);
  }
  function bgWatchAdd(sid) {
    chatState(sid).then(function (s) {
      if (s && (s.bg > 0 || s.auto)) { bgWatch[sid] = true; if (!(sid in bgTurns)) bgTurns[sid] = s.turns; qSchedule(1500); }
    });
  }
  function qSchedule(ms) { if (!qTimer) qTimer = setTimeout(qTick, ms); }
  function qTick() {
    qTimer = 0;
    var sids = {};
    queue.forEach(function (q) { sids[q.sid] = true; });
    Object.keys(bgWatch).forEach(function (sid) { sids[sid] = true; });
    var list = Object.keys(sids);
    if (!list.length) return;
    Promise.all(list.map(function (sid) { return chatState(sid).then(function (s) { return [sid, s]; }); })).then(function (all) {
      var repaint = false;
      all.forEach(function (pair) {
        var sid = pair[0], s = pair[1];
        if (!s || goneChats[sid]) return;
        /* Atlas answered a finished background job by itself: show that answer in the open chat */
        if (sid in bgTurns && s.turns !== bgTurns[sid] && !s.auto) {
          if (sid === currentId && !running[sid]) {
            if (agv) return;   // the Agents page is open (maybe with unsaved text): show it once that is closed
            bgTurns[sid] = s.turns;
            openSession(sid); return;   // a waiting message goes out at the next look, below that answer
          }
          bgTurns[sid] = s.turns;
        }
        if (bgWatch[sid] && !(s.bg > 0) && !s.auto) { delete bgWatch[sid]; delete bgTurns[sid]; }
        var first = null;
        for (var i = 0; i < queue.length; i++) if (queue[i].sid === sid) { first = queue[i]; break; }
        if (!first) return;
        if (stateBusy(sid, s) || (qHold[sid] && Date.now() < qHold[sid])) {
          queue.forEach(function (q) { if (q.sid === sid) { var l = qLabel(sid, s); if (l !== q.label) { q.label = l; repaint = true; } } });
          if (s.bg > 0 && !(sid in bgTurns)) { bgWatch[sid] = true; bgTurns[sid] = s.turns; }
          return;
        }
        qRemove(first); qGo(first);
      });
      if (repaint) qPaint();
    }).then(function () { if (queue.length || Object.keys(bgWatch).length) qSchedule(1500); });
  }

  /* ---------- work is done: card in the window when another chat is open (Windows notification otherwise) ---------- */
  var donePop = null, donePopT = 0;
  window.auraDone = function (sid, title, failed) {
    if (sid === currentId || !settings.notify) return;
    if (!donePop) {
      donePop = document.createElement("div"); donePop.id = "donePop"; donePop.setAttribute("role", "status");
      document.body.appendChild(donePop);
    }
    donePop.innerHTML = '<span class="dp-ic" aria-hidden="true"></span><span class="dp-body"><b class="dp-t"></b><small class="dp-s"></small></span>' +
      '<button type="button" class="dp-open">Open</button><button type="button" class="dp-x" aria-label="Dismiss">&times;</button>';
    donePop.classList.toggle("fail", !!failed);
    donePop.querySelector(".dp-t").textContent = title || "Chat";
    donePop.querySelector(".dp-s").textContent = failed ? "Atlas couldn't finish this one" : "Atlas finished";
    function hide() { clearTimeout(donePopT); if (donePop) donePop.classList.remove("show"); }
    donePop.querySelector(".dp-open").onclick = function () { hide(); window.auraOpenChat(sid); };
    donePop.querySelector(".dp-x").onclick = hide;
    donePop.onmouseenter = function () { clearTimeout(donePopT); };
    donePop.onmouseleave = function () { donePopT = setTimeout(hide, 3000); };
    void donePop.offsetWidth; donePop.classList.add("show");
    clearTimeout(donePopT); donePopT = setTimeout(hide, 7000);
  };
  window.auraOpenChat = function (sid) {
    if (!sid) return;
    if (sid !== currentId) openSession(sid);
    refreshSessions();
  };

  /* ---------- quotes (like Claude): chips above the box, sent with the next message ---------- */
  var quotes = [];
  function cleanQuote(t) {
    t = String(t || "").replace(/\s+/g, " ").trim();
    return t.length > 1500 ? t.slice(0, 1497) + "..." : t;
  }
  function quoteAdd(t) {
    t = cleanQuote(t); if (!t) return;
    if (quotes.indexOf(t) < 0) quotes.push(t);
    if (quotes.length > 4) { quotes.shift(); toast("Up to 4 quotes per message: the oldest one was removed."); }
    renderQuotes(); focusInput();
  }
  function renderQuotes() {
    var box = $("quoteChips");
    if (!box) {
      box = document.createElement("div"); box.id = "quoteChips"; box.setAttribute("aria-label", "Quoted with your next message");
      $("composerWrap").insertBefore(box, $("thumbs"));
    }
    box.textContent = "";
    quotes.forEach(function (t, i) {
      var c = document.createElement("div"); c.className = "quote-chip"; c.title = t;
      c.innerHTML = '<span class="qc-bar" aria-hidden="true"></span><span class="qc-t"></span>' +
        '<button type="button" class="qc-x" aria-label="Remove this quote" title="Remove">&times;</button>';
      c.querySelector(".qc-t").textContent = t;
      c.querySelector(".qc-x").addEventListener("click", function () { quotes.splice(i, 1); renderQuotes(); focusInput(); });
      box.appendChild(c);
    });
    box.hidden = !quotes.length;
  }
  /* files you attached: shown as highlighted chips instead of plain text (also in reopened chats) */
  function userFiles(b, text) {
    if (typeof text !== "string") return;
    var names, m = text.match(/\n*\[Attached files\. Read them from these paths:\n([\s\S]*?)\]\s*$/);
    if (m) {
      names = m[1].split("\n").filter(Boolean).map(function (p) { return p.split(/[\\\/]/).pop().replace(/^[0-9a-f]{8}_/, ""); });
    } else {
      m = text.match(/(?:^|\n)Attached: ([^\n]+)\s*$/);
      if (!m) return;
      names = m[1].split(", ");
    }
    var body = text.slice(0, m.index);
    b.textContent = body;
    userQuotes(b, body);
    var box = document.createElement("div"); box.className = "u-files";
    names.forEach(function (n) {
      var c = document.createElement("span"); c.className = "u-file"; c.title = n;
      c.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3.5H7A1.5 1.5 0 0 0 5.500 5v14A1.500 1.500 0 0 0 7 20.500h10a1.500 1.500 0 0 0 1.500-1.500V8z"/><path d="M14 3.500V8h4.500"/></svg><span></span>';
      c.lastChild.textContent = n;
      box.appendChild(c);
    });
    b.appendChild(box);
    b._raw = body + "\nAttached: " + names.join(", ");
  }
  /* your message starts with "> quote" lines: show them as quote blocks above your words */
  function userQuotes(b, text) {
    if (typeof text !== "string" || text.indexOf("> ") !== 0) return;
    var lines = text.split("\n"), qs = [], i = 0;
    while (i < lines.length && (lines[i].indexOf("> ") === 0 || (lines[i] === "" && qs.length && i + 1 < lines.length && lines[i + 1].indexOf("> ") === 0))) {
      if (lines[i]) qs.push(lines[i].slice(2));
      i++;
    }
    while (i < lines.length && lines[i] === "") i++;
    if (!qs.length) return;
    var rest = lines.slice(i).join("\n");
    b.textContent = ""; b._raw = text;
    qs.forEach(function (q) { var d = document.createElement("div"); d.className = "u-quote"; d.textContent = q; b.appendChild(d); });
    if (rest) { var s = document.createElement("div"); s.className = "u-rest"; s.textContent = rest; b.appendChild(s); }
  }

  /* ---------- side chat (like Claude): ask about the chat without touching it ---------- */
  var SP_ICO = {
    side: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15"/></svg>',
    quote: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 7H6.5A1.5 1.5 0 0 0 5 8.5v3A1.5 1.5 0 0 0 6.5 13H9v1.5A2.5 2.5 0 0 1 6.5 17"/><path d="M18.5 7h-3A1.5 1.5 0 0 0 14 8.5v3a1.5 1.5 0 0 0 1.5 1.5H18v1.5a2.5 2.5 0 0 1-2.5 2.5"/></svg>',
    ask: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 18.5V6.5A2 2 0 0 1 7 4.5h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9z"/><path d="M10 9.2a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6.9"/><path d="M12 13.4v.1"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/></svg>',
    main: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H6M11 7l-5 5 5 5"/></svg>',
    fresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>'
  };
  var sideState = {}, sp = null, spSid = null, spBack = null, spHideT = 0;
  /* gen changes on "New side chat": an answer that arrives later for the old thread is dropped */
  function sideGet(sid) { return sideState[sid] || (sideState[sid] = { quote: "", turns: [], busy: false, draft: "", gen: 0 }); }
  function spIn() { return sp.querySelector(".sp-in"); }
  function sideFit() { var t = spIn(); t.style.height = "auto"; t.style.height = Math.min(160, t.scrollHeight) + "px"; }
  function sideCopy(text, btn) {
    var done = function () { btn.classList.add("done"); setTimeout(function () { btn.classList.remove("done"); }, 1400); };
    try {
      if (typeof copyText === "function") { var p = copyText(text); if (p && p.then) p.then(done, done); else done(); return; }
    } catch (e) { /* fall through */ }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { toast("Could not copy."); });
  }
  function sideBuild() {
    sp = document.createElement("aside"); sp.id = "sidePanel"; sp.hidden = true;
    sp.setAttribute("aria-label", "Side chat");
    sp.innerHTML =
      '<div class="sp-head"><span class="sp-ic" aria-hidden="true">' + SP_ICO.side + '</span>' +
      '<div class="sp-title"><b>Side chat</b><small>Atlas keeps working. Nothing here goes into the chat.</small></div>' +
      '<button type="button" class="sp-btn sp-new" title="New side chat" aria-label="New side chat">' + SP_ICO.fresh + '</button>' +
      '<button type="button" class="sp-btn sp-close" title="Close (Esc)" aria-label="Close side chat">&times;</button></div>' +
      '<div class="sp-body" role="log" aria-live="polite"></div>' +
      '<div class="sp-foot"><div class="sp-qslot"></div>' +
      '<div class="sp-box"><textarea class="sp-in" rows="1" placeholder="Ask a side question..." aria-label="Side question"></textarea>' +
      '<div class="sp-row"><button type="button" class="sp-main" title="Send it to the main chat instead (Ctrl+Enter)">' + SP_ICO.main + '<span>Send to main chat</span></button>' +
      '<button type="button" class="sp-send" title="Ask on the side (Enter)" aria-label="Ask on the side">' + SP_ICO.send + '</button></div></div></div>';
    document.body.appendChild(sp);
    sp.querySelector(".sp-body").addEventListener("scroll", selHide, { passive: true });
    sp.querySelector(".sp-close").addEventListener("click", sideClose);
    sp.querySelector(".sp-new").addEventListener("click", function () { // works even while an answer is coming (it is dropped)
      var st = sideGet(spSid);
      st.gen++; st.busy = false; st.turns = []; st.quote = ""; st.draft = ""; spIn().value = ""; sideFit(); sideRender(true); spIn().focus();
    });
    sp.querySelector(".sp-send").addEventListener("click", sideAsk);
    sp.querySelector(".sp-main").addEventListener("click", sideToMain);
    var t = spIn();
    t.addEventListener("input", function () { sideFit(); sideGet(spSid).draft = t.value; });
    t.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || e.isComposing) return;
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); sideToMain(); }
      else if (!e.shiftKey) { e.preventDefault(); sideAsk(); }
    });
    sp.addEventListener("keydown", function (e) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); sideClose(); } });
  }
  function sideRender(stick) { // stick: jump to the newest turn; otherwise only if you were already at the bottom
    if (!sp || spSid == null) return;
    var st = sideGet(spSid), body = sp.querySelector(".sp-body");
    var oldTop = body.scrollTop, atEnd = body.scrollHeight - oldTop - body.clientHeight < 48;
    body.textContent = "";
    if (!st.turns.length) {
      var em = document.createElement("div"); em.className = "sp-empty";
      em.innerHTML = '<span class="sp-eic" aria-hidden="true">' + SP_ICO.ask + '</span><b>Ask without interrupting</b>' +
        '<small>Questions here are answered on the side. The main chat and any running work stay untouched. ' +
        'Tip: select text in a message and press “Ask on the side”.</small>';
      body.appendChild(em);
    }
    st.turns.forEach(function (turn) {
      var tw = document.createElement("div"); tw.className = "sp-turn";
      if (turn.quote) { var qt = document.createElement("div"); qt.className = "sp-qt"; qt.textContent = turn.quote; tw.appendChild(qt); }
      var q = document.createElement("div"); q.className = "sp-q"; q.textContent = turn.q; tw.appendChild(q);
      var a = document.createElement("div"); a.className = "sp-ans";
      if (turn.a == null) { a.classList.add("wait"); a.innerHTML = '<span class="sp-dots" role="img" aria-label="Thinking"><i></i><i></i><i></i></span>'; }
      else if (turn.err) {
        a.classList.add("err"); a.textContent = turn.err;
        var rt = document.createElement("button"); rt.type = "button"; rt.className = "sp-act sp-retry"; rt.textContent = "Try again";
        rt.addEventListener("click", function () { // re-ask the same question; your draft and quote stay as they are
          if (st.busy) { toast("One moment, the side answer is still coming."); return; }
          var at = st.turns.indexOf(turn); if (at >= 0) st.turns.splice(at, 1);
          sideRun(spSid, turn.q, turn.quote);
        });
        tw.appendChild(a); tw.appendChild(rt); body.appendChild(tw); return;
      } else renderRich(a, turn.a);
      tw.appendChild(a);
      if (turn.a != null && !turn.err) {
        var acts = document.createElement("div"); acts.className = "sp-acts";
        var cp = document.createElement("button"); cp.type = "button"; cp.className = "sp-act"; cp.innerHTML = SP_ICO.copy + "<span>Copy</span>";
        cp.addEventListener("click", function () { sideCopy(turn.a, cp); });
        var tm = document.createElement("button"); tm.type = "button"; tm.className = "sp-act"; tm.innerHTML = SP_ICO.main + "<span>Add to main chat</span>";
        tm.title = "Quote this answer in your next message to the main chat";
        tm.addEventListener("click", function () { quoteAdd(turn.a); toast("Added to your message as a quote."); });
        acts.appendChild(cp); acts.appendChild(tm); tw.appendChild(acts);
      }
      body.appendChild(tw);
    });
    var slot = sp.querySelector(".sp-qslot"); slot.textContent = "";
    if (st.quote) {
      var c = document.createElement("div"); c.className = "quote-chip sp-chip"; c.title = st.quote;
      c.innerHTML = '<span class="qc-bar" aria-hidden="true"></span><span class="qc-t"></span><button type="button" class="qc-x" aria-label="Remove this quote" title="Remove">&times;</button>';
      c.querySelector(".qc-t").textContent = st.quote;
      c.querySelector(".qc-x").addEventListener("click", function () { st.quote = ""; sideRender(); spIn().focus(); });
      slot.appendChild(c);
    }
    sp.querySelector(".sp-send").disabled = st.busy;
    body.setAttribute("aria-busy", st.busy ? "true" : "false"); // screen readers read the answer once it is complete
    spIn().placeholder = st.quote ? "Ask about the quote..." : (st.turns.length ? "Ask a follow-up..." : "Ask a side question...");
    body.scrollTop = (stick || atEnd) ? body.scrollHeight : oldTop;
  }
  function sideOpen(opts) {
    opts = opts || {};
    if (!currentId) { toast("One moment, the chat is still loading."); return; }
    if (!sp) sideBuild();
    var ae = document.activeElement; // focus goes back here on close
    if (!sp.classList.contains("open") && ae && ae !== document.body && !sp.contains(ae)) spBack = ae;
    if (spSid !== currentId) { if (spSid != null) sideGet(spSid).draft = spIn().value; spSid = currentId; spIn().value = sideGet(spSid).draft || ""; }
    var st = sideGet(spSid);
    if (opts.quote) st.quote = cleanQuote(opts.quote);
    clearTimeout(spHideT); // a close that is still animating must not hide the panel again
    sp.hidden = false; document.body.classList.add("side-open");
    requestAnimationFrame(function () { if (sp && !sp.hidden) sp.classList.add("open"); });
    sideRender(true); sideFit();
    if (opts.ask) sideRun(spSid, String(opts.ask).trim(), st.quote); // /btw: your draft in the box stays
    spIn().focus();
  }
  function sideClose() {
    if (!sp || sp.hidden) return;
    sideGet(spSid).draft = spIn().value;
    var back = spBack; spBack = null;
    sp.classList.remove("open"); document.body.classList.remove("side-open");
    clearTimeout(spHideT);
    spHideT = setTimeout(function () { if (sp && !sp.classList.contains("open")) sp.hidden = true; }, 240);
    if (back && back !== input && document.contains(back) && back.offsetParent !== null && !back.disabled) back.focus(); else focusInput();
  }
  function sideSwitch(id) { // another chat opened: the panel shows that chat's side chat
    if (!sp || sp.hidden || spSid === id) return;
    sideGet(spSid).draft = spIn().value; spSid = id; spIn().value = sideGet(id).draft || ""; sideFit(); sideRender(true);
  }
  function sideAsk() {
    if (!sp || spSid == null) return;
    var st = sideGet(spSid), inp = spIn(), q = inp.value.trim();
    if (!q) { inp.focus(); return; }
    if (st.busy) { toast("One moment, the side answer is still coming."); return; }
    if (!api || !api.side_ask) { toast("One moment, still loading."); return; }
    st.draft = ""; inp.value = ""; sideFit();
    sideRun(spSid, q, st.quote);
  }
  /* ask on the side for chat `sid`; the answer always lands in that chat's thread, even if you switch chats meanwhile */
  function sideRun(sid, q, quote) {
    var st = sideGet(sid);
    if (!q) return;
    if (st.busy) { toast("One moment, the side answer is still coming."); return; }
    if (!api || !api.side_ask) { toast("One moment, still loading."); return; }
    var hist = st.turns.filter(function (t) { return t.a && !t.err; }).map(function (t) {
      return { q: (t.quote ? "About “" + t.quote + "”: " : "") + t.q, a: t.a };
    });
    var turn = { q: q, quote: quote || "", a: null }, gen = st.gen;
    st.turns.push(turn); if (st.quote === turn.quote) st.quote = ""; st.busy = true;
    if (sp && spSid === sid) sideRender(true);
    api.side_ask(sid, q, turn.quote, hist).then(function (r) {
      if (r && r.ok) turn.a = r.text || "No answer.";
      else { turn.a = ""; turn.err = (r && r.error) || "Could not answer right now."; }
    }).catch(function () { turn.a = ""; turn.err = "Could not answer right now."; }).then(function () {
      if (st.gen !== gen) return; // you started a new side chat meanwhile
      st.busy = false;
      if (sp && !sp.hidden && spSid === sid) sideRender();
      else if (sid === currentId) toast(turn.err ? "The side question failed. Press Ctrl+J to try again." : "Side answer ready. Press Ctrl+J to see it.");
    });
  }
  function sideToMain() {
    if (!sp || spSid == null) return;
    var st = sideGet(spSid), inp = spIn(), q = inp.value.trim();
    if (!q && !st.quote) { inp.focus(); return; }
    if (spSid !== currentId) { toast("Open that chat first."); return; }
    if (st.quote) quoteAdd(st.quote);
    st.quote = ""; st.draft = ""; inp.value = ""; sideFit(); sideRender();
    if (!q) { focusInput(); return; }
    /* send() queues it if the main chat is busy; whatever you were typing in the main box is kept */
    var keep = input.value, keepEdit = editing;
    editing = false; input.value = q; autoGrow(); send();
    if (keep.trim() && !input.value) { input.value = keep; editing = keepEdit; autoGrow(); }
  }
  document.addEventListener("keydown", function (e) { // Ctrl+J opens / closes the side chat
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "j" || e.key === "J")) {
      e.preventDefault(); if (sp && !sp.hidden) sideClose(); else sideOpen();
    }
  });

  function send() {
    var text = input.value.trim();
    if (text.charAt(0) === "/" && slashRun(text)) return; // a slash command, not a message
    if (!text && !pics.length && !docs.length) { // Enter on an empty box = "Send now" for the waiting message
      var held = queue.filter(function (x) { return x.sid === currentId; })[0];
      if (held) { qNow(held); return; }
    }
    /* nothing typed on an empty chat: Send / Enter sends the idea shown in the box */
    if (!text && !pics.length && !docs.length && emptyIdea && !messagesEl.querySelector(".msg")) text = emptyIdea.replace(/\.{3}$/, "");
    if (!text && !pics.length && !docs.length) return;
    if (!api || !currentId) { toast("One moment, the chat is still loading."); return; }
    var raw = input.value, rawPics = pics.slice(), rawDocs = docs.slice();
    var images = pics.slice(), files = docs.filter(function (f) { return f.paste == null; }), shown = text;
    var blocks = docs.filter(function (f) { return f.paste != null; }).map(function (f) { return pasteBlock(f.paste); }).join("\n");
    if (editing) { editing = false; if (text) { text = "(edited) " + text; shown = text; } }
    if (images.length && mode === "polish") { toast("Polish can't look at pictures. Choose another model for this."); return; }
    pics = []; docs = []; renderThumbs();
    var rawQuotes = quotes.slice(); quotes = []; renderQuotes();
    input.value = "";
    input.dispatchEvent(new Event("input")); // re-sizes the box and resets the send button colour
    if (files.length) {
      shown = (shown + "\nAttached: " + files.map(function (f) { return f.name; }).join(", ")).trim();
      var fl = files.filter(function (f) { return !f.link; }), lk = files.filter(function (f) { return f.link; });
      if (fl.length) text = (text + "\n\n[Attached files. Read them from these paths:\n" + fl.map(function (f) { return f.path + (f.folder ? " (a folder: look through it)" : ""); }).join("\n") + "]").trim();
      if (lk.length) text = (text + "\n\n[Links to open and read:\n" + lk.map(function (f) { return f.path; }).join("\n") + "]").trim();
    }
    if (blocks) { text = (blocks + "\n\n" + text).trim(); shown = (blocks + "\n\n" + shown).trim(); }
    if (rawQuotes.length) { // quoted parts go first, as "> ..." lines (shown as quote blocks)
      var qtxt = rawQuotes.map(function (t) { return "> " + t; }).join("\n");
      text = (qtxt + "\n\n" + text).trim(); shown = (qtxt + "\n\n" + shown).trim();
    }
    var q = { sid: currentId, mode: mode, text: text, shown: shown, images: images, raw: raw, pics: rawPics, docs: rawDocs, quotes: rawQuotes };
    var sid = currentId, waiting = busy || sendChecking[sid] || queue.some(function (x) { return x.sid === sid; });
    if (waiting) { qAdd(q, null); return; } // the chat is working: hold the message until it is finished
    sendChecking[sid] = true;
    chatState(sid).then(function (s) { // Atlas may be answering a finished background job
      delete sendChecking[sid];
      if (goneChats[sid]) return;
      if (stateBusy(sid, s)) qAdd(q, s); else qGo(q);
    });
  }
  /* Atlas mode streams from the chat's own background process; the other modes run as a background job.
     Either way the answer is saved into THIS chat, even if you switch to another one meanwhile. */
  function startWork(sid, m, text, images, now) {
    if (!window.atlasCloud) keepMode(sid, m);
    pushThink();
    var v = attachRun(sid, { kind: isChatMode(m) ? "aura" : "job", elapsed: 0, items: [],
                             mode: m, phase: m === "polish" ? "polish" : (images.length ? "look" : "think") });
    var imgs = images.length ? images : null;
    (isChatMode(m) ? api.chat_send(sid, text, imgs, m, !!now) : api.job_start(sid, text, m, imgs, !!now)).then(function (r) {
      if (!r || !r.ok) { v.fail((r && r.error) || "Atlas could not start. Please try again."); return; }
      if (v.stopped()) api.chat_stop(sid).catch(noop); // Stop was pressed while it was starting
      v.start();
    }).catch(function () { v.fail("Atlas could not start. Please try again."); });
  }


  /* ---------- modes ---------- */
  /* ---------- effort + thinking: ONE button with a small menu (Thinking switch on top, Claude's effort levels below) ---------- */
  var THINK_STEPS = ["low", "medium", "high", "max"], thinkLevel = "medium", thinkOn = true;
  var EFFORT_NAME = { low: "Low", medium: "Medium", high: "High", max: "Max" };
  var EFFORT_DESC = { low: "Fastest, for simple questions", medium: "Balanced speed and depth", high: "Deeper reasoning for harder work", max: "Most thorough, slowest" };
  try { var tl0 = localStorage.getItem("auraEffort"); if (tl0 === "xhigh") tl0 = "high"; if (THINK_STEPS.indexOf(tl0) >= 0) thinkLevel = tl0; } catch (e) {}
  try { thinkOn = localStorage.getItem("auraThinkOn") !== "0"; } catch (e) {}
  function orCap(k) { var p = document.querySelector('#pills .pill[data-id="' + String(mode).replace(/"/g, "") + '"]'); return !!(p && p.dataset[k]); } // what this OpenRouter model really supports
  function threeLv() { return isOrMode(mode) || isOlMode(mode); }   // OpenRouter / installed local models take low / medium / high
  function effortLocked() { return mode === "auto" || mode === "qwen" || mode === "polish" || (isOlMode(mode) && !orCap("think")) || (isOrMode(mode) && !orCap("effort")); } // Haiku and the local model have no effort levels; OpenRouter models only if they list it
  function thinkLocked() { return mode === "auto" || mode === "polish" || ((isOlMode(mode) || isOrMode(mode)) && !orCap("think")); }                       // Haiku never thinks, Polish always thinks; OpenRouter models only if they can reason
  function thinkIsOff() { return mode === "auto" || ((isOrMode(mode) || isOlMode(mode)) && !orCap("think")) || (mode !== "polish" && !thinkOn && !thinkLocked()); }
  function paintThink() {
    var b = $("thinkBtn"); if (!b) return;
    var all = effortLocked() && thinkLocked();
    var txt, lbl;
    if (mode === "polish") { lbl = "Effort"; txt = "High"; }
    else if (all) { lbl = "Effort"; txt = "Auto"; }
    else if (effortLocked()) { lbl = "Thinking"; txt = thinkOn ? "Thinking" : "Thinking off"; }       // only the switch (local model, or an OpenRouter model that reasons but has no levels)
    else { lbl = "Effort"; txt = (threeLv() ? ORLV[thinkLevel] : EFFORT_NAME[thinkLevel]) + (thinkOn || thinkLocked() ? "" : " \u00b7 off"); }
    b.innerHTML = '<span class="tk-v">' + txt + '</span>' + (all ? "" : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>');
    b.setAttribute("aria-label", lbl + ": " + txt + (all ? "" : ". Click to change."));
    b.classList.toggle("on", !all);
    b.disabled = all;
    b.title = mode === "auto" ? "Haiku has no effort levels and never thinks" : isOrMode(mode) && all ? "This model has no effort or thinking setting" : mode === "polish" ? "Polish always works at high effort" : "Effort and thinking";
    if (all) closeEff();
  }
  var ORLV = { low: "Low", medium: "Medium", high: "High", max: "High" };   // OpenRouter models take low / medium / high
  function effMenuEl() { return $("effMenu"); }
  function closeEff() {
    var m = effMenuEl(), b = $("thinkBtn"); if (!m || m.hidden) return;
    m.classList.remove("in"); if (b) b.setAttribute("aria-expanded", "false");
    setTimeout(function () { if (!m.classList.contains("in")) m.hidden = true; }, 150);
  }
  var CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  function openEff() {
    var m = effMenuEl(), b = $("thinkBtn"); if (!m || b.disabled) return;
    m.innerHTML = "";
    if (!thinkLocked()) {
      var sw = document.createElement("button");
      sw.type = "button"; sw.className = "eff-think"; sw.setAttribute("role", "menuitemcheckbox"); sw.setAttribute("aria-checked", thinkOn ? "true" : "false");
      sw.innerHTML = '<span><b>Thinking</b><small>Off is faster, with shorter reasoning</small></span><span class="tk-sw" aria-hidden="true"><i></i></span>';
      sw.addEventListener("click", function () {
        thinkOn = !thinkOn;
        try { localStorage.setItem("auraThinkOn", thinkOn ? "1" : "0"); } catch (e) {}
        sw.setAttribute("aria-checked", thinkOn ? "true" : "false"); paintThink(); pushThink();
      });
      m.appendChild(sw);
    }
    if (!effortLocked()) {
      var hd = document.createElement("div"); hd.className = "mode-group"; hd.textContent = "Effort"; m.appendChild(hd);
      (threeLv() ? ["low", "medium", "high"] : THINK_STEPS).forEach(function (k) {
        var it = document.createElement("button");
        it.type = "button"; it.className = "mode-item"; it.setAttribute("role", "menuitemradio");
        it.setAttribute("aria-checked", (threeLv() ? ORLV[thinkLevel] === EFFORT_NAME[k] : k === thinkLevel) ? "true" : "false");
        it.innerHTML = '<span><b>' + EFFORT_NAME[k] + '</b><small>' + EFFORT_DESC[k] + '</small></span>' + CHECK;
        it.addEventListener("click", function () {
          thinkLevel = k;
          try { localStorage.setItem("auraEffort", k); } catch (e) {}
          paintThink(); pushThink(); closeEff(); b.focus();
        });
        m.appendChild(it);
      });
    }
    m.hidden = false; b.setAttribute("aria-expanded", "true");
    void m.offsetWidth; m.classList.add("in");
  }
  function pushThink() {
    try { if (api && api.set_think) api.set_think(thinkLevel, thinkOn); } catch (e) {}
    try { if (api && api.set_notify) api.set_notify(!!settings.notify); } catch (e) {}
  }
  (function initThink() {
    var b = $("thinkBtn"); if (!b) return;
    b.addEventListener("click", function (e) { e.stopPropagation(); var m = effMenuEl(); if (m && !m.hidden && m.classList.contains("in")) closeEff(); else openEff(); });
    document.addEventListener("click", function (e) { var m = effMenuEl(); if (m && !m.hidden && !m.contains(e.target)) closeEff(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeEff(); });
    paintThink();
  })();

  /* ---------- the maker's logo next to a model ---------- */
  var LOGO_BY_NAME = [["claude", /claude|opus|sonnet|haiku|fable/], ["gemma", /gemma/], ["gemini", /gemini/], ["qwen", /qwen/], ["deepseek", /deepseek/],
    ["nvidia", /nemotron|nvidia/], ["mistral", /mistral|ministral|mixtral|devstral|codestral|magistral/], ["meta", /llama/], ["openai", /gpt|openai|whisper/],
    ["microsoft", /\bphi[-\d ]|microsoft/], ["zai", /\bglm|z-ai|z\.ai/], ["kimi", /kimi/], ["moonshot", /moonshot/], ["minimax", /minimax/], ["grok", /grok/],
    ["cohere", /cohere|command[- ]?(r|a)\b|\baya\b/], ["liquid", /liquid|\blfm/], ["ibm", /granite|\bibm/], ["nousresearch", /nous|hermes/], ["tencent", /hunyuan|tencent/],
    ["baidu", /ernie|baidu/], ["stepfun", /stepfun|\bstep[- ]?\d/], ["openrouter", /openrouter|free router/], ["google", /google/], ["primeintellect", /prime/]];
  function logoName(id, label) {
    id = String(id || "").toLowerCase(); var name = String(label || "").toLowerCase();
    var maker = id.indexOf("or:") === 0 ? id.slice(3).replace(/^~/, "").split("/")[0] : "";
    var own = { anthropic: "claude", nvidia: "nvidia", mistralai: "mistral", "meta-llama": "meta", openai: "openai", "z-ai": "zai", "x-ai": "grok", deepseek: "deepseek", qwen: "qwen", openrouter: "openrouter", liquid: "liquid" }[maker];
    if (own) return own;
    var first = name.split(/[\s:-]/)[0];   // "DeepSeek R1 Distill Qwen" is a DeepSeek
    if (/^(ol|hf):/.test(id)) for (var k = 0; k < LOGO_BY_NAME.length; k++) if (LOGO_BY_NAME[k][1].test(first)) return LOGO_BY_NAME[k][0];
    var text = name + " " + (id === "qwen" ? "qwen" : id.replace(/^(or|ol|hf):/, "")) + (id === "claude" || id === "opus" || id === "fable" || id === "auto" ? " claude" : "");
    for (var i = 0; i < LOGO_BY_NAME.length; i++) if (LOGO_BY_NAME[i][1].test(text)) return LOGO_BY_NAME[i][0];
    return "";
  }
  function logoEl(id, label) { // the logo, or a small letter when we have none
    var key = id === "atlas" ? "" : logoName(id, label), got = key && window.ATLAS_LOGOS && window.ATLAS_LOGOS[key];
    var e = document.createElement("i"); e.className = "mlogo"; e.setAttribute("aria-hidden", "true");
    if (id === "atlas") { e.classList.add("own"); e.dataset.logo = "atlas"; return e; }   // Atlas's own picture, see .mlogo.own
    if (!got) { e.classList.add("letter"); e.dataset.l = String(label || id || "?").replace(/^Claude /, "").charAt(0).toUpperCase(); return e; }
    e.dataset.logo = key;
    if (got[1]) { e.classList.add("mono"); e.style.webkitMaskImage = e.style.maskImage = 'url("' + got[0] + '")'; }
    else e.style.backgroundImage = 'url("' + got[0] + '")';
    return e;
  }
  window.atlasLogo = logoEl;
  function whoLine(userBubble, id) { // under your message: which model answers it
    var u = userBubble && userBubble.closest(".msg"); if (!u || !id) return null;
    var next = u.nextElementSibling; if (next && next.classList.contains("who-line")) next.remove();
    var label = modeLabel(id), w = document.createElement("div"); w.className = "who-line";
    var t = document.createElement("span"); t.textContent = String(label).replace(/^Claude /, "");
    w.appendChild(logoEl(id, label)); w.appendChild(t); u.after(w); return w;
  }
  var whoStore = {};
  try { whoStore = JSON.parse(localStorage.getItem("auraWho") || "{}") || {}; } catch (e) { whoStore = {}; }
  function whoKeep() {
    var out = whoStore;
    if (incogId && whoStore[incogId]) { out = {}; Object.keys(whoStore).forEach(function (k) { if (k !== incogId) out[k] = whoStore[k]; }); }
    try { localStorage.setItem("auraWho", JSON.stringify(out)); } catch (e) { /* ignore */ }
    if (api && api.ui_set) api.ui_set("who", out).catch(noop);
  }
  function whoSave(sid, turn, id) {
    if (goneChats[sid] || turn < 0) return;
    var c = whoStore[sid] || {}; delete whoStore[sid]; whoStore[sid] = c; c[turn] = id;
    var ks = Object.keys(whoStore); while (ks.length > 300) delete whoStore[ks.shift()];
    whoKeep();
  }
  function whoRestore(sid) {
    var c = whoStore[sid]; if (!c) return;
    var users = messagesEl.querySelectorAll(".msg.user");
    Object.keys(c).forEach(function (k) { var u = users[+k]; if (u) whoLine(u.querySelector(".bubble"), c[k]); });
  }
  function buildPills() {
    var wrap = $("pills");
    MODES.forEach(function (m) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "pill" + (m.id === mode ? " active" : "");
      b.textContent = m.label;
      b.title = m.tip;
      b.dataset.id = m.id;
      b.dataset.group = m.group || "";
      b.dataset.full = m.full || m.label;
      b.dataset.meta = m.meta || "";
      b.dataset.compact = m.compact ? "1" : "";
      b.dataset.prov = m.prov || (m.group === G_CLAUDE ? "Anthropic" : m.group === G_PC ? "Local" : m.group === "Atlas" ? "Atlas" : "");
      b.dataset.think = m.think ? "1" : ""; b.dataset.effort = m.effort ? "1" : "";
      b.setAttribute("aria-pressed", m.id === mode ? "true" : "false");
      b.addEventListener("click", function () { setMode(m); if (!window.atlasCloud) keepMode(currentId, m.id); });
      wrap.appendChild(b);
    });
    $("pillHint").textContent = MODES[0].tip;
  }
  /* each chat remembers the model used in it, and Atlas opens with the last one */
  var chatModes = {}, lastMode = "";
  try { chatModes = JSON.parse(localStorage.getItem("auraChatModes") || "{}") || {}; lastMode = localStorage.getItem("auraLastMode") || ""; } catch (e) { chatModes = {}; }
  function keepMode(sid, id) {
    lastMode = id;
    if (sid) { delete chatModes[sid]; chatModes[sid] = id; var ks = Object.keys(chatModes); if (ks.length > 500) delete chatModes[ks[0]]; }
    try { localStorage.setItem("auraLastMode", id); localStorage.setItem("auraChatModes", JSON.stringify(chatModes)); } catch (e) { /* ignore */ }
    if (api && api.ui_set) api.ui_set("modes", { last: id, chats: chatModes }).catch(noop);
  }
  function uiRestore() { // what was saved before the app was closed
    if (!api.ui_get) return Promise.resolve();
    return Promise.all([api.ui_get("modes"), api.ui_get("work"), api.ui_get("who")]).then(function (r) {
      if (r[2] && Object.keys(r[2]).length) { whoStore = r[2]; try { localStorage.setItem("auraWho", JSON.stringify(whoStore)); } catch (e) { /* ignore */ } }
      if (r[0] && r[0].last) { lastMode = r[0].last; chatModes = r[0].chats || {}; }
      if (r[1] && Object.keys(r[1]).length) { workStore = r[1]; try { localStorage.setItem("auraWork", JSON.stringify(workStore)); } catch (e) { /* ignore */ } }
      if (settings.startWith) lastMode = settings.startWith;   // Settings: Start Atlas in mode
    }).catch(noop);
  }
  function modeFor(sid) {
    var want = chatModes[sid] || lastMode; if (!want || want === mode || window.atlasCloud) return;
    var m = MODES.filter(function (x) { return x.id === want; })[0]; if (m) setMode(m);
  }
  function setMode(m) {
    if (window.atlasCloud && m && m.id !== "claude") { toast("This copy of Atlas has only the Atlas mode."); return; }
    mode = m.id; paintThink();
    Array.prototype.forEach.call($("pills").children, function (c) {
      var on = c.dataset.id === mode;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", on ? "true" : "false");
    });
    $("pillHint").textContent = m.tip;
  }

  /* ---------- composer ---------- */
  function autoGrow() {
    $("composer").classList.toggle("has-text", !!input.value.trim());   // also when the box is emptied without typing (a command)
    if (!input.value) { input.style.height = ""; return; } // empty: one row, whatever the hint text says
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 160) + "px";
  }
  (function refitOnResize() { // the chat gets narrower/wider (preview, sidebar, window): measure the text again
    var wrap = $("inputWrap"), lastW = 0;
    function check() { var w = wrap ? wrap.clientWidth : 0; if (w && w !== lastW) { lastW = w; autoGrow(); } }
    if (window.ResizeObserver && wrap) new ResizeObserver(check).observe(wrap);
    window.addEventListener("resize", check);
  })();

  /* ---------- confirm dialog ---------- */
  function askConfirm(o) {
    return new Promise(function (resolve) {
      ovSuspend();
      var prev = document.activeElement, closed = false;
      var back = document.createElement("div"); back.className = "modal-back";
      var card = document.createElement("div"); card.className = "modal" + (o.danger ? " danger" : "");
      card.setAttribute("role", "alertdialog"); card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-labelledby", "mTitle"); card.setAttribute("aria-describedby", "mText");
      var ico = document.createElement("div"); ico.className = "modal-ico"; ico.setAttribute("aria-hidden", "true");
      ico.innerHTML = o.danger
        ? '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/></svg>'
        : '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
      var h = document.createElement("h3"); h.id = "mTitle"; h.textContent = o.title;
      var p = document.createElement("p"); p.id = "mText"; p.textContent = o.text;
      var row = document.createElement("div"); row.className = "modal-btns";
      var no = document.createElement("button"); no.type = "button"; no.className = "m-no"; no.textContent = o.cancel || "Cancel";
      var yes = document.createElement("button"); yes.type = "button"; yes.className = "m-yes"; yes.textContent = o.ok || "OK";
      row.appendChild(no); row.appendChild(yes);
      card.appendChild(ico); card.appendChild(h); card.appendChild(p); card.appendChild(row);
      back.appendChild(card); document.body.appendChild(back);
      requestAnimationFrame(function () { back.classList.add("show"); });
      function close(v) {
        if (closed) return;
        closed = true;
        document.removeEventListener("keydown", onKey, true);
        back.classList.remove("show");
        setTimeout(function () {
          back.remove();
          ovResume();
          if (prev && prev.focus && document.contains(prev)) { try { prev.focus(); } catch (e) { /* ignore */ } } else focusInput();
        }, 180);
        resolve(v);
      }
      function onKey(e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(false); }
        else if (e.key === "Tab") { e.preventDefault(); (document.activeElement === no ? yes : no).focus(); }
      }
      document.addEventListener("keydown", onKey, true);
      no.addEventListener("click", function () { close(false); });
      yes.addEventListener("click", function () { close(true); });
      back.addEventListener("mousedown", function (e) { if (e.target === back) close(false); });
      (o.danger ? no : yes).focus();
    });
  }

  /* ---------- browser pane (right side): websites Atlas builds + normal browsing ---------- */
  var HOME = "https://www.bing.com/";
  var lastSite = null, hist = [], hpos = -1, curUrl = "", navSeq = 0;
  var pane = $("preview"), frame = $("pvFrame"), host = $("pvOverlayHost");

  function isLocalUrl(u) { return /^https?:\/\/(127\.0\.0\.1|localhost|[a-z0-9-]+\.localhost)(:|\/|$)/i.test(u); }   // *.localhost (iris.localhost:3300) is this PC too
  function cleanUrl(u) { return u.replace(/[?&]t=\d+$/, ""); }
  function embedUrl(u) {
    var m = u.match(/^https?:\/\/(?:www\.|m\.)?youtube\.com\/watch\?(?:[^#]*&)?v=([\w-]{6,20})/i)
         || u.match(/^https?:\/\/youtu\.be\/([\w-]{6,20})/i)
         || u.match(/^https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:shorts|live)\/([\w-]{6,20})/i);
    return m ? "https://www.youtube.com/embed/" + m[1] + "?autoplay=1&enablejsapi=1" : u;
  }
  function paneOpen() { return pane.classList.contains("open"); }
  function setPaneOpen(on) {
    pane.classList.toggle("open", on);
    if (on && window.loadStartSites) setTimeout(window.loadStartSites, 0);
    $("pvTab").hidden = on;
    var tg = $("paneToggle");
    tg.classList.toggle("on", on);
    tg.setAttribute("aria-pressed", on ? "true" : "false");
  }
  function updNav() { $("pvBack").disabled = hpos <= 0; $("pvFwd").disabled = hpos >= hist.length - 1; }

  var loadingTimer = 0;
  function setLoading(on) {
    pane.classList.toggle("loading", on);
    clearTimeout(loadingTimer);
    if (on) loadingTimer = setTimeout(function () { pane.classList.remove("loading"); }, 15000);
  }
  frame.addEventListener("load", function () { if (frame.getAttribute("src") !== "about:blank") setLoading(false); });

  function loadInFrame(u) {
    ensureBrowserTab();
    ovHide();
    $("pvBlocked").hidden = true; $("pvStart").hidden = true; frame.hidden = false;
    setLoading(true);
    frame.src = "about:blank"; // forces a real reload, even for the same address
    setTimeout(function () {
      /* an app on this PC (localhost): never show a cached copy of an older run on the same address */
      var t = u;
      if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(u) && !/[?&]_aura=/.test(u)) {
        t = u.replace(/#.*$/, "") + (u.indexOf("?") < 0 ? "?" : "&") + "_aura=" + Date.now() + (u.indexOf("#") >= 0 ? u.slice(u.indexOf("#")) : "");
      }
      frame.src = t;
    }, 30);
  }

  /* ---- video control: Atlas can play / pause / mute the YouTube video in the pane and read its REAL state ---- */
  var ytInfo = { paused: null, muted: false, time: 0, seen: 0 };
  frame.setAttribute("allow", "autoplay; encrypted-media; fullscreen; picture-in-picture");
  function ytPost(obj) { try { frame.contentWindow.postMessage(JSON.stringify(obj), "*"); } catch (e) { /* not loaded yet */ } }
  function ytListen() { ytPost({ event: "listening", id: 1, channel: "widget" }); }
  window.addEventListener("message", function (e) {
    if (!frame || e.source !== frame.contentWindow) return;
    var d = e.data;
    if (typeof d === "string") { try { d = JSON.parse(d); } catch (x) { return; } }
    if (!d || typeof d !== "object") return;
    if (d.event === "onReady") ytListen();
    var i = d.info;
    if (d.event === "infoDelivery" && i) {
      if (typeof i.playerState === "number") ytInfo.paused = (i.playerState !== 1 && i.playerState !== 3); // 1 = playing, 3 = buffering
      if (typeof i.muted === "boolean") ytInfo.muted = i.muted;
      if (typeof i.currentTime === "number") ytInfo.time = Math.round(i.currentTime);
      ytInfo.seen = Date.now();
    }
  });
  frame.addEventListener("load", function () {
    ytInfo = { paused: null, muted: false, time: 0, seen: 0 };
    var n = 0, t = setInterval(function () { ytListen(); if (++n > 16 || ytInfo.seen) clearInterval(t); }, 500);
  });
  /* The app asks this (through the control door); the answer is left in window.__mres. */
  window.auraMediaStart = function (action) {
    window.__mres = null;
    function done(o) { window.__mres = JSON.stringify(o); }
    if (typeof ovOn !== "undefined" && ovOn) { done({ use: "overlay" }); return; } // a real browser view: the app handles that one
    if (!frame || frame.hidden || !/youtube\.com\/embed\//.test(frame.src || "")) { done({ ok: false, status: "There is no video in the Atlas browser." }); return; }
    var cmd = { play: "playVideo", pause: "pauseVideo", mute: "mute", unmute: "unMute" }[action];
    if (action === "toggle") cmd = ytInfo.paused ? "playVideo" : "pauseVideo";
    ytListen();
    if (cmd) ytPost({ event: "command", func: cmd, args: [] });
    setTimeout(function () {
      ytListen();
      setTimeout(function () {
        if (!ytInfo.seen || ytInfo.paused === null) { done({ ok: false, status: "The video player did not answer. It may still be loading." }); return; }
        done({ ok: true, paused: !!ytInfo.paused, muted: !!ytInfo.muted, time: ytInfo.time });
      }, 700);
    }, 900);
  };

  /* Sites that refuse a normal frame (YouTube, Google...) get a real browser view fastened exactly over the pane. */
  var ovOn = false, ovSuspended = false, ovTimer = 0;
  function ovRect() {
    var r = host.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    return [r.left * d, r.top * d, r.width * d, r.height * d].map(Math.round);
  }
  function ovSync() {
    if (!ovOn || ovSuspended || !api) return;
    var r = ovRect();
    api.overlay_move(r[0], r[1], r[2], r[3]).catch(noop);
  }
  function ovStartWatch() { if (!ovTimer) ovTimer = setInterval(ovSync, 500); } // only while the view is shown
  function ovHide() {
    if (ovOn && api) api.overlay_hide(true).catch(noop);
    ovOn = false; host.hidden = true;
    clearInterval(ovTimer); ovTimer = 0;
  }
  function ovSuspend() { ovSuspended = true; if (ovOn && api) api.overlay_hide().catch(noop); }
  function ovResume() { ovSuspended = false; ovSync(); }
  window.addEventListener("resize", ovSync);
  if (window.ResizeObserver) new ResizeObserver(ovSync).observe(host);

  function showBlockedCard(u) {
    ovHide();
    setLoading(false);
    $("pvStart").hidden = true; frame.hidden = true; $("pvBlocked").hidden = false;
    $("pvBlockedUrl").textContent = u;
  }
  function showOverlay(u, seq) {
    $("pvStart").hidden = true; frame.hidden = true; $("pvBlocked").hidden = true;
    if (!api) { showBlockedCard(u); return; }
    host.hidden = false;
    setLoading(true);
    setTimeout(function () { // wait for the pane to finish sliding in
      if (seq !== navSeq || !paneOpen()) return;
      var r = ovRect();
      api.overlay_open(u, r[0], r[1], r[2], r[3]).then(function (res) {
        var ok = !!(res && res.ok);
        if (seq !== navSeq || !paneOpen()) { if (ok && !ovOn) api.overlay_hide(true).catch(noop); return; }
        setLoading(false);
        if (!ok) { showBlockedCard(u); return; }
        ovOn = true; ovStartWatch();
        if (ovSuspended) api.overlay_hide().catch(noop); else ovSync();
      }).catch(function () { if (seq === navSeq) showBlockedCard(u); });
    }, 320);
  }

  function unwrapBing(u) { // Bing result links are redirect wrappers; use the real address
    try {
      if (!/^https?:\/\/(?:www\.)?bing\.com\/ck\/a\?/i.test(u)) return u;
      var p = new URL(u).searchParams.get("u");
      if (p && p.indexOf("a1") === 0) {
        var s = atob(p.slice(2).replace(/-/g, "+").replace(/_/g, "/"));
        if (/^https?:\/\//i.test(s)) return s;
      }
    } catch (e) { /* keep the original address */ }
    return u;
  }
  var lastDevLog = "", devRoot = "";
  function isDevUrl(u) { var m = /^https?:\/\/(?:localhost|127\.0\.0\.1|[a-z0-9-]+\.localhost):(\d+)/i.exec(u || ""); return !!m && +m[1] <= 20000; }   // a project's dev server (Atlas's own site servers use high random ports)
  function showingApp() { return !showingSite() && isDevUrl(curUrl); }
  function hasProject() { return showingSite() || showingApp(); }
  function projectBase() { return showingSite() ? (lastSite && lastSite.path) : devRoot; }
  function projectLabel() { var b = projectBase(); return b ? (showingSite() ? String(b).replace(/[\\/][^\\/]*$/, "") : b) : (showingApp() ? curUrl : "the site"); }
  function navigate(u, push) {
    if (window.__pvConsoleReset) window.__pvConsoleReset();
    ensureBrowserTab();
    u = unwrapBing(u);
    if (window.noteVisit) window.noteVisit(u);
    var dm = /^(https?:\/\/(?:localhost|127\.0\.0\.1):(\d+))/i.exec(u);
    if (dm && +dm[2] <= 20000 && dm[1] !== lastDevLog) { lastDevLog = dm[1]; uiLog("open request: " + dm[1]); }   // remembered for "Recent previews"
    var seq = ++navSeq;
    setPaneOpen(true); curUrl = u; syncSiteBar();
    if (push !== false) { hist = hist.slice(0, hpos + 1); hist.push(u); hpos = hist.length - 1; }
    updNav();
    $("pvAddr").value = cleanUrl(u);
    var target = embedUrl(u);
    if (isLocalUrl(u) && api && api.dev_open && isDevUrl(u)) {   // a local app (Next.js, Vite ...): shown through Atlas's helper proxy so it can be commented on
      devRoot = "";
      api.dev_open(target).then(function (r) {
        if (seq !== navSeq) return;
        devRoot = (r && r.root) || ""; syncSiteBar();
        loadInFrame((r && r.proxy) || target);
      }).catch(function () { if (seq === navSeq) loadInFrame(target); });
      return;
    }
    if (isLocalUrl(u) || !api) { loadInFrame(target); return; }
    setLoading(true);
    api.frame_check(target).then(function (r) {
      if (seq !== navSeq) return; // the user went somewhere else meanwhile
      if (r && r.embeddable === false) showOverlay(u, seq); else loadInFrame(target);
    }).catch(function () { if (seq === navSeq) loadInFrame(target); });
  }
  function goLocal(t) {   // a file or folder on this PC typed into the address bar (C:\... or file:///...)
    var p = t.trim().replace(/^"|"$/g, "");
    if (/^file:\/\//i.test(p)) { try { p = decodeURIComponent(p.replace(/^file:\/+/i, "")); } catch (e) { p = p.replace(/^file:\/+/i, ""); } }
    p = p.replace(/\//g, "\\").replace(/[?#].*$/, "");
    var page = /\.html?$/i.test(p) ? p : p.replace(/\\+$/, "") + "\\index.html";
    api.open_site(page).then(function (r) {
      if (r && r.found) { ensureBrowserTab(); showSite(r, true); return; }
      api.file_open(p).then(function (o) {
        if (o && o.status === "show" && o.url) navigate(o.url); else toast((o && o.status) || "That file is not available.");
      }).catch(noop);
    }).catch(noop);
  }
  function goText(t) {
    if (!t || !t.trim()) return;
    if (!api) { toast("One moment, still loading."); return; }
    if (/^\s*"?(file:\/\/|[a-z]:[\\\/])/i.test(t)) { goLocal(t); return; }
    api.normalize_url(t).then(function (u) { if (u) navigate(u); else toast("That address doesn't look right."); }).catch(noop);
  }
  function siteVer(r) { return r ? (r.stamp || r.mtime) : 0; }
  var settleTimer = null;
  var noticeVer = "";
  function showSite(r, force, owner) {   // owner: the chat that asked for it ("-" = none; left out = this chat)
    if (force || paneOpen()) ensureBrowserTab();
    if (!force && lastSite && lastSite.path === r.path && siteVer(lastSite) === siteVer(r) && paneOpen()) return;
    if (!force && r.settled === false && api) { // files are still being written: wait until they stop, then show
      clearTimeout(settleTimer);
      settleTimer = setTimeout(function () {
        api.site_stamp(r.path).then(function (s) { if (s) { r.stamp = s.stamp; r.settled = s.settled; } showSite(r); }).catch(noop);
      }, 900);
      return;
    }
    var same = lastSite && lastSite.path === r.path;
    if (!same) sitePage = "";
    lastSite = r;
    var who = owner === undefined || owner === "" ? currentId : owner === "-" ? "" : owner;
    if (who && api && r.path) api.remember_site(who, r.path).catch(noop);
    if (!force && !paneOpen()) {   // never pop the pane open by itself: just say it is ready (once per change)
      var ver = r.path + "|" + siteVer(r);
      if (ver !== noticeVer) { noticeVer = ver; toast("A website is ready. Open the overview panel to see it."); }
      return;
    }
    var target = same && sitePage && sitePage.toLowerCase() !== String(r.name || "").toLowerCase() ? r.url.replace(/[^\/]*$/, "") + encPath(sitePage) : r.url;
    navigate(target + "?t=" + Date.now(), !same);
    loadPages();
  }
  var siteCheckBusy = false, siteCheckAgain = null; // one check at a time; a request meanwhile runs right after
  function checkSite(since) {
    if (!api) return;
    if (siteCheckBusy) { siteCheckAgain = since; return; }
    siteCheckBusy = true;
    api.site_check(since).then(function (r) { if (r && r.found) showSite(r); }).catch(noop)
      .then(function () {
        siteCheckBusy = false;
        if (siteCheckAgain !== null) { var next = siteCheckAgain; siteCheckAgain = null; checkSite(next); }
      });
  }
  function newestSite() {
    if (!api) { toast("One moment, still loading."); return; }
    api.site_check(0).then(function (r) {
      if (r && r.found) showSite(r, true); else toast("No website found yet. Ask Atlas to build one.");
    }).catch(function () { toast("Could not look for a website."); });
  }
  function siteBase() { return lastSite ? String(lastSite.url).replace(/[^\/]*$/, "") : ""; }
  function showingSite() { return lastSite && curUrl.indexOf(siteBase()) === 0; }
  function openBrowser() {   // opening the panel never loads anything by itself: an empty new tab asks what to open
    setPaneOpen(true);
    if (window.paintTabs && !tabs.length) newTab("new");
  }
  function closeBrowser() { navSeq++; ovHide(); setLoading(false); setPaneOpen(false); }

  /* ---------- preview tools: shown while a website Atlas built is open (screen size, auto-reload) ---------- */
  var DEVS = [
    ["phone", "Phone", '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7.5" y="3" width="9" height="18" rx="2"/><path d="M11 18h2"/></svg>'],
    ["tablet", "Tablet", '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M11 18h2"/></svg>'],
    ["desktop", "Desktop", '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 17v3"/></svg>']
  ];
  var autoReload = true;
  try { autoReload = localStorage.getItem("auraAutoReload") !== "off"; } catch (x) { /* ignore */ }
  var DEV_SIZE = { phone: [390, 844, 1.4], tablet: [768, 1024, 1] }; // width, height, biggest zoom
  var DEV_NAME = { phone: "Phone", tablet: "Tablet" };
  var BEZEL = 12; // px of frame around the screen (also in aura.css)
  var DESK_W = 1280; // Desktop view: the page is laid out this wide, then shrunk to fit a narrow pane
  var lastDs = "";
  function fitDevice() {
    if (window.__annotScale) { clearTimeout(window.__asT); window.__asT = setTimeout(window.__annotScale, 90); }
    var d = DEV_SIZE[pane.dataset.dev], box = pane.querySelector(".pv-body");
    if (box && box.clientWidth) {
      var ds = d ? 1 : Math.max(0.3, Math.min(1, box.clientWidth / DESK_W)), dsTxt = ds.toFixed(4);
      if (dsTxt !== lastDs) { // only touch styles when the scale really changed (resize fires often)
        lastDs = dsTxt;
        pane.style.setProperty("--dsk-s", dsTxt);
        pane.classList.toggle("dsk-scaled", ds < 0.999);
        var db = pane.querySelector('.ps-dev button[data-dev="desktop"]'), zm = $("psZoom");
        var tip = ds < 0.999 ? "Desktop size (" + DESK_W + " px wide, shown at " + Math.round(ds * 100) + "%)" : "Desktop size";
        if (db) { db.title = tip; db.setAttribute("aria-label", tip); }
        if (zm) zm.textContent = Math.round(ds * 100) + "%";
      }
    }
    if (!d || !box || !box.clientWidth) return;
    var land = pane.dataset.rot === "1", w = land ? d[1] : d[0], h = land ? d[0] : d[1];
    var s = Math.max(0.2, Math.min(d[2], (box.clientWidth - 56) / (w + BEZEL * 2), (box.clientHeight - 92) / (h + BEZEL * 2)));
    pane.style.setProperty("--dev-s", s.toFixed(3));
    pane.style.setProperty("--dev-w", w + "px");
    pane.style.setProperty("--dev-h", h + "px");
    var cap = $("pvCap");
    if (cap) cap.textContent = DEV_NAME[pane.dataset.dev] + (land ? " (landscape)" : "") + "  ·  " + w + " × " + h + "  ·  " + Math.round(s * 100) + "%";
    var ps = $("pdbSize"); if (ps) ps.textContent = w + " × " + h;
  }
  var fitQueued = false; // resize + ResizeObserver both fire while dragging: measure once per frame
  function fitSoon() { if (fitQueued) return; fitQueued = true; requestAnimationFrame(function () { fitQueued = false; fitDevice(); }); }
  window.addEventListener("resize", fitSoon);
  if (window.ResizeObserver) new ResizeObserver(fitSoon).observe(document.querySelector(".pv-body"));
  function devPop() { pane.classList.remove("dev-pop"); void pane.offsetWidth; pane.classList.add("dev-pop"); }
  function setDevice(d) {
    if (pane.dataset.dev !== d) devPop();
    pane.dataset.dev = d;
    fitDevice();
    Array.prototype.forEach.call(pane.querySelectorAll(".ps-dev button, .pdb-seg button"), function (b) {
      var on = b.dataset.dev === d; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  function buildSiteBar() {
    var bar = document.createElement("div"); bar.className = "pv-site"; bar.setAttribute("role", "toolbar"); bar.setAttribute("aria-label", "Preview tools");
    var html = '<span class="ps-kick">PREVIEW</span><span class="ps-name" id="psName"></span><div class="ps-view" role="group" aria-label="View"><button type="button" id="psViewPrev" aria-pressed="true">Preview</button><button type="button" id="psViewCode" aria-pressed="false">Code</button></div><span class="ps-fill"></span><div class="ps-dev" role="group" aria-label="Screen size">';
    DEVS.forEach(function (d) { html += '<button type="button" data-dev="' + d[0] + '" title="' + d[1] + ' size" aria-label="' + d[1] + ' size" aria-pressed="false">' + d[2] + '</button>'; });
    html += '</div><span class="ps-zoom" id="psZoom" aria-hidden="true"></span><button type="button" class="ps-rot" id="psRot" title="Rotate the device" aria-label="Rotate the device" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v4.5h-4.5"/></svg></button>' +
      '<button type="button" class="ps-auto ps-tool" id="psNote" title="Annotate: click parts of the page and leave notes, then send them to Atlas with a screenshot" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg><span>Annotate</span></button>' +
      '<button type="button" class="ps-auto ps-tool" id="psPub" title="Put this site online (you confirm by pressing Enter)"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17"/></svg><span>Publish</span></button>' +
      '<button type="button" class="ps-auto" id="psAuto" title="Reload by itself when the site changes"><i aria-hidden="true"></i><span>Auto</span></button>';
    bar.innerHTML = html;
    pane.insertBefore(bar, pane.querySelector(".pv-body"));
    var tabs = document.createElement("div"); tabs.className = "pv-pages"; tabs.id = "pvPages";
    tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "Pages of this site"); tabs.hidden = true;
    pane.insertBefore(tabs, pane.querySelector(".pv-body"));
    var dz = document.createElement("div"); dz.className = "pv-drop"; dz.id = "pvDrop";
    dz.innerHTML = '<div class="pvd-in"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 14v4.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V14"/></svg>' +
      '<strong>Drop to add it to this website</strong><span>Pictures go into images/, other files into files/. Then tell Atlas where it goes.</span></div>';
    pane.querySelector(".pv-body").appendChild(dz);
    dz.addEventListener("dragover", function (e) { e.preventDefault(); try { e.dataTransfer.dropEffect = "copy"; } catch (x) { /* ignore */ } dz.classList.add("hot"); });
    dz.addEventListener("dragleave", function () { dz.classList.remove("hot"); });
    dz.addEventListener("drop", function (e) {
      e.preventDefault(); e.stopPropagation(); dz.classList.remove("hot"); endDrag();
      siteDrop(e.dataTransfer && e.dataTransfer.files);
    });
    Array.prototype.forEach.call(bar.querySelectorAll(".ps-dev button"), function (b) { b.addEventListener("click", function () { setDevice(b.dataset.dev); }); });
    var rot = bar.querySelector("#psRot");
    rot.addEventListener("click", function () {
      var on = pane.dataset.rot !== "1"; pane.dataset.rot = on ? "1" : "0";
      rot.setAttribute("aria-pressed", on ? "true" : "false"); devPop(); fitDevice();
    });
    var bz = document.createElement("div"); bz.className = "pv-bezel"; bz.id = "pvBezel"; bz.setAttribute("aria-hidden", "true");
    var cp = document.createElement("div"); cp.className = "pv-cap"; cp.id = "pvCap"; cp.setAttribute("aria-hidden", "true");
    pane.querySelector(".pv-body").appendChild(bz); pane.querySelector(".pv-body").appendChild(cp);
    var auto = bar.querySelector("#psAuto");
    function paintAuto() { auto.setAttribute("aria-pressed", autoReload ? "true" : "false"); }
    auto.addEventListener("click", function () {
      autoReload = !autoReload; paintAuto();
      try { localStorage.setItem("auraAutoReload", autoReload ? "on" : "off"); } catch (x) { /* ignore */ }
      toast(autoReload ? "Preview reloads by itself when the site changes." : "Auto reload is off.");
    });
    paintAuto(); lastDs = ""; setDevice("desktop");
    var pick = bar.querySelector("#psPick") || document.createElement("button"), picking = false;   // the old Edit button is gone: Annotate does its job
    function setPick(onNow) {
      picking = onNow; pick.setAttribute("aria-pressed", onNow ? "true" : "false");
      try { frame.contentWindow.postMessage({ aura: "pick", on: onNow }, "*"); } catch (x) { /* ignore */ }
    }
    pick.addEventListener("click", function () {
      if (!hasProject()) { toast("Open one of your sites or apps in the preview first."); return; }
      setPick(!picking);
      if (picking) toast("Click the part of the site you want to change (Esc to cancel).");
    });
    /* ---- Code view: read and edit the site's source, Save reloads the preview ---- */
    var vPrev = bar.querySelector("#psViewPrev"), vCode = bar.querySelector("#psViewCode"), codeRel = "", codeDirty = false, codeBase = "", codeTime = null, codeSeq = 0;   // codeBase = the site the open code belongs to
    var cv = document.createElement("div"); cv.id = "pvCode"; cv.hidden = true;
    cv.innerHTML = '<div class="pc-bar"><select id="pcFile" aria-label="File"></select><span class="pc-state" id="pcState"></span><span class="ps-fill"></span><button type="button" id="pcRevert">Revert</button><button type="button" id="pcSave">Save</button></div>' +
      '<div class="pc-edit"><pre id="pcGut" aria-hidden="true"></pre><textarea id="pcText" spellcheck="false" wrap="off" aria-label="Source code"></textarea></div>';
    pane.querySelector(".pv-body").appendChild(cv);
    var pcText = cv.querySelector("#pcText"), pcGut = cv.querySelector("#pcGut"), pcState = cv.querySelector("#pcState"), pcFile = cv.querySelector("#pcFile");
    function gutter() {
      var n = pcText.value.split("\n").length, a = [];
      for (var i = 1; i <= n; i++) a.push(i);
      pcGut.textContent = a.join("\n"); pcGut.scrollTop = pcText.scrollTop;
    }
    function paintState(t) { pcState.textContent = t || (codeDirty ? "Unsaved changes" : ""); cv.classList.toggle("dirty", codeDirty); }
    function loadFile(rel) {
      if (!api || !codeBase) return;
      var base = codeBase, n = ++codeSeq;
      api.site_read(base, rel).then(function (r) {
        if (n !== codeSeq || base !== codeBase) return;
        if (!r || !r.ok) { toast((r && r.error) || "Could not open that file."); if (codeRel) pcFile.value = codeRel; return; }
        codeRel = rel; codeTime = r.mtime == null ? null : r.mtime; pcText.value = r.text; codeDirty = false; gutter(); paintState(""); pcText.scrollTop = 0;
      }).catch(noop);
    }
    function setView(code) {
      if (code && !hasProject()) { toast("Open one of your sites or apps in the preview first."); return; }
      if (code && !projectBase()) { toast("Atlas could not find this app's folder, so it cannot show the code."); return; }
      vPrev.setAttribute("aria-pressed", code ? "false" : "true"); vCode.setAttribute("aria-pressed", code ? "true" : "false");
      cv.hidden = !code; pane.classList.toggle("code-view", code);
      if (!code) return;
      if (setNote && noting) setNote(false);
      var base = projectBase();
      if (base !== codeBase) {
        if (codeDirty && codeRel && !window.confirm("You have unsaved changes in " + codeRel + " of the other site. Lose them and open this site's code?")) return;   // the old editor stays, and Save still goes to its own site
        codeBase = base; codeRel = ""; codeDirty = false; codeTime = null; codeSeq++; pcText.value = ""; pcFile.innerHTML = ""; gutter(); paintState("");
      }
      api.site_files(base).then(function (list) {
        if (base !== codeBase) return;
        pcFile.innerHTML = "";
        (list || []).forEach(function (f) { var o = document.createElement("option"); o.value = f; o.textContent = f; pcFile.appendChild(o); });
        var want = showingSite() ? (sitePage && list.indexOf(sitePage) >= 0 ? sitePage : (list.indexOf(String(lastSite.name)) >= 0 ? String(lastSite.name) : (list[0] || ""))) : (list.indexOf("src/app/page.tsx") >= 0 ? "src/app/page.tsx" : (list[0] || ""));
        if (!want) return;
        if (codeDirty && codeRel && list.indexOf(codeRel) >= 0) { pcFile.value = codeRel; return; }   // keep unsaved edits
        pcFile.value = want; loadFile(want);
        setTimeout(function () { pcText.focus(); }, 50);
      }).catch(noop);
    }
    setInterval(function () {   // another site came into the preview while its code view is open: show that site's code (never over unsaved edits)
      if (!cv.hidden && !codeDirty && projectBase() && projectBase() !== codeBase) setView(true);
    }, 700);
    function saveCode(force) {
      if (!api || !codeBase || !codeRel) return;
      var base = codeBase, rel = codeRel, text = pcText.value;
      api.site_write(base, rel, text, force === true ? null : codeTime).then(function (r) {
        if (r && r.changed) {
          if (base === codeBase && rel === codeRel && window.confirm(rel + " was changed while you were editing it. Save yours anyway? (The other version is kept as a backup.)")) saveCode(true);
          return;
        }
        if (!r || !r.ok) { toast((r && r.error) || "Could not save."); return; }
        if (base !== codeBase || rel !== codeRel) return;
        codeTime = r.mtime == null ? null : r.mtime;
        codeDirty = pcText.value !== text; paintState(codeDirty ? "" : "Saved");
        setTimeout(function () { if (!codeDirty) paintState(""); }, 1800);
        if (base !== projectBase()) return;
        if (showingSite()) showSite(lastSite, true); else if (curUrl) navigate(curUrl, false);   // reload the preview behind the editor
      }).catch(function () { toast("Could not save."); });
    }
    vPrev.addEventListener("click", function () { setView(false); });
    vCode.addEventListener("click", function () { setView(true); });
    pcFile.addEventListener("change", function () {
      if (codeDirty && !window.confirm("You have unsaved changes in " + codeRel + ". Switch file and lose them?")) { pcFile.value = codeRel; return; }
      loadFile(pcFile.value);
    });
    pcText.addEventListener("input", function () { codeDirty = true; paintState(""); gutter(); });
    pcText.addEventListener("scroll", function () { pcGut.scrollTop = pcText.scrollTop; });
    pcText.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) { e.preventDefault(); saveCode(); return; }
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault(); var a = pcText.selectionStart, b = pcText.selectionEnd;
        pcText.value = pcText.value.slice(0, a) + "  " + pcText.value.slice(b); pcText.selectionStart = pcText.selectionEnd = a + 2;
        codeDirty = true; paintState(""); gutter();
      }
    });
    cv.querySelector("#pcSave").addEventListener("click", function () { saveCode(); });
    cv.querySelector("#pcRevert").addEventListener("click", function () { if (codeRel) loadFile(codeRel); });
    var note = bar.querySelector("#psNote"), noting = false, notes = [];
    var tray = document.createElement("div"); tray.id = "pvNotes"; tray.hidden = true;
    tray.innerHTML = '<span class="pn-msg"></span><button type="button" id="pnClear">Clear</button><button type="button" id="pnSend">Send to Atlas</button>';
    pane.querySelector(".pv-body").appendChild(tray);
    function paintTray() {
      tray.hidden = !noting && !notes.length;
      tray.querySelector(".pn-msg").textContent = notes.length ? notes.length + (notes.length === 1 ? " note" : " notes") : "Click or drag on the page to annotate";
      tray.querySelector("#pnSend").disabled = !notes.length; tray.querySelector("#pnClear").disabled = !notes.length;
    }
    function curScale() {   // how much the preview shrinks or enlarges the page (so notes stay readable)
      var dv = pane.dataset.dev, v = (dv === "phone" || dv === "tablet") ? pane.style.getPropertyValue("--dev-s") : (pane.classList.contains("dsk-scaled") ? pane.style.getPropertyValue("--dsk-s") : "1");
      var n = parseFloat(v); return n > 0 ? n : 1;
    }
    function setNote(onNow) {
      if (onNow && picking) setPick(false);
      noting = onNow; note.setAttribute("aria-pressed", onNow ? "true" : "false");
      try { frame.contentWindow.postMessage({ aura: "annot", on: onNow, scale: curScale() }, "*"); } catch (x) { /* ignore */ }
      paintTray();
    }
    window.__annotScale = function () { if (noting || notes.length) { try { frame.contentWindow.postMessage({ aura: "annot-scale", scale: curScale() }, "*"); } catch (x) { /* ignore */ } } };
    window.__annotReset = function () { notes = []; noting = false; note.setAttribute("aria-pressed", "false"); paintTray(); };
    note.addEventListener("click", function () {
      if (!hasProject()) { toast("Open one of your sites or apps in the preview first."); return; }
      setNote(!noting);
      if (noting) toast("Click a part of the page, or drag to select your own area. Send to Atlas includes a screenshot.");
    });
    tray.querySelector("#pnClear").addEventListener("click", function () { try { frame.contentWindow.postMessage({ aura: "annot-clear" }, "*"); } catch (x) { /* ignore */ } notes = []; paintTray(); });
    tray.querySelector("#pnSend").addEventListener("click", function () {
      if (!notes.length) return;
      var where = projectLabel();
      var lines = notes.map(function (n) {
        if (n.region) return n.n + ". A selected area " + n.region.w + "x" + n.region.h + " px (top-left at x=" + n.region.x + ", y=" + n.region.y + " on the page; the viewport is " + n.vw + "x" + n.vh + "), around " + (n.sel ? n.sel : "the page") + (n.text ? ' "' + n.text + '"' : "") + "\n   Change: " + n.comment;
        return n.n + ". " + n.tag + (n.text ? ' "' + n.text + '"' : "") + " (CSS: " + n.sel + ")\n   Change: " + n.comment;
      });
      var msg = "Please fix these things in my website (" + where + ", page " + notes[0].page + "). Each numbered note points at one exact element or selected area on the page; the attached screenshots show each one up close, in the same order, with its numbered orange pin:\n\n" + lines.join("\n");
      var shots = [];
      function finish() {
        tray.style.visibility = "";
        try { frame.contentWindow.postMessage({ aura: "annot-clear" }, "*"); } catch (x) { /* ignore */ }
        notes = []; setNote(false);
        sendAs(msg, shots);
      }
      var r = frame.getBoundingClientRect();
      tray.style.visibility = "hidden";
      function shoot(boxes) {   // one picture per note, cropped around it (pin included); the whole page if none can be taken
        if (!api || !api.capture_region) { finish(); return; }
        var k = 0, got = 0;
        function next() {
          if (k >= boxes.length) {
            if (got || boxes.full) { finish(); return; }
            boxes = [[r.left, r.top, r.width, r.height]]; boxes.full = true; k = 0; next(); return;
          }
          var b = boxes[k++];
          api.capture_region(b[0], b[1], b[2], b[3], window.innerWidth).then(function (res) {
            if (res && res.ok) { shots.push({ media_type: res.media_type, data: res.data }); got++; }
            next();
          }).catch(next);
        }
        next();
      }
      function rectOf(k) {   // the page scrolls note k into view and says where it is now
        return new Promise(function (res) {
          function on(e) { var d = e.data || {}; if (d.aura !== "annot-rect" || d.k !== k || e.source !== frame.contentWindow) return; window.removeEventListener("message", on); clearTimeout(to); res(d); }
          var to = setTimeout(function () { window.removeEventListener("message", on); res(null); }, 1200);
          window.addEventListener("message", on);
          try { frame.contentWindow.postMessage({ aura: "annot-show", k: k }, "*"); } catch (x) { clearTimeout(to); res(null); }
        });
      }
      function boxOf(d) {
        var q = d && d.rect; if (!q) return null;
        var k = r.width / Math.max(1, d.vw || frame.clientWidth), pad = 28;   // the page may be shown smaller (desktop fit, phone, tablet)
        var x1 = Math.max(r.left, r.left + (q.x - pad) * k), y1 = Math.max(r.top, r.top + (q.y - pad) * k);
        var x2 = Math.min(r.right, r.left + (q.x + q.w + pad) * k), y2 = Math.min(r.bottom, r.top + (q.y + q.h + pad) * k);
        return (x2 - x1 >= 24 && y2 - y1 >= 24) ? [x1, y1, x2 - x1, y2 - y1] : null;
      }
      setTimeout(function () {   // let the bar disappear, then one picture per note, each scrolled into view first
        if (!api || !api.capture_region) { finish(); return; }
        var k = 0, n = Math.min(notes.length, 6), got = 0;
        function next() {
          if (k >= n) {
            try { frame.contentWindow.postMessage({ aura: "annot-restore" }, "*"); } catch (x) { /* ignore */ }
            if (got) { finish(); return; }
            shoot([]); return;   // nothing could be taken: the whole page
          }
          rectOf(k++).then(function (d) {
            var b = boxOf(d); if (!b) { next(); return; }
            api.capture_region(b[0], b[1], b[2], b[3], window.innerWidth).then(function (res) {
              if (res && res.ok) { shots.push({ media_type: res.media_type, data: res.data }); got++; }
              next();
            }).catch(next);
          });
        }
        next();
      }, 140);
    });
    window.addEventListener("message", function (e) {
      var d = e.data || {};
      if (!frame || e.source !== frame.contentWindow) return;
      if (d.aura === "annots") { notes = d.items || []; paintTray(); return; }
      if (d.aura === "annot-off") { setNote(false); return; }
      if (d.aura === "annot-pop") { tray.style.visibility = d.open ? "hidden" : ""; return; }
      if (d.aura === "page") { notes = []; noting = false; note.setAttribute("aria-pressed", "false"); paintTray(); }
      if (d.aura === "pickoff") { setPick(false); return; }
      if (d.aura === "page") {
        var pg = String(d.path || "/").replace(/^\/+/, "");
        try { pg = decodeURIComponent(pg); } catch (x) { /* keep it */ }
        if (!pg || /\/$/.test(pg)) pg += "index.html";
        sitePage = pg; paintPages(); return;
      }
      if (d.aura === "drag") { dropOn(true); setTimeout(function () { if (dragDepth <= 0) endDrag(); }, 2500); return; }
      if (d.aura !== "picked") return;
      setPick(false);
      var where = projectLabel();
      var what = d.tag + (d.text ? ' "' + d.text + '"' : "");
      addToDraft("In my website (" + where + ", page " + d.page + "), change the " + what + " (CSS: " + d.sel + "): ");
      toast("Now say what to change, then press Enter.");
    });
    bar.querySelector("#psPub").addEventListener("click", function () {
      if (!showingSite() || !lastSite || !lastSite.path) { toast("Open one of your sites in the preview first."); return; }
      var dir = String(lastSite.path).replace(/[\\/][^\\/]*$/, "");
      addToDraft("Publish my website folder " + dir + " online for free with GitHub Pages (use the gh command line tool, make a new public repository named after the site), then give me the link.");
      toast("Press Enter to put the site online (it becomes public).");
    });
  }
  /* ---------- preview: page tabs + drop a file onto the site ---------- */
  var sitePage = "", sitePages = [], pagesSeq = 0;
  function encPath(p) { return String(p).split("/").map(encodeURIComponent).join("/"); }
  function loadPages() {
    if (!api || !api.site_pages || !lastSite) return;
    var cur = lastSite, seq = ++pagesSeq;
    api.site_pages(cur.path).then(function (l) {
      if (seq !== pagesSeq || lastSite !== cur) return;
      sitePages = l || []; paintPages();
    }).catch(noop);
  }
  function paintPages() {
    var el = $("pvPages"); if (!el) return;
    var on = !!showingSite() && sitePages.length > 1;
    el.hidden = !on;
    if (!on) return;
    var active = (sitePage || (lastSite && lastSite.name) || "").toLowerCase();
    var key = sitePages.join("|") + "#" + !!(api && api.delete_site_page);
    if (el.dataset.key === key && el.querySelector(".pv-pg")) { markPage(active); return; }   // same pages: just move the underline
    el.dataset.key = key;
    el.textContent = "";
    if (!pvInd) {
      pvInd = document.createElement("span"); pvInd.className = "pv-ind"; pvInd.setAttribute("aria-hidden", "true");
      if (window.ResizeObserver) new ResizeObserver(function () { moveInd(false); }).observe(el);   // pane resized or shown again
    }
    el.appendChild(pvInd);
    sitePages.forEach(function (p) {
      var b = document.createElement("button"); b.type = "button"; b.className = "pv-page"; b.setAttribute("role", "tab");
      b.textContent = p.replace(/\.html?$/i, "").replace(/(^|\/)index$/i, "$1").replace(/\/$/, "") || "Home";
      b.title = p;
      var isOn = p.toLowerCase() === active;
      b.classList.toggle("on", isOn); b.setAttribute("aria-selected", isOn ? "true" : "false");
      b.addEventListener("click", function () {
        if (!lastSite) return;
        sitePage = p; markPage(p);
        navigate(siteBase() + encPath(p) + "?t=" + Date.now());
      });
      var wrap = document.createElement("span"); wrap.className = "pv-pg" + (isOn ? " on" : ""); wrap.dataset.p = p;
      wrap.appendChild(b);
      if (api && api.delete_site_page) {
        var x = document.createElement("button"); x.type = "button"; x.className = "pv-x"; x.title = "Delete this page"; x.setAttribute("aria-label", "Delete " + b.textContent);
        x.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6"/></svg>';
        x.addEventListener("click", function (e) { e.stopPropagation(); deletePage(p, b.textContent); });
        wrap.appendChild(x);
      }
      el.appendChild(wrap);
    });
    moveInd(false);
  }
  var pvInd = null;
  function markPage(p) {   // switch the active tab in place (no rebuild), the underline slides over
    var el = $("pvPages"); if (!el) return;
    Array.prototype.forEach.call(el.querySelectorAll(".pv-pg"), function (w) {
      var on = w.dataset.p.toLowerCase() === String(p).toLowerCase(), b = w.querySelector(".pv-page");
      w.classList.toggle("on", on); b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false");
    });
    moveInd(true);
  }
  function moveInd(animate) {
    var el = $("pvPages"), w = el && el.querySelector(".pv-pg.on"), b = w && w.querySelector(".pv-page");
    if (!pvInd) return;
    if (!b) { pvInd.style.opacity = "0"; return; }
    var cs = getComputedStyle(b), pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0;
    var x = w.offsetLeft + pl, wd = Math.max(8, b.offsetWidth - pl - pr);
    if (!animate) pvInd.style.transition = "none";
    pvInd.style.opacity = "1"; pvInd.style.width = wd + "px"; pvInd.style.transform = "translateX(" + x + "px)";
    if (!animate) { void pvInd.offsetWidth; pvInd.style.transition = ""; }
  }
  function collapseTab(p, done) {   // the deleted tab shrinks away and the others glide over
    var el = $("pvPages"), w = null;
    if (el) Array.prototype.forEach.call(el.querySelectorAll(".pv-pg"), function (x) { if (x.dataset.p === p) w = x; });
    if (!w || (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches)) { done(); return; }
    w.style.width = w.offsetWidth + "px"; void w.offsetWidth;
    w.classList.add("gone");
    var fin = false, end = function () { if (fin) return; fin = true; done(); };
    w.addEventListener("transitionend", function (e) { if (e.propertyName === "width") end(); });
    setTimeout(end, 220);
  }
  function deletePage(p, label) {
    var site = lastSite; if (!site || !api) return;
    askConfirm({ title: "Delete \u201c" + label + "\u201d?", text: p + " goes to the Recycle Bin, so you can still get it back.", ok: "Delete", danger: true })
      .then(function (yes) {
        if (!yes) return;
        return api.delete_site_page(site.path, p).then(function (r) {
          if (!r || !r.ok) { toast((r && r.status) || "Could not delete that page."); return; }
          toast(r.status);
          var shown = (sitePage || site.name || "").toLowerCase();
          sitePages = r.pages || [];
          collapseTab(p, function () {
            if (shown !== p.toLowerCase()) { paintPages(); return; }
            sitePage = "";
            if (!r.next) { sitePages = []; paintPages(); return; }
            api.open_site(r.next).then(function (o) { if (o && o.found) showSite(o, true); else paintPages(); }).catch(noop);
          });
        });
      }).catch(noop);
  }
  function dropOn(on) { pane.classList.toggle("drop-on", !!on && paneOpen() && !!showingSite() && !ovOn); }
  function siteDrop(files) {
    var site = lastSite;
    if (!api || !api.add_to_site || !site || !showingSite()) { addFiles(files); return; }
    var all = Array.prototype.slice.call(files || [], 0, 10), done = [];
    var items = all.filter(function (f) { return f.size <= 300 * 1024 * 1024; });
    if (items.length < all.length) toast("Skipped files over 300 MB.");
    if (!items.length) return;
    toast(items.length === 1 ? "Adding the file to your site..." : "Adding " + items.length + " files to your site...");
    function finish() {
      if (!done.length) return;
      var one = done.length === 1;
      putInInput("I added " + done.map(function (r) { return r.rel; }).join(", ") + " to my website folder (" + done[0].folder + "). Put " +
        (one ? "it" : "them") + " into the site where " + (one ? "it fits" : "they fit") + " best");
      toast("Added to the site. Say where it should go, or just press Enter.");
    }
    function next(i) {
      if (i >= items.length) { finish(); return; }
      var f = items[i], rd = new FileReader();
      rd.onload = function () {
        var s = String(rd.result);
        api.add_to_site(site.path, f.name, s.slice(s.indexOf(",") + 1)).then(function (r) {
          if (r && r.ok) done.push(r); else toast((r && r.status) || "Could not add " + f.name + ".");
        }).catch(noop).then(function () { next(i + 1); });
      };
      rd.onerror = function () { toast("Could not read " + f.name + "."); next(i + 1); };
      rd.readAsDataURL(f);
    }
    next(0);
  }
  function syncSiteBar() {
    paintPages();
    if (window.paintTabs) window.paintTabs();
    var on = !!showingSite(), local = !on && isLocalUrl(curUrl); // local = an app running on this PC
    pane.classList.toggle("is-site", on || local);
    pane.classList.toggle("is-app", local);
    fitDevice();
    if (local && $("psName")) { $("psName").textContent = curUrl.replace(/^https?:\/\//i, "").split(/[\/?#]/)[0]; $("psName").title = curUrl; }
    var n = $("psName");
    if (on && n && lastSite && lastSite.path) {
      var parts = String(lastSite.path).split(/[\\/]/);
      n.textContent = parts.slice(-2).join("/"); n.title = lastSite.path;
    }
  }
  buildSiteBar();

  /* ---------- one compact toolbar (like Hermes): back, forward, reload, address, Preview/Code, Annotate, ... ---------- */
  (function compactBar() {
    var bar = pane.querySelector(".pv-bar"), addr = $("pvAddr");
    var wrap = document.createElement("div"); wrap.className = "pv-addrw";
    addr.parentNode.insertBefore(wrap, addr); wrap.appendChild(addr);
    var cp = document.createElement("button"); cp.type = "button"; cp.className = "pv-copy"; cp.title = "Copy address"; cp.setAttribute("aria-label", "Copy address");
    cp.innerHTML = ICON_COPY; wrap.appendChild(cp);
    cp.addEventListener("click", function () { copyAddr(); cp.innerHTML = ICON_OK; setTimeout(function () { cp.innerHTML = ICON_COPY; }, 1400); });
    bar.appendChild(pane.querySelector(".pv-site .ps-view"));
    var note = $("psNote"); note.querySelector("span").remove(); note.title = "Annotate"; note.setAttribute("aria-label", "Annotate"); bar.appendChild(note);
    var more = document.createElement("button"); more.type = "button"; more.id = "pvMore"; more.title = "More"; more.setAttribute("aria-label", "More"); more.setAttribute("aria-haspopup", "menu");
    more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/></svg><i class="pv-dot" hidden></i>';
    bar.appendChild(more);
    more.addEventListener("click", function (e) { e.stopPropagation(); moreMenu(e.detail === 0); });   // focus the first item only for keyboard users
    /* phone / tablet: only after you pick them in the menu; a small floating bar to rotate or go back */
    var db = document.createElement("div"); db.id = "pvDevBar"; db.setAttribute("role", "toolbar"); db.setAttribute("aria-label", "Screen size");
    db.innerHTML = '<div class="pdb-seg"><button type="button" data-dev="phone">Phone</button><button type="button" data-dev="tablet">Tablet</button></div>' +
      '<span class="pdb-size" id="pdbSize"></span>' +
      '<button type="button" class="pdb-ic" id="pdbRot" title="Rotate" aria-label="Rotate"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v4.5h-4.5"/></svg></button>' +
      '<button type="button" class="pdb-ic" id="pdbX" title="Back to full size" aria-label="Back to full size"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg></button>';
    pane.querySelector(".pv-body").appendChild(db);
    [].forEach.call(db.querySelectorAll(".pdb-seg button"), function (b) { b.addEventListener("click", function () { setDevice(b.dataset.dev); }); });
    db.querySelector("#pdbRot").addEventListener("click", function () { $("psRot").click(); });
    db.querySelector("#pdbX").addEventListener("click", function () { setDevice("desktop"); });
    /* console of the previewed page */
    var con = document.createElement("div"); con.id = "pvCon"; con.hidden = true;
    con.innerHTML = '<div class="pcn-bar"><b>Console</b><span class="pcn-n" id="pcnN"></span><span class="ps-fill"></span><button type="button" id="pcnClear">Clear</button>' +
      '<button type="button" class="pdb-ic" id="pcnX" title="Close console" aria-label="Close console"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg></button></div><div class="pcn-list" id="pcnList" role="log"></div>';
    pane.appendChild(con);
    var logs = [];
    function paintCon() {
      var list = $("pcnList"); list.innerHTML = "";
      if (!logs.length) { var e = document.createElement("div"); e.className = "pcn-empty"; e.textContent = isLocalUrl(curUrl) || showingSite() ? "No messages yet." : "The console shows messages from your own sites and apps."; list.appendChild(e); }
      logs.forEach(function (l) { var r = document.createElement("div"); r.className = "pcn-row " + l.lv; r.textContent = l.msg; list.appendChild(r); });
      list.scrollTop = list.scrollHeight;
      var errs = logs.filter(function (l) { return l.lv === "error"; }).length;
      $("pcnN").textContent = errs ? errs + (errs === 1 ? " error" : " errors") : "";
      more.querySelector(".pv-dot").hidden = !errs || !con.hidden;
    }
    window.addEventListener("message", function (e) {
      var d = e.data || {}; if (d.aura !== "console" || e.source !== frame.contentWindow) return;
      logs.push({ lv: String(d.lv || "log"), msg: String(d.msg || "") }); if (logs.length > 300) logs.shift();
      if (!con.hidden || d.lv === "error") paintCon();
    });
    $("pcnClear").addEventListener("click", function () { logs = []; paintCon(); });
    $("pcnX").addEventListener("click", function () { con.hidden = true; pane.classList.remove("con-open"); paintCon(); });
    window.__pvConsole = function () { con.hidden = !con.hidden; pane.classList.toggle("con-open", !con.hidden); paintCon(); };
    window.__pvConsoleReset = function () { logs = []; if (!con.hidden) paintCon(); else more.querySelector(".pv-dot").hidden = true; };
  })();
  function copyAddr() { var u = curUrl ? cleanUrl(curUrl) : ""; if (!u) { toast("No page open."); return; } copyText(u).then(function () { toast("Address copied."); }); }
  function closeMore() { var m = $("pvMoreMenu"); if (m) m.remove(); }
  function moreMenu(byKeyboard) {
    if ($("pvMoreMenu")) { closeMore(); return; }
    var btn = $("pvMore"), m = document.createElement("div"); m.id = "pvMoreMenu"; m.className = "mode-pop pv-more"; m.setAttribute("role", "menu");
    function item(icon, label, fn, on, cls) {
      var b = document.createElement("button"); b.type = "button"; b.className = "mode-opt" + (cls ? " " + cls : ""); b.setAttribute("role", on === undefined ? "menuitem" : "menuitemradio");
      if (on !== undefined) b.setAttribute("aria-checked", on ? "true" : "false");
      b.innerHTML = icon + "<span></span>" + (on ? CHECK : ""); b.querySelector("span").textContent = label;
      b.addEventListener("click", function (e) { e.stopPropagation(); closeMore(); fn(); }); m.appendChild(b);
    }
    function sep(label) { var h = document.createElement("div"); h.className = "pm-h"; h.textContent = label; m.appendChild(h); }
    var I = {
      desk: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 17v3"/></svg>',
      tab: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M11 18h2"/></svg>',
      ph: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7.5" y="3" width="9" height="18" rx="2"/><path d="M11 18h2"/></svg>',
      con: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6l6 6-6 6M12 18h8"/></svg>',
      copy: ICON_COPY,
      auto: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
      win: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4zM4 9h16"/></svg>',
      ext: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5H5V6h5"/></svg>'
    };
    var site = pane.classList.contains("is-site"), dev = pane.dataset.dev || "desktop";
    if (site) {
      sep("Screen size");
      item(I.desk, "Desktop", function () { setDevice("desktop"); }, dev === "desktop");
      item(I.tab, "Tablet", function () { setDevice("tablet"); }, dev === "tablet");
      item(I.ph, "Phone", function () { setDevice("phone"); }, dev === "phone");
      sep("Page");
    }
    var pv = pane.querySelector(".pv-bar .ps-view");
    if (site && pv && !pv.offsetParent) {   // narrow panel: Preview / Code live here instead of in the bar
      var codeOn = $("psViewCode").getAttribute("aria-pressed") === "true";
      item('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/></svg>', codeOn ? "Show the page" : "Show the code", function () { $(codeOn ? "psViewPrev" : "psViewCode").click(); });
    }
    item(I.con, $("pvCon").hidden ? "Show console" : "Hide console", function () { window.__pvConsole(); });
    item(I.copy, "Copy address", copyAddr);
    if (site) item(I.auto, "Reload when files change", function () { $("psAuto").click(); }, autoReload);
    item(I.win, "Open in a window", function () { $("pvWin").click(); });
    item(I.ext, "Open in my browser", function () { $("pvOpen").click(); });
    var r = btn.getBoundingClientRect(), pr = pane.getBoundingClientRect();
    m.style.position = "absolute"; m.style.top = (r.bottom - pr.top + 6) + "px"; m.style.right = Math.max(8, pr.right - r.right) + "px"; m.style.left = "auto"; m.style.zIndex = "90";
    pane.appendChild(m); var f = m.querySelector(".mode-opt"); if (f && byKeyboard) f.focus();
  }
  document.addEventListener("click", function (e) { var m = $("pvMoreMenu"); if (m && !m.contains(e.target)) closeMore(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeMore(); });
  function refreshShownSite(always) { /* reloads THIS site when any of its files (html/css/js/pictures) changed */
    if ((!autoReload && !always) || !api || !paneOpen() || !showingSite() || document.hidden) return;
    var cur = lastSite;
    api.site_stamp(cur.path).then(function (s) {
      if (!s || !s.stamp || lastSite !== cur || s.stamp === siteVer(cur)) return;
      var r = {}; for (var k in cur) r[k] = cur[k];
      r.stamp = s.stamp; r.settled = s.settled;
      showSite(r);
    }).catch(noop);
  }
  setInterval(function () { if (!siteCheckBusy) refreshShownSite(false); }, 2000);

  $("pvBack").addEventListener("click", function () { if (hpos > 0) { hpos--; navigate(hist[hpos], false); } });
  $("pvFwd").addEventListener("click", function () { if (hpos < hist.length - 1) { hpos++; navigate(hist[hpos], false); } });
  $("pvReload").addEventListener("click", function () { if (showingSite()) showSite(lastSite, true); else if (curUrl) navigate(curUrl, false); });
  $("pvHome").addEventListener("click", function () { navigate(HOME); });
  $("pvAddr").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); goText(this.value); } });
  $("pvAddr").addEventListener("focus", function () { this.select(); });
  $("pvWin").addEventListener("click", function () { if (api) api.open_browser_window(curUrl ? cleanUrl(curUrl) : HOME).catch(noop); });
  $("pvOpen").addEventListener("click", function () {
    if (!api || !curUrl) return;
    (isLocalUrl(curUrl) && lastSite ? api.open_external(lastSite.path) : api.open_url(cleanUrl(curUrl))).catch(noop);
  });
  $("pvBlockWin").addEventListener("click", function () { if (api && curUrl) api.open_browser_window(cleanUrl(curUrl)).catch(noop); });
  $("pvBlockExt").addEventListener("click", function () { if (api && curUrl) api.open_url(cleanUrl(curUrl)).catch(noop); });
  if ($("pvNewest")) $("pvNewest").addEventListener("click", newestSite);
  $("pvClose").addEventListener("click", closeBrowser);
  $("pvTab").addEventListener("click", openBrowser);
  $("paneToggle").addEventListener("click", function () { if (paneOpen()) closeBrowser(); else openBrowser(); });
  /* ---------- browser start page: search, your websites, quick links ---------- */
  function ago(t) {
    var m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60));
    return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago";
  }
  var prevAll = [], prevShowAll = false;
  function paintPreviews() {
    var sec = $("ncPrevSec"), box = $("ncPrev"); if (!sec) return;
    var q = ($("ncInput").value || "").trim().toLowerCase();
    var list = prevAll.filter(function (p) { return !q || (p.title + " " + (p.sub || "") + " " + (p.url || p.path || "")).toLowerCase().indexOf(q) >= 0; });
    var cap = q || prevShowAll ? 12 : 5, more = list.length > cap;
    sec.hidden = !prevAll.length || (!!q && !list.length);
    $("ncPrevT").textContent = q ? "Matching previews" : "Recent previews";
    $("ncPrevMore").hidden = !more || !!q; $("ncPrevMore").textContent = prevShowAll ? "Show less" : "Show all";
    box.innerHTML = "";
    list.slice(0, cap).forEach(function (p) {
      var b = document.createElement("button"); b.type = "button"; b.className = "ns-prow"; b.setAttribute("role", "listitem"); b.title = p.url || p.path || "";
      var ic = document.createElement("i"); ic.className = p.kind === "url" ? "url" : "site"; ic.setAttribute("aria-hidden", "true");
      ic.innerHTML = p.kind === "url" ? '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3.2 3.4 3.2 13.6 0 17M12 3.5c-3.2 3.4-3.2 13.6 0 17"/></svg>' : '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M3.5 9h17"/></svg>';
      var t = document.createElement("span"); t.className = "pr-t";
      var n = document.createElement("b"); n.textContent = p.title; var d = document.createElement("small"); d.textContent = (p.sub || "") + (p.t ? " \u00b7 " + ago(p.t) : "");
      t.appendChild(n); t.appendChild(d);
      b.appendChild(ic); b.appendChild(t);
      if (p.kind === "url") { var st = document.createElement("em"); st.className = "pr-st" + (p.alive ? " on" : ""); st.textContent = p.alive ? "running" : "stopped"; b.appendChild(st); }
      b.addEventListener("click", function () {
        if (p.kind === "url") { navigate(p.url, true); return; }
        api.open_site(p.path).then(function (r) { if (r && r.found) showSite(r, true); else toast("That website is not available any more."); }).catch(noop);
      });
      box.appendChild(b);
    });
  }
  function loadPreviews() {
    if (!api || !api.recent_previews || !$("ncPrevSec")) return;
    api.recent_previews(12).then(function (l) { prevAll = l || []; paintPreviews(); }).catch(noop);
  }
  function loadStartSites() {
    loadPreviews();
    var sec = $("nsSitesSec"), box = $("nsSites");
    if (sec && api && api.recent_sites) api.recent_sites(6).then(function (list) {
      box.innerHTML = ""; sec.hidden = !list || !list.length;
      (list || []).forEach(function (st) {
        var b = document.createElement("button"); b.type = "button"; b.className = "ns-site"; b.title = st.path;
        var th = document.createElement("div"); th.className = "ns-thumb";
        var t = document.createElement("span"); var n = document.createElement("b"); n.textContent = st.title; var d = document.createElement("small"); d.textContent = ago(st.t);
        t.appendChild(n); t.appendChild(d); b.appendChild(th); b.appendChild(t);
        function open() { return api.open_site(st.path).then(function (r) { if (r && r.found) return r; toast("That website is not available any more."); return null; }); }
        b.addEventListener("click", function () { open().then(function (r) { if (r) showSite(r, true); }).catch(noop); });
        box.appendChild(b);
        api.open_site(st.path).then(function (r) {   // a live, scaled-down picture of the site
          if (!r || !r.found) return;
          var f = document.createElement("iframe"); f.src = r.url; f.tabIndex = -1; f.setAttribute("aria-hidden", "true"); f.setAttribute("sandbox", "allow-scripts allow-same-origin"); f.loading = "lazy";
          th.appendChild(f);
          var fit = function () { var w = th.clientWidth || 200; th.style.setProperty("--s", String(w / 1280)); };
          fit(); requestAnimationFrame(fit); setTimeout(fit, 300);
        }).catch(noop);
      });
    }).catch(noop);
    paintRecent();
  }
  var VISITED_KEY = "auraVisited";
  function getVisited() { try { return JSON.parse(localStorage.getItem(VISITED_KEY) || "[]") || []; } catch (e) { return []; } }
  function noteVisit(u) {
    if (!u || isLocalUrl(u) || !/^https?:/i.test(u)) return;
    var host = String(u).replace(/^https?:\/\//i, "").split(/[\/?#]/)[0].replace(/^www\./, "");
    var list = getVisited().filter(function (v) { return v.u !== u && v.h !== host; });
    list.unshift({ u: u, h: host }); list = list.slice(0, 8);
    try { localStorage.setItem(VISITED_KEY, JSON.stringify(list)); } catch (e) {}
  }
  function paintRecent() {
    var sec = $("nsRecentSec"), box = $("nsRecent"); if (!sec) return;
    var list = getVisited(); box.innerHTML = ""; sec.hidden = !list.length;
    list.forEach(function (v) {
      var b = document.createElement("button"); b.type = "button"; b.className = "ns-rec"; b.title = v.u;
      var im = document.createElement("img"); im.alt = ""; im.width = 18; im.height = 18; im.src = "https://www.google.com/s2/favicons?domain=" + encodeURIComponent(v.h) + "&sz=64";
      im.addEventListener("error", function () { im.style.visibility = "hidden"; });
      var sp = document.createElement("span"); sp.textContent = v.h;
      b.appendChild(im); b.appendChild(sp); b.addEventListener("click", function () { navigate(v.u, true); }); box.appendChild(b);
    });
  }
  window.noteVisit = noteVisit;
  (function initStart() {
    var f = $("nsForm"); if (!f) return;
    $("ncInput").addEventListener("input", paintPreviews);
    $("ncPrevMore").addEventListener("click", function () { prevShowAll = !prevShowAll; paintPreviews(); });
    $("ncForm").addEventListener("submit", function (e) { e.preventDefault(); var v = $("ncInput").value.trim(); if (v) { $("ncInput").value = ""; paintPreviews(); goText(v); } });
    f.addEventListener("submit", function (e) { e.preventDefault(); var v = $("nsInput").value.trim(); if (v) { $("nsInput").value = ""; goText(v); } });
    Array.prototype.forEach.call(document.querySelectorAll(".ns-grp button"), function (b) {
      b.addEventListener("click", function () { goText(b.getAttribute("data-url")); });
      var im = b.querySelector("img"); if (im) im.addEventListener("error", function () { im.style.visibility = "hidden"; });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".ns-idea"), function (b) {
      b.addEventListener("click", function () {
        input.value = b.getAttribute("data-prompt"); input.dispatchEvent(new Event("input")); focusInput();
        try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
        toast("Added to the message box. Finish it, then press Enter.");
      });
    });
    $("nsClear").addEventListener("click", function () { try { localStorage.removeItem(VISITED_KEY); } catch (e) {} paintRecent(); });
  })();

  /* ---------- workspace tabs: several tabs, each a Browser, Files or Terminal (like a browser's tabs) ---------- */
  var pfPath = "", pfParent = "", tabs = [], activeTab = null, tabSeq = 0, ptTimer = 0;
  function fmtSize(n) { return n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB" : (n / 1073741824).toFixed(1) + " GB"; }
  var FILE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  var DIR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  function joinPath(dir, name) { return dir.replace(/[\\\/]+$/, "") + "\\" + name; }
  function loadFiles(path) {
    if (!api || !api.files_list) return;
    var list = $("pfList");
    api.files_list(path || "").then(function (r) {
      if (!r) return;
      pfPath = r.path || ""; pfParent = r.parent || "";
      if (activeTab && activeTab.kind === "files") activeTab.path = pfPath;
      $("pfPath").textContent = r.name || r.path; $("pfPath").title = r.path;
      $("pfUp").disabled = !pfParent;
      list.innerHTML = "";
      if (r.error) { var er = document.createElement("div"); er.className = "pf-empty is-error"; er.textContent = r.error; list.appendChild(er); return; }
      if (!r.entries || !r.entries.length) { list.innerHTML = '<div class="pf-empty">This folder is empty.</div>'; return; }
      r.entries.forEach(function (e) {
        var row = document.createElement("button"); row.type = "button"; row.className = "pf-row" + (e.dir ? " dir" : ""); row.setAttribute("role", "listitem");
        var nm = document.createElement("span"); nm.className = "pf-name"; nm.textContent = e.name;
        var sz = document.createElement("span"); sz.className = "pf-size"; sz.textContent = e.dir ? "" : fmtSize(e.size);
        row.innerHTML = e.dir ? DIR_ICON : FILE_ICON;
        row.appendChild(nm); row.appendChild(sz);
        row.title = e.dir ? "Open folder" : "Open file";
        row.addEventListener("click", function () {
          var full = joinPath(pfPath, e.name);
          if (e.dir) { loadFiles(full); return; }
          api.file_open(full).then(function (o) {
            if (o && o.status === "show" && o.url) { openKind("browser"); navigate(o.url, true); }
            else if (o && o.status) toast(o.status);
          }).catch(noop);
        });
        row.addEventListener("contextmenu", function (ev) { ev.preventDefault(); api.file_reveal(joinPath(pfPath, e.name)).catch(noop); });
        list.appendChild(row);
      });
      list.scrollTop = 0;
    }).catch(function () { list.innerHTML = '<div class="pf-empty is-error">Could not open this folder.</div>'; });
  }
  var TAB_ICON = {
    browser: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3.2 3.4 3.2 13.6 0 17M12 3.5c-3.2 3.4-3.2 13.6 0 17"/></svg>',
    files: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    term: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6l6 6-6 6M12 18h8"/></svg>',
    preview: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M3.5 9h17"/></svg>',
    overview: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
    "new": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
  };
  function mkTab(kind) {
    return { id: ++tabSeq, kind: kind, title: "", url: "", hist: [], hpos: -1, site: null, sitePage: "", devRoot: "", path: "", term: null, fit: null, host: null, started: false, n: 0 };
  }
  function blankBrowser() {
    hist = []; hpos = -1; lastSite = null; sitePage = ""; devRoot = ""; curUrl = ""; navSeq++;
    $("pvAddr").value = ""; setLoading(false); ovHide();
    frame.hidden = true; try { frame.src = "about:blank"; } catch (x) { /* ignore */ }
    $("pvBlocked").hidden = true; $("pvStart").hidden = false;
    syncSiteBar(); updNav();
  }
  function saveBrowser(t) { t.url = curUrl; t.hist = hist; t.hpos = hpos; t.site = lastSite; t.sitePage = sitePage; t.devRoot = devRoot; }
  function liveTitle(t) {
    if (t.kind === "new") return "Overview";
    if (t.kind === "preview") return "Preview";
    if (t.kind === "files") return "Files";
    if (t.kind === "term") return "Terminal" + (t.n > 1 ? " " + t.n : "");
    var u = t === activeTab ? curUrl : t.url, site = t === activeTab ? lastSite : t.site;
    if (!u) return "Browser";
    if (site && u.indexOf(String(site.url).replace(/[^\/]*$/, "")) === 0) { var parts = String(site.path).split(/[\\\/]/); return parts.slice(-2, -1)[0] || "Preview"; }
    return String(u).replace(/^https?:\/\//i, "").replace(/^www\./, "").split(/[\/?#]/)[0] || "Browser";
  }
  var dragTab = null;
  function paintTabs() {
    var el = $("pvTabs"); if (!el) return;
    el.innerHTML = "";
    var home = tabs.filter(function (t) { return t.kind === "new"; })[0] || mkTab("new");   // Overview is not a tab: always there, first, can't be closed
    tabs = [home].concat(tabs.filter(function (t) { return t.kind !== "new"; }));
    tabs.forEach(function (t) {
      t.title = liveTitle(t);
      var d = document.createElement("div"); d.className = "pv-tabbtn" + (t === activeTab ? " on" : ""); d.setAttribute("role", "tab"); d.tabIndex = 0;
      d.setAttribute("aria-selected", t === activeTab ? "true" : "false"); d.dataset.id = t.id; d.title = t.title;
      d.innerHTML = TAB_ICON[t.kind === "new" ? "overview" : t.kind];
      var sp = document.createElement("span"); sp.className = "pt-title"; sp.textContent = t.title; d.appendChild(sp);
      if (t.kind === "new") {
        d.classList.add("home"); d.setAttribute("aria-label", "Overview");
        d.addEventListener("click", function () { if (t !== activeTab) activate(t); });
        d.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (t !== activeTab) activate(t); } });
        el.appendChild(d); return;
      }
      var x = document.createElement("button"); x.type = "button"; x.className = "pv-x"; x.tabIndex = -1; x.setAttribute("aria-label", "Close tab"); x.title = "Close tab";
      x.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';
      x.addEventListener("click", function (e) { e.stopPropagation(); closeTab(t); });
      d.appendChild(x);
      d.draggable = true;   // drag a tab left or right to move it
      d.addEventListener("dragstart", function (e) { dragTab = t; try { e.dataTransfer.setData("text/plain", "tab"); e.dataTransfer.effectAllowed = "move"; } catch (x) { /* ignore */ } d.classList.add("dragging"); });
      d.addEventListener("dragend", function () { dragTab = null; el.querySelectorAll(".dragging,.drop-before,.drop-after").forEach(function (n) { n.classList.remove("dragging", "drop-before", "drop-after"); }); });
      d.addEventListener("dragover", function (e) {
        if (!dragTab || dragTab === t) return;
        e.preventDefault(); var rc = d.getBoundingClientRect(), before = e.clientX < rc.left + rc.width / 2;
        d.classList.toggle("drop-before", before); d.classList.toggle("drop-after", !before);
      });
      d.addEventListener("dragleave", function () { d.classList.remove("drop-before", "drop-after"); });
      d.addEventListener("drop", function (e) {
        if (!dragTab || dragTab === t) return;
        e.preventDefault(); var rc = d.getBoundingClientRect(), before = e.clientX < rc.left + rc.width / 2;
        tabs.splice(tabs.indexOf(dragTab), 1);
        var at = tabs.indexOf(t) + (before ? 0 : 1); tabs.splice(at, 0, dragTab); dragTab = null; paintTabs();
      });
      d.addEventListener("click", function () { if (t !== activeTab) activate(t); });
      d.addEventListener("auxclick", function (e) { if (e.button === 1) { e.preventDefault(); closeTab(t); } });
      d.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (t !== activeTab) activate(t); } });
      el.appendChild(d);
    });
    if (activeTab && activeTab.kind === "new") paintOverview();
    var on = el.querySelector(".pv-tabbtn.on"); if (on && on.scrollIntoView) { try { on.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (x) { /* ignore */ } }
  }
  var PLUS_ITEMS = [["preview", "Preview", "preview"], ["browser", "Browser", "browser"], ["term", "Terminal", "term"], ["files", "Files", "files"]];
  function closePlus() { var m = $("pvPlusMenu"); if (m) m.remove(); var b = $("pvNewTab"); if (b) b.setAttribute("aria-expanded", "false"); }
  function plusMenu(btn) {   // the + button: Preview, Browser, Terminal, Files
    if ($("pvPlusMenu")) { closePlus(); return; }
    var m = document.createElement("div"); m.id = "pvPlusMenu"; m.className = "mode-pop"; m.setAttribute("role", "menu");
    PLUS_ITEMS.forEach(function (it) {
      var b = document.createElement("button"); b.type = "button"; b.className = "mode-opt"; b.setAttribute("role", "menuitem");
      b.innerHTML = TAB_ICON[it[2]] + "<span></span>"; b.querySelector("span").textContent = it[1];
      b.addEventListener("click", function (e) { e.stopPropagation(); closePlus(); newTab(it[0]); });
      m.appendChild(b);
    });
    var r = btn.getBoundingClientRect(), pr = pane.getBoundingClientRect();
    m.style.position = "absolute"; m.style.top = (r.bottom - pr.top + 6) + "px"; m.style.left = Math.max(8, Math.min(r.left - pr.left, pr.width - 190)) + "px"; m.style.right = "auto"; m.style.zIndex = "90"; m.hidden = false;
    pane.appendChild(m); btn.setAttribute("aria-expanded", "true");
    var f = m.querySelector(".mode-opt"); if (f) f.focus();
  }
  $("pvNewTab").addEventListener("click", function (e) { e.stopPropagation(); plusMenu($("pvNewTab")); });
  document.addEventListener("click", function (e) { var m = $("pvPlusMenu"); if (m && !m.contains(e.target)) closePlus(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && $("pvPlusMenu")) { closePlus(); } });
  function showPanels() {
    var k = activeTab ? activeTab.kind : "new";
    var ht = $("pvTitle"); if (ht) ht.textContent = k === "new" ? "Overview" : k === "preview" ? "Preview" : k === "files" ? "Files" : k === "term" ? "Terminal" : "Browser";
    pane.dataset.tab = k === "new" ? "choose" : k;
    $("pvFiles").hidden = k !== "files"; $("pvTerm").hidden = k !== "term"; $("pvChoose").hidden = k !== "new"; $("pvPrevPage").hidden = k !== "preview";
  }
  function siteKey(u) {   // the same site, whatever the page, cache-buster or localhost/127.0.0.1 spelling
    try {
      var x = new URL(String(u));
      if (/^(localhost|127\.0\.0\.1)$|\.localhost$/i.test(x.hostname)) return "local:" + x.port;
      return (x.origin + x.pathname).replace(/\/+$/, "").toLowerCase();
    } catch (e) { return String(u || ""); }
  }
  function openInPane(u) {   // show an address in a Browser tab: the tab already showing that site is reused, else a new one
    var key = siteKey(u);
    var ex = (activeTab && activeTab.kind === "browser" && siteKey(curUrl) === key) ? activeTab
      : tabs.filter(function (t) { return t.kind === "browser" && siteKey(t === activeTab ? curUrl : t.url) === key; })[0];
    setPaneOpen(true);
    if (ex) { if (ex !== activeTab) activate(ex); navigate(u, false); return; }
    if (activeTab && activeTab.kind === "preview") convertTab(activeTab, "browser"); else newTab("browser");
    navigate(u, true);
  }
  function loadProjects() {
    var sec = $("ovProjSec"), box = $("ovProj"); if (!sec || !api || !api.my_projects) return;
    api.my_projects(8).then(function (list) {
      box.innerHTML = ""; sec.hidden = !list || !list.length;
      (list || []).forEach(function (p) {
        var b = document.createElement("button"); b.type = "button"; b.className = "ns-prow"; b.setAttribute("role", "listitem"); b.title = p.path;
        var ic = document.createElement("i"); ic.innerHTML = p.kind === "app" ? TAB_ICON.browser : TAB_ICON.preview;
        var t = document.createElement("span"); t.className = "pr-t";
        var n = document.createElement("b"); n.textContent = p.name; var d = document.createElement("small"); d.textContent = p.sub + (p.t ? " \u00b7 " + ago(p.t) : "");
        t.appendChild(n); t.appendChild(d); b.appendChild(ic); b.appendChild(t);
        if (p.kind === "app") { var st = document.createElement("em"); st.className = "pr-st" + (p.running ? " on" : ""); st.textContent = p.running ? "running" : "stopped"; b.appendChild(st); }
        b.addEventListener("click", function () {
          if (p.kind === "app" && p.running) { openInPane(p.url); return; }
          if (p.kind === "app") {   // not running: ask Atlas to start it and show it
            sendAs("Start my project " + p.name + " (" + p.path + ") with its dev server in the background and show it in the Atlas preview panel."); return;
          }
          api.open_site(p.path + "\\index.html").then(function (r) { if (r && r.found) { newTab("browser"); showSite(r, true); } else toast("That website is not available any more."); }).catch(noop);
        });
        box.appendChild(b);
      });
    }).catch(noop);
  }
  function paintOverview() {   // the Overview page: what you can open, and the tabs that are open
    var sec = $("ovTabsSec"), box = $("ovTabs"); if (!sec) return;
    box.innerHTML = "";
    var others = tabs.filter(function (t) { return t.kind !== "new"; });
    sec.hidden = !others.length;
    others.forEach(function (t) {
      var b = document.createElement("button"); b.type = "button"; b.className = "ns-prow"; b.setAttribute("role", "listitem");
      var ic = document.createElement("i"); ic.innerHTML = TAB_ICON[t.kind]; var tt = document.createElement("span"); tt.className = "pr-t";
      var n = document.createElement("b"); n.textContent = liveTitle(t); tt.appendChild(n);
      b.appendChild(ic); b.appendChild(tt); b.addEventListener("click", function () { activate(t); }); box.appendChild(b);
    });
  }
  function activate(t) {
    if (activeTab && activeTab.kind === "browser" && activeTab !== t) saveBrowser(activeTab);
    activeTab = t; showPanels();
    if (window.__annotReset) window.__annotReset();   // pins live in the page, which reloads when a tab is shown again
    if (t.kind === "browser") {
      hist = t.hist; hpos = t.hpos; lastSite = t.site; sitePage = t.sitePage; devRoot = t.devRoot; curUrl = t.url;
      if (!t.url) { blankBrowser(); if (pendingUrl) { var pu = pendingUrl; pendingUrl = ""; setTimeout(function () { navigate(pu); }, 0); } }
      else if (t.site && t.url.indexOf(String(t.site.url).replace(/[^\/]*$/, "")) === 0) showSite(t.site, true);
      else navigate(t.url, false);
    } else if (t.kind === "files") { pfPath = t.path || ""; loadFiles(pfPath); }
    else if (t.kind === "term") showTermTab(t);
    else if (t.kind === "preview") { var ni = $("ncInput"); if (ni) ni.value = ""; prevShowAll = false; loadStartSites(); setTimeout(function () { var i = $("ncInput"); if (i) i.focus(); }, 40); }   // a fresh Preview page starts without an old search
    else paintOverview();
    if (t.kind !== "term" && ptTimer) { clearInterval(ptTimer); ptTimer = 0; }
    paintTabs();
  }
  function newTab(kind) {
    var home = (kind || "new") === "new" && tabs.filter(function (x) { return x.kind === "new"; })[0];
    if (home) { setPaneOpen(true); activate(home); return home; }
    var t = mkTab(kind || "new"); tabs.push(t); if (t.kind === "term") t.n = tabs.filter(function (x) { return x.kind === "term"; }).length; setPaneOpen(true); activate(t); return t; }
  function convertTab(t, kind) {   // an empty "new tab" turns into a browser / files / terminal
    t.kind = kind; if (kind === "term") t.n = tabs.filter(function (x) { return x.kind === "term"; }).length;
    t.url = ""; t.hist = []; t.hpos = -1; t.site = null; t.sitePage = ""; t.devRoot = "";
    activeTab = null; activate(t);
  }
  function openKind(kind, forceNew) {   // make sure a tab of this kind is showing
    if (kind === "choose") kind = "new";
    setPaneOpen(true);
    if (activeTab && activeTab.kind === kind) return activeTab;
    if (activeTab && activeTab.kind === "preview" && kind === "browser") { convertTab(activeTab, kind); return activeTab; }   // the empty Preview page turns into the page you open; Overview stays
    if (!forceNew) { var ex = tabs.filter(function (x) { return x.kind === kind; })[0]; if (ex) { activate(ex); return ex; } }
    return newTab(kind);
  }
  function closeTab(t) {
    var i = tabs.indexOf(t); if (i < 0 || t.kind === "new") return;
    if (t.kind === "term") { try { api.shell_close(t.id).catch(noop); } catch (e) { /* ignore */ } try { if (t.term) t.term.dispose(); } catch (e) { /* ignore */ } if (t.host) t.host.remove(); }
    tabs.splice(i, 1);
    if (t === activeTab) {
      activeTab = null;
      if (!tabs.length) { paintTabs(); closeBrowser(); return; }
      activate(tabs[Math.min(i, tabs.length - 1)]);
    } else paintTabs();
  }
  function ensureBrowserTab() { if (!activeTab || activeTab.kind !== "browser") openKind("browser"); }
  function pvSetTab(kind) { return openKind(kind); }
  window.pvSetTab = pvSetTab;
  window.paintTabs = paintTabs;
  window.loadStartSites = loadStartSites;
  function openPaneTab(kind) { openKind(kind); }

  /* terminals: one PowerShell per terminal tab */
  function showTermTab(t) {
    loadTerminalLibs().then(function () {
      Array.prototype.forEach.call($("pvTermHosts").children, function (h) { h.hidden = h !== t.host; });
      if (!t.term) {
        t.host = document.createElement("div"); t.host.className = "pt-host"; $("pvTermHosts").appendChild(t.host);
        Array.prototype.forEach.call($("pvTermHosts").children, function (h) { h.hidden = h !== t.host; });
        t.term = new window.Terminal({ fontSize: 13, lineHeight: 1.35, cursorBlink: true, cursorStyle: "bar", cursorWidth: 2, scrollback: 4000,
          fontFamily: "'Cascadia Code','Cascadia Mono',Consolas,monospace",
          theme: { background: "#0F1117", foreground: "#E6E8EE", cursor: "#4D5BFF", cursorAccent: "#0F1117", selectionBackground: "#2E3550",
            black: "#1B1E27", red: "#F2706B", green: "#7FD18B", yellow: "#E8C46A", blue: "#7C84F8", magenta: "#C792EA", cyan: "#6FC7D6", white: "#B3B7C4" } });
        t.fit = new window.FitAddon.FitAddon(); t.term.loadAddon(t.fit); t.term.open(t.host);
        t.term.onData(function (d) { api.shell_write(t.id, d).catch(noop); });
        t.term.onResize(function (sz) { api.shell_resize(t.id, sz.cols, sz.rows).catch(noop); });
        if (window.ResizeObserver) new ResizeObserver(function () { if (t === activeTab && t.fit) { try { t.fit.fit(); } catch (e) { /* ignore */ } } }).observe(t.host);
      }
      if (activeTab !== t) return null;
      try { t.fit.fit(); } catch (e) { /* ignore */ }
      return api.shell_start(t.id, t.term.cols, t.term.rows, pfPath || "");
    }).then(function (r) {
      if (!r || activeTab !== t) return;
      if (r.status !== "running" && r.status !== "started") { toast(r.status || "Could not start the terminal."); return; }
      if (ptTimer) clearInterval(ptTimer);
      ptTimer = setInterval(function () {
        if (!activeTab || activeTab.kind !== "term") return;
        var cur = activeTab; api.shell_read(cur.id).then(function (d) { if (d && cur.term) cur.term.write(d); }).catch(noop);
      }, 40);
      t.term.focus();
    }).catch(function () { toast("Could not start the terminal."); });
  }
  Array.prototype.forEach.call(document.querySelectorAll(".pc-opt"), function (b) {
    b.addEventListener("click", function () { newTab(b.getAttribute("data-tab")); });   // each tile opens its own tab; Overview stays
  });
  $("pfUp").addEventListener("click", function () { if (pfParent) loadFiles(pfParent); });
  $("pfHome").addEventListener("click", function () { loadFiles(""); });
  $("pfRefresh").addEventListener("click", function () { loadFiles(pfPath); });
  $("pfReveal").addEventListener("click", function () { if (api && pfPath) api.file_reveal(pfPath).catch(noop); });
  $("ptRestart").addEventListener("click", function () {
    var t = activeTab; if (!api || !t || t.kind !== "term" || !t.term) return;
    api.shell_restart(t.id).then(function () { t.term.reset(); return api.shell_start(t.id, t.term.cols, t.term.rows, pfPath || ""); }).catch(noop);
  });
  updNav();
  $("pvTab").hidden = paneOpen(); // visible from the start while the pane is closed

  /* The assistant can ask for a website to be opened (control door -> poll_open). */
  var pendingUrl = "";
  function pollOpen() {
    api.poll_open().then(function (list) {
      if (list && list.length) {   // the assistant was asked to open a page (preview it, show it): it opens in its own Browser tab
        var last = list[list.length - 1], u = typeof last === "string" ? last : last.url, owner = typeof last === "string" ? "" : last.chat || "";
        uiLog("open request: " + u);
        var pm = /^https?:\/\/127\.0\.0\.1:(\d+)\//.exec(u);
        if (pm && +pm[1] > 20000 && api.site_from_url) {   // one of Atlas's own sites: open it as a site (name, Code, Annotate)
          api.site_from_url(u).then(function (r) {
            if (!r || !r.found) { openInPane(u); return; }
            var ex = tabs.filter(function (t) { return t.kind === "browser" && siteKey(t === activeTab ? curUrl : t.url) === siteKey(u); })[0];
            setPaneOpen(true);
            if (ex) { if (ex !== activeTab) activate(ex); } else if (activeTab && activeTab.kind === "preview") convertTab(activeTab, "browser"); else newTab("browser");
            showSite(r, true, owner);
          }).catch(function () { openInPane(u); });
        } else openInPane(u);
      }
    }).catch(noop).then(function () { setTimeout(pollOpen, 1500); });
  }

  /* ---------- window: own top strip (no native title bar), sidebar, window buttons ---------- */
  var sbHidden = false;
  try { sbHidden = localStorage.getItem("auraSidebar") === "0"; } catch (e) { /* ignore */ }
  function setSidebar(show) {
    sbHidden = !show;
    document.body.classList.toggle("sb-hidden", sbHidden);
    $("sbToggle").setAttribute("aria-expanded", show ? "true" : "false");
    try { localStorage.setItem("auraSidebar", show ? "1" : "0"); } catch (e) { /* ignore */ }
    requestAnimationFrame(ovSync);
  }
  setSidebar(!sbHidden);
  function showMax(r) {
    var on = !!(r && r.max), b = $("wcMax");
    b.classList.toggle("is-max", on);
    document.body.classList.toggle("win-max", on); // maximized: roomier layout (aura.css "maximized window")
    b.title = on ? "Restore" : "Maximize"; b.setAttribute("aria-label", b.title);
  }
  function syncMax() { if (api && api.win_is_max) api.win_is_max().then(showMax).catch(noop); }
  (function () { // also notice Win+Up, snapping, double-click on the title bar, and the first start
    var t = 0;
    window.addEventListener("resize", function () { clearTimeout(t); t = setTimeout(syncMax, 120); });
    setTimeout(syncMax, 400);
  })();
  function dragWin(e) {
    if (e.button !== 0 || !api) return;
    e.preventDefault();
    api.win_drag().then(syncMax).catch(noop);
  }

  // resize edges: the window has no Windows frame (so no shadow); thin invisible strips resize it instead
  (function () {
    var st = document.createElement("style");
    st.textContent = ".rz{position:fixed;z-index:2147483000;-webkit-app-region:no-drag}.rz-n,.rz-s{left:8px;right:8px;height:5px}.rz-n{top:0;cursor:ns-resize}.rz-s{bottom:0;cursor:ns-resize}.rz-e,.rz-w{top:8px;bottom:8px;width:5px}.rz-e{right:0;cursor:ew-resize}.rz-w{left:0;cursor:ew-resize}.rz-ne,.rz-nw,.rz-se,.rz-sw{width:10px;height:10px}.rz-ne{top:0;right:0;cursor:nesw-resize}.rz-sw{bottom:0;left:0;cursor:nesw-resize}.rz-nw{top:0;left:0;cursor:nwse-resize}.rz-se{bottom:0;right:0;cursor:nwse-resize}body.win-max .rz{display:none}";
    document.head.appendChild(st);
    ["n", "s", "e", "w", "ne", "nw", "se", "sw"].forEach(function (k) {
      var d = document.createElement("div");
      d.className = "rz rz-" + k;
      d.addEventListener("mousedown", function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        try { window.pywebview.api.win_resize(k); } catch (x) { /* ignore */ }
      });
      document.body.appendChild(d);
    });
  })();

  // right-click menu (inputs): spelling suggestions, Undo/Redo, Cut/Copy/Paste/Select all, Fix spelling of the whole box
  (function () {
    var st = document.createElement("style");
    st.textContent = "#ctxMenu{position:fixed;z-index:2147483600;min-width:210px;padding:5px;border-radius:10px;background:var(--overlay,#1a1b1f);border:1px solid var(--line2,rgba(255,255,255,.12));box-shadow:0 12px 32px rgba(0,0,0,.38),0 2px 6px rgba(0,0,0,.2);font:13px/1.2 var(--font-ui,system-ui,sans-serif);color:var(--text,#ddd);animation:ctxIn .1s ease-out;user-select:none}@keyframes ctxIn{from{opacity:0;transform:translateY(-3px) scale(.98)}to{opacity:1;transform:none}}#ctxMenu button{display:flex;align-items:center;justify-content:space-between;gap:24px;width:100%;text-align:left;padding:7px 10px;border:0;border-radius:6px;background:none;color:inherit;font:inherit;cursor:default}#ctxMenu button:hover:not(:disabled){background:var(--hover,rgba(255,255,255,.08));color:var(--hi,#fff)}#ctxMenu button:disabled{opacity:.38}#ctxMenu kbd{font:11px var(--font-ui,system-ui,sans-serif);color:var(--dim,#888);letter-spacing:.02em}#ctxMenu hr{border:0;border-top:1px solid var(--line,rgba(255,255,255,.08));margin:5px 4px}#ctxMenu .ctx-sug{font-weight:600;color:var(--acc-text,var(--acc,#8af))}#ctxMenu .ctx-note{padding:6px 10px;color:var(--dim,#888);font-size:12px}";
    document.head.appendChild(st);
    var inp = document.getElementById("input");
    if (inp) { inp.setAttribute("spellcheck", "true"); inp.setAttribute("lang", "en"); }
    var menu = null;
    function close() { if (menu) { menu.remove(); menu = null; } }
    function insert(el, text) {
      el.focus();
      if (!document.execCommand("insertText", false, text) && "value" in el) {
        var a = el.selectionStart || 0, b = el.selectionEnd || 0;
        el.value = el.value.slice(0, a) + text + el.value.slice(b);
        el.selectionStart = el.selectionEnd = a + text.length;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    function wordAt(el) {
      if (!("value" in el)) return null;
      var v = el.value, a = el.selectionStart, b = el.selectionEnd;
      if (a !== b) { var s = v.slice(a, b); return /^[A-Za-z'’-]{2,40}$/.test(s) ? { a: a, b: b, w: s } : null; }
      var l = a, r = a;
      while (l > 0 && /[A-Za-z'’-]/.test(v[l - 1])) l--;
      while (r < v.length && /[A-Za-z'’-]/.test(v[r])) r++;
      return r - l >= 2 ? { a: l, b: r, w: v.slice(l, r) } : null;
    }
    document.addEventListener("contextmenu", function (e) {
      var t = e.target, editable = !!(t && (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && /^(text|search|url|email|password|)$/i.test(t.type)) || t.isContentEditable));
      var sel = String(window.getSelection ? window.getSelection() : "");
      if (editable && "selectionStart" in t && t.selectionStart !== t.selectionEnd) sel = t.value.slice(t.selectionStart, t.selectionEnd);
      if (!editable && !sel) return;
      e.preventDefault();
      close();
      var api = window.pywebview && window.pywebview.api;
      menu = document.createElement("div");
      menu.id = "ctxMenu";
      var top = document.createElement("div");   // spelling suggestions land here when they arrive
      menu.appendChild(top);
      function item(label, hint, enabled, fn, cls) {
        var b = document.createElement("button");
        b.type = "button"; b.disabled = !enabled;
        var s = document.createElement("span"); s.textContent = label; if (cls) s.className = cls;
        b.appendChild(s);
        if (hint) { var k = document.createElement("kbd"); k.textContent = hint; b.appendChild(k); }
        b.addEventListener("mousedown", function (ev) { ev.preventDefault(); });
        b.addEventListener("click", function () { close(); fn(); });
        return b;
      }
      function add(b) { menu.appendChild(b); }
      function rule() { menu.appendChild(document.createElement("hr")); }
      if (editable) {
        add(item("Undo", "Ctrl+Z", true, function () { t.focus(); document.execCommand("undo"); }));
        add(item("Redo", "Ctrl+Y", true, function () { t.focus(); document.execCommand("redo"); }));
        rule();
        add(item("Cut", "Ctrl+X", !!sel, function () { t.focus(); if (!document.execCommand("cut") && navigator.clipboard) { navigator.clipboard.writeText(sel).catch(function () {}); document.execCommand("delete"); } }));
      }
      add(item("Copy", "Ctrl+C", !!sel, function () { if (!document.execCommand("copy") && navigator.clipboard) navigator.clipboard.writeText(sel).catch(function () {}); }));
      if (editable) {
        add(item("Paste", "Ctrl+V", true, function () {
          if (api && api.clipboard_text) api.clipboard_text().then(function (s) { if (s && !window.atlasPasteLong(t, s)) insert(t, s); }).catch(function () {});
          else if (navigator.clipboard && navigator.clipboard.readText) navigator.clipboard.readText().then(function (s) { if (s && !window.atlasPasteLong(t, s)) insert(t, s); }).catch(function () {});
        }));
        add(item("Select all", "Ctrl+A", true, function () { t.focus(); if (t.select) t.select(); else document.execCommand("selectAll"); }));
        if (api && api.spell_check && "value" in t && t.value.trim()) {
          rule();
          add(item("Fix spelling in the whole box", "", true, function () {
            var orig = t.value;
            api.spell_check(orig, "all").then(function (r) {
              if (r && r.text && r.text !== orig && t.value === orig) { t.focus(); t.select(); insert(t, r.text); }
            }).catch(function () {});
          }));
          var wd = wordAt(t);
          if (wd) {
            var note = document.createElement("div"); note.className = "ctx-note"; note.textContent = "Checking “" + wd.w + "”…";
            top.appendChild(note);
            api.spell_check(wd.w, "word").then(function (r) {
              if (!menu || !top.isConnected) return;
              top.textContent = "";
              var list = (r && r.suggestions) || [];
              if (!list.length) { return; }
              list.slice(0, 5).forEach(function (sg) {
                top.appendChild(item(sg, "", true, function () { t.focus(); t.setSelectionRange(wd.a, wd.b); insert(t, sg); }, "ctx-sug"));
              });
              top.appendChild(document.createElement("hr"));
            }).catch(function () { top.textContent = ""; });
          }
        }
      }
      document.body.appendChild(menu);
      var r = menu.getBoundingClientRect();
      menu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4)) + "px";
      menu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4)) + "px";
    });
    window.addEventListener("mousedown", function (e) { if (menu && !menu.contains(e.target)) close(); }, true);
    window.addEventListener("blur", close);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") close(); });
  })();

  // draggable sidebars: left = chat list, right = preview pane. Drag the thin edge; double-click resets; sizes are remembered.
  (function () {
    var root = document.documentElement, side = document.getElementById("sidebar"), pv = document.getElementById("preview");
    if (!side || !pv) return;
    var LIM = { side: [190, 480], pv: [300, 1200] }, KEY = { side: "atlasSideW", pv: "atlasPvW" };
    function get(k) { try { var v = parseInt(localStorage.getItem(KEY[k]), 10); return v > 0 ? v : 0; } catch (e) { return 0; } }
    function put(k, v) { try { if (v) localStorage.setItem(KEY[k], String(v)); else localStorage.removeItem(KEY[k]); } catch (e) { /* ignore */ } }
    function clamp(k, v) {
      var hi = LIM[k][1];
      if (k === "side") hi = Math.min(hi, Math.round(innerWidth * 0.45));
      else hi = Math.min(hi, Math.round(innerWidth - (side.offsetWidth || 0) - 44 - 380));   // the chat keeps at least 380 px
      return Math.max(LIM[k][0], Math.min(hi, Math.round(v)));
    }
    function apply(k, v) {
      if (k === "side") { if (v) root.style.setProperty("--sidebar", clamp("side", v) + "px"); else root.style.removeProperty("--sidebar"); }
      else { if (v) pv.style.setProperty("--pv-w", clamp("pv", v) + "px"); else pv.style.removeProperty("--pv-w"); }
    }
    apply("side", get("side")); apply("pv", get("pv"));
    window.addEventListener("resize", function () { apply("side", get("side")); apply("pv", get("pv")); });
    function handle(k, host) {
      var h = document.createElement("div");
      h.className = "rsz rsz-" + k; h.setAttribute("role", "separator"); h.setAttribute("aria-orientation", "vertical");
      h.setAttribute("aria-label", k === "side" ? "Resize chat list" : "Resize preview"); h.tabIndex = 0;
      host.appendChild(h);
      h.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        var x0 = e.clientX, w0 = host.getBoundingClientRect().width, cur = w0;
        try { h.setPointerCapture(e.pointerId); } catch (x) { /* ignore */ }
        document.body.classList.add("resizing"); h.classList.add("on");
        try { ovSuspend(); } catch (x) { /* ignore */ }   // the real browser view must not swallow the mouse while dragging
        function move(ev) {
          cur = clamp(k, k === "side" ? w0 + (ev.clientX - x0) : w0 - (ev.clientX - x0));
          apply(k, cur);
        }
        function up() {
          h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", up); h.removeEventListener("pointercancel", up);
          document.body.classList.remove("resizing"); h.classList.remove("on");
          put(k, cur);
          try { ovResume(); } catch (x) { /* ignore */ }
          window.dispatchEvent(new Event("resize"));
        }
        h.addEventListener("pointermove", move); h.addEventListener("pointerup", up); h.addEventListener("pointercancel", up);
      });
      h.addEventListener("dblclick", function () { put(k, 0); apply(k, 0); window.dispatchEvent(new Event("resize")); });
      h.addEventListener("keydown", function (e) {
        var d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
        if (!d) { if (e.key === "Home") { put(k, 0); apply(k, 0); e.preventDefault(); } return; }
        e.preventDefault();
        var w = host.getBoundingClientRect().width, nw = clamp(k, k === "side" ? w + d : w - d);
        apply(k, nw); put(k, nw); window.dispatchEvent(new Event("resize"));
      });
    }
    handle("side", side); handle("pv", pv);
  })();

  // image preview card: while Atlas makes a picture, a card (the exact size of the finished picture) shows a soft dot field that
  // lights up as a percentage climbs. Everything moves on one time-based loop, so it stays smooth whatever the progress updates do.
  // When the picture is ready the dot box is HANDED OVER to the picture card (igAdopt) and the picture fades in on top of it.
  (function () {
    var card = null, boxEl = null, pctEl = null, missed = 0, shown = 0, target = 0, stage = "", doneAt = 0, mediaBefore = 0, lastSeen = 0, raf = 0, prevTs = 0;
    function near() { return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140; }
    function css(name, fb) { var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || fb; }
    function hash(x, y) { var h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return h - Math.floor(h); }
    function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
    function build(d) {
      var wh = String(d.size || "1024x1024").split("x"), w = parseInt(wh[0], 10) || 1024, h = parseInt(wh[1], 10) || 1024;
      var b = igBox(w, h), was = near();
      igLast = { w: w, h: h };
      card = document.createElement("div"); card.className = "imggen"; card.setAttribute("role", "status");
      card.innerHTML = '<div class="ig-box" style="width:' + b.w + 'px;height:' + b.h + 'px"><canvas class="ig-cv"></canvas>' +
        '<div class="ig-pct"><b>0</b><span>%</span></div></div>';
      boxEl = card.querySelector(".ig-box"); pctEl = card.querySelector(".ig-pct b");
      messagesEl.appendChild(card);
      shown = 0; target = 0; stage = ""; doneAt = 0; prevTs = 0; mediaBefore = document.querySelectorAll(".media-card").length;
      if (was) messagesEl.scrollTop = messagesEl.scrollHeight;
      if (!raf) raf = requestAnimationFrame(frame);
    }
    function drop() {
      if (!card) return;
      var c = card; card = null;
      c.classList.add("out");
      setTimeout(function () { if (c.parentNode) c.parentNode.removeChild(c); boxEl = null; pctEl = null; }, 500);
    }
    // the finished picture card takes the box over: it keeps drawing (and ticks to 100) inside the picture card until the picture has faded in
    igAdopt = function () {
      if (!card || !boxEl) return null;
      var b = boxEl, c = card, rect = b.getBoundingClientRect();
      card = null;
      if (b.parentNode) b.parentNode.removeChild(b);
      if (c.parentNode) c.parentNode.removeChild(c);
      stage = "done"; target = 100; doneAt = Date.now();
      return { box: b, rect: rect };
    };
    function frame(ts) {
      raf = 0;
      if (!boxEl) return;
      if (!boxEl.isConnected) { if (++missed > 40) { boxEl = null; return; } } else { missed = 0; }   // tolerate the instant a box is being moved
      var dt = prevTs ? Math.min(0.1, (ts - prevTs) / 1000) : 0.016; prevTs = ts;
      // the number eases toward the latest estimate and creeps on gently between updates; it never passes 94 before "done"
      var k = 1 - Math.exp(-dt * (stage === "done" ? 7 : 1.5));
      shown += (target - shown) * k;
      if (stage !== "done" && shown >= target - 0.3 && shown < Math.min(94, target + 3)) shown += 0.5 * dt;
      if (stage === "done" && target - shown < 0.02) shown = 100;
      if (pctEl) pctEl.textContent = String(Math.min(100, Math.floor(shown + 0.0001)));
      var cv = boxEl.querySelector(".ig-cv");
      if (cv) {
        var W = boxEl.clientWidth, H = boxEl.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
        if (W > 10 && H > 10) {
          if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
          var ctx = cv.getContext("2d");
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
          var step = Math.max(9, Math.round(W / 40)), cols = Math.max(2, Math.floor(W / step)), rows = Math.max(2, Math.floor(H / step));
          var ox = (W - (cols - 1) * step) / 2, oy = (H - (rows - 1) * step) / 2;
          var p = clamp01(shown / 100), time = ts / 1000, calm = document.body.classList.contains("calm");
          var hi = css("--hi", "#ffffff"), acc = css("--acc", "#7b8cff");
          for (var r = 0; r < rows; r++) {
            for (var c = 0; c < cols; c++) {
              var nx = c / (cols - 1), ny = r / (rows - 1), j = hash(c, r);
              var t = nx * 0.8 + ny * 0.2 + (j - 0.5) * 0.05;                       // where the sweep reaches this dot
              var lit = clamp01((p * 1.3 - 0.06 - t) / 0.2); lit = lit * lit * (3 - 2 * lit);
              var band = Math.exp(-Math.pow((t - (p * 1.3 - 0.16)) / 0.10, 2));      // the soft glowing front
              var wave = calm ? 0.5 : 0.5 + 0.5 * Math.sin(time * 1.3 - (nx * 7 + ny * 4));
              var a = (0.07 + 0.07 * wave) * (1 - lit) + (0.30 + 0.20 * wave) * lit;
              var rad = 0.8 + 1.0 * lit + 0.7 * band;
              ctx.globalAlpha = a; ctx.fillStyle = hi;
              ctx.beginPath(); ctx.arc(ox + c * step, oy + r * step, rad, 0, 6.2832); ctx.fill();
              if (band > 0.04) { ctx.globalAlpha = Math.min(0.9, band * 0.85); ctx.fillStyle = acc; ctx.beginPath(); ctx.arc(ox + c * step, oy + r * step, rad + 0.2, 0, 6.2832); ctx.fill(); }
            }
          }
          ctx.globalAlpha = 1;
        }
      }
      raf = requestAnimationFrame(frame);
    }
    function poll() {
      if (!api || !api.image_progress) return;
      if (!card && !document.body.classList.contains("busy")) return;
      api.image_progress().then(function (d) {
        var st = d && d.stage;
        if (st === "queued" || st === "creating" || st === "downloading") {
          lastSeen = Date.now();
          if (!card) build(d);
          stage = st; target = Math.max(target, Number(d.pct) || 0);
        } else if (st === "done" && card) {
          lastSeen = Date.now(); stage = "done"; target = 100;
          if (!doneAt) doneAt = Date.now();
        } else if (card && Date.now() - lastSeen > 4000) { drop(); }
        if (card && doneAt) {
          var gotCard = document.querySelectorAll(".media-card").length > mediaBefore;
          if (gotCard || !document.body.classList.contains("busy") || Date.now() - doneAt > 9000) drop();
        }
      }).catch(noop);
    }
    setInterval(poll, 500);
  })();

  // preview full screen: the preview pane fills the whole window (the window buttons stay); Esc or the same button goes back
  (function () {
    var btn = $("pvFull"), pv = $("preview");
    if (!btn || !pv) return;
    var EXPAND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>';
    var SHRINK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10h-6V4M4 14h6v6M14 10l7-7M3 21l7-7"/></svg>';
    function isFull() { return document.body.classList.contains("pv-full"); }
    function set(on) {
      on = !!on && pv.classList.contains("open");
      if (on === isFull()) return;
      document.body.classList.toggle("pv-full", on);
      btn.innerHTML = on ? SHRINK : EXPAND;
      btn.title = on ? "Exit full screen (Esc)" : "Full screen";
      btn.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
      // let the layout settle, then tell the page and the real browser view where the pane is now
      window.dispatchEvent(new Event("resize"));
      setTimeout(function () { window.dispatchEvent(new Event("resize")); }, 120);
    }
    btn.addEventListener("click", function () { set(!isFull()); });
    $("pvClose").addEventListener("click", function () { set(false); });
    pv.addEventListener("dblclick", function (e) { if (e.target.closest(".pv-head, .pv-tabs") && !e.target.closest("button")) set(!isFull()); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && isFull() && !document.querySelector(".modal-back, #updOv")) { e.preventDefault(); e.stopPropagation(); set(false); }
    }, true);
    if (window.MutationObserver) new MutationObserver(function () { if (isFull() && !pv.classList.contains("open")) set(false); }).observe(pv, { attributes: true, attributeFilter: ["class"] });
  })();
  function toggleMax() { if (api) api.win_max().then(showMax).catch(noop); }
  var maxTimer = 0;
  window.addEventListener("resize", function () { clearTimeout(maxTimer); maxTimer = setTimeout(syncMax, 250); });
  $("sbToggle").addEventListener("click", function () { setSidebar(sbHidden); });
  $("tsDrag").addEventListener("mousedown", dragWin);
  $("tsDrag").addEventListener("dblclick", toggleMax);

  /* ---- live reminder: pops up like a notification, wherever she is in the app ---- */
  (function () {
    var box = $("reminder"); if (!box) return;
    document.body.appendChild(box); // a fixed notification must not live inside #main
    var txt = box.querySelector(".rm-text"), seenKey = "auraReminderSeen", cur = { id: "", text: "" }, last = 0, showing = false, focusSecs = 0;
    function seen() { try { return localStorage.getItem(seenKey) || ""; } catch (e) { return ""; } }
    function splashUp() { var s = $("splash"); return !!(s && s.isConnected && !s.classList.contains("hide")); }
    function hide() {
      if (!showing) return;
      showing = false; box.classList.add("out");
      setTimeout(function () { if (!showing) { box.hidden = true; box.classList.remove("out"); } }, 350);
    }
    function markSeen() {
      try { localStorage.setItem(seenKey, cur.id); } catch (e) { /* ignore */ }
      if (api && api.reminder_seen && cur.id) api.reminder_seen(cur.id).catch(noop); // remembered on this PC for good
      hide();
    }
    function show() {
      if (!cur.text || cur.id === seen()) { hide(); return; }
      if (splashUp()) { setTimeout(show, 250); return; } // pop up right after the loading screen so the animation is seen
      if (showing) { if (txt.textContent !== cur.text) { txt.textContent = cur.text; focusSecs = 0; } return; } // a different message restarts the 15 seconds; a re-check does not
      txt.textContent = cur.text;
      showing = true; focusSecs = 0;
      box.classList.remove("out"); box.hidden = false;
      box.classList.remove("pop"); void box.offsetWidth; box.classList.add("pop"); // play the pop-up animation
    }
    box.querySelector(".rm-x").addEventListener("click", markSeen);
    // she has read it when she starts typing, or after 15 seconds with Atlas in front of her; then it is gone for good
    var inEl = $("input"); if (inEl) inEl.addEventListener("input", function () { if (showing) markSeen(); });
    setInterval(function () { if (showing && !splashUp() && document.hasFocus() && ++focusSecs >= 15) markSeen(); }, 1000);
    function load() {
      if (!api || !api.get_reminder) return;
      last = Date.now();
      api.get_reminder().then(function (r) {
        if (!r) return;
        cur = { id: String(r.id || ""), text: String(r.text || "") };
        show();
      }).catch(noop);
    }
    var firstTry = setInterval(function () { if (api) { clearInterval(firstTry); load(); } }, 300); // first read the moment the app is ready
    setInterval(function () { if (api && Date.now() - last > (document.hasFocus() ? 4000 : 15000)) load(); }, 1000); // a new reminder shows up within seconds
    window.addEventListener("focus", function () { if (Date.now() - last > 2000) load(); });
  })();

  /* ---- app menu (top-left), like Claude's desktop app: File / Edit / View / Help, each opens a sub-menu ---- */
  (function () {
    var btn = $("appMenuBtn"); if (!btn) return;
    var lastFocus = null, zoom = 1, ZOOMS = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75];
    try { var z0 = parseFloat(localStorage.getItem("auraZoom")); if (ZOOMS.indexOf(z0) >= 0) zoom = z0; } catch (e) { /* ignore */ }
    function applyZoom() { document.documentElement.style.zoom = zoom === 1 ? "" : String(zoom); }
    function setZoom(z, say) {
      zoom = z; applyZoom();
      try { localStorage.setItem("auraZoom", String(z)); } catch (e) { /* ignore */ }
      if (say) toast("Zoom " + Math.round(z * 100) + "%");
    }
    function zoomBy(d) { var i = ZOOMS.indexOf(zoom); if (i < 0) i = 4; setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + d))], true); }
    applyZoom();
    function saveChat() {
      if (!api || !currentId) { toast("Open a chat first."); return; }
      api.export_chat(currentId).then(function (r) { toast((r && r.status) || "Could not save the chat."); }).catch(function () { toast("Could not save the chat."); });
    }
    function addFiles() { var fi = $("fileIn"); fi.removeAttribute("accept"); fi.click(); }
    function edit(cmd) {
      var el = lastFocus && lastFocus.isConnected ? lastFocus : input;
      try { el.focus(); } catch (e) { /* ignore */ }
      var ok = false;
      try { ok = document.execCommand(cmd); } catch (e) { ok = false; }
      if (!ok && cmd !== "copy") toast("Use " + { undo: "Ctrl+Z", redo: "Ctrl+Y", cut: "Ctrl+X", selectAll: "Ctrl+A" }[cmd] + " for this here.");
    }
    function paste() {
      var el = lastFocus && lastFocus.isConnected && /^(TEXTAREA|INPUT)$/.test(lastFocus.tagName) ? lastFocus : input;
      el.focus();
      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then(function (t) {
          if (!t || window.atlasPasteLong(el, t)) return;
          if (!document.execCommand("insertText", false, t)) {
            var a = el.selectionStart, b = el.selectionEnd; el.value = el.value.slice(0, a) + t + el.value.slice(b);
            el.selectionStart = el.selectionEnd = a + t.length; el.dispatchEvent(new Event("input"));
          }
        }).catch(function () { toast("Press Ctrl+V to paste."); });
      } else toast("Press Ctrl+V to paste.");
    }
    function about() {
      var v = ($("version") && $("version").textContent) || "";
      toast("Atlas " + v.replace(/^\s*v?/i, "v").trim() + " · built by Amar & Arry");
    }
    var MENUS = [
      ["File", [
        ["New chat", "Ctrl+N", function () { $("newChat").click(); }],
        ["Add files...", "Ctrl+O", addFiles],
        ["-"],
        ["Save chat...", "Ctrl+S", saveChat],
        ["Save as PDF...", "", function () { exportChatAs("pdf"); }],
        ["Save as Word...", "", function () { exportChatAs("word"); }],
        ["Open chats folder", "", function () { if (api) api.open_chats_folder().then(function (r) { if (r && r.status !== "Opened.") toast(r.status); }).catch(noop); }],
        ["-"],
        ["Settings...", "Ctrl+,", function () { $("settingsBtn").click(); }],
        ["-"],
        ["Exit Atlas", "Alt+F4", function () { if (api) api.win_close().catch(noop); }]
      ]],
      ["Edit", [
        ["Undo", "Ctrl+Z", function () { edit("undo"); }],
        ["Redo", "Ctrl+Y", function () { edit("redo"); }],
        ["-"],
        ["Cut", "Ctrl+X", function () { edit("cut"); }],
        ["Copy", "Ctrl+C", function () { edit("copy"); }],
        ["Paste", "Ctrl+V", paste],
        ["Select all", "Ctrl+A", function () { edit("selectAll"); }],
        ["-"],
        ["Search chats", "Ctrl+K", function () { $("searchChat").click(); }]
      ]],
      ["View", [
        ["Show or hide chats", "Ctrl+B", function () { $("sbToggle").click(); }],
        ["Show or hide overview", "", function () { var t = $("paneToggle"); if (t) t.click(); }],
        ["Side chat", "Ctrl+J", function () { if (sp && !sp.hidden) sideClose(); else sideOpen(); }],
        ["-"],
        ["Zoom in", "Ctrl+=", function () { zoomBy(1); }],
        ["Zoom out", "Ctrl+-", function () { zoomBy(-1); }],
        ["Actual size", "Ctrl+0", function () { setZoom(1, true); }],
        ["-"],
        ["Maximize or restore", "F11", function () { toggleMax(); }]
      ]],
      ["Help", [
        ["Help and commands", "/help", function () { helpCard(); }],
        ["Check for updates", "", function () { $("settingsBtn").click(); }],
        ["-"],
        ["About Atlas", "", about]
      ]]
    ];
    var menu = document.createElement("div"); menu.id = "appMenu"; menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", "Atlas menu"); menu.hidden = true;
    var sub = document.createElement("div"); sub.id = "appSub"; sub.className = "am-subm"; sub.setAttribute("role", "menu"); sub.hidden = true;
    var tops = [], subOf = -1, hoverT = 0;
    function itemBtn(label, key) {
      var b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem");
      var l = document.createElement("span"); l.textContent = label; b.appendChild(l);
      if (key) { var k = document.createElement("kbd"); k.textContent = key; b.appendChild(k); }
      return b;
    }
    MENUS.forEach(function (m, i) {
      var b = itemBtn(m[0], ""); b.classList.add("am-top"); b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
      var ch = document.createElement("i"); ch.className = "am-chev"; ch.setAttribute("aria-hidden", "true"); b.appendChild(ch);
      b.addEventListener("mouseenter", function () { clearTimeout(hoverT); hoverT = setTimeout(function () { openSub(i, false); }, 60); });
      b.addEventListener("click", function () { openSub(i, true); });
      tops.push(b); menu.appendChild(b);
    });
    function openSub(i, focusFirst) {
      if (menu.hidden) return;
      if (subOf !== i) {
        subOf = i; sub.textContent = "";
        tops.forEach(function (t, j) { t.classList.toggle("on", j === i); t.setAttribute("aria-expanded", j === i ? "true" : "false"); });
        MENUS[i][1].forEach(function (it) {
          if (it[0] === "-") { var hr = document.createElement("div"); hr.className = "am-sep"; sub.appendChild(hr); return; }
          var b = itemBtn(it[0], it[1]);
          b.addEventListener("click", function () { closeAll(); it[2](); });
          sub.appendChild(b);
        });
        sub.hidden = false;
        var r = tops[i].getBoundingClientRect(), mr = menu.getBoundingClientRect(), w = sub.offsetWidth, h = sub.offsetHeight;
        var left = mr.right + 4; if (left + w > window.innerWidth - 8) left = Math.max(8, mr.left - w - 4);
        var top = Math.max(8, Math.min(r.top - 5, window.innerHeight - h - 8));
        sub.style.left = left + "px"; sub.style.top = top + "px";
      }
      if (focusFirst) { var f = sub.querySelector("button"); if (f) f.focus(); }
    }
    function closeSub() { subOf = -1; sub.hidden = true; tops.forEach(function (t) { t.classList.remove("on"); t.setAttribute("aria-expanded", "false"); }); }
    function closeAll() { closeSub(); menu.hidden = true; btn.setAttribute("aria-expanded", "false"); }
    function open() {
      var r = btn.getBoundingClientRect();
      menu.style.left = Math.max(8, r.left) + "px"; menu.style.top = (r.bottom + 6) + "px";
      menu.hidden = false; btn.setAttribute("aria-expanded", "true");
      tops[0].focus();
    }
    function moveIn(list, d) {
      var items = Array.prototype.slice.call(list.querySelectorAll("button")), i = items.indexOf(document.activeElement);
      if (items.length) items[(i + d + items.length) % items.length].focus();
    }
    menu.addEventListener("keydown", function (e) {
      var i = tops.indexOf(document.activeElement);
      if (e.key === "ArrowDown") { e.preventDefault(); moveIn(menu, 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); moveIn(menu, -1); }
      else if ((e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") && i >= 0) { e.preventDefault(); openSub(i, true); }
    });
    sub.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); moveIn(sub, 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); moveIn(sub, -1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); var t = tops[subOf]; closeSub(); if (t) t.focus(); }
    });
    sub.addEventListener("mouseenter", function () { clearTimeout(hoverT); });
    document.body.appendChild(menu); document.body.appendChild(sub);
    btn.addEventListener("mousedown", function (e) { e.stopPropagation(); lastFocus = document.activeElement; }); // a click here must not drag the window
    btn.addEventListener("click", function (e) { e.stopPropagation(); menu.hidden ? open() : closeAll(); });
    document.addEventListener("mousedown", function (e) {
      if (!menu.hidden && !menu.contains(e.target) && !sub.contains(e.target) && !btn.contains(e.target)) closeAll();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !menu.hidden) {
        e.stopPropagation(); e.preventDefault();
        if (!sub.hidden && sub.contains(document.activeElement)) { var t = tops[subOf]; closeSub(); if (t) t.focus(); }
        else { closeAll(); btn.focus(); }
        return;
      }
      /* the shortcuts shown in the menu */
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return;
      var k = (e.key || "").toLowerCase(), act = null;
      if (!e.shiftKey && /^[nos]$/.test(k) && e.target && e.target.closest && e.target.closest("#pvCode, #pvTerm")) { e.preventDefault(); return; }   // the code editor and the terminal use these keys themselves
      if (k === "n" && !e.shiftKey) act = function () { $("newChat").click(); };
      else if (k === "o" && !e.shiftKey) act = addFiles;
      else if (k === "s" && !e.shiftKey) act = saveChat;
      else if (k === ",") act = function () { $("settingsBtn").click(); };
      else if (k === "=" || k === "+") act = function () { zoomBy(1); };
      else if (k === "-" || k === "_") act = function () { zoomBy(-1); };
      else if (k === "0") act = function () { setZoom(1, true); };
      if (act) { e.preventDefault(); closeAll(); act(); }
    }, true);
    document.addEventListener("keydown", function (e) { if (e.key === "F11") { e.preventDefault(); toggleMax(); } });
    window.addEventListener("blur", closeAll);
  })();
  $("splash").addEventListener("mousedown", dragWin); // the loading screen covers the title bar: it can still move the window
  document.querySelector("#sidebar .brand").addEventListener("mousedown", dragWin);
  (function () {  // minimize with a short slide-and-fade, and the reverse when the window comes back
    var wasMin = false, inTimer = null;
    function comeBack() {
      if (!wasMin || document.hidden) return;
      wasMin = false;
      document.body.classList.remove("win-out");
      document.body.classList.add("win-in");
      clearTimeout(inTimer);
      inTimer = setTimeout(function () { document.body.classList.remove("win-in"); }, 320);
    }
    $("wcMin").addEventListener("click", function () {
      if (!api) return;
      wasMin = true;
      document.body.classList.remove("win-in");
      api.win_min().catch(noop);
      setTimeout(function () { if (wasMin && !document.hidden && document.hasFocus()) comeBack(); }, 2500); // minimize did not happen: undo
    });
    document.addEventListener("visibilitychange", comeBack);
    window.addEventListener("focus", comeBack);
  })();
  $("wcMax").addEventListener("click", toggleMax);
  $("wcClose").addEventListener("click", function () { if (api) api.win_close().catch(noop); });

  /* ---------- keyboard + press feedback ---------- */
  function termVisible() { return $("termView").style.display !== "none"; }
  var escTaken = false;   // Esc closes a small open thing first; only a free Esc stops the answer (looked up before anything reacts to the key)
  window.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    var eff = effMenuEl(), att = $("attMenu"), mic = $("micBtn");
    escTaken = !!((window.atlasConnections && window.atlasConnections.isOpen()) || (eff && !eff.hidden) || $("pvMoreMenu") || $("pvPlusMenu") ||
      $("ctxMenu") || (att && !att.hidden) || (mic && mic.classList.contains("rec")) || typingElsewhere());
  }, true);
  document.addEventListener("keydown", function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key && e.key.toLowerCase() === "b") {
      e.preventDefault(); setSidebar(sbHidden); return;
    }
    if (e.key === "Escape" && stopFn && !escTaken && !e.defaultPrevented) { e.preventDefault(); stopFn(); return; }
    // Typing anywhere goes to the text box (letters, digits, symbols; Space/Enter keep working on buttons).
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || !e.key || e.key.length !== 1 || e.key === " ") return;
    var a = document.activeElement;
    if (a && (a === input || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)) return;
    if (document.querySelector(".modal-back") || termVisible() || !$("modeMenu").hidden) return;
    input.focus();
  });

  /* Keep Tab inside a dialog (focus trap). */
  function trapTab(card, e) {
    var f = Array.prototype.filter.call(card.querySelectorAll("button, select, input, textarea, [tabindex]:not([tabindex='-1'])"),
      function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1], a = document.activeElement;
    if (e.shiftKey && (a === first || !card.contains(a))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (a === last || !card.contains(a))) { e.preventDefault(); first.focus(); }
  }

  /* A quiet press feedback (small scale/fade dip) whenever a button or chat row is pressed. */
  document.addEventListener("click", function (e) {
    if (calmMotion || !e.target || !e.target.closest) return;
    var t = e.target.closest("button, .session");
    if (!t || t.disabled) return;
    t.classList.remove("press");
    void t.offsetWidth; // restart the animation
    t.classList.add("press");
  }, true);
  document.addEventListener("animationend", function (e) {
    if (e.animationName === "press") e.target.classList.remove("press");
  });

  /* ---------- hidden terminal mode (scripts load only on first use) ---------- */
  var term = null, fit = null, termTimer = 0;
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script"); s.src = src; s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  function loadTerminalLibs() {
    if (window.Terminal && window.FitAddon) return Promise.resolve();
    var css = document.createElement("link"); css.rel = "stylesheet"; css.href = "vendor/xterm.css";
    document.head.appendChild(css);
    return loadScript("vendor/xterm.js").then(function () { return loadScript("vendor/addon-fit.js"); });
  }
  function createTerminal() {
    term = new window.Terminal({ fontSize: 15, lineHeight: 1.45, letterSpacing: 0.2, cursorBlink: true,
      cursorStyle: "bar", cursorWidth: 2, scrollback: 5000,
      fontFamily: "'Cascadia Code','Cascadia Mono',Consolas,monospace",
      theme: { background: "#0F1117", foreground: "#E6E8EE", cursor: "#4D5BFF", cursorAccent: "#0F1117",
        selectionBackground: "#2E3550", black: "#1B1E27", red: "#F2706B", green: "#7FD18B",
        yellow: "#E8C46A", blue: "#7C84F8", magenta: "#C792EA", cyan: "#6FC7D6", white: "#B3B7C4",
        brightBlack: "#5A6070", brightRed: "#FF8A85", brightGreen: "#98E2A3", brightYellow: "#F2D58A",
        brightBlue: "#9EA5FF", brightMagenta: "#D8A9F2", brightCyan: "#8FDCE8", brightWhite: "#F3F4F7" } });
    fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($("termHost"));
    term.onData(function (d) { api.term_write(d).catch(noop); });
    term.onResize(function (s) { api.term_resize(s.cols, s.rows).catch(noop); });
    window.addEventListener("resize", function () { if (fit && termVisible()) fit.fit(); });
  }
  function readTerminal() {
    api.term_read().then(function (s) { if (s && term) term.write(s); }).catch(noop);
  }
  function showTerm(on) {
    $("main").style.display = on ? "none" : "flex";
    $("termView").style.display = on ? "flex" : "none";
    if (!on) { clearInterval(termTimer); termTimer = 0; focusInput(); return; }
    loadTerminalLibs().then(function () {
      if (!term) createTerminal();
      fit.fit();
      return api.term_start(term.cols, term.rows);
    }).then(function (r) {
      if (!r || (r.status !== "running" && r.status !== "started")) { toast((r && r.status) || "Could not start the terminal."); return; }
      if (!termTimer) termTimer = setInterval(readTerminal, 40); // only while the terminal is shown
      term.focus();
    }).catch(function () { toast("Could not start the terminal."); });
  }
  window.auraTerminal = showTerm; // hidden mode: auraTerminal(true) from the dev console

  /* ---------- the model list: Claude (your account), this PC, OpenRouter ---------- */
  function loadModels() {
    if (!api || !api.model_catalog) return Promise.resolve();
    return api.model_catalog(false).then(function (list) {
      if (!list || !list.length) return;
      var keep = chatModes[currentId] || lastMode || mode;
      MODES = list.map(function (m) {
        return { id: m.id, label: m.label, full: m.label, tip: m.desc || "", group: m.group || "",
                 meta: m.meta || "", compact: !!m.compact, think: !!m.think, effort: !!m.effort,
                 prov: m.provider || (m.group === "Anthropic" ? "Anthropic" : m.group === "Local" ? "Local" : m.group === "Atlas" ? "Atlas" : "") };
      });
      $("pills").innerHTML = ""; buildPills();
      var cur = MODES.filter(function (m) { return m.id === keep; })[0] || MODES.filter(function (m) { return m.id === "atlas"; })[0] || MODES.filter(function (m) { return m.id === "claude"; })[0] || MODES[0];
      setMode(cur);
    }).catch(noop);
  }

  /* ---------- start: called once the Python side is ready ---------- */
  function ready() {
    if (started || !window.pywebview || !window.pywebview.api) return;
    started = true;
    api = window.pywebview.api;
    var restored = uiRestore();
    if (api.is_tuner) api.is_tuner().then(function (t) { // the separate Atlas Tuner: always Opus, working on the real Atlas
      if (!t) return;
      window.atlasTuner = true;
      document.body.classList.add("tuner");
      document.title = "Atlas Tuner";
      MODES.forEach(function (m) { if (m.id === "opus") setMode(m); });
    }).catch(noop);
    agentsLoad().then(function () { renderSessions(); agentPaint(); paintPlaceholder(); });
    if (api.cloud_only) api.cloud_only().then(function (c) { // this PC has no local helper: Atlas mode only
      if (!c) { restored.then(loadModels); return; }
      window.atlasCloud = true;
      MODES = MODES.filter(function (m) { return m.id === "claude"; });
      $("pills").innerHTML = ""; mode = "claude"; buildPills(); setMode(MODES[0]);
      document.body.classList.add("cloud-only");
    }).catch(noop);
    try { requestAnimationFrame(function () { setTimeout(function () { try { api.win_ready(); } catch (e) { /* ignore */ } }, 60); }); } catch (e) { /* ignore */ }
    try { if (window.auraTheme) window.auraTheme.set(window.auraTheme.get()); } catch (e) { /* ignore */ }
    api.get_version().then(function (v) { $("version").textContent = "v" + v; }).catch(noop);
    restored.then(refreshSessions).then(function () {
      if (sessions.length && sessions[0].title === "New chat") return openSession(sessions[0].id);
      return newChat();
    }).catch(function () { try { newChat(); } catch (e) { /* nothing more to do */ } })
      .then(function () { if (window.__splashDone) window.__splashDone(); });
    pollOpen();
    pollBusy();
    syncMax();
    startUpdateChecks(2700); // toast after the splash is gone
    input.focus();
  }

  input.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" || e.isComposing) return;
    if (settings.enterSends ? !e.shiftKey : (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  });
  input.addEventListener("input", autoGrow);
  sendBtn.addEventListener("click", send);
  $("stopBtn").addEventListener("click", function () { if (stopFn) stopFn(); });
  $("newChat").addEventListener("click", function () {
    if (!api) { toast("One moment, still loading."); return; }
    newChat().then(freshStart); // the chat you leave keeps working in the background
  });
  $("incogClose").addEventListener("click", function () { if (api) newChat().then(freshStart); });   // X = leave incognito (it is deleted)
  $("incogChat").addEventListener("click", function () {
    if (!api) { toast("One moment, still loading."); return; }
    if (incogId && currentId === incogId) { newChat().then(freshStart); return; }   // click again = leave incognito
    newChat(true).then(freshStart);
  });
  /* Attach menu: Files, Photos, Folder, Link */
  (function attachMenu() {
    var btn = $("attachBtn"), m = $("attMenu"), fi = $("fileIn");
    if (!btn || !m) { btn.addEventListener("click", function () { fi.removeAttribute("accept"); fi.click(); }); return; }
    var ICON = {
      file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
      photo: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/>',
      folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
      link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'
    };
    function isOpen() { return !m.hidden && m.classList.contains("in"); }
    function close() { if (m.hidden) return; m.classList.remove("in"); btn.setAttribute("aria-expanded", "false"); setTimeout(function () { if (!m.classList.contains("in")) m.hidden = true; }, 150); }
    function row(kind, title, sub, fn) {
      var it = document.createElement("button"); it.type = "button"; it.className = "mode-item att-item"; it.setAttribute("role", "menuitem");
      it.innerHTML = '<span class="att-ic"><svg viewBox="0 0 24 24" aria-hidden="true">' + ICON[kind] + '</svg></span><span><b>' + title + '</b></span>';
      it.addEventListener("click", fn); m.appendChild(it);
    }
    function build() {
      m.innerHTML = "";
      row("file", "Files", "Documents, code, zips, anything", function () { close(); fi.removeAttribute("accept"); fi.click(); });
      row("photo", "Photos", "Pictures Atlas can look at", function () { close(); fi.setAttribute("accept", "image/*"); fi.click(); });
      row("folder", "Folder", "Let Atlas read a whole folder", function () {
        close();
        if (!api || !api.pick_folder) { toast("One moment, still loading."); return; }
        api.pick_folder().then(function (r) {
          if (r && r.path) { docs.push({ name: r.name + "/", path: r.path, folder: true }); renderThumbs(); focusInput(); }
        }).catch(function () { toast("Could not open the folder."); });
      });
      row("link", "Link", "A web page for Atlas to read", linkForm);
    }
    function linkForm() {
      m.innerHTML = "";
      var f = document.createElement("form"); f.className = "att-link";
      f.innerHTML = '<div><input id="attUrl" type="text" inputmode="url" placeholder="https://example.com" autocomplete="off" spellcheck="false"><button type="submit">Add</button></div>';
      f.addEventListener("submit", function (e) {
        e.preventDefault();
        var u = f.querySelector("input").value.trim();
        if (!u) return;
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = "https://" + u;
        var host = u.replace(/^[a-z]+:\/\//i, "").split(/[\/?#]/)[0] || u;
        docs.push({ name: host, path: u, link: true }); renderThumbs(); close(); focusInput();
      });
      m.appendChild(f); f.querySelector("input").focus();
    }
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (isOpen()) { close(); return; }
      build(); m.hidden = false; btn.setAttribute("aria-expanded", "true"); void m.offsetWidth; m.classList.add("in");
    });
    document.addEventListener("click", function (e) { if (!m.hidden && !m.contains(e.target)) close(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && isOpen()) { close(); btn.focus(); } });
  })();
  $("fileIn").addEventListener("change", function () { addFiles($("fileIn").files); $("fileIn").value = ""; focusInputSoon(); });
  $("fileIn").addEventListener("cancel", focusInputSoon);
  document.addEventListener("paste", function (e) {
    var files = (e.clipboardData && e.clipboardData.files) || [];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  var dragDepth = 0;
  function endDrag() { dragDepth = 0; document.body.classList.remove("drag"); pane.classList.remove("drop-on"); var z = $("pvDrop"); if (z) z.classList.remove("hot"); }
  document.addEventListener("dragenter", function (e) { if (hasFiles(e)) dropOn(true); });
  document.addEventListener("dragenter", function (e) { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add("drag"); });
  document.addEventListener("dragover", function (e) { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener("dragleave", function (e) { if (hasFiles(e) && --dragDepth <= 0) endDrag(); });
  document.addEventListener("drop", function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault(); endDrag();
    addFiles(e.dataTransfer.files);
  });
  $("backChat").addEventListener("click", function () { showTerm(false); });
  $("restartClaude").addEventListener("click", function () {
    if (!term) return;
    api.term_restart().then(function () { term.reset(); return api.term_start(term.cols, term.rows); }).catch(noop);
  });
  /* ---------- settings ---------- */
  var DEFAULTS = { size: "normal", calm: false, enterSends: true, startWith: "", speak: false, notify: true };
  var settings = (function () {
    var o = {}, k;
    try { o = JSON.parse(localStorage.getItem("auraSettings") || "{}") || {}; } catch (e) { o = {}; }
    for (k in DEFAULTS) if (typeof o[k] !== typeof DEFAULTS[k]) o[k] = DEFAULTS[k];
    return o;
  })();
  var osCalm = calmMotion;
  function saveSettings() { try { localStorage.setItem("auraSettings", JSON.stringify(settings)); } catch (e) { /* ignore */ } }
  function applySettings() {
    document.body.classList.toggle("ts-small", settings.size === "small");
    document.body.classList.toggle("ts-large", settings.size === "large");
    document.body.classList.toggle("calm", settings.calm);
    calmMotion = osCalm || settings.calm;
    var h = $("hint");
    if (h) h.innerHTML = settings.enterSends
      ? "<kbd>Enter</kbd> send &middot; <kbd>Shift+Enter</kbd> new line &middot; <kbd>Esc</kbd> stop"
      : "<kbd>Ctrl+Enter</kbd> send &middot; <kbd>Enter</kbd> new line &middot; <kbd>Esc</kbd> stop";
    if (input.value) autoGrow(); // text size changed: re-fit the box
  }
  applySettings();

  /* ---------- updates: quiet check at start, badge on Settings, progress overlay, self-restart ---------- */
  var updAvail = "", updBusy = false, updOv = null, updPending = "";  // updPending = version installed, restart still to do
  function setUpdateBadge(v) {
    updAvail = v || "";
    ["settingsBtn", "railSettings"].forEach(function (id) {
      var b = $(id); if (!b) return;
      b.classList.toggle("has-update", !!updAvail);
      b.setAttribute("aria-label", updAvail ? "Settings (update available)" : "Settings");
      b.title = updAvail ? "Settings · Update available" : "Settings";
    });
  }
  function updKey(e) {
    if (!updOv || e.altKey) return;
    var err = updOv.classList.contains("err") || updOv.classList.contains("ask");
    if (err && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); updHide(); return; }
    if (err && updOv.contains(e.target) && (e.key === "Tab" || e.key === "Enter" || e.key === " ")) return;
    e.preventDefault(); e.stopPropagation(); /* nothing else while Atlas updates */
  }
  function updShow() {
    if (updOv) return updOv;
    updOv = document.createElement("div"); updOv.id = "updOv";
    updOv.setAttribute("role", "alertdialog"); updOv.setAttribute("aria-modal", "true");
    updOv.setAttribute("aria-labelledby", "updTitle"); updOv.setAttribute("aria-describedby", "updStep");
    updOv.innerHTML = '<div class="upd-card" tabindex="-1"><div class="upd-badge" aria-hidden="true"><svg class="ub-arrow" viewBox="0 0 24 24"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg><svg class="ub-check" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>' +
      '<h3 id="updTitle">Updating Atlas</h3><div class="upd-ver">' + (updAvail ? 'Version ' + updAvail : '') + '</div><ol class="upd-steps" aria-hidden="true"><li data-s="1">Download</li><li data-s="2">Install</li><li data-s="3">Restart</li></ol><p id="updStep" aria-live="polite"></p>' +
      '<div class="upd-bar" aria-hidden="true"><i></i></div>' +
      '<div class="upd-actions" hidden><button type="button" class="set-btn" id="updClose">Close</button>' +
      '<button type="button" class="set-btn primary" id="updRetry">Retry</button></div></div>';
    Array.prototype.forEach.call(document.body.children, function (el) {
      if (!el.inert) { el.inert = true; el.setAttribute("data-upd-inert", ""); } /* no clicks or focus behind */
    });
    document.body.appendChild(updOv);
    updOv.querySelector("#updRetry").addEventListener("click", function () { if (updDemo) updDemoRestart(); else if (updPending) restartNow(); else runUpdate(); });
    updOv.querySelector("#updClose").addEventListener("click", updHide);
    document.addEventListener("keydown", updKey, true);
    requestAnimationFrame(function () { if (updOv) { updOv.classList.add("show"); updOv.querySelector(".upd-card").focus(); } });
    return updOv;
  }
  /* /updatedemo: plays the update screen with fake timing so it can be looked at. Nothing is downloaded or installed. */
  var updDemo = false;
  function updDemoRun() {
    if (updOv || updBusy) return;
    updDemo = true; updBusy = true; ovSuspend();
    updAvail = "0.0.0 (demo)";
    updStep("Downloading the update...");
    setTimeout(function () { if (updOv && updDemo) updStep("Installing..."); }, 3200);
    setTimeout(function () { if (updOv && updDemo) { updBusy = false; askRestart(); } }, 6200);
  }
  function updDemoRestart() {
    updBusy = true; if (updOv) updOv.classList.remove("ask");
    updStep("Restarting Atlas...");
    setTimeout(function () { updBusy = false; updHide(); toast("That was a demo: nothing was installed."); }, 3200);
  }
  function updHide() {
    if (!updOv || updBusy) return;
    updDemo = false;
    document.removeEventListener("keydown", updKey, true);
    Array.prototype.forEach.call(document.querySelectorAll("[data-upd-inert]"), function (el) { el.inert = false; el.removeAttribute("data-upd-inert"); });
    updOv.remove(); updOv = null;
    if (updPending) toast("Update installed. Restart Atlas when you are ready (Settings > Update).");
    if (!document.querySelector(".modal-back")) ovResume();
    var b = document.querySelector("#setUpBtn");
    if (b) b.focus(); else focusInput();
  }
  function updStep(text, failed) {
    var o = updShow();
    o.classList.toggle("err", !!failed);
    o.querySelector("#updTitle").textContent = failed ? "Update did not finish" : "Updating Atlas";
    var stEl = o.querySelector("#updStep");
    if (stEl.textContent !== text) { stEl.textContent = text; stEl.classList.remove("swap"); void stEl.offsetWidth; stEl.classList.add("swap"); }
    o.dataset.phase = failed ? "0" : /^Install/.test(text) ? "2" : /^Restart/.test(text) ? "3" : "1";
    o.querySelector(".upd-actions").hidden = !failed;
    if (failed) o.querySelector("#updRetry").focus();
  }
  function runUpdate() {
    if (!api || updBusy) return;
    if (!updOv && guardBusy()) return; /* never cut off an answer that is still coming in */
    updBusy = true; ovSuspend();
    updStep("Downloading the update...");
    api.update_download().then(function (r) {
      if (!r || !r.ok) throw r;
      updStep("Installing...");
      return api.update_install();
    }).then(function (r) {
      if (!r || !r.ok) throw r;
      updPending = r.version || updAvail || "new"; updBusy = false;
      askRestart();
    }).catch(function (r) {
      updBusy = false;
      updStep((r && r.status) || "The update did not finish. Atlas is still running.", true);
    });
  }
  /* The update is installed. Let the person choose: restart now, or later (the new version starts the next time Atlas opens). */
  function askRestart() {
    var o = updShow();
    o.classList.remove("err"); o.classList.add("ask");
    o.querySelector("#updTitle").textContent = "Update installed"; o.dataset.phase = "4";
    o.querySelector("#updStep").textContent = "Restart to start using the new version.";
    o.querySelector(".upd-actions").hidden = false;
    o.querySelector("#updClose").textContent = "Later";
    o.querySelector("#updRetry").textContent = "Restart now";
    o.querySelector("#updRetry").focus();
    setUpdateBadge("");
    var b = document.querySelector("#setUpBtn"), n = document.querySelector("#setUpNote");
    if (b && n) paintUpdateRow(b, n);
  }
  function restartNow() {
    if (!api || updBusy) return;
    if (!updOv && guardBusy()) return; /* never cut off an answer that is still coming in */
    updBusy = true; if (!updOv) ovSuspend();
    var o = updShow(); o.classList.remove("ask");
    updStep("Restarting Atlas...");
    api.update_restart().then(function (r) {
      if (!r || !r.ok) throw r;
      /* this window closes in a moment and the new Atlas opens by itself; the overlay stays until then */
    }).catch(function (r) {
      updBusy = false;
      o.querySelector("#updClose").textContent = "Close"; o.querySelector("#updRetry").textContent = "Retry";
      updStep((r && r.status) || "Atlas could not restart. It is still running.", true);
    });
  }
  function paintUpdateRow(btn, note) {
    if (updPending) {
      note.textContent = "Version " + updPending + " is installed. Restart Atlas to start using it.";
      btn.textContent = "Restart now"; btn.classList.add("primary");
      return;
    }
    if (!updAvail) return;
    note.textContent = "Version " + updAvail + " is ready. Atlas restarts by itself afterwards.";
    btn.textContent = "Update now"; btn.classList.add("primary");
  }
  function checkForUpdates(btn, note) {
    if (!api || btn.classList.contains("busy")) return;
    if (updPending) { restartNow(); return; }
    if (updAvail) { runUpdate(); return; }
    btn.classList.add("busy"); btn.setAttribute("aria-busy", "true"); note.textContent = "Checking...";
    api.check_update().then(function (r) {
      if (r && r.newer) { setUpdateBadge(r.version || "new"); paintUpdateRow(btn, note); }
      else note.textContent = (r && r.status) || "Could not check for updates right now.";
    }).catch(function () { note.textContent = "Could not check for updates right now."; })
      .then(function () { btn.classList.remove("busy"); btn.removeAttribute("aria-busy"); });
  }

  /* Discord-style pop-up at the top when a new version is ready (once per version per session) */
  var updPopShown = "";
  function updPopHide() {
    var p = $("updPop"); if (!p) return;
    p.classList.remove("show"); setTimeout(function () { if (p.parentNode) p.remove(); }, 300);
  }
  function updPop(v) {
    if (!v || updPopShown === v || updBusy) return;
    try { if (sessionStorage.getItem("updPopSeen") === v) return; } catch (x) { /* ignore */ }
    updPopShown = v;
    updPopHide();
    var p = document.createElement("div"); p.id = "updPop"; p.setAttribute("role", "status");
    p.innerHTML = '' +
      '<div class="up-txt"><b>Update available</b><span>Atlas ' + (v === "new" ? "has a new version" : "v" + String(v).replace(/[^0-9a-zA-Z.\-]/g, "")) + ' is ready.</span></div>' +
      '<button type="button" class="up-go">Update now</button><button type="button" class="up-later" aria-label="Later">Later</button>';
    document.body.appendChild(p);
    updAutoHide(p);
    p.querySelector(".up-go").addEventListener("click", function () {
      try { sessionStorage.setItem("updPopSeen", v); } catch (x) { /* ignore */ }
      updPopHide(); runUpdate();
    });
    p.querySelector(".up-later").addEventListener("click", function () {
      try { sessionStorage.setItem("updPopSeen", v); } catch (x) { /* ignore */ }
      updPopHide();
    });
    requestAnimationFrame(function () { p.classList.add("show"); });
  }
  /* A new version was downloaded quietly: it installs on close (or right away with "Restart now"). */
  /* the card leaves by itself; it waits while the mouse is on it */
  function updAutoHide(p) {
    var t = 0;
    function go() { t = setTimeout(function () { p.classList.remove("show"); setTimeout(function () { p.remove(); }, 300); }, 8000); }
    p.addEventListener("mouseenter", function () { clearTimeout(t); });
    p.addEventListener("mouseleave", go);
    go();
  }
  function updCard(id, title, text, go, later, onGo) {
    updPopHide();
    var old = $("updPop"); if (old) old.remove();
    var p = document.createElement("div"); p.id = "updPop"; p.setAttribute("role", "status"); p.className = id;
    p.innerHTML = '' +
      '<div class="up-txt"><b></b><span></span></div><button type="button" class="up-go"></button><button type="button" class="up-later"></button>';
    p.querySelector("b").textContent = title; p.querySelector("span").textContent = text;
    var g = p.querySelector(".up-go"), l = p.querySelector(".up-later");
    g.textContent = go; g.hidden = !go; l.textContent = later || ""; l.hidden = !later;
    g.addEventListener("click", function () { p.remove(); if (onGo) onGo(); });
    l.addEventListener("click", function () { p.remove(); });
    document.body.appendChild(p);
    updAutoHide(p);
    requestAnimationFrame(function () { p.classList.add("show"); });
  }
  var stagedShown = "";
  function stagedPop(v) {
    if (stagedShown === v || updBusy) return;
    stagedShown = v;
    updCard("staged", "Update ready", "Installs when you close Atlas", "Update now", "", function () {
      if (guardBusy()) return;
      api.update_install().then(function (r) {
        if (!r || !r.ok) { runUpdate(); return; }
        updPending = r.version || v; restartNow();
      }).catch(noop);
    });
  }
  function quietCheck() {
    api.check_update().then(function (r) {
      if (!r || !r.newer || updPending) return;
      var v = r.version || "new";
      setUpdateBadge(v);
      if (!api.update_stage) { updPop(v); return; }
      return api.update_stage().then(function (st) { if (st && st.ok) stagedPop(st.version); else updPop(v); });
    }).catch(noop);
  }

  function startUpdateChecks(splashMs) {
    if (api.update_notice) api.update_notice().then(function (v) {
      if (!v) return;
      setTimeout(function () {
        updCard("news", "Updated to v" + v, "", "", "");
      }, splashMs);
    }).catch(noop);
    setTimeout(function () { /* quiet check, never installs anything by itself */
      quietCheck();
      setInterval(quietCheck, 30 * 60 * 1000); /* and again every 30 minutes while Atlas stays open */
    }, 5000);
  }

  function paintMemory(box) { // Settings > Memory list with a remove button per fact
    if (!box || !api || !api.memory_list) return;
    api.memory_list().then(function (items) {
      box.textContent = "";
      if (!items || !items.length) {
        var e = document.createElement("div"); e.className = "mem-empty"; e.textContent = "Nothing yet."; box.appendChild(e); return;
      }
      items.slice().reverse().forEach(function (it) {
        var row = document.createElement("div"); row.className = "mem-row";
        var t = document.createElement("span"); t.textContent = it.text;
        var x = document.createElement("button"); x.type = "button"; x.className = "mem-x"; x.textContent = "×";
        x.title = "Forget this"; x.setAttribute("aria-label", "Forget: " + it.text);
        x.addEventListener("click", function () { api.memory_remove(it.id).then(function () { paintMemory(box); }).catch(noop); });
        row.appendChild(t); row.appendChild(x); box.appendChild(row);
      });
    }).catch(noop);
  }
  function paintSched(box) { // Settings > Scheduled list: on/off + remove
    if (!box || !api || !api.sched_list) return;
    api.sched_list().then(function (items) {
      box.textContent = "";
      if (!items || !items.length) { var e = document.createElement("div"); e.className = "mem-empty"; e.textContent = "Nothing scheduled."; box.appendChild(e); return; }
      items.forEach(function (it) {
        var row = document.createElement("div"); row.className = "mem-row sch-row" + (it.on ? "" : " off");
        var t = document.createElement("span");
        var b = document.createElement("b"); b.textContent = it.desc;
        var kind = it.act === "remind" ? "Reminder" : (it.mode === "claude" ? "Task with Atlas" : "Task (free)");
        t.appendChild(b); t.appendChild(document.createTextNode(" · " + kind + ": " + it.text));
        var sw = document.createElement("button"); sw.type = "button"; sw.className = "sw sch-sw"; sw.setAttribute("role", "switch");
        sw.setAttribute("aria-checked", it.on ? "true" : "false"); sw.setAttribute("aria-label", "On: " + it.text);
        sw.addEventListener("click", function () { api.sched_toggle(it.id, !it.on).then(function () { paintSched(box); }).catch(noop); });
        var x = document.createElement("button"); x.type = "button"; x.className = "mem-x"; x.textContent = "×"; x.title = "Remove";
        x.setAttribute("aria-label", "Remove: " + it.text);
        x.addEventListener("click", function () { api.sched_remove(it.id).then(function () { paintSched(box); }).catch(noop); });
        row.appendChild(t); row.appendChild(sw); row.appendChild(x); box.appendChild(row);
      });
    }).catch(noop);
  }
  window.auraNotify = function (title, text) { // reminders and scheduled tasks: a card that stays until closed
    var box = document.getElementById("auraNotes");
    if (!box) { box = document.createElement("div"); box.id = "auraNotes"; box.setAttribute("role", "status"); document.body.appendChild(box); }
    var c = document.createElement("div"); c.className = "aura-note";
    var h = document.createElement("b"); h.textContent = title;
    var p = document.createElement("p"); p.textContent = text;
    var x = document.createElement("button"); x.type = "button"; x.className = "mem-x"; x.textContent = "×"; x.setAttribute("aria-label", "Close");
    x.addEventListener("click", function () { c.remove(); });
    c.appendChild(x); c.appendChild(h); c.appendChild(p); box.appendChild(c);
  };
  window.auraRefreshChats = function () { try { refreshSessions(); } catch (e) { /* ignore */ } };
  /* ---- Voice: mic button next to Send (recorded by Windows, written down by the local Whisper) ---- */
  (function micSetup() {
    var sb = document.getElementById("sendBtn"), ab = document.getElementById("attachBtn");
    if (!sb || !sb.parentNode || document.getElementById("micBtn")) return;
    var mic = document.createElement("button");
    mic.id = "micBtn"; mic.type = "button"; mic.className = (ab && ab.className) || "round";
    mic.title = "Talk (click, speak, click again)"; mic.setAttribute("aria-label", "Talk");
    mic.innerHTML = '<svg class="mic-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21M9 21h6"/></svg>' +
      '<span class="mic-live" aria-hidden="true"><i class="mic-dot"></i><span class="mic-bars"><b></b><b></b><b></b><b></b><b></b></span><span class="mic-time">0:00</span></span>' +
      '<span class="mic-spin" aria-hidden="true"></span>';
    sb.parentNode.insertBefore(mic, sb);
    var state = "idle", tick = 0, began = 0, bars = mic.querySelectorAll(".mic-bars b"), tm = mic.querySelector(".mic-time");
    function live() { // timer + bars that follow the voice (gentle motion of their own when Windows gives no level)
      var s = Math.floor((Date.now() - began) / 1000);
      tm.textContent = Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
      api.voice_level().then(function (lv) {
        if (state !== "rec") return;
        var t = Date.now() / 1000, base = (+lv || 0) / 100;
        Array.prototype.forEach.call(bars, function (b, i) {
          var wave = 0.28 + 0.22 * Math.sin(t * (4.2 + i * 1.3) + i * 1.7) + 0.12 * Math.sin(t * 9.1 + i);
          b.style.transform = "scaleY(" + Math.min(1, Math.max(0.18, wave + base * (0.6 + 0.4 * Math.sin(i + t * 7)))).toFixed(3) + ")";
        });
      }).catch(noop);
    }
    function paint(s) {
      state = s; mic.classList.toggle("rec", s === "rec"); mic.classList.toggle("wait", s === "wait");
      clearInterval(tick);
      if (s === "rec") { began = Date.now(); tm.textContent = "0:00"; tick = setInterval(live, 90); }
      mic.title = s === "rec" ? "Listening... click to stop" : s === "wait" ? "Writing down what you said..." : "Talk (click, speak, click again)"; }
    mic.addEventListener("click", function () {
      if (!api || !api.voice_start) return;
      if (state === "idle") {
        speakStop();
        api.voice_start().then(function (r) { if (r && r.ok) { paint("rec"); toast("Listening... click the mic again when you are done."); } else toast((r && r.status) || "No microphone."); }).catch(noop);
      } else if (state === "rec") {
        paint("wait");
        api.voice_stop().then(function (r) {
          paint("idle");
          if (r && r.ok && r.text) {
            input.value = (input.value.trim() ? input.value.replace(/\s*$/, " ") : "") + r.text;
            input.dispatchEvent(new Event("input", { bubbles: true })); input.focus();
          } else toast((r && r.status) || "I did not catch that. Try again.");
        }).catch(function () { paint("idle"); toast("Could not turn your voice into text."); });
      }
    });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && state === "rec" && api) { api.voice_cancel(); paint("idle"); } });
  })();
  function openGallery() { // all pictures Atlas made, newest first; click = open in the Windows photo app
    if (!api || !api.list_pictures || document.querySelector(".modal-back")) return;
    ovSuspend();
    var back = document.createElement("div"); back.className = "modal-back";
    var card = document.createElement("div"); card.className = "modal settings gal";
    card.setAttribute("role", "dialog"); card.setAttribute("aria-modal", "true"); card.setAttribute("aria-label", "Pictures");
    card.innerHTML = '<div class="settings-head"><h3>Pictures</h3><button type="button" class="settings-x" aria-label="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
      '<div class="settings-body"><div class="gal-grid"><div class="mem-empty">Loading...</div></div></div>' +
      '<div class="set-foot"><button type="button" class="set-btn" id="galFolder">Open folder</button><button type="button" class="set-btn" id="galDone">Done</button></div>';
    back.appendChild(card); document.body.appendChild(back);
    requestAnimationFrame(function () { back.classList.add("show"); });
    function close() { back.remove(); document.removeEventListener("keydown", esc, true); try { ovResume(); } catch (e) { /* ignore */ } }
    function esc(e) { if (e.key === "Escape") { e.stopPropagation(); close(); } }
    document.addEventListener("keydown", esc, true);
    back.addEventListener("click", function (e) { if (e.target === back) close(); });
    card.querySelector(".settings-x").addEventListener("click", close);
    card.querySelector("#galDone").addEventListener("click", close);
    card.querySelector("#galFolder").addEventListener("click", function () { api.open_pictures_folder().catch(noop); });
    api.list_pictures(300).then(function (list) {
      var grid = card.querySelector(".gal-grid"); grid.textContent = "";
      if (!list || !list.length) { var e = document.createElement("div"); e.className = "mem-empty"; e.textContent = "No pictures yet. Ask Atlas to draw something."; grid.appendChild(e); return; }
      list.forEach(function (p) {
        var b = document.createElement("button"); b.type = "button"; b.className = "gal-item"; b.title = p.name + " (click to open)";
        var img = document.createElement("img"); img.loading = "lazy"; img.alt = p.name; img.src = p.url;
        b.appendChild(img);
        b.addEventListener("click", function () { api.open_media(p.path).catch(noop); });
        grid.appendChild(b);
      });
    }).catch(noop);
  }
  /* Settings > Local models: what is on this PC, and models that can be downloaded (Atlas's own engine) */
  function useLocal(name, label) { // pick a model of this PC for the open chat
    return loadModels().then(function () {
      var m = MODES.filter(function (x) { return x.id === "ol:" + name; })[0] || MODES.filter(function (x) { return x.id === "qwen" && name === "qwen3.8:27b"; })[0];   // the main helper has its own row
      if (!m) { toast(label + " is not ready yet."); return; }
      keepMode(currentId, m.id); setMode(m); toast("Atlas now uses " + label + ".");
    });
  }
  var setupTimer = 0;
  function watchSetup() { // the one-click setup goes on when Settings is closed: say when it is done
    if (setupTimer) return;
    setupTimer = setInterval(function () {
      api.engine_state().then(function (s) {
        var b = s && s.best, open = !!document.getElementById("setLocal");
        if (!setupTimer || (b && b.dl && b.dl.running)) return;
        clearInterval(setupTimer); setupTimer = 0;
        if (s && s.fresh) {
          api.engine_do("seen", "");
          if (open || !messagesEl.querySelector(".msg")) useLocal(s.fresh, b.label);   // never change the model in the middle of a chat
          else { loadModels(); toast(b.label + " is ready. Pick it in the model menu."); }
        } else if (b && b.dl && b.dl.error && !open) toast("The model setup stopped: " + b.dl.error);
      }).catch(noop);
    }, 2000);
  }
  /* a model is downloading: say when it is ready, also when Settings and the model menu are closed */
  var getting = {}, getTimer = 0;
  function watchGet(id, label) {
    if (id) getting[id] = label;
    if (getTimer) return;
    getTimer = setInterval(function () {
      api.engine_state().then(function (s) {
        if (!s || !s.models) return;
        var dls = {}; s.more.concat(s.found || []).forEach(function (m) { dls[m.id] = m.dl; });
        Object.keys(getting).forEach(function (k) {
          if (dls[k] && dls[k].running) return;
          var name = getting[k]; delete getting[k];
          if (dls[k] && dls[k].error) toast(name + ": " + dls[k].error);
          else if ((s.have || []).indexOf(k) >= 0 || s.models.some(function (m) { return m.name === k; })) { loadModels(); toast(name + " is ready. Pick it in the model menu."); }
        });
        if (!Object.keys(getting).length) { clearInterval(getTimer); getTimer = 0; }
      }).catch(noop);
    }, 2000);
  }
  window.atlasDl = function (b, word, pct) {   // the round download button: arrow, ring with a stop square, or try again
    var P = { Get: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>', "Try again": '<path d="M20 12a8 8 0 1 1-2.500-5.800M20 3.500V8h-4.500"/>', Stop: '<rect x="8" y="8" width="8" height="8" rx="1.500"/>' };
    b.classList.add("dl-btn"); b.classList.toggle("on", word === "Stop"); b.title = word;
    b.innerHTML = (word === "Stop" ? '<svg class="ring" viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r="13"/><circle class="p" cx="15" cy="15" r="13" pathLength="100"/></svg>' : "") +
      '<svg viewBox="0 0 24 24" aria-hidden="true">' + P[word] + "</svg><span>" + word + "</span>";
    if (word === "Stop") b.style.setProperty("--p", Math.max(0, Math.min(100, +pct || 0)));
    return b;
  };
  window.atlasModels = {   // for the model menu
    on: function () { return !!(api && api.engine_state && api.engine_search); },
    reload: function () { return loadModels(); },
    state: function () { return api.engine_state(); },
    search: function (q, start) { return api.engine_search(q, start || 0, !!settings.uncensored); },
    get: function (id, label) { return api.engine_do("get", id).then(function (r) { if (r && r.ok) watchGet(id, label); return r; }); },
    stop: function (id) { delete getting[id]; return api.engine_do("stop", id); }
  };
  function localModels(sec) {
    var box = sec.querySelector(".lm-list"), note = sec.querySelector(".mem-note"), timer = 0, had = "", found = null, asked = 0;
    var form = sec.querySelector("form"), inp = form.querySelector("input"), go = form.querySelector("button"), FIT = { good: "runs well on this PC", slow: "slow on this PC", no: "too big for this PC", "new": "needs a newer Atlas" };
    function gb(n) { return (n / 1e9).toFixed(1) + " GB"; }
    function row(title, small, btn, danger, fn, pct, main) {
      var r = document.createElement("div"); r.className = "set-row";
      var t = document.createElement("div"); t.className = "t";
      var b = document.createElement("b"); b.textContent = title;
      var s = document.createElement("small"); s.textContent = small;
      t.appendChild(b); t.appendChild(s); r.appendChild(t);
      if (btn) { var x = document.createElement("button"); x.type = "button"; x.className = "set-btn" + (danger ? " danger" : main ? " primary" : ""); x.textContent = btn;
        if (btn === "Get" || btn === "Stop" || btn === "Try again") window.atlasDl(x, btn, pct);
        x.setAttribute("aria-label", btn + " " + title); x.addEventListener("click", function () { x.disabled = true; fn(); }); r.appendChild(x); }
      box.appendChild(r);
    }
    function act(what, name, label) { return (what === "get" ? window.atlasModels.get(name, label) : what === "stop" && name !== "setup" ? window.atlasModels.stop(name) : api.engine_do(what, name)).then(function (r) {
      if (r && r.ok === false) toast(what === "remove" ? "This model could not be removed. If it is answering right now, wait until it is done." : "That did not start. Please try again.");
      paint.key = ""; paint();   // always draw again: a pressed button must never stay grey
    }, function () { paint.key = ""; paint(); }); }
    function dlRow(title, small, id, dl, get) {
      if (dl && dl.running) row(title, dl.pct + "% downloaded", "Stop", false, function () { act("stop", id); }, dl.pct);
      else row(title, dl && dl.error ? dl.error : small, dl && dl.error ? "Try again" : "Get", false, get);
    }
    function bestRow(b) { // one click: the best model for this PC
      if (!b || (found && !(b.dl && b.dl.running))) return;
      if (b.dl && b.dl.running) {
        watchSetup();
        row("Setting up " + b.label, b.dl.starting ? "Starting it for the first time" : b.dl.pct + "% downloaded. You can close Settings, but keep Atlas open.", "Stop", false, function () { act("stop", "setup"); }, b.dl.pct);
      } else if (b.have) row("Best for this PC: " + b.label, "Already here and ready", "Use", false, function () { useLocal(b.id, b.label).then(function () { paint.key = ""; paint(); }); });
      else row("Set up the best model for this PC", b.dl && b.dl.error ? b.dl.error : b.label + " · " + gb(b.size) + (b.slow ? " · answers will be slow without a graphics card" : " · Atlas does everything for you"),
        b.dl && b.dl.error ? "Try again" : "Set up", false, function () { act("setup").then(watchSetup); }, null, true);
    }
    function addFile() {
      api.engine_add().catch(function () { return { error: "Could not add this file. Please try again." }; }).then(function (r) {
        if (r && r.error) toast(r.error); else if (r && r.name) toast(r.name + " is added.");
        paint.key = ""; paint();
      });
    }
    function search() {
      clearTimeout(typed);
      var v = inp.value.trim(), n = ++asked;
      if (!v) { found = null; paint(); return; }
      go.disabled = true; go.textContent = "Searching";
      window.atlasModels.search(v).catch(function () { return { rows: [], error: "The search did not work. Please try again." }; }).then(function (r) {
        go.disabled = false; go.textContent = "Search";
        if (n !== asked) return;
        found = r || { rows: [] }; paint();
      });
    }
    form.addEventListener("submit", function (ev) { ev.preventDefault(); if (!go.disabled) search(); });
    var typed = 0;
    inp.addEventListener("input", function () { clearTimeout(typed); var v = inp.value.trim(); if (!v && found) search(); else if (v.length > 1) typed = setTimeout(function () { go.disabled = false; search(); }, 450); });
    var sw = sec.querySelector("#setUnc");
    function paintSw() { sw.setAttribute("aria-checked", settings.uncensored ? "true" : "false"); }
    sw.addEventListener("click", function () { settings.uncensored = !settings.uncensored; saveSettings(); paintSw(); if (found) search(); }); paintSw();
    function paint() {
      clearTimeout(timer);
      if (!document.contains(sec)) return;
      api.engine_state().then(function (s) {
        if (!s || !s.models) return;
        sec.hidden = false;
        note.textContent = (s.card ? "Runs on your " + s.card.replace("NVIDIA GeForce ", "") + "." : "Runs on your processor, so small models work best.") +
          " Free, private, and works without internet.";
        var key = JSON.stringify([s, found]), names = s.models.map(function (m) { return m.name; }).join();
        if (key !== paint.key) {
          paint.key = key; box.textContent = "";
          var b = s.best, setting = !!(b && b.dl && b.dl.running);
          bestRow(b);
          if (!s.ready && !setting && (s.models.length || s.base_dl)) dlRow("Files to run models", "Needed once, small", "engine-vulkan", s.base_dl, function () { act("base"); });
          s.models.forEach(function (m) {
            var on = s.loaded === m.name, where = { card: "running now", both: "running now, partly on the processor (it is bigger than your card)", cpu: "running now on the processor (slow)" }[s.where];
            row(m.label || m.name.split("/").pop().replace(/:latest$/, ""), gb(m.size) + (m.linked ? " · your own file" : "") + (on ? " · " + where : ""), m.own ? "Delete" : m.linked ? "Remove" : "", m.own, function () {
              if (m.linked) { act("remove", m.name); return; }   // only off the list: the file stays
              askConfirm({ title: "Delete this model?", text: "It frees " + gb(m.size) + ". You can download it again later.", ok: "Delete", danger: true })
                .then(function (yes) { paint.key = ""; if (yes) act("remove", m.name); else paint(); });
            });
          });
          if (s.nvidia && s.ready && !s.cuda && !setting) dlRow("Faster files for your NVIDIA card", s.cuda_mb + " MB, optional", "engine-cuda", s.cuda_dl, function () { act("faster"); });
          var dls = {}; (s.found || []).forEach(function (m) { dls[m.id] = m.dl; });
          var shown = {}; (found ? found.rows : []).forEach(function (m) { shown[m.id] = 1; });
          (s.found || []).forEach(function (m) { if (!shown[m.id]) dlRow(m.label, gb(m.size), m.id, m.dl, function () { act("get", m.id, m.label); }); });
          if (found) {
            var h = document.createElement("p"); h.className = "lm-h"; h.textContent = found.error || "From Hugging Face"; box.appendChild(h);
            found.rows.forEach(function (m) {
              var got = (s.have || []).indexOf(m.id) >= 0, small = "by " + m.maker + " · " + gb(m.size) + " · " + (got ? "on this PC" : FIT[m.fit] + (m.fit === "good" && m.size < 3.5e9 ? " · small, for simple questions" : ""));
              if (got || ((m.fit === "no" || m.fit === "new") && !dls[m.id])) row(m.label, small);
              else dlRow(m.label, small, m.id, dls[m.id], function () { act("get", m.id, m.label); });
            });
          }
          s.more.filter(function (m) { return !found || (m.dl && m.dl.running); }).filter(function (m) { return (m.fit !== "no" || m.dl) && !(b && b.id === m.id && !m.dl); }).forEach(function (m) {
            dlRow(m.label, m.note + " · " + gb(m.size) + (m.fit === "slow" ? " · slow on this PC" : ""), m.id, m.dl, function () { act("get", m.id, m.label); });
          });
          if (!found && api.engine_add) row("Add a model file", "A .gguf file you already have. It stays where it is.", "Choose", false, addFile);
          if (had && had !== names ) loadModels();
          had = names || "-";
        }
        var busy = (s.cuda_dl && s.cuda_dl.running) || (s.base_dl && s.base_dl.running) || (s.best && s.best.dl && s.best.dl.running) || s.more.concat(s.found || []).some(function (m) { return m.dl && m.dl.running; });
        timer = setTimeout(paint, busy ? 1000 : 4000);
      }).catch(noop);
    }
    paint();
  }
  function paintUsage(box, u) { // Settings > Usage: free work on this PC vs Claude
    if (!box) return;
    box.textContent = "";
    if (!u || !u.month) { box.textContent = "No usage counted yet."; return; }
    function fmtTok(n) { n = +n || 0; return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n); }
    function tile(big, label, cls) {
      var d = document.createElement("div"); d.className = "use-tile " + (cls || "");
      var b = document.createElement("b"); b.textContent = big;
      var s = document.createElement("small"); s.textContent = label;
      d.appendChild(b); d.appendChild(s); box.appendChild(d);
    }
    var m = u.month, all = u.total || m, n = (m.local || 0) + (m.claude || 0);
    var pct = n ? Math.round(100 * (m.local || 0) / n) : 0;
    tile(String(m.local || 0), "free on this PC this month (" + fmtTok(m.local_tokens) + " tokens)", "free");
    tile(String(m.claude || 0), "with Claude this month (" + fmtTok(m.claude_tokens) + " tokens)", "paid");
    tile("$" + (+m.cost || 0).toFixed(2), "Claude's work at API prices this month (your plan may cover it)", "");
    tile(pct + "%", "of tasks done free this month. All time: " + (all.local || 0) + " free, " + (all.claude || 0) + " with Claude", "");
  }
  function openSettings() {
    if (document.querySelector(".modal-back")) return;
    ovSuspend();
    var prev = document.activeElement, closed = false;
    var back = document.createElement("div"); back.className = "modal-back";
    var card = document.createElement("div"); card.className = "modal settings";
    card.setAttribute("role", "dialog"); card.setAttribute("aria-modal", "true"); card.setAttribute("aria-labelledby", "setTitle");
    var X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    card.innerHTML =
      '<div class="settings-head"><h3 id="setTitle">Settings</h3><button type="button" class="settings-x" aria-label="Close">' + X + '</button></div>' +
      '<div class="settings-body">' +
      '<section class="set-sec"><h4>Updates</h4>' +
        '<div class="set-row"><div class="t"><b>Atlas <span id="setVer"></span></b><small id="setUpNote">See if a newer version is ready.</small></div><button type="button" class="set-btn" id="setUpBtn">Check now</button></div></section>' +
      '<section class="set-sec"><h4>Look</h4>' +
        '<div class="set-row"><div class="t"><b>Theme</b><small>System follows your Windows setting.</small></div><div class="seg" id="setTheme" role="group" aria-label="Theme"></div></div>' +
        '<div class="set-row"><div class="t"><b>Text size</b><small>Size of the words in the chat.</small></div><div class="seg" id="setSize" role="group" aria-label="Text size"></div></div>' +
        '<div class="set-row"><div class="t"><b>Calm effects</b><small>Turns off fades and other small animations.</small></div><button type="button" class="sw" id="setCalm" role="switch" aria-label="Calm effects"></button></div></section>' +
      '<section class="set-sec"><h4>Chat</h4>' +
        '<div class="set-row"><div class="t"><b>Enter sends the message</b><small>Off: Enter makes a new line and Ctrl+Enter sends.</small></div><button type="button" class="sw" id="setEnter" role="switch" aria-label="Enter sends the message"></button></div>' +
        '<div class="set-row"><div class="t"><b>Read answers aloud</b><small>Atlas speaks every new answer. The speaker button on an answer works any time.</small></div><button type="button" class="sw" id="setSpeak" role="switch" aria-label="Read answers aloud"></button></div>' +
        '<div class="set-row"><div class="t"><b>Notify me when Atlas finishes</b><small>A Windows notification when a task is done while Atlas is in the background. Click it to open the chat.</small></div><button type="button" class="sw" id="setNotify" role="switch" aria-label="Notify me when Atlas finishes"></button></div>' +
        '<div class="set-row"><div class="t"><b>Start Atlas in mode</b><small>The mode that is picked when Atlas opens.</small></div><select class="set-select" id="setMode" aria-label="Start mode"></select></div></section>' +
      '<section class="set-sec" id="setLocal" hidden><h4>Local models</h4><p class="mem-note"></p><form class="mem-add"><input type="text" maxlength="200" placeholder="Find a model, e.g. mistral" aria-label="Find a model on Hugging Face"><button type="submit" class="set-btn">Search</button></form><div class="lm-list"></div><div class="set-row"><div class="t"><b>Show uncensored models</b><small>Models changed by others so they refuse less. Off: they are left out of the search.</small></div><button type="button" class="sw" id="setUnc" role="switch" aria-label="Show uncensored models"></button></div></section>' +
      '<section class="set-sec"><h4>Memory</h4><p class="mem-note">What Atlas remembers about you in every chat. Tell Atlas “remember …” or add it here.</p>' +
        '<div class="mem-list" id="setMem"></div>' +
        '<form class="mem-add" id="setMemForm"><input type="text" id="setMemIn" maxlength="300" placeholder="e.g. I like short answers" aria-label="Add a memory"><button type="submit" class="set-btn">Add</button></form>' +
        '<div class="set-row"><div class="t"><b>Forget everything</b><small>Atlas forgets all of the above.</small></div><button type="button" class="set-btn danger" id="setMemWipe">Forget</button></div></section>' +
      '<section class="set-sec"><h4>Scheduled</h4><p class="mem-note">Reminders and tasks Atlas runs by itself while it is open. You can also just ask: “every morning at 8 tidy my Downloads”.</p>' +
        '<div class="mem-list" id="setSched"></div>' +
        '<form class="sch-add" id="setSchForm"><input type="text" id="schText" maxlength="500" placeholder="What to do or remind you of" aria-label="What to do">' +
        '<select id="schAct" aria-label="Kind"><option value="remind">Remind me</option><option value="local">Run it (free)</option><option value="claude">Run it with Atlas</option></select>' +
        '<select id="schRep" aria-label="When"><option value="once">Once at</option><option value="daily">Every day at</option><option value="weekly">Every week on</option><option value="every">Every … minutes</option></select>' +
        '<select id="schDay" aria-label="Day" hidden><option value="0">Monday</option><option value="1">Tuesday</option><option value="2">Wednesday</option><option value="3">Thursday</option><option value="4">Friday</option><option value="5">Saturday</option><option value="6">Sunday</option></select>' +
        '<input type="time" id="schTime" value="08:00" aria-label="Time"><input type="number" id="schMin" min="1" value="60" aria-label="Minutes" hidden>' +
        '<button type="submit" class="set-btn">Add</button></form></section>' +
      '<section class="set-sec"><h4>Usage</h4><div class="use-grid" id="setUse"><span class="use-wait">Counting...</span></div></section>' +
      '<section class="set-sec"><h4>Your chats</h4>' +
        '<div class="set-row"><div class="t"><b>Save this chat as a file</b><small>A plain text file you can keep or send.</small></div><button type="button" class="set-btn" id="setExport">Save</button></div>' +
        '<div class="set-row"><div class="t"><b>Open the chats folder</b><small>Where Atlas keeps your chats on this PC.</small></div><button type="button" class="set-btn" id="setFolder">Open</button></div>' +
        '<div class="set-row"><div class="t"><b>Delete all chats</b><small>Removes every chat. This can’t be undone.</small></div><button type="button" class="set-btn danger" id="setWipe">Delete all</button></div></section>' +
      '<section class="set-sec"><h4>Shortcuts</h4><div class="keys">' +
        '<kbd id="setHotKey">Alt+Space</kbd><span>Open Atlas from anywhere in Windows (again = hide)</span>' +
        '<kbd>Ctrl+B</kbd><span>Show or hide the chat list</span><kbd>Esc</kbd><span>Stop Atlas while it is answering</span>' +
        '<kbd>Enter</kbd><span>Send (or new line, see above)</span><kbd>Shift+Enter</kbd><span>New line</span></div></section>' +
      '<section class="set-sec"><h4>About</h4><p class="set-about">Atlas — your personal assistant, built by Amar &amp; Arry.</p></section>' +
      '</div><div class="set-foot"><button type="button" class="set-btn" id="setDone">Done</button></div>';
    back.appendChild(card); document.body.appendChild(back);
    requestAnimationFrame(function () { back.classList.add("show"); });
    var q = function (id) { return card.querySelector("#" + id); };

    if (api) api.get_version().then(function (v) { q("setVer").textContent = "v" + v; }).catch(noop);
    if (api && api.engine_state) localModels(q("setLocal"));
    paintMemory(q("setMem"));
    paintSched(q("setSched"));
    function schPaintForm() { var r = q("schRep").value; q("schDay").hidden = r !== "weekly"; q("schTime").hidden = r === "every"; q("schMin").hidden = r !== "every"; }
    q("schRep").addEventListener("change", schPaintForm);
    q("setSchForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var a = q("schAct").value;
      var spec = { text: q("schText").value.trim(), act: a === "remind" ? "remind" : "task", mode: a === "claude" ? "claude" : "local",
        repeat: q("schRep").value, time: q("schTime").value, day: +q("schDay").value, minutes: +q("schMin").value };
      if (!spec.text) { q("schText").focus(); return; }
      api.sched_add(spec).then(function (r) { toast((r && r.status) || "Could not schedule that."); if (r && r.ok) { q("schText").value = ""; paintSched(q("setSched")); } }).catch(noop);
    });
    if (api && api.hotkey_name) api.hotkey_name().then(function (n) { if (n) q("setHotKey").textContent = n; }).catch(noop);
    q("setMemForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var inp = q("setMemIn"), v = inp.value.trim();
      if (!v || !api) return;
      api.memory_add(v).then(function () { inp.value = ""; paintMemory(q("setMem")); }).catch(noop);
    });
    q("setMemWipe").addEventListener("click", function () {
      if (!api || !window.confirm("Forget everything Atlas remembers about you?")) return;
      api.memory_clear().then(function () { paintMemory(q("setMem")); toast("Atlas forgot everything."); }).catch(noop);
    });
    if (api && api.usage_stats) api.usage_stats().then(function (u) { paintUsage(q("setUse"), u); }).catch(noop);
    q("setUpBtn").addEventListener("click", function () { checkForUpdates(q("setUpBtn"), q("setUpNote")); });
    paintUpdateRow(q("setUpBtn"), q("setUpNote"));

    var seg = q("setSize");
    function paintSeg() { Array.prototype.forEach.call(seg.children, function (b) { var on = b.dataset.v === settings.size; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on ? "true" : "false"); }); }
    [["small", "Small"], ["normal", "Normal"], ["large", "Large"]].forEach(function (o) {
      var b = document.createElement("button"); b.type = "button"; b.textContent = o[1]; b.dataset.v = o[0];
      b.addEventListener("click", function () { settings.size = o[0]; saveSettings(); applySettings(); paintSeg(); });
      seg.appendChild(b);
    });
    function toggle(id, key) {
      var b = q(id);
      function paint() { b.setAttribute("aria-checked", settings[key] ? "true" : "false"); }
      b.addEventListener("click", function () { settings[key] = !settings[key]; saveSettings(); applySettings(); paint(); });
      paint();
    }
    toggle("setCalm", "calm"); toggle("setEnter", "enterSends"); toggle("setSpeak", "speak"); toggle("setNotify", "notify"); paintSeg();
    var tseg = q("setTheme"), TH = window.auraTheme;
    function paintTheme() { Array.prototype.forEach.call(tseg.children, function (b) { var on = TH && b.dataset.v === TH.get(); b.classList.toggle("on", !!on); b.setAttribute("aria-pressed", on ? "true" : "false"); }); }
    [["auto", "System"], ["light", "Light"], ["dark", "Dark"]].forEach(function (o) {
      var b = document.createElement("button"); b.type = "button"; b.textContent = o[1]; b.dataset.v = o[0];
      b.addEventListener("click", function () { if (TH) TH.set(o[0]); paintTheme(); });
      tseg.appendChild(b);
    });
    paintTheme();
    var sel = q("setMode");
    MODES.forEach(function (m) { var o = document.createElement("option"); o.value = m.id; o.textContent = m.label; sel.appendChild(o); });
    var lastO = document.createElement("option"); lastO.value = ""; lastO.textContent = "Last used"; sel.insertBefore(lastO, sel.firstChild);
    sel.value = settings.startWith || ""; if (sel.selectedIndex < 0) sel.value = "";
    sel.addEventListener("change", function () { settings.startWith = sel.value; saveSettings(); });

    q("setExport").addEventListener("click", function () {
      if (!api || !currentId) { toast("Open a chat first."); return; }
      api.export_chat(currentId).then(function (r) { toast((r && r.status) || "Could not save the chat."); }).catch(function () { toast("Could not save the chat."); });
    });
    q("setFolder").addEventListener("click", function () {
      if (api) api.open_chats_folder().then(function (r) { if (r && r.status !== "Opened.") toast(r.status); }).catch(noop);
    });
    q("setWipe").addEventListener("click", function () {
      if (!api || guardBusy()) return;
      askConfirm({ title: "Delete all chats?", text: "Every chat (" + sessions.length + ") and all its messages will be removed. This can’t be undone.", ok: "Delete all", danger: true })
        .then(function (yes) {
          if (!yes) return;
          return api.delete_all_sessions().then(function () {
            queue.slice().forEach(function (q) { chatGone(q.sid); }); Object.keys(workStore).forEach(chatGone);
            currentId = null; messagesEl.textContent = "";
            return refreshSessions().then(function () { return newChat(); });
          }).then(function () { toast("All chats deleted."); });
        }).catch(function () { toast("Could not delete the chats."); });
    });

    function close() {
      if (closed) return; closed = true;
      document.removeEventListener("keydown", onKey, true);
      back.classList.remove("show");
      setTimeout(function () {
        back.remove(); ovResume();
        if (prev && prev.focus && document.contains(prev)) { try { prev.focus(); } catch (e) { /* ignore */ } } else focusInput();
      }, 180);
    }
    function onKey(e) {
      /* Esc closes settings only when no confirm dialog is stacked on top of it */
      if (document.querySelectorAll(".modal-back").length !== 1) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === "Tab") trapTab(card, e);
    }
    document.addEventListener("keydown", onKey, true);
    back.addEventListener("mousedown", function (e) { if (e.target === back) close(); });
    card.querySelector(".settings-x").addEventListener("click", close);
    q("setDone").addEventListener("click", close);
    q("setDone").focus();
  }
  $("settingsBtn").addEventListener("click", openSettings);
  buildPills();
  MODES.forEach(function (m) { if (m.id === (settings.startWith || "atlas") && m.id !== mode) setMode(m); });

  /* ---------- loading screen: Hermes particle loader + "Connecting…", hidden after about 2.4 s (300 ms fade) ---------- */
  (function () {
    var s = $("splash"), t0 = Date.now();
    if (!s) return;
    var host = $("spLoader"), stopLoader = host && window.auraLoader ? window.auraLoader(host) : null;
    var hidden = false;
    function hide() {
      if (hidden) return;
      hidden = true;
      setTimeout(function () {
        s.classList.add("hide");
        setTimeout(function () { if (stopLoader) stopLoader(); s.remove(); }, 400);
      }, Math.max(0, 700 - (Date.now() - t0)));   // short enough to feel instant, long enough not to flash
    }
    window.__splashDone = hide;   // called as soon as the first chat is on screen
    setTimeout(hide, 6000); // failsafe: never stay on the loading screen
  })();

  /* ---------- front page: now the #welcome block in index.html (dataset kept for compatibility) ---------- */
  messagesEl.dataset.typed = "What shall we build?";

  if (window.pywebview && window.pywebview.api) ready();
  window.addEventListener("pywebviewready", ready);
  (function () {  // the ready event can be missed or come before the API exists: keep trying for a while
    var tries = 0, t = setInterval(function () {
      if (started || ++tries > 120) { clearInterval(t); return; }
      ready();
    }, 500);
  })();
})();

/* ---------- Hermes-style cosmetics only (no app logic): icon rail, chat filter, top-bar title,
   send-button state, scroll-to-bottom button, light/dark switch ---------- */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var root = document.documentElement, body = document.body;
  var forward = function (railId, targetId) {
    var r = $(railId), t = $(targetId);
    if (r && t) r.addEventListener("click", function () { t.click(); });
  };

  // theme: follows Windows ("auto") until the user picks light or dark; the choice is remembered
  var mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  function isLight() { var t = root.dataset.theme; return t === "light" || (t !== "dark" && !!mq && mq.matches); }
  function paintTheme() {
    root.classList.toggle("is-light", isLight());
    try { if (window.pywebview && window.pywebview.api && window.pywebview.api.win_theme) window.pywebview.api.win_theme(isLight()); } catch (e) { /* ignore */ }
  }
  function setTheme(t) {
    root.dataset.theme = t;
    try { localStorage.setItem("auraTheme", t); } catch (e) { /* ignore */ }
    paintTheme();
  }
  try { var th = localStorage.getItem("auraTheme"); root.dataset.theme = (th === "light" || th === "dark") ? th : "auto"; } catch (e) { root.dataset.theme = "auto"; }
  paintTheme();
  if (mq) { if (mq.addEventListener) mq.addEventListener("change", paintTheme); else if (mq.addListener) mq.addListener(paintTheme); }
  window.auraTheme = { get: function () { return root.dataset.theme; }, set: setTheme };
  $("railTheme").addEventListener("click", function () { setTheme(isLight() ? "dark" : "light"); });

  // rail buttons forward to the real controls
  // on the Agents page the Chats button takes you back to your chat (instead of only showing/hiding the list)
  $("railChat").addEventListener("click", function (e) {
    if (window.atlasAgents && window.atlasAgents.isOpen && window.atlasAgents.isOpen()) {
      e.stopImmediatePropagation(); window.atlasAgents.close();
      if (body.classList.contains("sb-hidden")) $("sbToggle").click();
    }
  }, true);
  forward("railChat", "sbToggle");
  forward("railNew", "newChat");
  $("railAgents").addEventListener("click", function () { if (window.atlasAgents) window.atlasAgents.toggle(); });
  if ($("railConn")) $("railConn").addEventListener("click", function () { if (window.atlasConnections) window.atlasConnections.toggle(); });
  forward("railSettings", "settingsBtn");
  $("railLogo").addEventListener("mousedown", function (e) {
    var b = document.querySelector("#sidebar .brand");
    if (b && e.button === 0) b.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
  });
  function syncRail() {
    $("railChat").classList.toggle("on", !body.classList.contains("sb-hidden"));
    // the globe is not lit when the preview opens (it looked like a second thing got switched on)
  }
  new MutationObserver(syncRail).observe(body, { attributes: true, attributeFilter: ["class"] });
  new MutationObserver(syncRail).observe($("preview"), { attributes: true, attributeFilter: ["class"] });
  syncRail();

  // chat filter (client-side, on the rendered rows) + centered title of the open chat
  var list = $("sessionList"), filter = $("chatFilter"), title = $("chatTitle");
  var noMatch = document.createElement("div");
  noMatch.className = "side-empty"; noMatch.setAttribute("role", "status");
  noMatch.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg><span>No chats match</span>';
  function applyFilter() {
    var q = filter.value.trim().toLowerCase(), shown = 0;
    var rows = list.querySelectorAll(".session");
    Array.prototype.forEach.call(rows, function (row) {
      var out = !!q && (row.title || row.textContent).toLowerCase().indexOf(q) < 0;
      row.classList.toggle("filtered-out", out);
      if (!out) shown++;
    });
    var want = !!q && rows.length > 0 && shown === 0;
    if (want && noMatch.parentNode !== list) list.appendChild(noMatch);
    else if (!want && noMatch.parentNode) noMatch.remove();
  }
  // arrow keys move between chat rows
  list.addEventListener("keydown", function (e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    var a = document.activeElement, cur = a && a.closest ? a.closest(".session, .more-chats") : null;
    if (!cur) return;
    var rows = Array.prototype.filter.call(list.querySelectorAll(".session, .more-chats"), function (r) { return !r.classList.contains("filtered-out"); });
    var i = rows.indexOf(cur); if (i < 0) return;
    e.preventDefault();
    var n = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
    rows[n].focus();
  });
  function syncTitle() {
    var a = list.querySelector(".session.active span");
    var t = a ? a.textContent : "";
    if (title.textContent !== t) title.textContent = t;
  }
  filter.addEventListener("input", applyFilter);
  filter.addEventListener("keydown", function (e) { if (e.key === "Escape" && filter.value) { e.stopPropagation(); filter.value = ""; applyFilter(); } });
  new MutationObserver(function (recs) {
    // ignore the observer's own "no matches" note going in or out (avoids a feedback loop)
    if (recs.every(function (r) { return Array.prototype.every.call(r.addedNodes, function (n) { return n === noMatch; })
      && Array.prototype.every.call(r.removedNodes, function (n) { return n === noMatch; }); })) return;
    applyFilter(); syncTitle();
  }).observe(list, { childList: true });
  syncTitle();

  // send button turns accent when there is text
  var input = $("input"), composer = $("composer");
  function syncSend() { composer.classList.toggle("has-text", input.value.trim().length > 0); }
  ["input", "change"].forEach(function (ev) { input.addEventListener(ev, syncSend); }); // the app fires "input" after clearing the box

  // round scroll-to-bottom button
  var msgs = $("messages"), down = $("toBottom");
  function syncDown() { down.classList.toggle("show", msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight > 240); }
  msgs.addEventListener("scroll", syncDown);
  new MutationObserver(syncDown).observe(msgs, { childList: true });
  down.addEventListener("click", function () { msgs.scrollTo({ top: msgs.scrollHeight, behavior: "smooth" }); input.focus(); });

  // mode picker (Hermes model-menu style): menu items .click() the hidden real pills, so the app logic is unchanged
  var DESC = {}; // the one-line descriptions now come with each model (MODES tip / the catalog)
  var pills = $("pills"), modeBtn = $("modeBtn"), modeLabel = $("modeLabel"), menu = $("modeMenu"), kb = -1;
  var CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  var search = null;
  function items() { return Array.prototype.slice.call(menu.querySelectorAll(".mode-item")).filter(function (it) { return !it.hidden; }); }
  var FAV_KEY = "auraFavs", provFilter = "";
  function getFavs() { try { return JSON.parse(localStorage.getItem(FAV_KEY) || "[]") || []; } catch (e) { return []; } }
  function setFavs(list) { try { localStorage.setItem(FAV_KEY, JSON.stringify(list)); } catch (e) { /* ignore */ } }
  /* ---- any model: what you type is also looked up on Hugging Face, each with a Get button ---- */
  var more = document.createElement("div"); more.className = "mode-get"; more.hidden = true;
  var MF = { good: "runs well on this PC", slow: "works, but slow on this PC", no: "too big for this PC", "new": "needs a newer Atlas" };
  var mq = "", mState = null, mRows = null, mNext = 0, mErr = "", mHid = 0, mBusy = false, mSeq = 0, mTimer = 0, mPoll = 0, mPainted = "";
  function M() { return window.atlasModels && window.atlasModels.on() ? window.atlasModels : null; }
  function moreFits() { return (!provFilter || provFilter === "Local") && !kindFilter; }
  function moreLook(add) {   // ask for the first results, or the next ones
    var n = ++mSeq, q = mq; mBusy = true; morePaint();
    M().search(q, add ? mNext : 0).catch(function () { return { rows: [], error: "The search did not work. Please try again." }; }).then(function (r) {
      if (n !== mSeq) return;
      r = r || {}; mBusy = false; mErr = r.error || ""; mNext = r.next || 0; mHid = r.hidden || 0;
      var seen = {}; if (add) (mRows || []).forEach(function (x) { seen[x.id] = 1; });
      mRows = (add ? mRows || [] : []).concat((r.rows || []).filter(function (x) { return !seen[x.id]; }));
      morePaint();
    });
  }
  function moreTyped() {
    var q = search ? search.value.trim() : "";
    if (q !== mq) {
      mq = q; mSeq++; clearTimeout(mTimer); mRows = null; mNext = 0; mErr = ""; mBusy = false;
      if (q.length > 1 && M() && mState) { mBusy = true; mTimer = setTimeout(function () { moreLook(false); }, 450); }
    }
    morePaint();
  }
  var mGone = "";
  function moreAgain() { mPainted = ""; moreTick(); }   // after a press: draw again, whatever came back
  function moreTick() {   // keeps the progress moving while the menu is open
    clearTimeout(mPoll); if (!M()) return;
    M().state().then(function (s) {
      var first = !mState; mState = s && s.models ? s : null;
      if (first && mState && search) { search.placeholder = "Search any model"; if (mq.length > 1 && !mRows && !mBusy) moreLook(false); }
      morePaint();
      if (mState && isOpen()) { // a model that was deleted somewhere else leaves the menu
        var here = {}; mState.models.forEach(function (m) { here["ol:" + m.name] = 1; });
        var gone = Array.prototype.filter.call(menu.querySelectorAll('.mode-item[data-id^="ol:"]'), function (it) { return !here[it.dataset.id]; }).map(function (it) { return it.dataset.id; }).join();
        if (gone && gone !== mGone) M().reload(); mGone = gone;
      }
      var run = mState && mState.more.concat(mState.found || []).some(function (m) { return m.dl && m.dl.running; });
      if (isOpen()) mPoll = setTimeout(moreTick, run ? 1000 : 5000);
    }).catch(function () { /* no engine on this copy */ });
  }
  function morePaint() {
    var s = mState, show = !!s && moreFits(), none = menu.querySelector(".mode-none"), own = items().length;
    more.hidden = !show; more.classList.toggle("alone", !own); if (none) none.hidden = own > 0 || (show && !!mq);
    if (!show) return;
    var dls = {}, had = {}, rows = [], title;
    s.more.concat(s.found || []).forEach(function (m) { dls[m.id] = m.dl; }); (s.have || []).forEach(function (k) { had[k] = 1; });
    if (mq.length > 1) { title = "Not on this PC yet"; rows = (mRows || []).filter(function (m) { return !had[m.id]; }); }
    else {
      title = "Get more, free";
      rows = (s.found || []).filter(function (m) { return !had[m.id]; }).concat(s.more.filter(function (m) { return m.dl || m.fit === "good"; }).reverse());
    }
    var key = JSON.stringify([title, rows, dls, mBusy, mErr, mNext, mHid, mq.length > 1]); if (key === mPainted && more.children.length) return; mPainted = key;
    var focused = more.contains(document.activeElement) ? document.activeElement.dataset.key : "";
    more.textContent = "";
    function el(tag, cls, text) { var e = document.createElement(tag); e.className = cls; if (text) e.textContent = text; return e; }
    function btn(cls, text, label, id, fn) { var b = el("button", cls, text); b.type = "button"; b.dataset.key = id; b.setAttribute("aria-label", label); b.addEventListener("click", function (e) { e.stopPropagation(); fn(b); }); return b; }
    if (rows.length || mBusy || mErr || mq.length > 1) more.appendChild(el("div", "mg-title", title));
    rows.forEach(function (m) {
      var d = dls[m.id], on = d && d.running, no = (m.fit === "no" || m.fit === "new") && !d;
      var r = el("div", "mg-row" + (no ? " no" : "")), t = el("div", "mg-main"), b = el("b", "", m.label), sm = el("small", "");
      if (window.atlasLogo) r.appendChild(window.atlasLogo("hf:" + m.label, m.label));
      if (on) sm.textContent = "Downloading, " + d.pct + "%. Keep Atlas open.";
      else if (d && d.error) sm.textContent = d.error;
      else { sm.textContent = (m.size / 1e9).toFixed(1) + " GB" + (m.fit ? " · " : ""); if (m.fit) sm.appendChild(el("span", "mg-" + m.fit, MF[m.fit])); }
      b.title = m.label + (m.maker ? " by " + m.maker : ""); t.appendChild(b); t.appendChild(sm);
      r.appendChild(t);
      if (on) r.appendChild(window.atlasDl(btn("mg-btn stop", "", "Stop downloading " + m.label, m.id, function (x) { x.disabled = true; M().stop(m.id).then(moreAgain, moreAgain); }), "Stop", d.pct));
      else if (!no) r.appendChild(window.atlasDl(btn("mg-btn", "", (d && d.error ? "Try again " : "Get ") + m.label, m.id, function (x) { x.disabled = true; M().get(m.id, m.label).then(moreAgain, moreAgain); }), d && d.error ? "Try again" : "Get"));
      more.appendChild(r);
    });
    if (mq.length > 1) {
      if (mBusy) more.appendChild(el("div", "mg-note", "Searching Hugging Face..."));
      else if (mErr) more.appendChild(el("div", "mg-note", mErr));
      else if (!rows.length && !mNext) more.appendChild(el("div", "mg-note", "Nothing more found."));
      if (!mBusy && mNext) more.appendChild(btn("mg-more", "Show more", "Show more models", "more", function () { moreLook(true); }));
      if (!mBusy && mHid) more.appendChild(el("div", "mg-note", "Uncensored models are hidden. You can show them in Settings > Local models."));
    }
    if (focused) { var f = more.querySelector('[data-key="' + (window.CSS && CSS.escape ? CSS.escape(focused) : focused) + '"]'); if (f) f.focus(); else if (search) search.focus(); }
  }
  var kindFilter = "";
  var KINDS = [["", "All models"], ["fav", "★ Favorites"], ["vision", "Vision"], ["think", "Reasoning"]];
  function kindHit(el, k) {
    if (!k) return true;
    if (k === "fav") return el.dataset.fav === "1";
    var claude = el.dataset.prov === "Anthropic" || el.dataset.prov === "Atlas";
    if (k === "vision") return claude || /vision/.test(el.dataset.search);
    if (k === "think") return el.dataset.think === "1" || (claude && el.dataset.id !== "auto");
    return true;
  }
  function paintCtl() {
    var pb = menu.querySelector(".mode-ctl.prov"), kb2 = menu.querySelector(".mode-ctl.kind");
    if (pb) { pb.querySelector("span").textContent = provFilter || "Provider"; pb.classList.toggle("on", !!provFilter); }
    if (kb2) { var kn = KINDS.filter(function (x) { return x[0] === kindFilter; })[0][1]; kb2.querySelector("span").textContent = kindFilter ? kn.replace("★ ", "") : "Filter"; kb2.classList.toggle("on", !!kindFilter); }
  }
  function closePops() { Array.prototype.forEach.call(menu.querySelectorAll(".mode-pop"), function (x) { x.hidden = true; }); Array.prototype.forEach.call(menu.querySelectorAll(".mode-ctl"), function (x) { x.setAttribute("aria-expanded", "false"); }); }
  function filterMenu() {
    var q = search ? search.value.trim().toLowerCase() : "", shown = 0, groupShown = null;
    Array.prototype.forEach.call(menu.children, function (el) {
      if (el.classList.contains("mode-group")) { el.hidden = true; groupShown = el; return; }
      if (!el.classList.contains("mode-item")) return;
      var hit = (!q || el.dataset.search.indexOf(q) >= 0) && (!provFilter || el.dataset.prov === provFilter) && kindHit(el, kindFilter);
      el.hidden = !hit;
      if (hit) { shown++; if (groupShown) groupShown.hidden = false; }
    });
    var none = menu.querySelector(".mode-none"), firstSeen = false;
    if (none) none.hidden = shown > 0;
    Array.prototype.forEach.call(menu.querySelectorAll(".mode-group"), function (g) { g.classList.toggle("first", !g.hidden && !firstSeen); if (!g.hidden) firstSeen = true; });
    paintCtl();
    menu.style.minHeight = q && isOpen() ? Math.min(menu.offsetHeight, 460) + "px" : "";   // the search box stays where it is while the list changes
    moreTyped();
    kb = -1; items().forEach(function (it) { it.classList.remove("kb"); });
  }
  function buildMenu() {
    menu.textContent = "";
    search = null;
    var all = Array.prototype.slice.call(pills.children), favs = getFavs(), lastGroup = null;
    var head = document.createElement("div"); head.className = "mode-head"; head.setAttribute("role", "presentation"); // sticky: stays visible while the list scrolls
    if (all.length > 8) {
      var row = document.createElement("div"); row.className = "mode-toprow";
      search = document.createElement("input");
      search.type = "search"; search.className = "mode-search"; search.placeholder = mState ? "Search any model" : "Search models";
      search.setAttribute("aria-label", "Search models"); search.autocomplete = "off"; search.spellcheck = false;
      search.addEventListener("input", filterMenu);
      row.appendChild(search);
      var provs = {};
      all.forEach(function (p) { var v = p.dataset.prov; if (v && v !== "Atlas") provs[v] = (provs[v] || 0) + 1; });
      var names = Object.keys(provs).sort(function (x, y) { var rk = function (n) { return n === "Anthropic" ? 0 : n === "Local" ? 1 : 2; }; return rk(x) - rk(y) || x.localeCompare(y); });
      function ctl(cls, label, options, current, onPick) {   // a small button + dropdown list, right next to the search box
        var wrap = document.createElement("div"); wrap.className = "mode-ctlwrap";
        var b = document.createElement("button"); b.type = "button"; b.className = "mode-ctl " + cls; b.tabIndex = -1; b.setAttribute("aria-haspopup", "listbox"); b.setAttribute("aria-expanded", "false");
        b.innerHTML = '<span>' + label + '</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
        var pop = document.createElement("div"); pop.className = "mode-pop"; pop.hidden = true; pop.setAttribute("role", "listbox");
        options.forEach(function (o) {
          var it = document.createElement("button"); it.type = "button"; it.className = "mode-opt"; it.tabIndex = -1; it.setAttribute("role", "option"); it.dataset.v = o[0];
          it.innerHTML = '<span></span><i></i>'; it.firstChild.textContent = o[1]; it.lastChild.textContent = o[2] || "";
          it.addEventListener("click", function (e) { e.stopPropagation(); onPick(o[0]); closePops(); filterMenu(); Array.prototype.forEach.call(pop.querySelectorAll(".mode-opt"), function (x) { x.classList.toggle("sel", x.dataset.v === (cls === "prov" ? provFilter : kindFilter)); }); });
          pop.appendChild(it);
        });
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          var open = pop.hidden; closePops();
          if (open) { pop.hidden = false; b.setAttribute("aria-expanded", "true"); Array.prototype.forEach.call(pop.querySelectorAll(".mode-opt"), function (x) { x.classList.toggle("sel", x.dataset.v === current()); }); }
        });
        wrap.appendChild(b); wrap.appendChild(pop); return wrap;
      }
      row.appendChild(ctl("prov", "Provider", [["", "All providers"]].concat(names.map(function (n) { return [n, n, String(provs[n])]; })), function () { return provFilter; }, function (v) { provFilter = v; }));
      row.appendChild(ctl("kind", "Filter", KINDS, function () { return kindFilter; }, function (v) { kindFilter = v; }));
      head.appendChild(row);
      menu.addEventListener("click", function (e) { if (!e.target.closest || !e.target.closest(".mode-ctlwrap")) closePops(); });
    }
    menu.appendChild(head);
    function addRow(p, isFav) {
      var it = document.createElement("button");
      it.type = "button"; it.className = "mode-item"; it.setAttribute("role", "menuitemradio"); it.tabIndex = -1;
      it.dataset.id = p.dataset.id; it.dataset.prov = p.dataset.prov || ""; it.dataset.fav = isFav ? "1" : ""; it.dataset.think = p.dataset.think || "";
      var b = document.createElement("b"); b.textContent = p.textContent; if (window.atlasLogo) b.prepend(window.atlasLogo(p.dataset.id, p.textContent));
      var s = document.createElement("small"); s.textContent = DESC[p.dataset.id] || p.title || "";
      it.dataset.search = (p.textContent + " " + s.textContent + " " + (p.dataset.group || "") + " " + (p.dataset.prov || "") + " " + (p.dataset.meta || "")).toLowerCase();
      if (p.dataset.compact) { it.classList.add("compact"); }
      var t = document.createElement("span"); t.append(b, s);
      if (p.dataset.compact) {   // one tidy line: name, provider, then the size/vision tags on the right
        t.className = "mi-main";
        var tags = document.createElement("span"); tags.className = "mode-meta";
        (p.dataset.meta || "").split(" · ").forEach(function (tx) { // "262k · vision" -> two small pills
          if (!tx) return;
          var tg = document.createElement("i"); tg.className = "mode-tag" + (tx === "vision" ? " vision" : ""); tg.textContent = tx;
          tags.appendChild(tg);
        });
        it.appendChild(t); it.appendChild(tags);
      } else it.appendChild(t);
      var star = document.createElement("span"); star.className = "mi-star" + (isFav ? " on" : ""); star.setAttribute("role", "button");
      star.title = isFav ? "Remove from favorites" : "Add to favorites"; star.setAttribute("aria-label", star.title);
      star.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9 6.8 19.7l1-5.9L3.5 9.7l5.9-.8z"/></svg>';
      star.addEventListener("click", function (e) {
        e.stopPropagation(); e.preventDefault();
        var list = getFavs(), i = list.indexOf(p.dataset.id);
        if (i >= 0) list.splice(i, 1); else list.push(p.dataset.id);
        setFavs(list);
        var qv = search ? search.value : ""; buildMenu(); if (search) search.value = qv; filterMenu();
      });
      it.appendChild(star);
      it.insertAdjacentHTML("beforeend", CHECK);
      it.addEventListener("click", function () { p.click(); syncMode(); closeMenu(true); });   // the button shows the new model at once
      it.addEventListener("mousemove", function () { setKb(items().indexOf(it), false); });
      menu.appendChild(it);
    }
    function groupHead(txt) { var gh = document.createElement("div"); gh.className = "mode-group"; gh.setAttribute("role", "presentation"); gh.textContent = txt; menu.appendChild(gh); }
    var favPills = all.filter(function (p) { return favs.indexOf(p.dataset.id) >= 0; });
    if (favPills.length) { groupHead("Favorites"); favPills.forEach(function (p) { addRow(p, true); }); }
    all.forEach(function (p) {
      p.tabIndex = -1;
      if (favs.indexOf(p.dataset.id) >= 0) return;   // a favorite lives in the Favorites group only
      var grp = p.dataset.group || "";
      if (grp && grp !== lastGroup) { groupHead(grp); lastGroup = grp; }
      addRow(p, false);
    });
    var none = document.createElement("div"); none.className = "mode-none"; none.hidden = true;
    none.innerHTML = '<span>No model matches.</span>';
    var clr = document.createElement("button"); clr.type = "button"; clr.className = "mode-clear"; clr.textContent = "Clear search and filters"; clr.tabIndex = -1;
    clr.addEventListener("click", function () { provFilter = ""; kindFilter = ""; if (search) { search.value = ""; search.focus(); } filterMenu(); });
    none.appendChild(clr); menu.appendChild(none); menu.appendChild(more);
    syncMode();
    filterMenu();
  }
  function syncMode() {
    var act = pills.querySelector(".pill.active"), fullName = act ? (act.dataset.full || act.textContent) : "";
    if (act && window.atlasLogo && (!modeBtn.querySelector(".mlogo") || modeBtn.dataset.logoFor !== act.dataset.id)) {
      var old = modeBtn.querySelector(".mlogo"); if (old) old.remove();
      modeBtn.prepend(window.atlasLogo(act.dataset.id, act.textContent)); modeBtn.dataset.logoFor = act.dataset.id;
    }
    if (act && modeLabel.textContent !== fullName) { modeLabel.textContent = fullName; modeBtn.title = "Model: " + fullName; } // title = full name if the label is cut
    Array.prototype.forEach.call(menu.querySelectorAll(".mode-item"), function (it) { it.setAttribute("aria-checked", act && it.dataset.id === act.dataset.id ? "true" : "false"); });   // also the rows a search hides, or the old model keeps its tick
  }
  function setKb(i, focus) {
    var list = items(); if (!list.length) return;
    kb = (i + list.length) % list.length;
    list.forEach(function (it, j) { it.classList.toggle("kb", j === kb); });
    if (focus) list[kb].focus();
  }
  var hideTimer = 0;
  function isOpen() { return modeBtn.getAttribute("aria-expanded") === "true"; }
  function openMenu() {
    if (!menu.children.length) buildMenu();
    clearTimeout(hideTimer);
    provFilter = ""; kindFilter = ""; if (search) search.value = ""; closePops(); filterMenu();   // always start with the full list
    menu.style.maxHeight = Math.max(180, Math.min(500, modeBtn.getBoundingClientRect().top - 24)) + "px"; // never taller than the room above the box
    menu.hidden = false; modeBtn.setAttribute("aria-expanded", "true");
    void menu.offsetWidth; menu.classList.add("in"); // fade/slide in
    (function fitMenu() { // never let the list run above the top of the window: measure it as it will rest, shorten if needed
      menu.style.transition = "none"; menu.style.transform = "none"; menu.style.left = "";
      var r0 = menu.getBoundingClientRect(), over = 48 - r0.top, side = r0.right - (window.innerWidth - 10);
      if (side > 0) menu.style.left = -Math.min(side, Math.max(0, r0.left - 10)) + "px"; // narrow window: slide left instead of running off the edge
      menu.style.transform = ""; void menu.offsetWidth; menu.style.transition = "";
      if (over > 0) menu.style.maxHeight = Math.max(160, menu.offsetHeight - over) + "px";
    })();
    var list = items(), cur = list.findIndex(function (it) { return it.getAttribute("aria-checked") === "true"; });
    setKb(cur < 0 ? 0 : cur, true);
    moreTick();
  }
  function closeMenu(refocus) {
    if (!isOpen()) return;
    modeBtn.setAttribute("aria-expanded", "false"); kb = -1;
    menu.classList.remove("in"); // fade out, then hide
    clearTimeout(hideTimer);
    hideTimer = setTimeout(function () { if (!isOpen()) menu.hidden = true; }, 150);
    items().forEach(function (it) { it.classList.remove("kb"); });
    if (refocus) modeBtn.focus();
  }
  modeBtn.addEventListener("click", function () { if (!isOpen()) openMenu(); else closeMenu(true); });
  modeBtn.addEventListener("keydown", function (e) {
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !isOpen()) { e.preventDefault(); openMenu(); }
  });
  menu.addEventListener("keydown", function (e) {
    var list = items();
    if (more.contains(e.target) && (e.key === "Enter" || e.key === " " || e.key === "Tab")) return;   // the Get buttons work like normal buttons
    if (search && e.target === search) {   // typing in the search box: only arrows, Enter and Esc act on the list
      if (e.key === "ArrowDown") { e.preventDefault(); var g0 = more.querySelector("button"); if (list.length) setKb(0, true); else if (g0) g0.focus(); }
      else if (e.key === "Enter") { e.preventDefault(); if (list[0]) list[0].click(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (search.value) { search.value = ""; filterMenu(); } else closeMenu(true); }
      return;
    }
    if (search && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== " ") { search.focus(); return; } // start typing = search
    if (e.key === "ArrowDown") { e.preventDefault(); setKb(kb + 1, true); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setKb(kb - 1, true); }
    else if (e.key === "Home") { e.preventDefault(); setKb(0, true); }
    else if (e.key === "End") { e.preventDefault(); setKb(list.length - 1, true); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (list[kb]) list[kb].click(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (e.key === "Tab") { closeMenu(false); }
  });
  document.addEventListener("mousedown", function (e) {
    if (isOpen() && !menu.contains(e.target) && !modeBtn.contains(e.target)) closeMenu(false);
  }, true);
  // pills are built by the app at startup and their "active" class changes with every mode switch (also by Settings)
  new MutationObserver(function (recs) {
    if (!recs.some(function (r) { return r.type === "childList"; })) { syncMode(); return; }
    var typing = search && isOpen() ? search.value : "", had = search && document.activeElement === search;   // a new model came in while you were searching
    buildMenu(); if (typing && search) { search.value = typing; filterMenu(); } if (had && search) search.focus();
  }).observe(pills, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  if (pills.children.length) buildMenu();
})();
