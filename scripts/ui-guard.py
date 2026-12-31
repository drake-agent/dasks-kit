#!/usr/bin/env python3
"""ui-guard: fail a change that adds a UI mistake a rule can name, in CSS, HTML, JS/TS markup, Tailwind, SwiftUI and GPUI.

  ui-guard.py --base REF|auto   compare the working tree with REF; exit 1 when the change adds a hit
  ui-guard.py --edited FILE     the same check, told about one file only: for a hook that runs after each edit
  ui-guard.py --list [RULE ...] every hit in the working tree (for a cleanup); exit 0
  ui-guard.py --rules           the rules and what to write instead; exit 0

There is no baseline file. The files the change touches are read before and after: old hits stay allowed, also where their
line is rewritten in place, a moved or split file changes nothing, and any other hit fails with its line.
--base auto: HEAD^1 for a pull request merge checkout under GitHub Actions, else the merge base with the default
branch. No base on a pull request is an error (exit 2), elsewhere it prints SKIP and exits 0.

An exception goes on the hit's line, or on the comment line right above it: `ui-ok: <why>` (8 or more characters).
`.ui-guard.json` in the repo root may hold {"skip": ["glob", ...], "off": {"rule": "why", ...}}: files that are not
product UI, and rules the repo checks another way.

This file (the rules), ui_guard_readers.py (the web) and ui_guard_native.py (SwiftUI, GPUI, package.json) run in every
app: change them in the design system repo, then copy them with checks/copy_ui_guard.py. Python 3.9 stdlib.
"""
import bisect
import difflib
import fnmatch
import itertools
import json
import os
import re
import subprocess
import sys
from collections import Counter, namedtuple

from ui_guard_native import package_hits, rust_by_function, rust_hits, rust_same_call, swift_buttons, swift_hits
from ui_guard_readers import CSS_NOISE, MARKUP_COMMENT, css_blocks, css_hits, markup_hits, read_attributes, spaces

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
PACKAGE = "package.json"
# Never product UI: dependencies, build output, generated or minified files, tests and their fixtures.
SKIP_DIR = re.compile(r"(^|/)(node_modules|dist|build|vendor|\.build|\.dask|fixtures?|[Tt]ests?|__tests__|evidence|Evidence)/")
SKIP_FILE = re.compile(r"\.min\.|\.(test|spec|e2e|config)\.[a-z]+$|\.d\.ts$|\.generated\.|Tests?\.swift$")


def scan(path, text):
    """[(rule, line number, line text)] for one file, without the lines that carry a waiver."""
    return [hit[:3] for hit in scan_at(path, text)]


