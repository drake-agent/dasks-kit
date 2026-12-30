#!/usr/bin/env python3
"""ui-guard: fail a change that adds a UI mistake a rule can name, in CSS, HTML, JS/TS markup, Tailwind, SwiftUI and GPUI.

  ui-guard.py --base REF|auto   compare the working tree with REF; exit 1 when a rule has more hits than before
  ui-guard.py --list [RULE ...] every hit in the working tree (for a cleanup); exit 0
  ui-guard.py --rules           the rules and what to write instead; exit 0

There is no baseline file. The count of each rule is taken over the files the change touches, before and after: old
hits stay allowed, a moved or split file changes nothing, and one more hit than before fails with its line.
--base auto: HEAD^1 for a pull request merge checkout under GitHub Actions, else the merge base with the default
branch. No base on a pull request is an error (exit 2), elsewhere it prints SKIP and exits 0.

An exception goes on the hit's line, or on the comment line right above it: `ui-ok: <why>` (8 or more characters).
`.ui-guard.json` in the repo root may hold {"skip": ["glob", ...], "off": {"rule": "why", ...}}: files that are not
product UI, and rules the repo checks another way.

The same file runs in every app: change it in the design system repo, then copy it. Python 3.9 stdlib.
"""
import fnmatch
import json
import os
import re
import subprocess
import sys
from collections import Counter

RULES = {
    # type
    "type-token": "take the text size from a type token (--ds-type-*-size), not a number",
    "weight-steps": "use a weight token or 400, 500, 600 or 700",
    "sentence-case": "write labels in sentence case: no uppercase, capitalize or spaced-out letters",
    # colour
    "color-token": "take the colour from a token (--ds-color-*), so it follows the theme and dark mode",
    "focus-ring": "keep a visible focus ring: style :focus-visible instead of only removing the outline",
    # spacing and surfaces
    "spacing-scale": "use a spacing token (--ds-space-*) or a step of the scale: 2 4 6 8 10 12 14 16 20 24 28 32 40 48 …",
    "negative-margin": "give each thing its own space: a pull of more than 12 overlaps when text wraps",
    "spacer": "make space with gap, spacing or padding, not with an empty element",
    "radius-token": "take the corner from a radius token (--ds-radius-*)",
    "screen-height": "fit the height people see: dvh on the web, the view's own geometry in SwiftUI",
    "layer-steps": "stack from the named layers (--ds-z-*), not a made-up large number",
    # motion
    "motion-token": "take the speed from a motion token (--ds-duration-*, the theme's motion), not a number",
    "transition-all": "name the properties that change; `all` also animates layout",
    "reduced-motion": "stop an endless animation when the person asked for reduced motion",
    # accessibility and behaviour
    "field-label": "give the field a label (<label for>, a wrapping <label> or aria-label); a placeholder goes away",
    "icon-button-label": "name the button: aria-label on the web, .accessibilityLabel or .help in SwiftUI",
    "dialog-name": "name the dialog with aria-label or aria-labelledby",
    "label-needs-role": "aria-label on a plain div or span is not read out; add the role it plays",
    "nav-name": "name the menu with aria-label, so a screen reader can tell it from the others",
    "allow-zoom": "let people zoom in: drop user-scalable=no and maximum-scale",
    "real-link": "send the link somewhere real, or use a button",
    "new-tab": "open another website in a new tab: target=\"_blank\" rel=\"noopener noreferrer\"",
    "real-back": "link to the page above this one; history.back() can leave the site",
    "browser-popup": "use the app's own dialog, not alert(), confirm() or prompt()",
    "image-size": "give the image a width and height, or a class that sizes it, so nothing jumps when it loads",
    "emoji-icon": "use an icon from the set; an emoji looks different on every device and ignores the colours",
}

CSS_EXT = (".css",)
MARKUP_EXT = (".html", ".htm", ".js", ".mjs", ".ts", ".jsx", ".tsx")
SWIFT_EXT = (".swift",)
RUST_EXT = (".rs",)
EXTENSIONS = CSS_EXT + MARKUP_EXT + SWIFT_EXT + RUST_EXT
# Never product UI: dependencies, build output, generated or minified files, tests and their fixtures.
SKIP_DIR = re.compile(r"(^|/)(node_modules|dist|build|vendor|\.build|\.dask|fixtures?|[Tt]ests?|__tests__|evidence|Evidence)/")
SKIP_FILE = re.compile(r"\.min\.|\.(test|spec|e2e|config)\.[a-z]+$|\.d\.ts$|\.generated\.|Tests?\.swift$")
WAIVER = re.compile(r"ui-ok: \S.{7,}")

