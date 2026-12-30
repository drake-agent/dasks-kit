"""The rules of ui-guard.py and the readers for the web: CSS, markup, React and Tailwind. SwiftUI and GPUI are read in
ui_guard_native.py. The files are copied to every app together. Python 3.9 stdlib.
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
    "link-text": "say where the link goes; \"click here\" means nothing when it is read on its own",
    "input-autocomplete": "add autocomplete (email, current-password, one-time-code, tel …) so the browser can fill it in",
    "field-text-size": "make field text 16px or larger on phones; below that the phone zooms in on a tap",
    "current-page": "mark the current page in the menu: aria-current=\"page\" on its link on the web; in GPUI, style the row "
                    "itself with .when(selected, …) or an `if` on the open screen",
    "nav-name": "name the menu with aria-label, so a screen reader can tell it from the others",
    "allow-zoom": "let people zoom in: drop user-scalable=no and maximum-scale",
    "real-link": "send the link somewhere real, or use a button",
    "new-tab": "open another website in a new tab: target=\"_blank\" rel=\"noopener noreferrer\"",
    "real-back": "link to the page above this one; history.back() can leave the site",
    "browser-popup": "use the app's own dialog, not alert(), confirm() or prompt()",
    "image-size": "give the image a width and height, or a class that sizes it, so nothing jumps when it loads",
    "one-primary": "keep one main button; make the one beside it secondary",
    "one-library": "use the icon, motion or base-part library this app already has, not a second one for the same job",
    "icon-imports": "import only the icons you use, not the whole set",
    "slow-selector": "mark the open item itself; :has() on the page makes the browser recheck all of it",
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
# What a focus style can show instead of the outline.
RING = {"box-shadow", "border", "border-color", "background", "background-color"}
FIELD_SELECTOR = re.compile(r"(?:^|[\s>+~])(?:input|textarea|select)(?:\[(?!type=[\"']?(?:checkbox|radio|range))[^\]]*\]|::?[\w-]+)*$")
WIDE_SCREEN = re.compile(r"min-width|hover:\s*hover|pointer:\s*fine")
# :has() on the page that waits for a state: opening one menu makes the browser recheck everything under it.
PAGE_HAS = re.compile(r"(?:^|,)\s*(?:html|body|:root|\*)[^\s,]*:has\([^{]*?(?:\[(?:open|data-open|data-state|aria-expanded)\b|"
                      r":(?:checked|hover|focus|open|popover-open)\b|\.(?:is-)?(?:open|active)\b)")
FIELD_SIZE = 16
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
    # Names with a focus style that shows something; one that only removes the outline shows nothing.
    ringed = {name for selector, _, _, declarations in blocks
              if any(p != "outline" or not re.match(r"(?:none|0)\b", v) for p, v, _ in declarations)
              for part in selector.split(",") if ":focus-visible" in part or ":focus-within" in part
              for name in re.findall(r"[.#]?[\w-]+", part)}
    for selector, around, start, declarations in blocks:
        if selector.startswith("@font-face"):
            continue
        if PAGE_HAS.search(selector):
            yield "slow-selector", start
        field = any(FIELD_SELECTOR.search(part.strip()) for part in selector.split(","))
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
            if field and prop in ("font-size", "font") and not any(WIDE_SCREEN.search(a) for a in around):
                if any(0 < size < FIELD_SIZE for size in lengths(without_vars(value))):
                    yield "field-text-size", at
            if prop == "outline" and re.match(r"(?:none|0)\b", value) and not NO_RING_NEEDED.search(selector):
                shown = RING & set(props)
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
VAGUE_LINK = {"click here", "here", "read more", "learn more", "more", "link", "this page", "여기", "여기를 클릭", "클릭", "자세히",
              "자세히 보기", "더보기", "더 보기", "링크", "바로가기"}
MENU_PART = re.compile(r"(?:nav|navigation|navbar|menu|sidebar|header|tabs)(?:\.\w+)*$", re.I)
FILLED_IN = {"email", "password", "tel"}
SMALL_FIELD_CLASS = re.compile(r"text-(?:xs|sm|\[(?:\d|1[0-5])(?:\.\d+)?px\])$")
ICON_SETS = r"lucide(?:-react)?|react-icons(?:/\w+)?|@heroicons/[\w/]+|@phosphor-icons/react|@tabler/icons-react|@radix-ui/react-icons"
WHOLE_SET = re.compile(r"import\s*(?:\*\s*as\s+\w+|\{\s*icons\s*\})\s*from\s*[\"'](?:%s)[\"']" % ICON_SETS)
# Libraries that do the same job; an app needs one of each kind.
SAME_JOB = [[r"lucide-react|lucide", r"react-icons", r"@heroicons/react", r"@phosphor-icons/react", r"@tabler/icons-react",
             r"@radix-ui/react-icons", r"@fortawesome/.+", r"@mui/icons-material", r"@hugeicons/react"],
            [r"motion", r"framer-motion"],
            [r"radix-ui|@radix-ui/react-(?!icons$).+", r"@base-ui/react|@base-ui-components/react"]]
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


def balanced(text, at, pair="{}", limit=6000):
    """The offset just past the bracket that closes the one at `at`, or None when it does not close within `limit`."""
    depth = 0
    for i in range(at, min(len(text), at + limit)):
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


# A link to a page of this site: not a page anchor, nor an outside, mail or phone address.
SITE_PAGE = r"(?!#|https?:|mailto:|tel:)([^\"'{]+)"
CODE_OR_TAG = re.compile(r"\{|<([A-Za-z][\w.:-]*)")


def plain_links(inside):
    """The addresses of the <a> and <Link> to a site page written directly in a menu. A link in a code block is left out,
    and so is one with a spread, which may mark it. There are none when a block or a tag never closes."""
    links, at = [], 0
    while True:
        m = CODE_OR_TAG.search(inside, at)
        if not m:
            return links
        if m.group() == "{":
            at = balanced(inside, m.start())
            if at is None:
                return []
            continue
        read = read_attributes(inside, m.end())
        if not read:
            return []
        attributes, spread, at, _ = read
        address = attributes.get("href", attributes.get("to", ""))
        if m.group(1) in ("a", "Link") and not spread and re.fullmatch(SITE_PAGE, address):
            links.append(address)


STYLE_BLOCK = re.compile(r"<style(?=[\s>])[^>]*>.*?</style\s*>", re.S | re.I)


# The pages that a menu can link to without their name, each with those links: a site's home page, by the folder the site is
# served from, and any folder page by its own file. A link to a section (/#pricing) is a place on a page, not a page.
UNNAMED_LINKS = (
    (re.compile(r"(?:(?:.*/)?(?:public|static|www|site|web)/)?index\.html?"), re.compile(r"/(?:index(?:\.html?)?)?(?:\?[^#]*)?")),
    (re.compile(r"(?:.*/)?index\.html?"), re.compile(r"(?:\./|(?:\./)?index\.html?)(?:\?[^#]*)?")),
)


def menu_hides_current_page(code, end, path):
    """True when the menu whose content starts at `end` lists this very page and nothing in the file marks it current. In
    React the page is not in the file's name, so only a menu part (SiteNav.tsx, Sidebar.tsx), which its pages share, is
    judged, by its plain links. An HTML menu with code in it is not judged, and a style block of an HTML page marks nothing."""
    html = path.endswith((".html", ".htm"))
    if "aria-current" in (STYLE_BLOCK.sub("", code) if html else code):
        return False
    inside = code[end:max(end, code.find("</nav", end))]
    if not html:
        return bool(MENU_PART.search(path)) and len(plain_links(inside)) > 1
    links = re.findall(r"<(?:a|Link)\b[^>]*\b(?:href|to)=[\"']%s[\"']" % SITE_PAGE, inside)
    if len(links) < 2 or "{" in inside:
        return False
    if any(pages.fullmatch(path) and any(map(own.fullmatch, links)) for pages, own in UNNAMED_LINKS):
        return True
    page = re.sub(r"(?:/index)?\.html?$", "", path).rsplit("/", 1)[-1]
    return any(re.sub(r"(?:/index)?(?:\.html?)?/?(?:[?#].*)?$", "", link).rsplit("/", 1)[-1] == page for link in links)


def is_primary(attributes):
    words = attributes.get("class", attributes.get("classname", "")).split()
    return "primary" in (attributes.get("data-variant"), attributes.get("variant")) or bool({"btn-primary", "button-primary"} & set(words))


def second_primaries(code, buttons):
    """Offsets of the main buttons that follow another one in the same row of buttons. `buttons` is {start: (tag, end of its
    opening tag, whether it is a main one)}, and a row is buttons with nothing else between them."""
    after = {}  # where a button's row goes on -> whether a main one is already in it
    for start in sorted(buttons):
        name, end, primary = buttons[start]
        seen = after.get(start, False)
        if primary and seen:
            yield start
        close = re.compile(r"</%s\s*>\s*" % name).search(code, end)
        if close:
            after[close.end()] = seen or primary


def package_hits(text):
    """A second library for a job one already does, among a package.json's dependencies."""
    names = [(m.group(1), m.start()) for block in re.finditer(r'"(?:dev)?[dD]ependencies"\s*:\s*\{([^}]*)\}', text)
             for m in re.compile(r'"([^"]+)"\s*:').finditer(text, block.start(1), block.end(1))]
    for job in SAME_JOB:
        first = {}
        for name, at in names:
            kind = next((i for i, pattern in enumerate(job) if re.fullmatch(pattern, name)), None)
            if kind is not None:
                first.setdefault(kind, at)
        for at in sorted(first.values())[1:]:
            yield "one-library", at


