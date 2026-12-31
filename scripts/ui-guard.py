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
import json
import os
import re
import subprocess
import sys
from collections import Counter

from ui_guard_native import package_hits, rust_hits, swift_hits
from ui_guard_readers import css_hits, markup_hits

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


def unmatched(old, new, old_key=lambda hit: hit[1], new_key=lambda hit: hit[1]):
    """The hits left on each side when every new hit takes an old hit of the same rule and key: its line, by default."""
    waiting, left = {}, []
    for hit in old:
        waiting.setdefault((hit[0], old_key(hit)), []).append(hit)
    for hit in new:
        same = waiting.get((hit[0], new_key(hit)))
        if same:
            same.pop(0)
        else:
            left.append(hit)
    return [hit for hits in waiting.values() for hit in hits], left


def rewritten(was, now):
    """{line number after: line number before} for each line rewritten by itself, where it stood. In a larger rewritten block
    nobody can tell which line is the old one."""
    blocks = difflib.SequenceMatcher(None, was.split("\n"), now.split("\n"), False).get_opcodes()
    return {d: b for kind, a, b, c, d in blocks if kind == "replace" and b - a == d - c == 1}


def compare(root, base, skip, off, asked=None):
    """{rule: [(path, line number, text)]} of the hits the change adds. A hit is old when its line was in the same file or
    left another changed file, or when its line took the place of a line with a hit of the same rule. When a line was both
    moved and copied, the copy in the asked file is the one to report."""
    gone, new, texts = [], [], {}  # a hit is (rule, line, number, pair)
    for pair in changed(root, base):
        old_path, path = pair
        was = must(root, "show", "%s:%s" % (base, old_path)) if old_path and scanned(old_path, skip) else ""
        now = read(root, path) if path and scanned(path, skip) else ""
        texts[pair] = was, now
        old = [(rule, line, number, pair) for rule, number, line in (scan(old_path, was) if was else ())]
        fresh = [(rule, line, number, pair) for rule, number, line in (scan(path, now) if now else ())]
        if old_path == path:
            old, fresh = unmatched(old, fresh)
        gone += old
        new += fresh
    gone, new = unmatched(gone, sorted(new, key=lambda hit: hit[3][1] == asked))
    for pair in {hit[3] for hit in gone} & {hit[3] for hit in new}:
        place = rewritten(*texts[pair])
        gone, new = unmatched(gone, new, lambda hit: (hit[2], hit[3]), lambda hit: (hit[3] == pair and place.get(hit[2]), hit[3]))
    found = {}
    for rule, line, number, (_, path) in sorted(new, key=lambda hit: (hit[3][1], hit[2])):
        found.setdefault(rule, []).append((path, number, line))
    return {rule: found[rule] for rule in RULES if rule in found and rule not in off}


def edited(root, path, skip, off):
    """The lines to fix in one file: [(rule, line, text)]. Same verdict as the comparison, so a line that only moved here
    from another changed file is not reported."""
    path = os.path.relpath(os.path.realpath(path), os.path.realpath(root))
    base = find_base(root, "auto")
    if base is None or path.startswith("..") or not scanned(path, skip) or not os.path.isfile(os.path.join(root, path)):
        return []
    was = Counter((rule, line) for rule, _, line in scan(path, git(root, "show", "%s:%s" % (base, path))[1]))
    now = Counter((rule, line) for rule, _, line in scan(path, read(root, path)))
    if not any(rule not in off for rule, _ in now - was):
        return []  # no line this file did not have before: no need to read the rest of the change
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