SCALE = {0, 1, 2, 3, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32, 36, 40, 44, 48, 56, 64, 72, 80, 96, 112, 120, 128, 144, 160}
WEIGHTS = {"normal", "bold", "400", "500", "600", "700", "inherit", "initial", "unset"}
LAYER_LIMIT = 100
PULL_LIMIT = 12
EMOJI = "[\U0001F300-\U0001F64F\U0001F680-\U0001F6FF\U0001F900-\U0001FAFF\u2728\u2705\u274C\u26A1\u2B50]"


def spaces(text):
    """The text blanked to spaces, newlines kept, so every offset keeps its line."""
    return re.sub(r"[^\n]", " ", text)


# CSS --------------------------------------------------------------------------------------------------------------

CSS_NOISE = re.compile(r"/\*.*?\*/|\"(?:\\.|[^\"\\\n])*\"|'(?:\\.|[^'\\\n])*'|url\([^)]*\)", re.S)
LENGTH = re.compile(r"(?<![\w.#-])(-?\d*\.?\d+)(px|rem)\b")
COLOR = re.compile(r"#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?|hwb|oklch|oklab)\(\s*[\d.]")
TIME = re.compile(r"(?<![\w.-])(\d*\.?\d+)m?s\b")
SPACE_PROP = re.compile(r"^(?:gap|row-gap|column-gap|(?:padding|margin)(?:-[a-z]+)*)$")
RADIUS_PROP = re.compile(r"^border(?:-[a-z]+)*-radius$")
PAINT_PROP = re.compile(r"color|^background|^border|^outline|shadow|^fill$|^stroke$")
HEIGHT_PROP = re.compile(r"^(?:(?:min|max)-)?(?:height|block-size)$")
# Focus moved there by a script, not by a key: the page body and tabindex="-1" targets.
NO_RING_NEEDED = re.compile(r":not\(:focus-visible\)|\bmain:focus|\[tabindex=")
DECLARATION = re.compile(r"\s*([\w-]+)\s*:\s*([^;]*)")


def lengths(value):
    """Pixel sizes written as numbers in a value; a var() fallback counts, a calc() or clamp() is left alone."""
    if re.search(r"\b(?:calc|clamp|min|max|env)\(", value):
        return []
    return [float(n) * (16 if unit == "rem" else 1) for n, unit in LENGTH.findall(value)]


def without_vars(value):
    """A value with every var(...) removed: a token's fallback is the token's business."""
    while True:
        cut = re.sub(r"var\([^()]*\)", " ", value)
        if cut == value:
            return value
        value = cut


def declaration_hits(prop, value):
    """The rules one CSS declaration breaks. Custom properties define tokens, so they may hold any value."""
    if prop.startswith("--"):
        return
    raw = without_vars(value).replace("!important", "").strip()
    if prop in ("font-size", "font") and [n for n in lengths(raw) if n]:
        yield "type-token"
    if prop == "font-weight" and raw and not set(raw.split()) <= WEIGHTS and not raw.startswith("calc"):
        yield "weight-steps"
    if prop == "text-transform" and raw in ("uppercase", "capitalize"):
        yield "sentence-case"
    if prop == "letter-spacing" and re.match(r"\+?(?:0?\.0*[1-9]|[1-9])", raw):
        yield "sentence-case"
    if PAINT_PROP.search(prop) and COLOR.search(raw):
        yield "color-token"
    if SPACE_PROP.match(prop):
        sizes = lengths(raw)
        if any(abs(n) not in SCALE and abs(n) < max(SCALE) for n in sizes):
            yield "spacing-scale"
        if prop.startswith("margin") and any(n < -PULL_LIMIT for n in sizes):
            yield "negative-margin"
    if RADIUS_PROP.match(prop) and any(2 < n < 99 for n in lengths(raw)):
        yield "radius-token"
    if HEIGHT_PROP.match(prop) and re.search(r"(?<![\w.])100vh\b", raw):
        yield "screen-height"
    if prop == "z-index" and re.match(r"\d+$", raw) and int(raw) >= LAYER_LIMIT:
        yield "layer-steps"
    if prop in ("transition", "animation", "transition-duration", "animation-duration") and "infinite" not in raw:
        # Under 20 ms is the usual way to switch motion off; an endless loop has a rhythm, not a speed.
        if any(float(m.group(1)) * (1 if m.group(0).endswith("ms") else 1000) >= 20 for m in TIME.finditer(raw)):
            yield "motion-token"
    if prop in ("transition", "transition-property") and re.search(r"(?<![\w-])all(?![\w-])", raw):
        yield "transition-all"


