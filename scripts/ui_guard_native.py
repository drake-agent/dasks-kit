"""The readers for screens drawn in an app's own language: SwiftUI and GPUI (Rust). The rules and shared numbers are in
ui_guard_readers.py. Copied to every app with it. Python 3.9 stdlib.
"""
import re

from ui_guard_readers import EMOJI, LAYER_LIMIT, PULL_LIMIT, SCALE, balanced, spaces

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
NAMED = re.compile(r"\.(?:accessibilityLabel|accessibilityHidden|accessibilityElement|help)\b")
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
