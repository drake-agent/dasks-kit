#!/usr/bin/env python3
"""Helpers for install.sh and uninstall.sh: file edits that shell would get wrong. Each prints one short line.

  installer.py plist OUT LABEL WORKDIR LOG PATH_ENV DASKS_ROOT HOME [K=V ...] -- ARGV...   write a LaunchAgent plist (plistlib)
  installer.py client FILE URL MACHINE [TOKEN_FILE]     write the stored connection (mode 600); keeps a stored token
                                                         unless TOKEN_FILE gives a new one
  installer.py has-token FILE                           exit 0 when the stored connection has a token
  installer.py codex-mcp add CONFIG NODE MCP ACTOR [NAME [DASKS_HOME]]
  installer.py codex-mcp remove CONFIG [NAME]           the managed [mcp_servers.<name>] block of ~/.codex/config.toml
  installer.py gate add|remove SETTINGS GATE            the merge gate hook in ~/.claude/settings.json
  installer.py record FILE get KEY                      print a recorded value (one item per line)
  installer.py record FILE add KEY VALUE                remember an item this install made
  installer.py record FILE drop KEY VALUE               forget it
  installer.py record FILE set KEY VALUE                set a scalar
The install record (~/.dasks/install.json) lists what the installer made, so an update replaces only those and the
uninstaller removes only those."""
import json, os, plistlib, re, shutil, sys, tempfile, time

def write_atomic(path, data, mode=None):
    d = os.path.dirname(path) or "."
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-dasks-", dir=d)
    try:
        with os.fdopen(fd, "wb") as f: f.write(data if isinstance(data, bytes) else data.encode())
        if mode is not None: os.chmod(tmp, mode)
        elif os.path.exists(path): os.chmod(tmp, os.stat(path).st_mode & 0o7777)
        else: os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp): os.unlink(tmp)
        raise

def backup(path):
    if os.path.exists(path): shutil.copy2(path, path + ".bak-dasks-" + time.strftime("%Y%m%d%H%M%S"))

def plist(a):
    out, label, workdir, log, path_env, root, home = a[:7]
    try:
        sep = a.index("--", 7)
    except ValueError:
        sys.exit("plist: missing -- before the program arguments")
    env = {"DASKS_ROOT": root, "HOME": home, "PATH": path_env}
    for kv in a[7:sep]:
        if "=" not in kv: sys.exit("plist: extra env must be KEY=VAL, got " + kv)
        k, v = kv.split("=", 1)
        if k and v: env[k] = v
    doc = {"Label": label, "ProgramArguments": a[sep + 1:], "EnvironmentVariables": env,
           "WorkingDirectory": workdir, "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10,
           "StandardOutPath": log, "StandardErrorPath": log}
    data = plistlib.dumps(doc)
    plistlib.loads(data)
    write_atomic(out, data, 0o644)
    print("   wrote " + out)

def client(a):
    path, url, machine = a[:3]
    old = {}
    try:
        with open(path) as f: old = json.load(f) or {}
    except Exception: pass
    token = old.get("token", "")
    if len(a) > 3 and a[3]:
        with open(a[3]) as f: token = f.read().strip()
    if token and not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", token): sys.exit("client: the new token is malformed")
    # ca: the CA file of an https board (install.sh --ca-file); kept from the old file when not given.
    ca = os.path.abspath(a[4]) if len(a) > 4 and a[4] else old.get("ca", "")
    actor = old.get("actor", "")
    tokens = dict(old.get("tokens")) if isinstance(old.get("tokens"), dict) else {}
    for extra in a[5:]:
        if extra.startswith("actor="):
            actor = extra[len("actor="):].strip()
        elif extra.startswith("token:") and "=" in extra:
            k, tf = extra[len("token:"):].split("=", 1)
            with open(tf) as f: tv = f.read().strip()
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", tv): sys.exit("client: extra token is malformed")
            tokens[k.strip()] = tv
    doc = {
        "url": url, "machine": machine,
        **({"actor": actor} if actor else {}),
        **({"token": token} if token else {}),
        **({"tokens": tokens} if tokens else {}),
        **({"ca": ca} if ca else {}),
    }
    write_atomic(path, json.dumps(doc, indent=1) + "\n", 0o600)
    print("   " + path + (" (token stored)" if token else " (no token)"))

def has_token(a):
    try:
        with open(a[0]) as f: sys.exit(0 if (json.load(f) or {}).get("token") else 1)
    except Exception: sys.exit(1)

