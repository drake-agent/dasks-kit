"""The readers for screens drawn in an app's own language, SwiftUI and GPUI (Rust), and for the libraries in a
package.json. The rules and shared numbers are in ui_guard_readers.py. Copied to every app with it. Python 3.9 stdlib.
"""
import re

from ui_guard_readers import EMOJI, LAYER_LIMIT, PULL_LIMIT, SCALE, balanced, spaces

# SwiftUI ----------------------------------------------------------------------------------------------------------

SWIFT_NOISE = re.compile(r'"""(?:\\.|[^\\])*?"""|"(?:\\.|[^"\\\n])*"|//[^\n]*|/\*.*?\*/', re.S)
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
NAMED = re.compile(r"\.(?:accessibilityLabel|accessibilityHidden|accessibilityElement|help)\b")
NAMED_CALL = re.compile(NAMED.pattern + r"\s*(?=\()")
SWIFT_GROUP = re.compile(r"\s*(label\s*:\s*)?([({])")
SWIFT_ARGUMENT = re.compile(r"\s*(\w+)\s*:")
# A name that is an empty string or only whitespace: VoiceOver has nothing to say.
BLANK = r'"[\s"]*"'
BLANK_NAME = re.compile(r"\.(?:accessibilityLabel|help)\s*\(\s*(?:%s|Text\s*\(\s*%s\s*\))\s*\)" % (BLANK, BLANK))
BLANK_TITLE = re.compile(r"\bButton\s*\(\s*%s\s*,\s*systemImage\s*:" % BLANK)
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
    return bool(found) and swift_label_unnamed(found[0]) and swift_chain_unnamed(code, found[1])


def swift_blank_title_unnamed(code, at):
    """True when no modifier names the Button("", systemImage: …) at `at`, whose title is blank."""
    end = balanced(code, code.index("(", at), "()")
    action = end and re.match(r"\s*(?=\{)", code[end:])
    if action:
        end = balanced(code, end + action.end())
    return bool(end) and swift_chain_unnamed(code, end)


def swift_label_unnamed(label):
    """True when the label closure draws only an Image(systemName:) and nothing in it names the button."""
    if not re.search(r"\bImage\(\s*systemName:", label) or WORDS.search(label) or NAMED.search(label):
        return False
    # Views of the app's own inside the label may draw text; only a plain image is judged. That includes one held in a
    # property (`label`) or built by a function (`title(row)`) on a line of its own.
    if re.search(r"^\s*(?!if\b|else\b|let\b|switch\b|case\b)[a-z]\w*\s*(?:\(.*)?$", label, re.M):
        return False
    if set(re.findall(r"(?<![.\w])([A-Z]\w*)\s*[({]", label)) - {"Image", "ZStack", "HStack", "VStack", "Circle", "Color"}:
        return False
    return True


def swift_chain_unnamed(code, end):
    """True when no modifier in the chain that starts at `end` names the view: .name, then its (…) and {…} groups."""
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


def swift_buttons(text):
    """(start, end, action, label) of each Button of a SwiftUI file, as they are written: no comments, no modifier that
    names it. The label is its closure, or the title and the image in its parentheses."""
    plain = SWIFT_NOISE.sub(lambda m: m.group() if m.group()[0] == '"' else spaces(m.group()), text)
    code = SWIFT_NOISE.sub(lambda m: spaces(m.group()), text)
    for m in BUTTON.finditer(code):
        action, label, end, closed = None, "", m.end(), False
        while True:
            group = SWIFT_GROUP.match(code, end)
            # A second closure without a word before it is not part of the button.
            if not group or end > m.end() and (group.group(2) == "(" or closed and not group.group(1)):
                break
            at = group.start(2)
            shut = balanced(code, at, "()" if group.group(2) == "(" else "{}", len(code))
            if shut is None:
                break
            end = shut
            if group.group(2) == "{":
                closed = True
                if group.group(1) or action is not None:
                    label += swift_nameless(plain, code, at, shut)
                else:
                    action = plain[at:shut]
                continue
            at += 1
            while at < shut:
                stop = at + len(rust_first_argument(code[at:shut - 1]))
                word = SWIFT_ARGUMENT.match(code, at, stop)
                if word and word.group(1) == "action":
                    action = plain[word.end():stop]
                else:
                    label += swift_nameless(plain, code, at, stop) + " "
                at = stop + 1
        yield m.start(), end, action or "", label