def tag_hits(icons, path, code, name, at, attributes, spread, end):
    has = attributes.__contains__
    named = spread or any(value.strip() and SCRIPT_NAMED.match(key) for key, value in attributes.items())
    titled = bool(attributes.get("title", "").strip())
    if name in ("input", "select", "textarea") and not named and not titled:
        if attributes.get("type", "text") not in UNLABELLED_TYPES:
            opened, closed = code.rfind("<label", 0, at), code.rfind("</label", 0, at)
            linked = has("id") and ("{" in attributes["id"] or re.search(
                r"(?:for|htmlFor)=[\"'{]+%s[\"'}]" % re.escape(attributes["id"]), code))
            if opened <= closed and not linked and not LABEL_HELPER.search(code[max(0, at - 240):at]):
                yield "field-label"
    kind, classes = attributes.get("type", "text"), attributes.get("class", attributes.get("classname", "")).split()
    if name == "input" and kind in FILLED_IN and not has("autocomplete") and not spread:
        yield "input-autocomplete"
    if name in ("input", "select", "textarea") and kind not in UNLABELLED_TYPES and "text-base" not in classes:
        if any(SMALL_FIELD_CLASS.match(word) for word in classes):
            yield "field-text-size"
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
    if name == "nav" and menu_hides_current_page(code, end, path):
        yield "current-page"
    if name == "meta" and attributes.get("name") == "viewport":
        if re.search(r"user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0)?\b", attributes.get("content", "")):
            yield "allow-zoom"
    if name == "a" and has("href"):
        href = attributes["href"].strip()
        if href in ("#", "") or href.startswith("javascript:"):
            yield "real-link"
        if re.match(r"https?://", href) and attributes.get("target", "") not in ("_blank", "{}") and not spread:
            yield "new-tab"
        words = re.sub(r"<[^>]*>|[→›»….]", " ", code[end:max(end, code.find("</a", end))])
        if " ".join(words.split()).lower() in VAGUE_LINK and not named:
            yield "link-text"
    if name == "img" and not spread and not (has("width") and has("height")):
        if not {"class", "classname", "style", "sizes"} & set(attributes):
            yield "image-size"
    if name == "br" and re.match(r"\s*<br\b", code[end:end + 40]):
        yield "spacer"
    if name == "div" and re.match(r"\s*</div>", code[end:end + 40]) and not has("class") and not has("id"):
        if re.match(r"\s*(?:min-)?(?:height|width)\s*:[^;]*;?\s*$", attributes.get("style", "")):
            yield "spacer"


