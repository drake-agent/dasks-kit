"""The rules of ui-guard.py and the readers that find where a file breaks one: CSS, markup, React and Tailwind, SwiftUI
and GPUI. `scan(path, text)` is the way in. Both files are copied to every app together. Python 3.9 stdlib.
"""
import re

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
# <Button> and <IconButton> are the app's own button parts: they need a name just as <button> does.
TAG = re.compile(r"<([a-z][a-z0-9]*|(?:Icon)?Button)(?=[\s/>])")
ATTR = re.compile(r"\s*([@:\w.-]+)(?:\s*=\s*)?")
MARKUP_COMMENT = re.compile(r"<!--.*?-->|/\*.*?\*/|^[ \t]*//[^\n]*", re.S | re.M)
POPUP = re.compile(r"(?<![\w.$'\"`#/:-])(?:window\.)?(?:alert|confirm|prompt)\((?!\s*\{|[^()\n]*\)\s*\{|s\))")
OWN_POPUP = re.compile(r"(?:function\s+|const\s+|let\s+|import\b[^;'\"]*\b)(alert|confirm|prompt)\b")
BACK = re.compile(r"\bhistory\.(?:back\(\)|go\(-1\))")
UNLABELLED_TYPES = {"hidden", "submit", "button", "reset", "image"}
GLYPH_ONLY = re.compile(r"^[^\w가-힣]{1,2}$")


# Tailwind classes, read in the string literals of a script. The number of a spacing or pull is checked in code.
SIDES = "(?:p|m)[xytrblse]?|gap(?:-[xy])?|space-[xy]"
HUES = ("slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|"
        "fuchsia|pink|rose")
PAINTS = "bg|text|border|ring|fill|stroke|from|via|to|outline|shadow|decoration|accent|caret|divide"
TAILWIND = [(rule, re.compile(r"(?<![\w./-])(?:%s)(?![\w-])" % pattern)) for rule, pattern in (
    ("type-token", r"text-\[[\d.]+(?:px|rem)\]"),
    ("weight-steps", r"font-(?:thin|extralight|light|extrabold|black)"),
    ("sentence-case", r"uppercase|capitalize|tracking-wid(?:e|er|est)"),
    ("color-token", r"(?:%s)-(?:(?:%s)-\d{2,3}|\[(?:#|rgb|hsl|oklch)[^\]]*\])(?:/\d+)?" % (PAINTS, HUES)),
    # A named corner (rounded-lg) is Tailwind's own size, so it does not follow the theme's radius.
    ("radius-token", r"rounded(?:-(?:[trbl]|[trbl][trbl]|[se]{1,2}))?(?:-(?:xs|sm|md|lg|[2-4]?xl|\[[\d.]+(?:px|rem)\]))"),
    ("screen-height", r"(?:min-|max-)?h-(?:screen|\[100vh\])"),
    ("layer-steps", r"z-\[\d{3,}\]"),
    ("motion-token", r"duration-(?:\d{2,}|\[[\d.]+m?s\])"),
    ("transition-all", r"transition-all"),
)]
TAILWIND_SPACE = re.compile(r"(?<![\w./-])(-?)(?:%s)-\[(-?)([\d.]+)px\]" % SIDES)
CLASS_STRING = re.compile(r"\"([^\"\n]*)\"|'([^'\n]*)'|`([^`]*)`")


def class_hits(code, react=True):
    for m in CLASS_STRING.finditer(code):
        words, start = m.group(m.lastindex), m.start(m.lastindex)
        # Prose has a word that starts with a capital, a full stop or Hangul outside [ ]; `group/cardTitle` is a class.
        if re.search(r"(?<![\w/-])[A-Z]|[가-힣]|\.\s", re.sub(r"\[[^\]]*\]|\$\{[^}]*\}", "", words)):
            continue
        # Outside a React file a lone word ("uppercase") is more often a value than a class.
        if not react and not re.search(r"\w-[\w\[]", words):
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


# A style set by a script: `el.style.fontSize = '13px'`.
STYLE_SET = re.compile(r"\.style\.([a-zA-Z]+)\s*=\s*(?:\"([^\"\n]*)\"|'([^'\n]*)'|`([^`$]*)`)")


