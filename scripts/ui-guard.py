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
app: change them in the design system repo, then copy all three. Python 3.9 stdlib.
"""
import difflib
import fnmatch
import itertools
import json
import os
import re
import subprocess
import sys
from collections import Counter

from ui_guard_native import package_hits, rust_hits, swift_hits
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
    selector names an element, so its numbers stay: li:nth-child(2) {."""
    declared = PROPERTY.match(line)
    if declared:
        return declared.group(1)
    name, brace, rest = line.partition("{")
    return name + brace + VALUE.sub("0", rest) if brace and not re.search("[<=]", name) else VALUE.sub("0", line)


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


LOOK = re.compile(r"\s(?:class|className|style)=(?:\"[^\"]*\"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})")


def opening_tags(text):
    """[(what it says without its values, name, what tells it from its like, start, end, what it says, the
    index of the tag around it)] for each opening tag of a web page or script. How it is laid out over lines makes no difference. What tells it, the surest first: its id, the tag as it is
    written, its attributes but for its look, its words, and, with no id and no such attributes, which attributes it has."""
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
            inside = "" if closed else code[end:end + 200].split("</" + name)[0]
            says = re.sub(r"\s*(/?>)$", r"\1", " ".join(code[m.start():end].split()))
            known = next((attributes[key] for key in ("id", "key", "name", "htmlfor") if attributes.get(key, "{}") != "{}"), "")
            rest = LOOK.sub("", says)
            rest = rest if "=" in rest else ""
            words = " ".join(re.sub(r"<[^<>]*>", " ", inside).split())
            # A tag put around the old one, or around its words, says the same words: they belong to the one with attributes.
            for n in range(len(found) - 1, -1, -1):
                marks, outer_end = found[n][2], found[n][4]
                if words and marks[3] == (name, words) and end <= outer_end + 200:
                    if marks[4] or marks[0] or marks[2] or not attributes:
                        words = ""
                    else:
                        found[n] = (*found[n][:2], (*marks[:3], "", marks[4]), *found[n][3:])
                if m.start() > outer_end + 200:
                    break
            marks = known, says if "=" in says else "", rest, words and (name, words), "" if known or rest else " ".join(sorted(attributes))
            next_words = " ".join((inside.split("<")[0] if attributes else inside).split())  # a bare tag has only what is in it
            found.append(((VALUE.sub("0", says), next_words, known), name, marks, m.start(), end, (says, next_words), around[-1][1] if around else None))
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


def parts(tag):
    """The attributes of a tag as they are written, but for its look."""
    says = tag[5][0] if tag[1] != "rule" else ""
    return {part for part in re.sub(r"/?>$", "", LOOK.sub("", says)).split() if not part.startswith("<")}