def codex_mcp(a):
    op, path = a[0], a[1]
    old = open(path).read() if os.path.exists(path) else ""
    name = "dasks"
    if op == "add":
        node, mcp, actor = a[2:5]
        if len(a) > 5 and a[5]: name = a[5]
        dasks_home = a[6] if len(a) > 6 else ""
    else:
        if len(a) > 2 and a[2]: name = a[2]
    begin = f"# >>> {name} (managed by dasks install.sh) >>>\n"
    end = f"# <<< {name} <<<\n"
    block_re = re.compile(re.escape(begin) + r".*?" + re.escape(end), re.S)
    if op == "add":
        q = lambda s: '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'
        env_items = [f"DASKS_ACTOR = {q(actor)}"]
        if dasks_home: env_items.append(f"DASKS_HOME = {q(dasks_home)}")
        block = begin + f"[mcp_servers.{name}]\ncommand = {q(node)}\nargs = [{q(mcp)}]\nenv = {{ {', '.join(env_items)} }}\n" + end
        if block_re.search(old): new = block_re.sub(lambda m: block, old)
        elif re.search(rf"^\[mcp_servers\.{re.escape(name)}\]", old, re.M):
            print(f"   ~/.codex/config.toml has its own [mcp_servers.{name}]; left as it is"); sys.exit(3)
        else: new = old + ("\n" if old and not old.endswith("\n") else "") + ("\n" if old else "") + block
    else:
        new = block_re.sub("", old)
        new = re.sub(r"\n{3,}", "\n\n", new)
    if new == old: print("   Codex: unchanged"); return
    backup(path)
    write_atomic(path, new)
    print("   Codex: " + ("registered" if op == "add" else "removed"))

def gate(a):
    op, path, cmd = a
    doc = {}
    if os.path.exists(path):
        try:
            with open(path) as f: doc = json.load(f)
        except Exception: sys.exit("~/.claude/settings.json is not valid JSON; fix it first (nothing changed)")
    if not isinstance(doc, dict): sys.exit("~/.claude/settings.json is not a JSON object; nothing changed")
    hooks = doc.get("hooks", {})
    pre = hooks.get("PreToolUse", []) if isinstance(hooks, dict) else None
    if not isinstance(pre, list): sys.exit("hooks.PreToolUse is not a list; nothing changed")
    mine = lambda h: isinstance(h, dict) and h.get("command") == cmd
    present = any(mine(h) for g in pre if isinstance(g, dict) for h in g.get("hooks", []) or [])
    if op == "add":
        if present: print("   already there"); return
        pre.append({"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]})
        doc.setdefault("hooks", {})["PreToolUse"] = pre
    else:
        if not present: print("   not there"); return
        for g in pre:
            if isinstance(g, dict) and isinstance(g.get("hooks"), list): g["hooks"] = [h for h in g["hooks"] if not mine(h)]
        pre = [g for g in pre if not (isinstance(g, dict) and g.get("hooks") == [])]
        if pre: doc["hooks"]["PreToolUse"] = pre
        else:
            del doc["hooks"]["PreToolUse"]
            if not doc["hooks"]: del doc["hooks"]
    backup(path)
    write_atomic(path, json.dumps(doc, indent=2) + "\n")
    print("   " + ("added" if op == "add" else "removed") + " (backup kept next to the file)")

def record(a):
    path, op, key = a[0], a[1], a[2]
    try:
        with open(path) as f: doc = json.load(f)
    except FileNotFoundError: doc = {}
    if op == "get":
        v = doc.get(key)
        for x in (v if isinstance(v, list) else [v] if v not in (None, "") else []): print(x)
        return
    val = a[3]
    if op == "set": doc[key] = val
    else:
        items = [x for x in doc.get(key, []) if x != val]
        if op == "add": items.append(val)
        doc[key] = items
    write_atomic(path, json.dumps(doc, indent=1) + "\n", 0o600)

def shared_in_other(a):
    home, current_record, key, val = a[0], os.path.abspath(a[1]), a[2], a[3]
    try:
        entries = os.listdir(home)
    except OSError:
        sys.exit(1)
    for name in entries:
        if name != ".dasks" and not name.startswith(".dasks-"):
            continue
        rec = os.path.abspath(os.path.join(home, name, "install.json"))
        if rec == current_record or not os.path.isfile(rec):
            continue
        try:
            with open(rec) as f: doc = json.load(f) or {}
        except Exception:
            continue
        items = doc.get(key)
        if isinstance(items, list) and val in items:
            sys.exit(0)
        if isinstance(items, str) and items == val:
            sys.exit(0)
    sys.exit(1)

if __name__ == "__main__":
    cmd, rest = sys.argv[1], sys.argv[2:]
    {"plist": plist, "client": client, "has-token": has_token, "codex-mcp": codex_mcp, "gate": gate, "record": record, "shared-in-other": shared_in_other}[cmd](rest)