def css_blocks(code):
    """(selector, enclosing at-rules, start, [(prop, value, offset)]) for each block of blanked CSS."""
    stack, start, blocks = [], 0, []

    def declare(end):
        if stack:
            m = DECLARATION.match(code, start, end)
            if m:
                stack[-1][2].append((m.group(1).lower(), m.group(2).strip(), m.start(1)))

    for m in re.finditer(r"[{};]", code):
        if m.group() == "{":
            head = code[start:m.start()]
            stack.append((head.strip(), start + len(head) - len(head.lstrip()), []))
        else:
            declare(m.start())
            if m.group() == "}" and stack:
                selector, at, declarations = stack.pop()
                blocks.append((selector, [s[0] for s in stack if s[0].startswith("@")], at, declarations))
        start = m.end()
    return blocks


def css_hits(text):
    code = CSS_NOISE.sub(lambda m: spaces(m.group()), text)
    blocks = css_blocks(code)
    calmed = "prefers-reduced-motion" in code
    ringed = {name for selector, _, _, _ in blocks for part in selector.split(",")
              if ":focus-visible" in part or ":focus-within" in part for name in re.findall(r"[.#]?[\w-]+", part)}
    for selector, around, _, declarations in blocks:
        if selector.startswith("@font-face"):
            continue
        in_keyframes = any("keyframes" in a for a in around)
        props = {prop: value for prop, value, _ in declarations}
        for prop, value, at in declarations:
            for rule in declaration_hits(prop, value):
                if rule == "screen-height" and any(p == prop and "dvh" in v for p, v, _ in declarations):
                    continue
                if rule == "motion-token" and any("prefers-reduced-motion" in a for a in around):
                    continue
                # Not a pull: a frame of an animation, or half its own size back from 50% to sit in the middle.
                if rule in ("negative-margin", "spacing-scale") and prop.startswith("margin") and (
                        in_keyframes or "50%" in (props.get("left"), props.get("top"))):
                    continue
                yield rule, at
            if prop == "outline" and re.match(r"(?:none|0)\b", value) and not NO_RING_NEEDED.search(selector):
                shown = {"box-shadow", "border", "border-color", "background", "background-color"} & set(props)
                target = set(re.findall(r"[.#]?[\w-]+", selector.split(",")[0])) - {"focus", "hover", "active"}
                if not (shown and ":focus" in selector) and not target & ringed:
                    yield "focus-ring", at
            if prop.startswith("animation") and re.search(r"\binfinite\b", value) and not calmed:
                yield "reduced-motion", at


# Markup -----------------------------------------------------------------------------------------------------------

# data-i18n-aria="…", data-label="…": a script fills the name in from the copy table.
SCRIPT_NAMED = re.compile(r"^(?::|v-bind:)?(?:aria-label(?:ledby)?|data-(?:i18n|.*(?:aria|label)).*)$")
# `field(t('title'), `<input …>`)`: a helper that wraps what it is given in a label.
LABEL_HELPER = re.compile(r"\b\w*(?:[Ff]ield|[Ll]abel)\w*\((?:[^`]|\\`){0,200}`\s*$")
TAG = re.compile(r"<([a-z][a-z0-9]*)(?=[\s/>])")
ATTR = re.compile(r"\s*([@:\w.-]+)(?:\s*=\s*)?")
MARKUP_COMMENT = re.compile(r"<!--.*?-->|/\*.*?\*/|^[ \t]*//[^\n]*", re.S | re.M)
POPUP = re.compile(r"(?<![\w.$'\"`#/:-])(?:window\.)?(?:alert|confirm|prompt)\((?!\s*\{|[^()\n]*\)\s*\{|s\))")
OWN_POPUP = re.compile(r"(?:function\s+|const\s+|let\s+|import\b[^;'\"]*\b)(alert|confirm|prompt)\b")
BACK = re.compile(r"\bhistory\.(?:back\(\)|go\(-1\))")
UNLABELLED_TYPES = {"hidden", "submit", "button", "reset", "image"}
GLYPH_ONLY = re.compile(r"^[^\w가-힣]{1,2}$")


# Tailwind classes, read in the string literals of a React file. The number of a spacing or pull is checked in code.
SIDES = "(?:p|m)[xytrblse]?|gap(?:-[xy])?|space-[xy]"
HUES = ("slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|"
        "fuchsia|pink|rose")
