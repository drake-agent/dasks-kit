"""The readers of ui-guard.py for the web: CSS, markup, React and Tailwind. SwiftUI and GPUI are read in
ui_guard_native.py. The files are copied to every app together. Python 3.9 stdlib.
"""
import re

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
MOUSE = re.compile(r"hover:\s*hover|pointer:\s*fine")
MIN_WIDTH = re.compile(r"(?:min-width\s*:|(?<!-)\bwidth\s*>=?)\s*(?:([\d.]+)(px|r?em)\b)?")
WIDE = 480  # wider than any phone held upright
# :has() on the page that waits for a state: opening one menu makes the browser recheck everything under it.
PAGE_HAS = re.compile(r"(?:^|,)\s*(?:html|body|:root|\*)[^\s,]*:has\([^{]*?(?:\[(?:open|data-open|data-state|aria-expanded)\b|"
                      r":(?:checked|hover|focus|open|popover-open)\b|\.(?:is-)?(?:open|active)\b)")
FIELD_SIZE = 16
SELECTOR_NAME = re.compile(r"(?<![:\w-])[\w-]+|[.#][\w-]+")
DECLARATION = re.compile(r"\s*([\w-]+)\s*:\s*([^;]*)")


def wide_screen(rule):
    """True when an at-rule leaves phones out: it asks for a mouse or a wide screen. A width built in code counts as wide."""
    def wide(query):
        return bool(MOUSE.search(query)) or any(
            not n or float(n) * (1 if unit == "px" else 16) >= WIDE for n, unit in MIN_WIDTH.findall(query))
    return all(wide(query) for query in rule.split(","))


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
    """(selector, enclosing blocks, start, [(prop, value, offset)]) for each block of blanked CSS."""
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
                blocks.append((selector, [s[0] for s in stack], at, declarations))
        start = m.end()
    return blocks


def subjects(selector, around):
    """[(names, pseudo-element, names of the elements around it)] of the element each part of a selector styles.
    `&`, or a block that is only an at-rule, is the element of the block around it. `*`, html and body name nothing."""
    above = subjects(around[-1], around[:-1]) if around else []
    if selector.startswith("@"):
        return above
    found, selector = [], re.sub(r"\[\s*([\w-]+)[^\]]*\]", r".\1", re.sub(r":nth-[\w-]+\([^)]*\)", "", selector))
    for part in re.split(r",(?![^(]*\))", selector):
        last = re.split(r"[\s>+~]+(?![^(]*\))", part.strip())[-1]
        pseudo = next(iter(re.findall(r"(?:::|:(?=before|after))([\w-]+)", last)), None)
        names = set(SELECTOR_NAME.findall(last))
        near = set(SELECTOR_NAME.findall(part)) - names - {"html", "body"}
        for more, held, far in above or [(set(), None, set())]:
            found.append((names | more, pseudo or held, near | far) if "&" in last else (names, pseudo, near | more | far))
    return found


# A class a script sets on the page only when motion is wanted: html.motion, [data-motion].
MOTION_WANTED = re.compile(r"[.\[](?:has-|data-)?motion(?:-(?:ok|safe|on))?(?![\w-])")


def calm_check(blocks):
    """A function that tells whether a stylesheet's reduced-motion rules stop the animation of a block, given its value."""
    stopped, variables = [], set()
    for selector, around, _, declarations in blocks:
        media = " ".join(s for s in (*around, selector) if "prefers-reduced-motion" in s)
        if media and "no-preference" not in media:
            variables |= {prop for prop, _, _ in declarations if prop.startswith("--")}
            if any(re.fullmatch(r"animation(-name|-duration|-iteration-count)?", p) or {"display": "none", "animation-play-state": "paused"}.get(p, "\0") in v.lower() and "running" not in v for p, v, _ in declarations):
                stopped += subjects(selector, around)

    def calm(selector, around, value):
        judged = any("prefers-reduced-motion" in s or MOTION_WANTED.search(s) for s in (*around, selector))
        # `.page *` may hold anything. A named element under another parent is another element: .search .spin, .cart .spin.
        return judged or bool(variables & set(re.findall(r"--[\w-]+", value))) or all(
            any(pseudo == held and kept <= names and (not (kept and near and far) or near & far) for kept, held, far in stopped)
            for names, pseudo, near in subjects(selector, around))
    return calm