def same_tags(old, new):
    """{index in old: index in new} of the tags that are the same. First those nobody touched, in their order; then those
    with a mark that no other has; then those that differ in their values only. Where tags changed together, as many of a
    name as before are the same ones in their order, and so are renamed ones."""
    found = {}

    def in_order(key):
        """The blocks of tags that changed, after pairing the others: a tag that is found has a number on both sides."""
        back = {n: o for o, n in found.items()}
        blocks = list(line_blocks([o if o in found else tag[key] for o, tag in enumerate(old)], [back.get(n, tag[key]) for n, tag in enumerate(new)]))
        for a, b, c, d in blocks:
            if b - a == d - c:
                found.update((o, n) for o, n in zip(range(a, b), range(c, d)) if o not in found and n not in back and old[o][key] == new[n][key])
        return blocks

    def left(before, after, name=None):
        done = found.keys(), set(found.values())
        return [[i for i in side if i not in seen and name in (None, tags[i][1])] for side, tags, seen in zip((before, after), (old, new), done)]

    def outermost(side, tags):
        """Those of `side` that are not in another one of it: a tag put into the old one is not the old one."""
        def inside(i):
            i = tags[i][6]
            while i is not None and i not in side:
                i = tags[i][6]
            return i is not None
        return [i for i in side if not inside(i)]

    def by_mark(kinds, before, after):
        for kind in kinds:
            marks = [[(tags[i][2][kind], i) for i in side] for tags, side in zip((old, new), left(before, after))]
            count = [Counter(mark for mark, _ in side) for side in marks]
            once = {mark: i for mark, i in marks[1] if mark and count[0][mark] == count[1][mark] == 1}
            found.update((i, once[mark]) for mark, i in marks[0] if mark in once)

    def by_parts(before, after):
        """A tag that only got more attributes: the one new tag of its name that has all the old ones, and no other old one."""
        before, after = left(before, after)
        if len(before) * len(after) > 100000:
            return
        have = {n: parts(new[n]) for n in after}
        grown = {o: [n for n in after if new[n][1] == old[o][1] and parts(old[o]) <= have[n]] for o in before if parts(old[o])}
        wanted = Counter(n for found_for in grown.values() for n in found_for)
        found.update((o, ns[0]) for o, ns in grown.items() if len(ns) == 1 and wanted[ns[0]] == 1)

    everywhere = range(len(old)), range(len(new))
    blocks = in_order(5)
    # What a tag is made of tells it before its words do, in the whole page and then among the tags it changed with: a new
    # tag may take the words of an old one that was renamed. A look alone tells only a tag whose words no old tag
    # still to be found has: that one may have got the look of another.
    here = [everywhere, *((range(a, b), range(c, d)) for a, b, c, d in blocks)]
    by_mark((0,), *everywhere)
    for before, after in here:
        by_mark((2,), before, after)
    for before, after in here:
        said = {old[o][2][3] for o in left(everywhere[0], ())[0]} - {""}
        by_mark((1,), before, [n for n in after if new[n][2][3] not in said])
    for before, after in here:
        by_parts(before, after)
    by_mark((3, 1), *everywhere)
    blocks = in_order(0)
    for a, b, c, d in blocks:
        here = range(a, b), range(c, d)
        by_mark((2, 3, 1), *here)
        if Counter(tag[1] for tag in old[a:b]) != Counter(tag[1] for tag in new[c:d]):
            by_mark((4,), *here)
        for name in dict.fromkeys(tag[1] for tag in new[c:d]):
            before, after = left(*here, name)
            if len(before) != len(after):
                before, after = outermost(before, old), outermost(after, new)
            found.update(zip(before, after) if len(before) == len(after) else ())
        before, after = left(*here)
        if len(before) == len(after) and not {old[i][1] for i in before} & {new[i][1] for i in after}:
            found.update(zip(before, after))
    return found


def tag_pairs(was, now, gone, came):
    """([(new hit, old hit)], the old hits that are bound, those of them that are settled): the hits in the same opening tag,
    then the hits outside a tag. A hit is settled when its tag is plainly still there: it has its words, and its attributes
    but for its look."""
    old, new = opening_tags(was), opening_tags(now)
    old_hits, new_hits = (by_owner([(n, *tag[3:5]) for n, tag in enumerate(tags)], hits) for tags, hits in ((old, gone), (new, came)))
    same = same_tags(old, new)
    pairs = [pair for o, n in same.items() for pair in itertools.product(new_hits.get(n, ()), old_hits.get(o, ()))]
    pairs += line_pairs(was, now, old_hits.get(None, []), new_hits.get(None, []))[0]
    settled = {o for o, n in same.items() if old[o][2][3] == new[n][2][3] and parts(old[o]) <= parts(new[n])}
    return pairs, {hit for o in same for hit in old_hits.get(o, ())}, {hit for o in settled for hit in old_hits.get(o, ())}


def css_pairs(was, now, gone, came):
    """([(new hit, old hit)], the old hits that are bound, none settled): the hits on the same selector, then those in the
    same rule under another name."""
    old, new = css_rules(was), css_rules(now)
    old_hits, new_hits = (by_owner([(n, *rule[3:5]) for n, rule in enumerate(rules)], hits) for rules, hits in ((old, gone), (new, came)))
    named = {}
    for o, hits in old_hits.items():
        for name in old[o][2][0]:
            named.setdefault(name, []).extend(hits)
    pairs = [(hit, before) for n, hits in new_hits.items() for name in sorted(new[n][2][0]) for hit in hits for before in named.get(name, ())]
    pairs += [pair for o, n in same_tags(old, new).items() for pair in itertools.product(new_hits.get(n, ()), old_hits.get(o, ()))]
    still = set().union(*(rule[2][0] for rule in new))
    return pairs, {hit for o, hits in old_hits.items() if old[o][2][0] & still for hit in hits}, set()