PAINTS = "bg|text|border|ring|fill|stroke|from|via|to|outline|shadow|decoration|accent|caret|divide"
TAILWIND = [(rule, re.compile(r"(?<![\w./-])(?:%s)(?![\w-])" % pattern)) for rule, pattern in (
    ("type-token", r"text-\[[\d.]+(?:px|rem)\]"),
    ("weight-steps", r"font-(?:thin|extralight|light|extrabold|black)"),
    ("sentence-case", r"uppercase|capitalize|tracking-wid(?:e|er|est)"),
    ("color-token", r"(?:%s)-(?:(?:%s)-\d{2,3}|\[(?:#|rgb|hsl|oklch)[^\]]*\])(?:/\d+)?" % (PAINTS, HUES)),
    ("radius-token", r"rounded(?:-[a-z]{1,2})?-\[[\d.]+(?:px|rem)\]"),
    ("screen-height", r"(?:min-|max-)?h-(?:screen|\[100vh\])"),
    ("layer-steps", r"z-\[\d{3,}\]"),
    ("motion-token", r"duration-(?:\d{2,}|\[[\d.]+m?s\])"),
    ("transition-all", r"transition-all"),
)]
TAILWIND_SPACE = re.compile(r"(?<![\w./-])(-?)(?:%s)-\[(-?)([\d.]+)px\]" % SIDES)
CLASS_STRING = re.compile(r"\"([^\"\n]*)\"|'([^'\n]*)'|`([^`]*)`")


def class_hits(code):
    for m in CLASS_STRING.finditer(code):
        words, start = m.group(m.lastindex), m.start(m.lastindex)
        # Prose has capitals, full stops or Hangul outside [ ]; a class list has a hyphenated or lone lower-case word.
        if re.search(r"[A-Z가-힣]|\.\s", re.sub(r"\[[^\]]*\]|\$\{[^}]*\}", "", words)):
            continue
        for rule, pattern in TAILWIND:
            for hit in pattern.finditer(words):
                yield rule, start + hit.start()
        for hit in TAILWIND_SPACE.finditer(words):
            size = float(hit.group(3))
            if size not in SCALE and size < max(SCALE):
                yield "spacing-scale", start + hit.start()
            if (hit.group(1) or hit.group(2)) and size > PULL_LIMIT:
                yield "negative-margin", start + hit.start()


def balanced(text, at, pair="{}"):
    """The offset just past the bracket that closes the one at `at`, or None when it never closes."""
    depth = 0
    for i in range(at, min(len(text), at + 6000)):
        if text[i] == pair[0]:
            depth += 1
        elif text[i] == pair[1]:
            depth -= 1
            if not depth:
                return i + 1
    return None


def read_attributes(text, at):
    """({name: value}, spread, offset past the tag, self-closed) for the tag whose attributes start at `at`; None when
    this is not a tag (a comparison, a generic type). A value built in code reads as "{}"."""
    attributes, spread = {}, False
    while True:
        while at < len(text) and text[at] in " \t\r\n\\":
            at += 1
        if at >= len(text):
            return None
        if text[at] == ">":
            return attributes, spread, at + 1, False
        if text.startswith("/>", at):
            return attributes, spread, at + 2, True
        if text[at] == "{" or text.startswith("${", at):
            at, spread = balanced(text, text.index("{", at)), True
            if at is None:
                return None
            continue
        m = ATTR.match(text, at)
        if not m:
            return None
        name, at, value = m.group(1).lower(), m.end(), ""
        if m.group().rstrip().endswith("="):
            if at >= len(text):
                return None
            if text[at] == "\\":
                at += 1
            quote = text[at]
            if quote in "\"'":
                end = at + 1
                while end < len(text) and text[end] != quote:
                    if text.startswith("${", end):
                        end = balanced(text, end + 1)
                        if end is None:
                            return None
                    else:
                        end += 1
                value, at = text[at + 1:end], end + 1
            elif quote == "{" or text.startswith("${", at):
                end = balanced(text, text.index("{", at))
                if end is None:
                    return None
                literal = re.match(r"\{\s*[\"'`]([^\"'`$]*)[\"'`]\s*\}$", text[at:end])
                value, at = literal.group(1) if literal else "{}", end
            else:
                m = re.match(r"[^\s>]*", text[at:])
                value, at = m.group(), at + m.end()
        attributes[name] = value