def script_style_hits(code):
    for m in STYLE_SET.finditer(code):
        prop = re.sub(r"[A-Z]", lambda c: "-" + c.group().lower(), m.group(1))
        for rule in declaration_hits(prop, m.group(m.lastindex)):
            yield rule, m.start(1)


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


def icon_components(code):
    """Names of React components that draw only an icon: anything imported from an icon set, or named …Icon."""
    names = set(re.findall(r"<([A-Z]\w*Icon)\b", code))
    for m in re.finditer(r"import\s*\{([^}]*)\}\s*from\s*[\"'](?:lucide-react|react-icons/\w+|@heroicons/[\w/]+)[\"']", code):
        names |= {part.split(" as ")[-1].strip() for part in m.group(1).split(",")}
    return names - {""}


def button_is_unnamed(inside):
    """True when a button's content is only an icon or a lone glyph. Content built in code, or filled in by a script
    later (an empty button), is not judged."""
    rest = re.sub(r"<svg\b.*?</svg>", " ", inside, flags=re.S)
    if re.search(r"\$?\{|aria-label|data-i18n|sr-only|\balt=[\"'][^\"']|<[A-Z]", rest):
        return False
    words = re.sub(r"&\w+;|&#\w+;", "×", re.sub(r"<[^>]*>", " ", rest)).strip()
    return bool(GLYPH_ONLY.match(words)) if words else bool(re.search(r"<(?:svg|img|i|span)\b", inside))


def tag_hits(icons, code, name, at, attributes, spread, end):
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
    # A button part takes its name as `label` too, or as React Native's accessibilityLabel.
    if name != "button" and any(attributes.get(key, "").strip() for key in ("label", "accessibilitylabel")):
        named = True
    if name in ("button", "Button", "IconButton") and not named and not titled:
        close = code.find("</" + name, end)
        inside = code[end:close] if close >= 0 else ""
        if icons:  # <X size={16} /> reads as a drawn icon
            inside = re.sub(r"<(?:%s)\b(?:[^<>{}]|\{[^{}]*\})*/>" % "|".join(sorted(icons)), "<svg></svg>", inside)
        if button_is_unnamed(inside):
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


# React style objects: the properties written in style={{ }}, read as CSS declarations.
STYLE_OBJECT = re.compile(r"(?<![\w$.-])style\s*=\s*\{\s*(?=\{)")
JS_STRING = r"\"(?:\\.|[^\"\\\n])*\"|'(?:\\.|[^'\\\n])*'"
JS_NUMBER = r"0[xX][\da-fA-F]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?"
JS_TOKEN = re.compile(r"\s+|//[^\n]*|/\*.*?\*/|%s|%s|[\w$]+|\?\?|\?\.(?!\d)|=>|\.\.\.|." % (JS_STRING, JS_NUMBER), re.S)
JS_REGEX = re.compile(r"/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n\[])+/")
TRAILING_COMMENT = re.compile(r"(?<![:\w])//")
OPEN, CLOSE = ("(", "[", "{"), (")", "]", "}")
# React adds px to a bare number, except for these.
UNITLESS = {"font-weight", "z-index", "opacity", "line-height", "flex", "flex-grow", "flex-shrink", "order", "scale", "zoom"}


def js_template_end(text, at):
    """The offset just past the template string that opens at `at`, or None when it never closes."""
    at += 1
    while at < len(text):
        if text[at] == "`":
            return at + 1
        if text.startswith("${", at):
            group = js_group(text, at + 1)
            if not group:
                return None
            at = group[1]
        else:
            at += 2 if text[at] == "\\" else 1
    return None


def js_group(text, at):
    """([(token, offset)] inside the bracket that opens at `at`, offset past its close), or None when it never closes."""
    tokens, depth = [], 0
    while at < len(text):
        end = JS_TOKEN.match(text, at).end()
        if text[at] == "`":
            end = js_template_end(text, at)
            if end is None:
                return None
        elif text[at] == "/" and end == at + 1 and not re.search(r"[\w$)\]\"'`]$", tokens[-1][0]):
            pattern = JS_REGEX.match(text, at)
            end = pattern.end() if pattern else end
        token = text[at:end]
        depth += (token in OPEN) - (token in CLOSE)
        if not depth:
            return tokens[1:], end
        if not token.isspace() and not token.startswith(("//", "/*")):
            tokens.append((token, at))
        at = end
    return None