# React style objects: the properties written in style={{ }} or style={on ? { } : { }}, read as CSS declarations.
STYLE_OBJECT = re.compile(r"(?<![\w$.-])(?<!const )(?<!let )(?<!var )style\s*=\s*(?=\{)")
# style={name} or style={name.key}; what follows tells it from a default, `({ style = { name } })`.
KEPT = re.compile(r"\{\s*([\w$]+)(?:\s*\.\s*([\w$]+))?\s*\}(?=\s*[\w{/>])")
DECLARED = (r"(?<![\w$.])(?:(const)\s+%s\s*(?::(?:[^=;{]|\{[^{}=]*\})*)?=\s*(?=\{)"
            r"|(?:const|let|var)\s+(?:[{\[](?:[^;}\]]*[\s,:.\[{])?)?%s(?![\w$]))")
JS_STRING = r"\"(?:\\.|[^\"\\\n])*\"|'(?:\\.|[^'\\\n])*'"
JS_NUMBER = r"0[xX][\da-fA-F]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?"
JS_TOKEN = re.compile(r"\s+|//[^\n]*|/\*.*?\*/|%s|%s|[\w$]+|&&|\|\||\?\?|\?\.(?!\d)|=>|\.\.\.|." % (JS_STRING, JS_NUMBER), re.S)
JS_REGEX = re.compile(r"/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n\[])+/")
TRAILING_COMMENT = re.compile(r"(?<![:\w])//")
OPEN, CLOSE = ("(", "[", "{"), (")", "]", "}")
# React adds px to a bare number, except for these.
UNITLESS = {"font-weight", "z-index", "opacity", "line-height", "flex", "flex-grow", "flex-shrink", "order", "scale", "zoom"}