def button_is_unnamed(inside):
    """True when a button's content is only an icon or a lone glyph. Content built in code, or filled in by a script
    later (an empty button), is not judged."""
    rest = re.sub(r"<svg\b.*?</svg>", " ", inside, flags=re.S)
    if re.search(r"\$?\{|aria-label|data-i18n|sr-only|\balt=[\"'][^\"']|<[A-Z]", rest):
        return False
    words = re.sub(r"&\w+;|&#\w+;", "×", re.sub(r"<[^>]*>", " ", rest)).strip()
    return bool(GLYPH_ONLY.match(words)) if words else bool(re.search(r"<(?:svg|img|i|span)\b", inside))


def tag_hits(text, code, name, at, attributes, spread, end):
    has = attributes.__contains__
    named = spread or any(value.strip() and SCRIPT_NAMED.match(key) for key, value in attributes.items())
    titled = bool(attributes.get("title", "").strip())
    if name in ("input", "select", "textarea") and not named and not titled:
        if attributes.get("type", "text") not in UNLABELLED_TYPES:
            opened, closed = code.rfind("<label", 0, at), code.rfind("</label", 0, at)
            linked = has("id") and ("{" in attributes["id"] or re.search(
                r"(?:for|htmlFor)=[\"'{]+%s\b" % re.escape(attributes["id"]), code))
            if opened <= closed and not linked and not LABEL_HELPER.search(code[max(0, at - 240):at]):
                yield "field-label"
    if name == "button" and not named and not titled:
        close = code.find("</button", end)
        if close >= 0 and button_is_unnamed(code[end:close]):
            yield "icon-button-label"
    if (name == "dialog" or attributes.get("role") in ("dialog", "alertdialog")) and not named:
        yield "dialog-name"
    if name in ("div", "span") and has("aria-label") and not has("role") and not spread:
        yield "label-needs-role"
    if name == "nav" and not named:
        yield "nav-name"
    if name == "meta" and attributes.get("name") == "viewport":
        if re.search(r"user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0)?\b", attributes.get("content", "")):
            yield "allow-zoom"
    if name == "a" and has("href"):
        href = attributes["href"].strip()
        if href in ("#", "") or href.startswith("javascript:"):
            yield "real-link"
        if re.match(r"https?://", href) and not has("target") and not spread:
            yield "new-tab"
    if name == "img" and not spread and not (has("width") and has("height")):
        if not {"class", "classname", "style", "sizes"} & set(attributes):
            yield "image-size"
    if name == "br" and re.match(r"\s*<br\b", code[end:end + 40]):
        yield "spacer"
    if name == "div" and re.match(r"\s*</div>", code[end:end + 40]) and not has("class") and not has("id"):
        if re.match(r"\s*(?:min-)?(?:height|width)\s*:[^;]*;?\s*$", attributes.get("style", "")):
            yield "spacer"


def markup_hits(text, path):
    code = MARKUP_COMMENT.sub(lambda m: spaces(m.group()), text)
    for m in TAG.finditer(code):
        read = read_attributes(code, m.end())
        if not read:
            continue
        attributes, spread, end, closed = read
        if m.group(1) == "style" and not closed:
            close = code.find("</style", end)
            if close >= 0:
                for rule, at in css_hits(code[end:close]):
                    yield rule, end + at
            continue
        for rule in tag_hits(text, code, m.group(1), m.start(), attributes, spread, end):
            yield rule, m.start()
        for part in attributes.get("style", "").split(";"):
            d = DECLARATION.match(part)
            if d and "{" not in part:
                for rule in declaration_hits(d.group(1).lower(), d.group(2).strip()):
                    yield rule, m.start()
    for m in re.finditer(r">\s*(%s)" % EMOJI, code):
        yield "emoji-icon", m.start(1)
    if path.endswith((".jsx", ".tsx")):
        yield from class_hits(code)
    if not path.endswith((".html", ".htm")):
        own = set(OWN_POPUP.findall(code))
        for m in POPUP.finditer(code):
            if not own & set(re.findall(r"\w+", m.group())):
                yield "browser-popup", m.start()
        for m in BACK.finditer(code):
            yield "real-back", m.start()


# SwiftUI ----------------------------------------------------------------------------------------------------------