def scan_at(path, text):
    """The same hits, each with its offset in the text."""
    if path.endswith(CSS_EXT):
        found = css_hits(text)
    elif path.endswith(SWIFT_EXT):
        found = swift_hits(text)
    elif path.endswith(RUST_EXT):
        found = rust_hits(text)
    elif path.endswith(PACKAGE):
        found = package_hits(text)
    else:
        found = markup_hits(text, path)
    lines, out = text.split("\n"), []
    for rule, at in found:
        n = text.count("\n", 0, at)
        above = lines[n - 1].strip() if n else ""
        if WAIVER.search(lines[n]) or (WAIVER.search(above) and re.match(r"//|/\*|<!--|\{/\*|\*", above)):
            continue
        out.append((rule, n + 1, lines[n].strip(), at))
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
    return (path.endswith(EXTENSIONS + (PACKAGE,)) and not SKIP_DIR.search(path) and not SKIP_FILE.search(path)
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
    pairs += [(None, path) for path in fresh if path]
    # A file that was moved or taken out of git and is there again is still the same file.
    added = {path for old, path in pairs if old is None}
    back = {old for old, path in pairs if old != path and old in added}
    pairs = [(None if old in back else old, path) for old, path in pairs if old or path not in back]
    return [pair for pair in pairs if any(pair)] + [(path, path) for path in sorted(back)]


def read(root, path):
    """The file as it is now. One a partial (sparse) checkout left out is unchanged on disk, so git has it."""
    full = os.path.join(root, path)
    if not os.path.lexists(full):
        return must(root, "show", ":" + path)
    if not os.path.isfile(full):  # a link to nothing, or a submodule
        return ""
    with open(full, encoding="utf-8", errors="replace") as f:
        return f.read()


# A number with its unit or a colour, but not the number of a name such as text-2.
VALUE = re.compile(r"#[0-9a-fA-F]{3,8}\b|(?<![\w#-])-?\d*\.?\d+(?:[a-z]+|%)?")
PROPERTY = re.compile(r"\s*[\"']?([\w-]+)[\"']?\s*:[^{}<>]*$")
# A line that names its element: `<h1`, `.title {`, `title: {`. Not an attribute: `style={{`, `id={id}`.
NAMED = re.compile(r"<\w|[\w)\]\"'*]\{|\s\{")
CLOSED = re.compile(r"\{[^{}]*\}|=>")


def shape(line):
    """What stays of a line when its values change: the property of a declaration, else the line without its values. A
    selector names an element, so its numbers stay: li:nth-child(2) {. A call does not: withAnimation(.linear(duration: 1)) {."""
    declared = PROPERTY.match(line)
    if declared:
        return declared.group(1)
    name, brace, rest = line.partition("{")
    return name + brace + VALUE.sub("0", rest) if brace and not re.search(r"[<=]|^\s*[\w.]+\(", name) else VALUE.sub("0", line)


def leaves_element(line):
    """True when a line opens or closes a rule, an object or a tag. Braces that close on the same line do not."""
    while CLOSED.search(line):
        line = CLOSED.sub("", line)
    return bool(re.search("[{}<>]", line))


def line_blocks(before, after):
    """The blocks of a line diff, as (start, end, start, end). In a long file difflib skips lines that come back often, such
    as `}`; a small block is compared again with them."""
    for kind, a, b, c, d in difflib.SequenceMatcher(None, before, after).get_opcodes():
        if kind == "replace" and b - a != d - c and (b - a) * (d - c) < 10000:
            for _, i, j, k, m in difflib.SequenceMatcher(None, before[a:b], after[c:d], False).get_opcodes():
                yield a + i, a + j, c + k, c + m
        else:
            yield a, b, c, d


def own_shapes(lines, start, end):
    """(shape, index) for the lines of a block whose element is known: a line that names it, or one before any line that
    leaves the element the block starts in."""
    under = True
    for n in range(start, end):
        if under or NAMED.search(lines[n]):
            yield shape(lines[n]), n
        under = under and not leaves_element(lines[n])


LOOK = re.compile(r"\s(?:class|className|style)=(\"[^\"]*\"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})")
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
# What a hit belongs to, an opening tag or a CSS rule: all it says, the same without its values, its name (every rule is a
# "{}", which no tag can be), what names it (an id, the selectors), its words (what a rule declares), its parts (attributes but for its look,
# the properties of a rule), its look (classes and style, but no word with a value: a size
# that stayed must not make a copy look more like the old tag than the one that was fixed; "" when it has any), its values (the words left out of its look), where it starts and ends, the index of the tag
# around it, and its icon: the drawings and tags in it, when it is a button. How the code is laid out over lines makes no
# difference to any of these.
RULE = "{}"
# What each clue is worth, and how far behind the next best must be. Chosen by measuring: random everyday edits on files with
# old mistakes, and every case a review found. One changed by itself breaks others, so measure them together.
PARTS, WORDS, CLASSES, AS_WRITTEN = 3, 4, 3, 6
MARGIN = 2  # how far the next best must be behind; measured: less lets copies of a fixed tag through, more blames old ones
Owner = namedtuple("Owner", "says shape name known words parts look values start end around icon", defaults=[frozenset()])
BUTTONS = {"button", "Button", "IconButton"}
DRAWN = re.compile(r"<svg\b.*?</svg\s*>|<[A-Za-z][^<>]*>", re.S)  # a whole drawing, or another tag
ATTRIBUTE = re.compile(r"""(?:"[^"]*"|'[^']*'|[^\s"'])+""")  # with its value, spaces included


def one_line(markup):
    """Markup however it is laid out. A space in a tag stays: `M2 12` and `M21 2` are different drawings."""
    return re.sub(r"\s*(/?>|<)\s*", r"\1", " ".join(markup.split()))


def opening_tags(text):
    """The Owner of each opening tag of a web page or script."""
    code, found, around = MARKUP_COMMENT.sub(lambda m: spaces(m.group()), text), [], []  # around: (name, index) of the open tags
    for m in re.finditer(r"<(/?)([A-Za-z][\w.]*)(?=[\s/>])", code):
        name = m.group(2)
        if m.group(1):
            if name in (tag for tag, _ in around):
                while around.pop()[0] != name:
                    pass
            continue
        read = read_attributes(code, m.end())
        if read:
            attributes, _, end, closed = read
            closed = closed or name in VOID
            close = code.find("</" + name, end) if name in BUTTONS and not closed else -1  # a button is read to its end
            inside = "" if closed else code[end:close] if close >= 0 else code[end:end + 200].split("</" + name)[0]
            tag = re.sub(r"\s*(/?>)$", r"\1", " ".join(code[m.start():end].split()))
            known = next((attributes[key] for key in ("id", "key", "name", "htmlfor") if attributes.get(key, "{}") != "{}"), "")
            next_words = " ".join((inside.split("<")[0] if attributes else inside).split())  # a bare tag has only what is in it
            parts = {part for part in ATTRIBUTE.findall(re.sub(r"/?>$", "", LOOK.sub("", tag))) if not part.startswith("<")}
            style = [word for look in LOOK.findall(tag) for word in look.strip("\"'{} ").split()]
            values = {word for word in style if VALUE.search(word)}
            words = " ".join(re.sub(r"<[^<>]*>", " ", inside).split()) or " ".join(re.findall(r"<[A-Za-z][\w.]*", inside))
            icon = frozenset(map(one_line, DRAWN.findall(inside))) if close >= 0 else frozenset()
            if icon and not re.sub(r"<[^<>]*>", "", inside).strip():  # a button without words is known by its whole icon
                words = next_words = one_line(inside)
            found.append(Owner((tag, next_words), (VALUE.sub("0", tag), next_words, known), name, known,
                               words, parts, set(style) - values, values, m.start(), end, around[-1][1] if around else None, icon))
            if not closed:
                around.append((name, len(found) - 1))
    return found


def by_owner(owners, hits):
    """{owner: [hits]}, where `owners` gives (owner, start, end); a hit belongs to the last one that starts before it and
    holds it. The hits that no owner holds are under None."""
    found = {}
    for hit in hits:
        held = next((owner for owner, start, end in reversed(owners) if start <= hit[4] < end), None)
        found.setdefault(held, []).append(hit)
    return found


def kept_all(old, new):
    """True for a tag that has every attribute, class and value it had, and maybe more."""
    return old.name == new.name and old.parts <= new.parts and old.look <= new.look and old.values <= new.values


def likeness(old, new, common=()):
    """How much an owner looks like an old one; at most 0 when nothing speaks for it. No single clue wins alone: the same
    words on a tag that lost its classes are no match for a tag that kept them. What is `common` to several says little."""
    weigh = lambda clues: sum(0.2 if clue in common else 1 for clue in clues)
    share = lambda had, has: weigh(had & has) / max(1, weigh(had))
    if old.name == RULE:
        return (6 if old.known == new.known else 5 if old.known & new.known else 0) + 2 * share(old.parts, new.parts) + (old.words == new.words)
    words, styled = set(old.words.split()), [owner.look or owner.values for owner in (old, new)]
    # A button without words is the one that kept its icon, also when words now name it. With another icon, an equal tag says
    # nothing: every icon button of a page may be written like that.
    wordless = bool(old.icon) and old.words.startswith("<")
    kept_icon = wordless and old.icon <= new.icon
    said = (WORDS + 1) * kept_icon if wordless else WORDS * share(words, set(new.words.split())) + bool(words and old.words == new.words)
    score = PARTS * share(old.parts, new.parts) + said
    # Untouched, or styled and with new attributes only: a new class or id tells of a new tag.
    same = "=" in old.says[0] and old.says[0] == new.says[0] or styled[0] and kept_all(old, new) and (old.look, old.known) == (new.look, new.known)
    score += CLASSES * share(old.look, new.look) + (AS_WRITTEN if same and (kept_icon or not wordless) else 0)
    if old.known and new.known:
        score += 8 if old.known == new.known else -8
    own = old.parts - set(common)
    if styled[0]:  # a tag that lost its look is hardly the old one, unless it still has every attribute only the old one had
        score += 1 if styled[1] or own and own <= new.parts and old.name == new.name else -3
    return score - 2 * (old.name != new.name)


def lost_nothing(old, new):
    """True for a tag as it was written, or with more attributes, classes or words than before."""
    if old.name == RULE or old.name != new.name:
        return False
    return old.says[0] == new.says[0] and "=" in old.says[0] or (
        kept_all(old, new) and set(old.words.split()) <= set(new.words.split()) and bool(old.parts or old.look))


def around(owners, i):
    """The indexes of the elements around a tag."""
    i = owners[i].around
    while i is not None:
        yield i
        i = owners[i].around


def beside(owners, i):
    """The index of the tag right before this one in the same element, or None."""
    return next((k for k in range(i - 1, -1, -1) if owners[k].around == owners[i].around), None)


def same_place(found, before, after, old, new, o, n):
    """How many neighbours old `o` and new `n` share: the element they are in, the nearest tag that is known above, and below.
    What is inside them is no neighbour: the icon of a copied button is the same one."""
    below = lambda known, owners, own: next((i for i in known[bisect.bisect(known, own):] if own not in around(owners, i)), None)
    i, j = bisect.bisect_left(before, o), bisect.bisect_left(after, n)
    inside, within = old[o].around, new[n].around
    above = (found[before[i - 1]] if i else None) == (after[j - 1] if j else None)
    return (within == (None if inside is None else found.get(inside, -1))) + above + (found.get(below(before, old, o)) == below(after, new, n))


def new_look(old, new):
    """How little a tag looks like a new one: fewer new classes, then no new id. Other new attributes say nothing: old and
    new fields get them."""
    return -len(new.look - old.look), new.known == old.known


def same_owners(old, new):
    """{index in old: index in new} of the tags or rules that are the same. First those nobody touched, in their order; then
    those that look most like each other, when no other looks as much like either. Where some changed together and nothing
    tells them apart, as many of a name as before are the same ones in their order, and so are renamed ones. Where two are too
    close to call, the old one is the one with the old value where a tag was added, then the one between the same neighbours,
    then by new_look, then the first: a new one is mostly written after the old one."""
    found, ids = {}, {owner.known for owner in old if owner.name != RULE} - {""}  # a tag with the id of an old one is that one

    def in_order(field, names=None):
        """The blocks that changed, after pairing the others (of these names): one that is found has a number on both sides."""
        back = {n: o for o, n in found.items()}
        blocks = list(line_blocks([o if o in found else getattr(owner, field) for o, owner in enumerate(old)],
                                  [back.get(n, getattr(owner, field)) for n, owner in enumerate(new)]))
        for a, b, c, d in blocks:
            if b - a == d - c:
                found.update((o, n) for o, n in zip(range(a, b), range(c, d))
                             if o not in found and n not in back and getattr(old[o], field) == getattr(new[n], field)
                             and (names is None or names[new[n].name]))
        return blocks

    def left(before, after, name=None):
        done = found.keys(), set(found.values())
        return [[i for i in side if i not in seen and name in (None, owners[i].name)] for side, owners, seen in zip((before, after), (old, new), done)]

    def outermost(side, owners):
        """Those of `side` that are not in another one of it: a tag put into the old one is not the old one."""
        return [i for i in side if not any(outer in side for outer in around(owners, i))]

    def by_likeness():
        """False when the file changed all over: comparing each with each takes too long."""
        before, after = left(range(len(old)), range(len(new)))
        if len(before) * len(after) > 40000:
            return False
        # An attribute is common only among the tags without a pair; a class many tags have is just the style, also when they are found.
        counts = [Counter((owner.name, clue) for i, owner in enumerate(owners) if owner.name != RULE
                          for clue in (owner.parts | owner.look if i in open_ones else owner.look))
                  for owners, open_ones in ((old, set(before)), (new, set(after)))]
        common = {}  # name of a tag: what several of them have
        for name, clue in {pair for count in counts for pair, times in count.items() if times > 1}:
            common.setdefault(name, set()).add(clue)
        scores = {(o, n): likeness(old[o], new[n], common.get(old[o].name, ())) for o in before for n in after}
        for o, n in list(scores):  # a tag in another one with the same words, a wrapper: the old one is the one that kept the old value
            outer = new[n].around
            while old[o].values and outer is not None:
                if (o, outer) in scores and (new[outer].name == new[n].name or new[outer].words == new[n].words):
                    kept = [bool(old[o].values & new[i].values) for i in (outer, n)]
                    if kept[0] != kept[1]:
                        scores[o, n if kept[0] else outer] = 0
                outer = new[outer].around
        scores = {pair: score for pair, score in scores.items() if score > 0}
        while scores:
            tops = [{}, {}]  # for each side: index -> its scores
            for pair, score in scores.items():
                for side in (0, 1):
                    tops[side].setdefault(pair[side], []).append(score)
            # Sure when the next best is clearly behind, on both sides.
            sure = [pair for pair, score in scores.items()
                    if all(score == max(tops[side][pair[side]]) and sum(other > score - MARGIN for other in tops[side][pair[side]]) == 1 for side in (0, 1))]
            if not sure:  # too close to call: one after the other, in their order
                close, places, taken = {}, (sorted(found), sorted(found.values())), set()
                had, has = (Counter(owners[i].name for i in tops[side]) for side, owners in enumerate((old, new)))
                best = {o: max(tops[0][o]) for o in tops[0]}
                for (o, n), score in scores.items():
                    if score > best[o] - MARGIN:
                        close.setdefault(o, []).append(n)
                for o in sorted(close):
                    added = has[old[o].name] > had[old[o].name]
                    top = max(((added and len(old[o].values & new[n].values), same_place(found, *places, old, new, o, n), *(added and new_look(old[o], new[n]) or (0, 0)), -n)
                               for n in close[o] if n not in taken), default=None)
                    if top and (top[0] or lost_nothing(old[o], new[-top[-1]])):
                        sure.append((o, -top[-1]))
                        taken.add(-top[-1])
                        found[o] = -top[-1]
                        for side in (0, 1):
                            bisect.insort(places[side], sure[-1][side])
            if not sure:
                break
            found.update(sure)
            gone = {o for o, _ in sure}, {n for _, n in sure}
            scores = {pair: score for pair, score in scores.items() if pair[0] not in gone[0] and pair[1] not in gone[1]}
        return True

    def fixed_in_place():
        """An old tag that only gained attributes is still the old one: before one that is just as it was but has another icon,
        and before a copy of it that stands farther from its place. A tag without attributes can be any other one."""
        back, free = set(found.values()), {}
        for n, owner in enumerate(new):
            if n not in back:
                free.setdefault((owner.name, owner.words), set()).add(n)
        for o, was in enumerate(old):
            at, others = found.get(o), free.get((was.name, was.words), set())
            if not 0 < len(others) < 50 or at is not None and new[at].says == was.says and found.get(o - 1) == at - 1 and found.get(o + 1) == at + 1:
                continue  # nobody touched it or what is beside it, or so many are like it that comparing takes too long
            same = [n for n in {*others, at} - {None} if new[n].words == was.words and (new[n].says == was.says or kept_all(was, new[n]))]
            if was.name == RULE or "=" not in was.says[0] or not (at is None or new[at].says[0] == was.says[0]) or len({new[n].says for n in same} | {was.says}) < 2:
                continue
            if at is None and not any(new[n].says == was.says for n in same):
                continue
            found.pop(o, None)
            known = {i: n for i, n in found.items() if o not in around(old, i)}  # the icon in it says nothing: a copy has it too
            places = sorted(known), sorted(known.values())
            right_after = lambda n: beside(new, n) in same or beside(new, n) == known.get(beside(old, o))
            found[o] = max(same, key=lambda n: (same_place(known, *places, old, new, o, n), right_after(n), new[n].says == was.says, -n))
            others.discard(found[o])
            if at not in (None, found[o]):
                free.setdefault((new[at].name, new[at].words), set()).add(at)

    def by_title():
        """{index in old: index in new} of the elements that a title tells apart: a tag in them with a text that no other of
        its name has, before and now. A form repeats one row, and only the title in it says which is which. A name says
        nothing: a field is copied with it. Then those with an opening tag of their own, and the elements in all these,
        in their order, where as many have the same opening tag as before."""
        if any(owner.name == RULE for owner in old[:1] + new[:1]):
            return {}

        def once(key):
            """The (index in old, index in new) of those whose key no other has, before and now."""
            sides = []
            for owners in (old, new):
                keys = [key(owner) for owner in owners]
                times = Counter(keys)
                sides.append({key: i for i, key in enumerate(keys) if key and times[key] == 1})
            return [(o, sides[1][key]) for key, o in sides[0].items() if key in sides[1]]

        def title(owner):
            text = " ".join(re.sub(r"<[^<>]*>?", " ", owner.says[1]).split())
            return text and (owner.name, text)

        can_be = {}  # index in old: the elements it can be
        for o, n in once(title):
            o, n = old[o].around, new[n].around
            while o is not None and n is not None and old[o].says[0] == new[n].says[0]:
                can_be.setdefault(o, set()).add(n)
                o, n = old[o].around, new[n].around
        times = Counter(n for these in can_be.values() for n in these)
        places = {o: n for o, these in can_be.items() for n in these if len(these) == times[n] == 1}
        taken = set(places.values())
        own = [(o, n) for o, n in once(lambda owner: owner.says[0]) if o not in places and n not in taken]
        places.update(own)
        taken.update(n for _, n in own)
        within = {}, {}  # before and now: {(the element around, opening tag): the tags}, an element before those in it
        for side, owners in zip(within, (old, new)):
            for i, owner in enumerate(owners):
                side.setdefault((owner.around, owner.says[0]), []).append(i)
        for (around, tag), were in within[0].items():
            if around in places:
                were = [o for o in were if o not in places]
                are = [n for n in within[1].get((places[around], tag), ()) if n not in taken]
                if len(were) == len(are):
                    places.update(zip(were, are))
                    taken.update(are)
        return places

    def in_own_place():
        """An old tag that only gained attributes, in the element it was in, is still the old one, whatever looks like it
        elsewhere: a copy of how it was is the new one. Only in an element that no other one looks like, or that its title
        tells apart, and where as many tags can be the old ones as there were. True when it found one: that may leave its
        place to the next."""
        back, twins = set(found.values()), Counter(owner.says[0] for owner in new)
        inside = {}  # index of an element: the old tags that were in it and are not now, the new ones in it that are no old one
        for o, owner in enumerate(old):
            n = found.get(owner.around)
            if n is None or twins[new[n].says[0]] > 1:
                n = titled.get(owner.around)
            if n is not None and (o not in found or new[found[o]].around != n):
                inside.setdefault(n, ([], []))[0].append(o)
        for n, owner in enumerate(new):
            if owner.around in inside and n not in back:
                inside[owner.around][1].append(n)
        same, pairs = lambda o, n: kept_all(old[o], new[n]) and old[o].words == new[n].words and new[n].known not in ids - {old[o].known}, []
        for were, are in inside.values():
            were, are = [o for o in were if any(same(o, n) for n in are)], [n for n in are if any(same(o, n) for o in were)]
            if len(were) == len(are):
                pairs += [(o, n) for o, n in zip(were, are) if same(o, n)]
        found.update(pairs)
        return bool(pairs)

    for name in {owner.name for owner in new} - {RULE}:  # no tag more or less: one that alone has its text is the one with it, when no id tells
        text = [Counter(owner.says[1] for owner in owners if owner.name == name) for owners in (old, new)]
        if sum(text[0].values()) == sum(text[1].values()):
            here = [{owner.says[1]: i for i, owner in enumerate(owners) if owner.name == name and owner.says[1] and text[0][owner.says[1]] == text[1][owner.says[1]] == 1}
                    for owners in (old, new)]
            found.update((o, here[1][words]) for words, o in here[0].items()
                         if not old[o].known and new[here[1][words]].known not in ids)
    titled = by_title()
    in_order("says")
    while in_own_place():
        pass
    fixed_in_place()
    compared, everywhere = by_likeness(), {}
    for name in {owner.name for owner in new}:
        before, after = left(range(len(old)), range(len(new)), name)
        everywhere[name] = not compared or len(outermost(before, old)) >= len(outermost(after, new))
    blocks = in_order("shape", everywhere)
    for a, b, c, d in blocks:
        here = range(a, b), range(c, d)
        for name in dict.fromkeys(owner.name for owner in new[c:d]):
            if not everywhere[name]:  # one was added somewhere, and it may be any of them
                continue
            before, after = left(*here, name)
            if len(before) != len(after):
                before, after = outermost(before, old), outermost(after, new)
            # A tag that has nothing of the old look is not the old one with other words: `<span>` in `<div class=…>`.
            found.update((o, n) for o, n in (zip(before, after) if len(before) == len(after) else ()) if new[n].look or not old[o].look)
        before, after = left(*here)
        if len(before) != len(after):
            before, after = outermost(before, old), outermost(after, new)
        if len(before) == len(after) and not {old[i].name for i in before} & {new[i].name for i in after}:
            found.update(zip(before, after))
    while in_own_place():  # again, in the elements that changed themselves
        pass
    renamed_beside(old, new, found)
    return found


def renamed_beside(old, new, found):
    """Corrects `found` for a tag that got new words beside an added one with its old words: when the one taken for the old
    tag lost an old value, the added one right beside it that has exactly the old look and values is the old tag. Not when
    no tag of that name was added (the value went to another tag), nor when the one taken kept its id or key, nor when the
    words of the added one are those of another old tag, nor for a field or an icon button, which have no words."""
    had, has = (Counter(owner.name for owner in owners) for owners in (old, new))
    taken, lost = set(found.values()), {(owner.name, owner.words) for o, owner in enumerate(old) if o not in found}
    row = {}  # index of a tag: the tags in the same one, in their order
    for n, owner in enumerate(new):
        row.setdefault(owner.around, []).append(n)
    for o, n in sorted(found.items()):
        was, now = old[o], new[n]
        if was.name == RULE or was.name != now.name or was.values <= now.values or has[was.name] <= had[was.name]:
            continue
        if was.known and was.known == now.known or not was.words or was.words.startswith("<"):
            continue
        beside = row[now.around]
        at = bisect.bisect_left(beside, n)
        for i in (*beside[max(at - 1, 0):at], *beside[at + 1:at + 2]):
            if i not in taken and (new[i].name, new[i].look, new[i].values) == (was.name, was.look, was.values) and (was.name, new[i].words) not in lost:
                found[o] = i
                taken = taken - {n} | {i}
                break


def owned(owners, hits):
    """{index of the owner: [hits]}."""
    return by_owner([(n, owner.start, owner.end) for n, owner in enumerate(owners)], hits)


def tag_pairs(was, now, gone, came):
    """([(new hit, old hit)], the old hits that are bound, those of them that are settled): the hits in the same opening tag,
    then the hits outside a tag. A hit is settled when its tag is plainly still there: it has its words, and its attributes
    but for its look."""
    old, new = opening_tags(was), opening_tags(now)
    old_hits, new_hits, same = owned(old, gone), owned(new, came), same_owners(old, new)
    pairs = [pair for o, n in same.items() for pair in itertools.product(new_hits.get(n, ()), old_hits.get(o, ()))]
    pairs += line_pairs(was, now, old_hits.get(None, []), new_hits.get(None, []))[0]
    settled = {o for o, n in same.items() if old[o].words == new[n].words and old[o].parts <= new[n].parts}
    return pairs, {hit for o in same for hit in old_hits.get(o, ())}, {hit for o in settled for hit in old_hits.get(o, ())}


def css_pairs(was, now, gone, came):
    """([(new hit, old hit)], the old hits that are bound, none settled): the hits on the same selector, then those in the
    same rule under another name."""
    old, new = css_rules(was), css_rules(now)
    old_hits, new_hits, named = owned(old, gone), owned(new, came), {}
    for o, hits in old_hits.items():
        for name in old[o].known:
            named.setdefault(name, []).extend(hits)
    pairs = [(hit, before) for n, hits in new_hits.items() for name in sorted(new[n].known) for hit in hits for before in named.get(name, ())]
    still = set().union(*(rule.known for rule in new))
    had, has = (Counter(name for rule in rules for name in rule.known) for rules in (old, new))
    untouched = {rule.says for rule in old}
    changed = [rule for rule in new if rule.says not in untouched]
    # An old rule was merged, not renamed, when a changed rule with a selector of it sets all it did.
    merged = {o for o in old_hits if o is not None and any(old[o].known & rule.known and old[o].parts <= rule.parts for rule in changed)}
    pairs += [pair for o, n in same_owners(old, new).items() if o not in merged and any(has[name] < had[name] for name in old[o].known)
              for pair in itertools.product(new_hits.get(n, ()), old_hits.get(o, ()))]
    return pairs, {hit for o, hits in old_hits.items() if old[o].known & still for hit in hits}, set()


def css_rules(text):
    """The Owner of each rule of a stylesheet. A rule in a media query has the same selectors as outside it."""
    code, found = CSS_NOISE.sub(lambda m: spaces(m.group()), text), []
    for _, around, start, declarations in css_blocks(code):
        parents = tuple(part for part in around if not part.startswith("@"))
        names = frozenset((*parents, " ".join(part.split())) for part in re.split(r",(?![^(]*\))", text[start:code.index("{", start)]))
        body = "; ".join("%s: %s" % (prop, value) for prop, value, _ in declarations)
        end = max([start, *(at for _, _, at in declarations)]) + 1
        found.append(Owner((names, tuple(around), body), (names, tuple(around), VALUE.sub("0", body)), RULE, names, body,
                           {prop for prop, _, _ in declarations}, set(), set(), start, end, None))
    return sorted(found, key=lambda rule: rule.start)


NAMELESS = "icon-button-label"
SWIFT_WORD = re.compile(r'"(?:\\.|[^"\\])*"|\w+')
SWIFT_ICON = re.compile(r"\bsystem(?:Name|Image)\s*:([^,)]*)")


def button_owners(text):
    """The Owner of each Button of a SwiftUI file: its parts are the words of its action, its words are its icon, its look is
    the rest of its label. What every icon button has says nothing. It says its action and icon: a title beside them names it."""
    found = []
    for start, end, action, label in swift_buttons(text):
        icon = SWIFT_WORD.findall(" ".join(SWIFT_ICON.findall(label)))
        says = "".join((action + "|" + (" ".join(icon) or label)).split())
        look = set(SWIFT_WORD.findall(label)) - {*icon, "Image", "Label", "Text", "systemName", "systemImage"}
        found.append(Owner((says, ""), (VALUE.sub("0", says), ""), "Button", "", " ".join(icon), set(SWIFT_WORD.findall(action)),
                           look, set(), start, end, None))
    return found


def nameless_buttons(owners, hits):
    """{index of the button: [its hit]}. A hit of another rule inside a button is known by its line."""
    starts = {owner.start: n for n, owner in enumerate(owners)}
    return {starts[hit[4]]: [hit] for hit in hits if hit[0] == NAMELESS and hit[4] in starts}


def swift_pairs(was, now, gone, came):
    """([(new hit, old hit)], the old hits that are bound, those of them that are settled): the nameless buttons by the button
    they are, all other hits by their line."""
    pairs = [pair for pair in line_pairs(was, now, gone, came)[0] if pair[0][0] != NAMELESS]
    old, new = button_owners(was), button_owners(now)
    old_hits, new_hits = nameless_buttons(old, gone), nameless_buttons(new, came)
    same = same_owners(old, new) if old_hits else {}
    # One button has the old icon and another the old action: the old one is the one that is still nameless.
    for o in old_hits:
        if o not in same or same[o] not in new_hits and new[same[o]].says != old[o].says:
            free = (n for n in new_hits if n not in same.values() and (new[n].parts == old[o].parts or new[n].words == old[o].words))
            same[o] = next(free, same.get(o))
    same = {o: n for o, n in same.items() if n is not None}
    pairs += [pair for o, n in same.items() for pair in itertools.product(new_hits.get(n, ()), old_hits.get(o, ()))]
    settled = {o for o, n in same.items() if old[o].parts <= new[n].parts and set(old[o].words.split()) <= set(new[n].words.split())}
    return pairs, {hit for o in same for hit in old_hits.get(o, ())}, {hit for o in settled for hit in old_hits.get(o, ())}


def rust_pairs(was, now, gone, came):
    """([(new hit, old hit)], the old hits that were fixed, none settled). A Rust hit is known by its line, which may have
    moved. But where a clean line stands in its place, it was fixed, and accounts for nothing."""
    before = rust_by_function(was)
    after = rust_by_function(now, [where for where, _, _ in before])
    old, new, names = {}, {}, {where for where, _, _ in after}  # old, new: (place of the line, rule) -> its hits
    for rows, hits, found in (before, gone, old), (after, came, new):
        place = {number: n for n, (_, number, _) in enumerate(rows)}
        for hit in hits:
            found.setdefault((place[hit[2]], hit[0]), []).append(hit)
    # A line of a function that is still there can only have become a line of that function.
    stays = lambda o, n: before[o][0] == after[n][0] or before[o][0] not in names
    hidden = [{n for n, _ in found} for found in (old, new)]
    sides = [[(where, (side, n) if n in hidden[side] else line) for n, (where, _, line) in enumerate(rows)] for side, rows in enumerate((before, after))]
    pairs, bound, texts = [], set(), [[line for _, _, line in rows] for rows in (before, after)]
    for a, b, c, d in line_blocks(*sides):
        for rule in sorted({rule for n, rule in old if a <= n < b}):
            left = [n for n in range(a, b) if (n, rule) in old]
            still = [n for n in range(c, d) if (n, rule) in new]
            had = {before[n][2] for n in range(a, b) if (n, rule) not in old}  # clean before, so no fix
            clean = [n for n in range(c, d) if (n, rule) not in new and after[n][2] and after[n][2] not in had]
            for lines, same in itertools.product((still, clean), (str.__eq__, rust_same_call, alike)):
                for o in list(left):
                    n = next((n for n in lines if stays(o, n) and same(before[o][2], after[n][2])), None)
                    if n is not None:
                        left.remove(o)
                        lines.remove(n)
                        pairs += itertools.product(new.get((n, rule), ()), old[o, rule])
                        bound.update(old[o, rule] if lines is clean else ())
    for numbers in [{n + 1 for n in side} for side in hidden], ((), ()):
        for (n, o), rule in itertools.product(kept_places(*texts, *numbers), sorted({rule for _, rule in old})):
            if (n - 1, rule) in new and (o - 1, rule) in old and stays(o - 1, n - 1):
                pairs += (pair for pair in itertools.product(new[n - 1, rule], old[o - 1, rule]) if pair[1] not in bound)
    return pairs, bound, set()


OUTSIDE = "outside a tag"


def kin(path, text, hits):
    """{hit: what it belongs to, as it is written}: the selectors of its rule, in any media query, its tag with the words
    after it, or its SwiftUI button. An old rule or tag that moves as it is stays the same one, also when another took its place."""
    if path.endswith(CSS_EXT):
        rules = css_rules(text)
        return {hit: rules[n].known for n, held in owned(rules, hits).items() for hit in held}
    if path.endswith(MARKUP_EXT):
        tags = opening_tags(text)
        return {hit: {OUTSIDE if n is None else (tags[n].says, tags[n].words)} for n, held in owned(tags, hits).items() for hit in held}
    if path.endswith(SWIFT_EXT):
        buttons = button_owners(text)
        return {hit: {buttons[n].says} for n, held in nameless_buttons(buttons, hits).items() for hit in held}
    return {}


def pairs_of(path):
    """The way to pair the hits of a file. A page that became a stylesheet has no way: only its lines may have moved."""
    ways = (CSS_EXT, css_pairs), (MARKUP_EXT, tag_pairs), (SWIFT_EXT, swift_pairs), (RUST_EXT, rust_pairs)
    return next((way for ext, way in ways if path.endswith(ext)), line_pairs)


def line_pairs(was, now, gone, came):
    """([(new hit, old hit)], nothing bound, nothing settled) for the hits whose line is still in its place."""
    pairs = []
    if gone and came:
        old, new = {}, {}
        for hits, lines in ((gone, old), (came, new)):
            for hit in hits:
                lines.setdefault(hit[2], []).append(hit)
        for hidden in ((set(old), set(new)), ((), ())):
            for n, o in kept_places(was.split("\n"), now.split("\n"), *hidden):
                pairs += itertools.product(new.get(n, ()), old.get(o, ()))
    return pairs, set(), set()


def alike(line, other):
    """True for `.linear(duration: 0.08)` and `.easeOut(duration: 0.12)`: a line edited where it stands."""
    return difflib.SequenceMatcher(None, line.strip(), other.strip()).ratio() > 0.6


def kept_places(was, now, old_hits, new_hits):
    """(line number after, line number before) for each line still in its place: with at most other values, much alike, or
    rewritten between lines that are untouched. The lines with a hit do not help to find the places: a size changed to its
    neighbour's old size would look like a moved line."""
    before = [("old", n) if n in old_hits else line for n, line in enumerate(was, 1)]
    after = [("new", n) if n in new_hits else line for n, line in enumerate(now, 1)]
    for a, b, c, d in line_blocks(before, after):
        if b - a == d - c:
            edit = [False, *(x != y for x, y in zip(was[a:b], now[c:d])), False]
            for i in range(b - a):
                if not (edit[i] or edit[i + 2]) or shape(was[a + i]) == shape(now[c + i]) or alike(was[a + i], now[c + i]):
                    yield c + i + 1, a + i + 1
        shapes = {}
        for key, n in own_shapes(was, a, b):
            shapes.setdefault(key, []).append(n)
        for key, n in own_shapes(now, c, d):
            if shapes.get(key):
                yield n + 1, shapes[key].pop(0) + 1


def without_old(old, new, places):
    """The new hits left over when as many as possible are paired with an old hit of the same rule: one that `places` gives
    for it, or one that has a key in common with it. `old` and `new` give the keys of each hit. Earlier hits get a pair
    first."""
    by_key = {}
    for hit, keys in old.items():
        for key in keys:
            by_key.setdefault(key, []).append(hit)
    owner, pair, left = {}, {}, []
    for hit in new:
        asked, seen, queue, free = {}, set(), [hit], None  # asked: old hit -> the new hit that wants it
        for wants in queue:  # when all its old hits are taken, see whether one of their owners can take another
            options = list(places.get(wants, ()))
            for key in new[wants]:
                if key not in seen:
                    seen.add(key)
                    options += by_key.get(key, ())
            for o in options:
                if o not in asked:
                    asked[o] = wants
                    if o not in owner:
                        free = o
                        break
                    queue.append(owner[o])
            if free:
                break
        else:
            left.append(hit)
        while free:
            wants = asked[free]
            owner[free], pair[wants], free = wants, free, pair.get(wants)
    return left


def compare(root, base, skip, off, asked=None):
    """{rule: [(path, line number, text)]} of the hits the change adds: those that no old hit can account for. While the tag
    or the selector of an old hit is still there, the hit is bound to it; else its line may have moved, to any changed file.
    A rule or a tag that moved as it is, is the old one too, unless the old tag is plainly still there.
    When a line was both moved and copied, the copy in the asked file is the one to report."""
    # A hit is (rule, line, number, path, offset, how many came before it), here with the keys a moved line keeps.
    old, new, places = {}, {}, {}
    for old_path, path in changed(root, base):
        was = must(root, "show", "%s:%s" % (base, old_path)) if old_path and scanned(old_path, skip) else ""
        now = read(root, path) if path and scanned(path, skip) else ""
        gone, came = ([(rule, line, number, name, at, n) for n, (rule, number, line, at) in enumerate(scan_at(name, text) if text else ())]
                      for name, text in ((old_path, was), (path, now)))
        own = [kin(name, text, hits) if hits else {} for name, text, hits in ((old_path, was, gone), (path, now, came))]
        # The first line of a tag with more lines says little, `<button type="button"`: such a tag is known by all it says.
        line = lambda hit, names: [] if hit[1].startswith("<") and any(isinstance(name[0], tuple) and name[0][0] not in hit[1] for name in names) else [hit[:2]]
        new.update((hit, [*line(hit, own[1].get(hit, ())), *((*hit[:2], name) for name in own[1].get(hit, ()))]) for hit in came)
        bound = settled = set()
        if gone and now:
            pairs, bound, settled = pairs_of(path)(was, now, gone, came) if pairs_of(path) == pairs_of(old_path) else ((), set(), set())
            for hit, before in pairs:
                if hit[0] == before[0]:
                    places.setdefault(hit, []).append(before)
        # A style that goes from a tag to a constant is the same one, so a hit outside a tag may be any old one.
        old.update((hit, [*([] if hit in bound else line(hit, own[0].get(hit, ()))), *((*hit[:2], name) for name in {OUTSIDE, *(() if hit in settled else own[0].get(hit, ()))})])
                   for hit in gone)
    found = {}
    order = sorted(new, key=lambda hit: (hit not in places, hit[3] == asked))
    left = without_old(old, {hit: new[hit] for hit in order}, places)
    for rule, line, number, path, *_ in sorted(left, key=lambda hit: (hit[3], hit[2])):
        found.setdefault(rule, []).append((path, number, line))
    return {rule: found[rule] for rule in RULES if rule in found and rule not in off}


def edited(root, path, skip, off):
    """The lines to fix in one file: [(rule, line, text)]. Same verdict as the comparison, so a line that only moved here
    from another changed file is not reported."""
    path = os.path.relpath(os.path.realpath(path), os.path.realpath(root))
    base = find_base(root, "auto")
    if base is None or path.startswith("..") or not scanned(path, skip) or not os.path.isfile(os.path.join(root, path)):
        return []
    if not any(rule not in off for rule, _, _ in scan(path, read(root, path))):
        return []  # nothing to report here: no need to read the rest of the change
    return [(rule, number, line) for rule, lines in compare(root, base, skip, off, path).items()
            for name, number, line in lines if name == path]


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
    if len(argv) == 2 and argv[0] == "--edited":
        found = edited(root, argv[1], skip, off)
        for rule, number, line in found:
            print("%s:%d: %s: %s\n    %s" % (argv[1], number, rule, RULES[rule], line[:140]))
        return 1 if found else 0
    if len(argv) != 2 or argv[0] != "--base":
        print("usage: ui-guard.py --base REF|auto | --edited FILE | --list [RULE ...] | --rules", file=sys.stderr)
        return 2
    base = find_base(root, argv[1])
    if base is None:
        print("SKIP ui-guard: no base")
        return 0
    worse = compare(root, base, skip, off)
    for rule, lines in worse.items():
        print("FAIL %s: %d new. Fix: %s" % (rule, len(lines), RULES[rule]))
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