def js_template_end(text, at):
    """The offset just past the template string that opens at `at`; past the end of the text when it never closes."""
    at += 1
    while at < len(text) and text[at] != "`":
        if text.startswith("${", at):
            at = (js_group(text, at + 1) or ([], len(text)))[1]
        else:
            at += 2 if text[at] == "\\" else 1
    return at + 1


def js_group(text, at):
    """([(token, offset)] inside the bracket that opens at `at`, offset past its close), or None when it never closes."""
    tokens, depth = [], 0
    while at < len(text):
        end = JS_TOKEN.match(text, at).end()
        if text[at] == "`":
            end = js_template_end(text, at)
        elif text[at] == "/" and end == at + 1 and not re.search(r"[\w$)\]\"'`]$", tokens[-1][0]):
            end = (JS_REGEX.match(text, at) or JS_TOKEN.match(text, at)).end()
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


def comma_parts(tokens):
    """[(first, last)] of the parts between the commas that are outside any bracket; a part may be empty."""
    commas = [i for i, token in outer(tokens) if token == ","]
    return list(zip([0] + [i + 1 for i in commas], commas + [len(tokens)]))


def branches(tokens, logic=False):
    """The tokens of each value an expression may give, without casts and parentheses: one for each branch of a ternary,
    and with `logic` for each side of || and ?? and the right side of &&. A branch that is a function is empty."""
    marks = list(outer(tokens))
    words = [token for _, token in marks]
    if "=>" in words:
        return [[]]
    if "?" in words:
        asked, nested = marks[words.index("?")][0], 0
        for i, token in marks:
            if i > asked and token == "?":
                nested += 1
            elif i > asked and token == ":":
                if not nested:
                    return branches(tokens[asked + 1:i], logic) + branches(tokens[i + 1:], logic)
                nested -= 1
        return [[]]
    for signs in (("||", "??"), ("&&",)) if logic else ():
        at = next((i for i, token in reversed(marks) if token in signs), None)
        if at is not None:
            left = [] if "&&" in signs else branches(tokens[:at], logic)
            return left + branches(tokens[at + 1:], logic)
    tokens = tokens[:next((i for i, token in marks if i and token in ("as", "satisfies")), len(tokens))]
    if len(tokens) > 2 and tokens[0][0] == "(" and [i for i, _ in outer(tokens)] == [0, len(tokens) - 1]:
        return branches(tokens[1:-1], logic)
    return [tokens]