SWIFT_NOISE = re.compile(r'"""(?:\\.|.)*?"""|"(?:\\.|[^"\\\n])*"|//[^\n]*|/\*.*?\*/', re.S)
NUMBER = r"(?:\d*\.)?\d+"
SWIFT_PATTERNS = [
    ("sentence-case", re.compile(r"\.textCase\(\s*\.uppercase|\.(?:tracking|kerning)\(\s*(?:0?\.\d*[1-9]|[1-9])")),
    ("motion-token", re.compile(r"\.(?:easeInOut|easeOut|easeIn|linear|smooth|snappy|bouncy|spring|interpolatingSpring)"
                                r"\(\s*(?:duration|response|stiffness|mass):\s*%s" % NUMBER)),
    # Color.clear up to 3 points high is an anchor to scroll to, not a space.
    ("spacer", re.compile(r"\bSpacer\(\s*\)\s*\.frame\(\s*(?:height|width):\s*%s\s*\)"
                          r"|\bColor\.clear\s*\.frame\(\s*height:\s*(?![0-3](?:\.\d+)?\s*\))%s\s*\)" % (NUMBER, NUMBER))),
    ("screen-height", re.compile(r"\bUIScreen\.main\.bounds")),
]
PULL = re.compile(r"\.padding\(\s*(?:\.\w+\s*,\s*|\[[^\]]*\]\s*,\s*)?-\s*(%s)\s*\)" % NUMBER)
LAYER = re.compile(r"\.zIndex\(\s*(\d+)")
SWIFT_EMOJI = re.compile(r'\b(?:Text|Label|Button)\(\s*"%s' % EMOJI)
BUTTON = re.compile(r"\bButton\b(?=\s*[({])")
# Strings are blanked by now, so an empty label `("")` reads as two spaces.
NAMED = re.compile(r"\.(?:accessibilityLabel|accessibilityHidden|accessibilityElement|help)\b(?!\(  \))")
WORDS = re.compile(r"\b(?:Text|Label|TextField|Link|LocalizedStringKey)\s*\(")


def swift_button_label(code, at):
    """(label closure text, offset past the button) for the Button at `at`, or None when it is titled in words."""
    i = at + len("Button")
    skip = lambda i: i + len(code[i:]) - len(code[i:].lstrip()) if i is not None else None
    i, drawn = skip(i), False
    if code[i] == "(":
        shut = balanced(code, i, "()")
        # Button("Title") and Button(copy.title) carry their own name.
        if shut is None or not re.match(r"\(\s*(?:(?:action|role|intent)\s*:|\))", code[i:]):
            return None
        drawn = bool(re.search(r"\baction\s*:", code[i:shut]))  # then the closure that follows is the label
        i = skip(shut)
    if not drawn:
        if code[i:i + 1] != "{":
            return None
        i = skip(balanced(code, i))
        label = i is not None and re.match(r"label\s*:\s*", code[i:i + 40])
        if not label:
            return None
        i += label.end()
    if code[i:i + 1] != "{":
        return None
    shut = balanced(code, i)
    return shut and (code[i:shut], shut)


def swift_button_unnamed(code, at):
    """True when the Button at `at` draws only an Image(systemName:) and neither it nor its modifiers name it."""
    found = swift_button_label(code, at)
    if not found:
        return False
    label, end = found
    if not re.search(r"\bImage\(\s*systemName:", label) or WORDS.search(label) or NAMED.search(label):
        return False
    # Views of the app's own inside the label may draw text; only a plain image is judged. That includes one held in a
    # property (`label`) or built by a function (`title(row)`) on a line of its own.
    if re.search(r"^\s*(?!if\b|else\b|let\b|switch\b|case\b)[a-z]\w*\s*(?:\(.*)?$", label, re.M):
        return False
    if set(re.findall(r"(?<![.\w])([A-Z]\w*)\s*[({]", label)) - {"Image", "ZStack", "HStack", "VStack", "Circle", "Color"}:
        return False
    # The modifier chain: .name, then its (…) and {…} groups.
    while True:
        m = re.match(r"\s*\.\w+", code[end:])
        if not m:
            return True
        if NAMED.match(code[end:].lstrip()):
            return False
        end += m.end()
        while True:
            group = re.match(r"\s*([({])", code[end:end + 40])
            if not group:
                break
            shut = balanced(code, end + group.start(1), "()" if group.group(1) == "(" else "{}")
            if shut is None:
                return False
            end = shut