def css_rules(text):
    """The rules of a stylesheet, told apart like opening_tags(): by their selectors, then by what they declare. A rule in a
    media query has the same selectors as outside it."""
    code, found = CSS_NOISE.sub(lambda m: spaces(m.group()), text), []
    for _, around, start, declarations in css_blocks(code):
        parents = tuple(part for part in around if not part.startswith("@"))
        names = frozenset((*parents, " ".join(part.split())) for part in re.split(r",(?![^(]*\))", text[start:code.index("{", start)]))
        body = "; ".join("%s: %s" % (prop, value) for prop, value, _ in declarations)
        end = max([start, *(at for _, _, at in declarations)]) + 1
        found.append(((names, tuple(around), VALUE.sub("0", body)), "rule", (names, "", body, "", ""), start, end, (names, tuple(around), body), None))
    return sorted(found, key=lambda rule: rule[3])


OUTSIDE = "outside a tag"


def kin(path, text, hits):
    """{hit: what it belongs to, as it is written}: the selectors of its rule, in any media query, or its tag
    with the words after it. An old rule or tag that moves as it is stays the same one, also when another took its place."""
    if path.endswith(CSS_EXT):
        rules = css_rules(text)
        return {hit: rules[n][2][0] for n, held in by_owner([(n, *rule[3:5]) for n, rule in enumerate(rules)], hits).items() for hit in held}
    if path.endswith(MARKUP_EXT):
        tags = by_owner([((tag[5], tag[2][3]), tag[3], tag[4]) for tag in opening_tags(text)], hits)
        return {hit: {tag or OUTSIDE} for tag, held in tags.items() for hit in held}
    return {}


def pairs_of(path):
    """The way to pair the hits of a file. A page that became a stylesheet has no way: only its lines may have moved."""
    return css_pairs if path.endswith(CSS_EXT) else tag_pairs if path.endswith(MARKUP_EXT) else line_pairs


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


def kept_places(was, now, old_hits, new_hits):
    """(line number after, line number before) for each line still in its place: with at most other values, or
    rewritten between lines that are untouched. The lines with a hit do not help to find the places: a size changed to its
    neighbour's old size would look like a moved line."""
    before = [("old", n) if n in old_hits else line for n, line in enumerate(was, 1)]
    after = [("new", n) if n in new_hits else line for n, line in enumerate(now, 1)]
    for a, b, c, d in line_blocks(before, after):
        if b - a == d - c:
            edit = [False, *(x != y for x, y in zip(was[a:b], now[c:d])), False]
            for i in range(b - a):
                if not (edit[i] or edit[i + 2]) or shape(was[a + i]) == shape(now[c + i]):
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
        # A line that is only `<button` says nothing: such a tag is known by all it says.
        line = lambda hit: [] if re.fullmatch(r"<[\w.]+", hit[1]) else [hit[:2]]
        new.update((hit, [*line(hit), *((*hit[:2], name) for name in own[1].get(hit, ()))]) for hit in came)
        bound = settled = set()
        if gone and now:
            pairs, bound, settled = pairs_of(path)(was, now, gone, came) if pairs_of(path) == pairs_of(old_path) else ((), set(), set())
            for hit, before in pairs:
                if hit[0] == before[0]:
                    places.setdefault(hit, []).append(before)
        # A style that goes from a tag to a constant is the same one, so a hit outside a tag may be any old one.
        old.update((hit, [*([] if hit in bound else line(hit)), *((*hit[:2], name) for name in {OUTSIDE, *(() if hit in settled else own[0].get(hit, ()))})])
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