def css_hits(text):
    code = CSS_NOISE.sub(lambda m: spaces(m.group()), text)
    blocks = css_blocks(code)
    calm = calm_check(blocks)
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
            if field and prop in ("font-size", "font") and not any(map(wide_screen, around)):
                if any(0 < size < FIELD_SIZE for size in lengths(without_vars(value))):
                    yield "field-text-size", at
            if prop == "outline" and re.match(r"(?:none|0)\b", value) and not NO_RING_NEEDED.search(selector):
                shown = RING & set(props)
                target = set(re.findall(r"[.#]?[\w-]+", selector.split(",")[0])) - {"focus", "hover", "active"}
                if not (shown and ":focus" in selector) and not target & ringed:
                    yield "focus-ring", at
            if prop.startswith("animation") and re.search(r"\binfinite\b", value) and not calm(selector, around, value):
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
# A written aria-current that names no page: a place in a process or a calendar, or off. A bound :aria-current is code.
NOT_A_PAGE = re.compile(r"(?<!:)aria-current\s*=\s*(\{\s*)?([\"'])(?:step|date|time|false)\2(?(1)\s*\})")
BREADCRUMB = re.compile(r"breadcrumb|이동 경로", re.I)


def without_other_breadcrumbs(code, end):
    """The code without its breadcrumbs, the navs whose opening tag says so, but for the nav whose content starts at `end`."""
    for m in reversed(list(re.finditer(r"<nav(?=[\s>])", code))):
        read, close = read_attributes(code, m.end()), code.find("</nav", m.end())
        if read and not read[3] and read[2] != end and close >= 0 and BREADCRUMB.search(code, m.end(), read[2]):
            code = code[:m.start()] + code[close:]
    return code


# The pages that a menu can link to without their name, each with those links: a site's home page, by the folder the site is
# served from, and any folder page by its own file. A link to a section (/#pricing) is a place on a page, not a page.
UNNAMED_LINKS = (
    (re.compile(r"(?:(?:.*/)?(?:public|static|www|site|web)/)?index\.html?"), re.compile(r"/(?:index(?:\.html?)?)?(?:\?[^#]*)?")),
    (re.compile(r"(?:.*/)?index\.html?"), re.compile(r"(?:\./|(?:\./)?index\.html?)(?:\?[^#]*)?")),
)


# What a screen's name ends with beside the page's own: AboutPage, about-view. Overview and Preview are whole words.
SCREEN_WORD = re.compile(r"(?:(?:^|[-_.])(?i:page|screen|view|route)|(?:Page|Screen|View|Route))$")


def link_name(link):
    """The last part of a link's address, without its query, section and closing slash; empty for the home page."""
    return re.sub(r"(?:/index)?(?:\.html?)?/?(?:[?#].*)?$", "", link).rsplit("/", 1)[-1]


def screen_name(path):
    """The page a React screen draws, from its file (AboutPage.tsx) or, for index and page files, its folder (about/page.tsx)."""
    folder, _, name = re.sub(r"\.\w+$", "", path).rpartition("/")
    name = folder.rsplit("/", 1)[-1] if name.lower() in ("index", "page") else name
    return SCREEN_WORD.sub("", name).replace("-", "").lower()


def own_link(path):
    """A function that tells whether an address is the page at `path` itself. A React home screen has no such address."""
    if not path.endswith((".html", ".htm")):
        screen = screen_name(path)
        return lambda link: bool(screen) and link_name(link).replace("-", "").lower() == screen
    unnamed = [own for pages, own in UNNAMED_LINKS if pages.fullmatch(path)]
    page = re.sub(r"(?:/index)?\.html?$", "", path).rsplit("/", 1)[-1]
    return lambda link: any(own.fullmatch(link) for own in unnamed) or link_name(link) == page


MENU_LINK = re.compile(r"<(?:a|Link)\b[^>]*?\b(?:href|to)=[\"']%s[\"'][^>]*" % SITE_PAGE)
PAGE_MARK = re.compile(r"(?<!:)aria-current\s*=\s*[\"'](?:page|true|location)[\"']")


def menu_hides_current_page(code, end, path):
    """True when the menu whose content starts at `end` lists this very page and nothing in the file marks it current. A
    script file is judged by its plain links, when it is a menu part (SiteNav.tsx, Sidebar.tsx), which its pages share, or a
    screen whose own name is one of those links (About.tsx and /about).
    An HTML menu with code in it is not judged. A style block of an HTML page marks nothing, nor does an aria-current written
    as step, date, time or false, nor one on a link to another page; one with any other value, or a value set in
    code, counts anywhere in the file. One inside a breadcrumb, whatever its value, counts for that breadcrumb only."""
    html, own = path.endswith((".html", ".htm")), own_link(path)
    inside = code[end:max(end, code.find("</nav", end))]
    links = [m.group(1) for m in MENU_LINK.finditer(inside)] if html else plain_links(inside)
    listed = any(map(own, links))
    if len(links) < 2 or (html and "{" in inside) or not (listed or (not html and MENU_PART.search(path))):
        return False
    marks = without_other_breadcrumbs(code, end)
    if listed:
        marks = MENU_LINK.sub(lambda m: m.group() if own(m.group(1)) else PAGE_MARK.sub("", m.group()), marks)
    return "aria-current" not in NOT_A_PAGE.sub("", STYLE_BLOCK.sub("", marks) if html else marks)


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