def swift_hits(text):
    plain = SWIFT_NOISE.sub(lambda m: m.group() if m.group()[0] == '"' else spaces(m.group()), text)
    code = SWIFT_NOISE.sub(lambda m: spaces(m.group()), text)
    if not re.search(r"\bimport (?:SwiftUI|WidgetKit)\b|\bView\b", code):
        return
    for rule, pattern in SWIFT_PATTERNS:
        for m in pattern.finditer(code):
            line = code[code.rfind("\n", 0, m.start()) + 1:(code + "\n").index("\n", m.end())]
            # A constant is where a speed belongs, and an endless loop has a rhythm, not a speed.
            if rule == "motion-token" and re.search(r"\bstatic (?:let|var)\b|\.repeatForever\b", line):
                continue
            yield rule, m.start()
    for m in PULL.finditer(code):
        if float(m.group(1)) > PULL_LIMIT:
            yield "negative-margin", m.start()
    for m in LAYER.finditer(code):
        if int(m.group(1)) >= LAYER_LIMIT:
            yield "layer-steps", m.start()
    for m in SWIFT_EMOJI.finditer(plain):
        yield "emoji-icon", m.start()
    if not re.search(r"reduceMotion|ReduceMotion|reducedMotion", code):
        for m in re.finditer(r"\.repeatForever\b", code):
            yield "reduced-motion", m.start()
    for m in BUTTON.finditer(code):
        if swift_button_unnamed(code, m.start()):
            yield "icon-button-label", m.start()


# GPUI (Rust) ------------------------------------------------------------------------------------------------------