def swift_nameless(plain, code, start, end):
    """The code from `start` to `end` without the modifiers that name a view."""
    out = ""
    for m in NAMED_CALL.finditer(code, start, end):
        shut = balanced(code, m.end(), "()", len(code))
        if shut and m.start() >= start:
            out, start = out + plain[start:m.start()], shut
    return out + plain[start:end]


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
    # The same code with its blank strings still quoted. A modifier that gives a blank name becomes `.x`, which names nothing.
    quoted = SWIFT_NOISE.sub(lambda m: spaces(m.group()) if m.group().strip('"').strip() else m.group(), text)
    untitled = {m.start() for m in BLANK_TITLE.finditer(quoted)}
    code = BLANK_NAME.sub(lambda m: ".x" + spaces(m.group())[2:], quoted).replace('"', " ")
    for m in BUTTON.finditer(code):
        unnamed = swift_blank_title_unnamed if m.start() in untitled else swift_button_unnamed
        if unnamed(code, m.start()):
            yield "icon-button-label", m.start()


# GPUI (Rust) ------------------------------------------------------------------------------------------------------

RUST_NOISE = re.compile(r'''\bb?r(#*)".*?"\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])'|//[^\n]*|/\*.*?\*/''', re.S)
RUST_SIZE = re.compile(r"\.(text_size|rounded(?:_[a-z]+)?|gap(?:_[xy])?|[pm][xytrbl]?)\(\s*px\(\s*(-?)(%s)" % r"\d+(?:\.\d*)?")
RUST_COLOR = re.compile(r"\b(?:rgba?\(\s*0x|hsla\(\s*[\d.])")
RUST_MENU = re.compile(r"\bfn\s+(?:\w*_)?(?:sidebar|nav|menu|tabs)(?:_\w*)?\s*[<(]")
RUST_DIV = re.compile(r"\bdiv\(\s*\)")
RUST_CALL = re.compile(r"\s*\.\s*(\w+)\s*(?=\()")
# open_url opens a website, not a page of the app.
OPENS_PAGE = re.compile(r"\bopen_(?!url\b)\w+\s*\(")
# Calls that never mark the open page: the row's content, name and handlers, and its styles for the pointer and the keys.
NOT_A_MARK = re.compile(r"(?:child|children|id|key_context|tooltip|on_\w+|(?:group_)?(?:hover|active)|focus\w*|in_focus)$")
OPEN_STATE = re.compile(r"(?<![a-zA-Z])(?:selected|active|current)(?![a-zA-Z])")
COMPARED_SCREEN = re.compile(r"\bscreen\b.*[=!]=|[=!]=.*\bscreen\b|\b(?:matches!|let\b).*\bscreen\b", re.S)


def rust_menu_bodies(code):
    """(start, end) of the body of each function named as a menu, whatever its length."""
    for m in RUST_MENU.finditer(code):
        at = m.end() - 1
        while at is not None and at < len(code) and code[at] not in "{;":  # `;` ends a trait method without a body
            at = balanced(code, at, "()" if code[at] == "(" else "[]", len(code)) if code[at] in "([" else at + 1
        end = at is not None and code[at:at + 1] == "{" and balanced(code, at, limit=len(code))
        if end:
            yield at, end


def rust_chain(code, at):
    """(method, its arguments) for each call of the chain that goes on at `at`."""
    while True:
        m = RUST_CALL.match(code, at)
        end = m and balanced(code, m.end(), "()", len(code))
        if not end:
            return
        yield m.group(1), code[m.end() + 1:end - 1]
        at = end


def rust_first_argument(arguments):
    depth = 0
    for i, c in enumerate(arguments):
        depth += (c in "([{") - (c in ")]}")
        if c == "," and not depth:
            return arguments[:i]
    return arguments