def literals(tokens):
    """The strings and numbers written as a value: the literal itself, or one for each branch of a ternary. A value or
    branch computed in code is None."""
    return [literal(branch) for branch in branches(tokens)]


def literal(tokens):
    """The string or number these tokens write, or None when it is computed in code."""
    words = [token for token, _ in tokens]
    if len(words) == 1 and words[0][0] in "\"'`":
        return None if words[0][0] == "`" and "${" in words[0] else words[0][1:-1]
    sign = -1 if words[:1] == ["-"] else 1
    if len(words) == (2 if sign < 0 else 1) and re.fullmatch(JS_NUMBER, words[-1]):
        digits = words[-1].replace("_", "")
        number = sign * (int(digits, 16) if digits[:2] in ("0x", "0X") else float(digits))
        return int(number) if number == int(number) else number
    return None


def style_objects(tokens):
    """The tokens of each object written directly as the value of style={ }, its braces included."""
    words = [token for _, token in outer(tokens)]
    # `style = { on: big && { } }` is a variable that holds an object, not an attribute.
    if "..." in words or next((word for word in words if word in ("?", ":")), "") == ":":
        return []
    return [value for value in branches(tokens, logic=True)
            if value and value[0][0] == "{" and len(list(outer(value))) == 2]


def commented(code, at):
    """True when `at` is in a comment at the end of its line."""
    return bool(TRAILING_COMMENT.search(re.sub(JS_STRING, "", code[code.rfind("\n", 0, at) + 1:at])))


def object_parts(tokens):
    """(start, end, name, value tokens) of each part of an object, its braces included. The name is None for a spread
    or when it is built in code; there is no value for a spread, a method or a name that stands alone."""
    for first, last in comma_parts(tokens[1:-1]):
        part = tokens[first + 1:last + 1]
        if part:  # empty after a trailing comma
            stop = next((i for i, token in outer(part) if token in (":", "(")), len(part))
            spread, name = part[0][0] == "...", part[stop - 1][0].strip("\"'")
            value = part[stop + 1:] if stop < len(part) and part[stop][0] == ":" and not spread else []
            yield part[0][1], tokens[last + 1][1], None if spread or name == "]" else name, value


def kept_objects(name, key, code, text):
    """The object given to `const name`, or the one under `key` in it. None are read when the name is declared more than
    once, destructured or not, or when the object only starts a longer value, such as `{ }[key]`."""
    declared = [m for m in re.finditer(DECLARED % ((re.escape(name),) * 2), code) if not commented(code, m.start())]
    group = js_group(text, declared[0].end()) if len(declared) == 1 and declared[0].group(1) else None
    if not group or re.match(r"\s*[.\[?&|]", text[group[1]:]):
        return []
    tokens = [("{", declared[0].end()), *group[0], ("}", group[1] - 1)]
    parts = object_parts(tokens) if key else ()
    return [found for _, _, part, value in parts if part == key for found in style_objects(value)] if key else [tokens]


def style_properties(code, text):
    """(start, end, CSS name, [CSS value]) for each `name: value` in an object of style={ } or in a const it names.
    `code` is the text without its comments. Objects are read from the text, where a string with comment marks is whole."""
    for m in STYLE_OBJECT.finditer(code):
        group, kept = js_group(text, m.end()), KEPT.match(code, m.end())
        if not group or commented(code, m.start()):
            continue
        for tokens in kept_objects(*kept.groups(), code, text) if kept else style_objects(group[0]):
            for start, end, name, value in object_parts(tokens):
                if value:
                    name = name and re.sub(r"[A-Z]", lambda c: "-" + c.group().lower(), name)
                    yield start, end, name, [v if isinstance(v, str) else "%s%s" % (v, "" if name in UNITLESS else "px")
                                             for v in literals(value) if v is not None]