RUST_NOISE = re.compile(r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*.*?\*/', re.S)
RUST_SIZE = re.compile(r"\.(text_size|rounded(?:_[a-z]+)?|gap(?:_[xy])?|[pm][xytrbl]?)\(\s*px\(\s*(-?)(%s)" % r"\d+(?:\.\d*)?")
RUST_COLOR = re.compile(r"\b(?:rgba?\(\s*0x|hsla\(\s*[\d.])")


def rust_hits(text):
    if not re.search(r"\bgpui\b", text):
        return
    code = RUST_NOISE.sub(lambda m: spaces(m.group()), text)
    for m in RUST_COLOR.finditer(code):
        yield "color-token", m.start()
    for m in RUST_SIZE.finditer(code):
        size = float(m.group(3))
        if m.group(1) == "text_size":
            yield "type-token", m.start()
        elif m.group(1).startswith("rounded"):
            if 2 < size < 99:
                yield "radius-token", m.start()
        elif size not in SCALE and size < max(SCALE):
            yield "spacing-scale", m.start()
        elif m.group(2) and size > PULL_LIMIT:
            yield "negative-margin", m.start()


# Files and the comparison -----------------------------------------------------------------------------------------

def scan(path, text):
    """[(rule, line number, line text)] for one file, without the lines that carry a waiver."""
    if path.endswith(CSS_EXT):
        found = css_hits(text)
    elif path.endswith(SWIFT_EXT):
        found = swift_hits(text)
    elif path.endswith(RUST_EXT):
        found = rust_hits(text)
    else:
        found = markup_hits(text, path)
    lines, out = text.split("\n"), []
    for rule, at in found:
        n = text.count("\n", 0, at)
        above = lines[n - 1].strip() if n else ""
        if WAIVER.search(lines[n]) or (WAIVER.search(above) and re.match(r"//|/\*|<!--|\{/\*|\*", above)):
            continue
        out.append((rule, n + 1, lines[n].strip()))
    return sorted(out, key=lambda hit: hit[1])


def git(root, *args):
    done = subprocess.run(["git", "-c", "core.quotepath=off", *args], cwd=root, capture_output=True)
    return done.returncode, done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")


def must(root, *args):
    code, out, err = git(root, *args)
    if code:
        raise RuntimeError("git %s: %s" % (" ".join(args[:2]), err.strip()))
    return out


def load_config(root):
    path = os.path.join(root, ".ui-guard.json")
    if not os.path.exists(path):
        return [], {}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    unknown = (set(data) - {"skip", "off"}) | (set(data.get("off", {})) - set(RULES))
    if unknown:
        raise RuntimeError(".ui-guard.json: unknown %s" % ", ".join(sorted(unknown)))
    return data.get("skip", []), data.get("off", {})


def scanned(path, skip):
    return (path.endswith(EXTENSIONS) and not SKIP_DIR.search(path) and not SKIP_FILE.search(path)
            and not any(fnmatch.fnmatch(path, glob) for glob in skip))


def find_base(root, ref):
    """The commit to compare with, or None when there is none and this is not a pull request."""
    commit = lambda name: git(root, "rev-parse", "-q", "--verify", name + "^{commit}")[1].strip()
    pull = os.environ.get("GITHUB_EVENT_NAME") == "pull_request"
    if ref != "auto":
        if not commit(ref):
            raise RuntimeError("no such commit: %s" % ref)
        return must(root, "merge-base", "HEAD", ref).strip() if git(root, "merge-base", "HEAD", ref)[1] else commit(ref)
    if pull and commit("HEAD^2"):
        return commit("HEAD^1")
    main = next((name for name in ("origin/main", "origin/HEAD") if commit(name)), None)
    base = git(root, "merge-base", "HEAD", main)[1].strip() if main else ""
    if not base and pull:
        raise RuntimeError("no base commit on a pull request: check out with fetch-depth 2 or more")
    return base or None


def changed(root, base):
    """[(path before or None, path after or None)] of the working tree against base, untracked files included."""
    words = must(root, "diff", "--name-status", "-M", "-z", base).split("\0")
    pairs, i = [], 0
    while i < len(words) and words[i]:
        kind = words[i][0]
        if kind in "RC":
            pairs.append((words[i + 1] if kind == "R" else None, words[i + 2]))
            i += 3
        else:
            pairs.append((None if kind == "A" else words[i + 1], None if kind == "D" else words[i + 1]))
            i += 2
    fresh = must(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0")
    return pairs + [(None, path) for path in fresh if path]


def read(root, path):
    """The file as it is now. One a partial (sparse) checkout left out is unchanged on disk, so git has it."""
    full = os.path.join(root, path)
    if not os.path.lexists(full):
        return must(root, "show", ":" + path)
    if not os.path.isfile(full):  # a link to nothing, or a submodule
        return ""
    with open(full, encoding="utf-8", errors="replace") as f:
        return f.read()


def compare(root, base, skip, off):
    """[(rule, before, after, [(path, line, text)])] for every rule with more hits after the change."""
    before, after, old_lines = Counter(), Counter(), Counter()
    new = []
    for old_path, path in changed(root, base):
        if old_path and scanned(old_path, skip):
            for rule, _, line in scan(old_path, must(root, "show", "%s:%s" % (base, old_path))):
                before[rule] += 1
                old_lines[rule, line] += 1
        if path and scanned(path, skip):
            for rule, number, line in scan(path, read(root, path)):
                after[rule] += 1
                new.append((rule, path, number, line))
    fresh = {}
    for rule, path, number, line in new:
        if old_lines[rule, line]:
            old_lines[rule, line] -= 1
        else:
            fresh.setdefault(rule, []).append((path, number, line))
    return [(rule, before[rule], after[rule], fresh.get(rule, [])) for rule in RULES
            if after[rule] > before[rule] and rule not in off]


def main(argv):
    root = must(".", "rev-parse", "--show-toplevel").strip()
    skip, off = load_config(root)
    if argv == ["--rules"]:
        for rule, advice in RULES.items():
            print("%-18s %s%s" % (rule, advice, " (off here: %s)" % off[rule] if rule in off else ""))
        return 0
    if argv[:1] == ["--list"]:
        wanted = set(argv[1:]) or set(RULES) - set(off)
        if wanted - set(RULES):
            raise RuntimeError("no such rule: %s" % ", ".join(sorted(wanted - set(RULES))))
        total = Counter()
        for path in must(root, "ls-files", "-z").split("\0"):
            if path and scanned(path, skip):
                for rule, number, line in scan(path, read(root, path)):
                    if rule in wanted:
                        total[rule] += 1
                        print("%s:%d: %s: %s" % (path, number, rule, line[:140]))
        print("ui-guard: %d hits (%s)" % (sum(total.values()), ", ".join("%s %d" % t for t in total.most_common())))
        return 0
    if len(argv) != 2 or argv[0] != "--base":
        print("usage: ui-guard.py --base REF|auto | --list [RULE ...] | --rules", file=sys.stderr)
        return 2
    base = find_base(root, argv[1])
    if base is None:
        print("SKIP ui-guard: no base")
        return 0
    worse = compare(root, base, skip, off)
    for rule, was, now, lines in worse:
        print("FAIL %s: %d -> %d. Fix: %s" % (rule, was, now, RULES[rule]))
        for path, number, line in lines:
            print("  %s:%d: %s" % (path, number, line[:140]))
    if worse:
        print("ui-guard: fix the lines above. A line that is right as it is: a comment `ui-ok: <why>` on or above it.")
        return 1
    print("ui-guard: no new UI mistakes (%d rules)" % (len(RULES) - len(off)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (RuntimeError, ValueError) as error:
        print("ui-guard: %s" % error, file=sys.stderr)
        sys.exit(2)