def outer(tokens):
    """(index, token) of the tokens outside any bracket, the brackets themselves included."""
    depth = 0
    for i, (token, _) in enumerate(tokens):
        depth -= token in CLOSE
        if not depth:
            yield i, token
        depth += token in OPEN


def literals(tokens):
    """The strings and numbers written as a value: the literal itself, or those in the branches of a ternary. A value
    computed in code has none."""
    marks = list(outer(tokens))
    words = [token for _, token in marks]
    if "=>" in words:
        return []
    if "?" in words:
        asked, nested = marks[words.index("?")][0], 0
        for i, token in marks:
            if i > asked and token == "?":
                nested += 1
            elif i > asked and token == ":":
                if not nested:
                    return literals(tokens[asked + 1:i]) + literals(tokens[i + 1:])
                nested -= 1
        return []
    tokens = tokens[:next((i for i, token in marks if i and token in ("as", "satisfies")), len(tokens))]
    if len(tokens) > 2 and tokens[0][0] == "(" and [i for i, _ in outer(tokens)] == [0, len(tokens) - 1]:
        return literals(tokens[1:-1])
    words = [token for token, _ in tokens]
    if len(words) == 1 and words[0][0] in "\"'`":
        return [] if words[0][0] == "`" and "${" in words[0] else [words[0][1:-1]]
    sign = -1 if words[:1] == ["-"] else 1
    if len(words) == (2 if sign < 0 else 1) and re.fullmatch(JS_NUMBER, words[-1]):
        digits = words[-1].replace("_", "")
        number = sign * (int(digits, 16) if digits[:2] in ("0x", "0X") else float(digits))
        return [int(number) if number == int(number) else number]
    return []


def style_properties(code, text):
    """[(start, end, CSS name, [CSS value])] for each `name: value` written in a style={{ }} object; the name is None
    when it is built in code. `code` is the text without its comments. The object itself is read from the text, where a
    string that holds comment marks is still whole."""
    for m in STYLE_OBJECT.finditer(code):
        line = code[code.rfind("\n", 0, m.start()) + 1:m.start()]
        group = js_group(text, m.end())
        if not group or TRAILING_COMMENT.search(re.sub(JS_STRING, "", line)):
            continue
        tokens, end = group
        commas = [i for i, token in outer(tokens) if token == ","]
        for first, last in zip([0] + [i + 1 for i in commas], commas + [len(tokens)]):
            part = tokens[first:last]
            colon = next((i for i, token in outer(part) if token == ":"), None)
            if not colon or part[0][0] == "...":
                continue
            name = part[0][0].strip("\"'") if colon == 1 else None
            if name and not name.startswith("--"):
                name = re.sub(r"[A-Z]", lambda c: "-" + c.group().lower(), name)
            values = [value if isinstance(value, str) else "%s%s" % (value, "" if name in UNITLESS else "px")
                      for value in literals(part[colon + 1:])]
            yield part[0][1], tokens[last][1] if last < len(tokens) else end, name, values


def react_hits(code, text):
    properties = list(style_properties(code, text))
    for start, _, name, values in properties:
        if name:
            values = [CSS_NOISE.sub(" ", value).strip() for value in values]
            for rule in sorted({rule for value in values for rule in declaration_hits(name, value)}):
                yield rule, start
    # A style value is no class list: "uppercase" there is judged above, once.
    for rule, at in class_hits(code):
        if not any(start <= at < end for start, end, _, _ in properties):
            yield rule, at


def markup_hits(text, path):
    code = MARKUP_COMMENT.sub(lambda m: spaces(m.group()), text)
    react = path.endswith((".jsx", ".tsx"))
    icons = icon_components(code) if react else ()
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
        for rule in tag_hits(icons, code, m.group(1), m.start(), attributes, spread, end):
            yield rule, m.start()
        for part in attributes.get("style", "").split(";"):
            d = DECLARATION.match(part)
            if d and "{" not in part:
                for rule in declaration_hits(d.group(1).lower(), d.group(2).strip()):
                    yield rule, m.start()
    for m in re.finditer(r">\s*(%s)" % EMOJI, code):
        yield "emoji-icon", m.start(1)
    yield from script_style_hits(code)
    if react:
        yield from react_hits(code, text)
    elif not path.endswith((".html", ".htm")):
        yield from class_hits(code, react=False)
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


# One file ---------------------------------------------------------------------------------------------------------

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