def rust_marks_open_page(name, arguments):
    """True when this call styles its row by whether the page is open: .when(selected, …) or .bg(if selected { … })."""
    if NOT_A_MARK.match(name):
        return False
    tests = [rust_first_argument(arguments)] if name.startswith("when") else re.findall(r"\bif\b([^{]*)", arguments)
    return any(OPEN_STATE.search(test) or COMPARED_SCREEN.search(test) for test in tests)


def rust_unmarked_rows(code):
    """Offsets of the menu rows, div() chains whose own click opens a page, that look the same when that page is open."""
    rows = {m.start(): m.end() for body in rust_menu_bodies(code) for m in RUST_DIV.finditer(code, *body)}
    for at, end in rows.items():
        calls = list(rust_chain(code, end))
        opens = any(name == "on_click" and OPENS_PAGE.search(arguments) for name, arguments in calls)
        if opens and not any(rust_marks_open_page(*call) for call in calls):
            yield at


def rust_hits(text):
    if not re.search(r"\bgpui\b", text):
        return
    code = RUST_NOISE.sub(lambda m: spaces(m.group()), text)
    for at in rust_unmarked_rows(code):
        yield "current-page", at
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


RUST_ITEM = re.compile(r"(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe)\s+)*(?:(impl\b[^{]*)|fn\s+(\w+))")
# What a line sets: `.rounded(`, `let panel =`, `panel:`. A call that holds an element or a closure says nothing.
RUST_SETS = re.compile(r"\.(?!child|when|map\b)(\w+)\((?!.*\|)"
                       r"|(?:let\s+(?:mut\s+)?|(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|static)\s+)?)(\w+)\s*(?::(?!:)|=(?![=>]))")
# The steps of one style are the same call: .rounded_md(), .text_sm(), .gap_3().
RUST_STEP = re.compile(r"_(?:size|xs|sm|md|base|lg|\d?xl|full|none|px|\d+(?:p5)?)$")


def rust_functions(lines):
    """For each line, the impl block and the functions it is in. Every view of an app has its own `fn render`."""
    found, around = [], []  # around: (indentation, name) of the open ones
    for line in lines:
        m, end = RUST_ITEM.match(line), line.rstrip()
        if m:
            while around and len(around[-1][0]) >= len(m.group(1)):
                around.pop()
            around.append((m.group(1), " ".join((m.group(2) or "fn " + m.group(3)).split())))
        found.append(tuple(name for _, name in around))
        if around and (end == around[-1][0] + "}" or m and end.endswith(("}", ";"))):
            around.pop()
    return found


def rust_by_function(text, order=()):
    """[(what the line is in, its number, the line without its indentation)], the lines of one function together and the
    functions in `order`, else as they come: a function that moved stands where it stood. A new one stays below the one above it."""
    lines, rows, last, above = text.split("\n"), [], 0.5, ()
    inside = rust_functions(lines)
    rank = {where: n for n, where in enumerate(dict.fromkeys([(), *(order or inside)]))}
    for n, where in enumerate(inside):
        if where in rank and above[:len(where)] != where:  # it starts here
            last = rank[where] + 0.5
        above = where
        rows.append((rank.get(where, last), n))
    return [(inside[n], n + 1, lines[n].strip()) for _, n in sorted(rows)]


def rust_same_call(line, other):
    """True for `.rounded(px(8.))` and `.rounded_md()`, or two values of one name."""
    one, two = ((RUST_STEP.sub("", m.group(1) or ""), m.group(2)) if m else None for m in map(RUST_SETS.match, (line, other)))
    return one is not None and one == two


# package.json -----------------------------------------------------------------------------------------------------

# Libraries that do the same job; an app needs one of each kind.
SAME_JOB = [[r"lucide-react|lucide", r"react-icons", r"@heroicons/react", r"@phosphor-icons/react", r"@tabler/icons-react",
             r"@radix-ui/react-icons", r"@fortawesome/.+", r"@mui/icons-material", r"@hugeicons/react"],
            [r"motion", r"framer-motion"],
            [r"radix-ui|@radix-ui/react-(?!icons$).+", r"@base-ui/react|@base-ui-components/react"]]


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