def react_hits(code, text):
    properties = {found[0]: found for found in style_properties(code, text)}.values()  # a const may be used twice
    for start, _, name, values in properties:
        if name:
            values = [CSS_NOISE.sub(" ", value).strip() for value in values]
            for rule in sorted({rule for value in values for rule in declaration_hits(name, value)}):
                yield rule, start
    # A style value is no class list: "uppercase" there is judged above, once.
    for rule, at in class_hits(code):
        if not any(start <= at < end for start, end, _, _ in properties):
            yield rule, at


# Buttons built in a script: h('button', { attributes, text }, ...children), the DOM helper of the Dasks board.
H_BUTTON = re.compile(r"(?<![\w$.])h(\(\s*([\"'])button\2\s*,)")


def h_arguments(tokens):
    """({name: literals()} of the object after the tag, [the tokens of each child]); None when the object cannot be read
    in full."""
    arguments = [tokens[first:last] for first, last in comma_parts(tokens) if last > first]
    if len(arguments) < 2 or arguments[1][0][0] != "{" or len(list(outer(arguments[1]))) != 2:
        return None
    attributes = {}
    for _, _, name, value in object_parts(arguments[1]):
        if name is None:
            return None
        attributes[name] = literals(value)
    return attributes, arguments[2:]


def blank(values):
    """True when every value is written out and is empty or only spaces."""
    return all(value is not None and not str(value).strip() for value in values)


def shows_only_an_icon(attributes, children):
    """True for a lone glyph as the text and no children, or for no text and one child: a direct call of icon()."""
    words = attributes.get("text", [])
    if children:
        return len(children) == 1 and [token for _, token in outer(children[0])] == ["icon", "(", ")"] and blank(words)
    return bool(words) and all(value is not None and GLYPH_ONLY.match(str(value).strip()) for value in words)


def h_button_hits(code, text):
    """h('button') calls that show only an icon or a glyph and have no name. What is built in code is not judged."""
    for m in H_BUTTON.finditer(code):
        line = re.sub(JS_STRING, "", code[code.rfind("\n", 0, m.start()) + 1:m.start()])
        if TRAILING_COMMENT.search(line) or re.search(r"[\"']", line):  # in a comment, or in a string still open
            continue
        group = js_group(text, m.start(1))
        arguments = group and h_arguments(group[0])
        if arguments and shows_only_an_icon(*arguments) and all(
                blank(arguments[0].get(name, [])) for name in ("aria-label", "aria-labelledby", "title")):
            yield "icon-button-label", m.start()


def markup_hits(text, path):
    code = MARKUP_COMMENT.sub(lambda m: spaces(m.group()), text)
    react = path.endswith((".jsx", ".tsx"))
    icons = icon_components(code) if react else ()
    buttons = {}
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
        if m.group(1) in ("button", "Button", "a") and not closed:
            buttons[m.start()] = m.group(1), end, is_primary(attributes)
        for rule in tag_hits(icons, path, code, m.group(1), m.start(), attributes, spread, end):
            yield rule, m.start()
        for part in attributes.get("style", "").split(";"):
            d = DECLARATION.match(part)
            if d and "{" not in part:
                for rule in declaration_hits(d.group(1).lower(), d.group(2).strip()):
                    yield rule, m.start()
    for m in re.finditer(r">\s*(%s)" % EMOJI, code):
        yield "emoji-icon", m.start(1)
    for at in second_primaries(code, buttons):
        yield "one-primary", at
    for m in WHOLE_SET.finditer(code):
        yield "icon-imports", m.start()
    yield from script_style_hits(code)
    if react:
        yield from react_hits(code, text)
    elif not path.endswith((".html", ".htm")):
        yield from class_hits(code, react=False)
    if not path.endswith((".html", ".htm")):
        yield from h_button_hits(code, text)
        own = set(OWN_POPUP.findall(code))
        for m in POPUP.finditer(code):
            if not own & set(re.findall(r"\w+", m.group())):
                yield "browser-popup", m.start()
        for m in BACK.finditer(code):
            yield "real-back", m.start()
