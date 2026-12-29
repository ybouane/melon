#!/usr/bin/env python3
"""Writes packages/i18n/keys/mac.json (docs/I18N.md) from the t()/tn() calls of the Mac shell, the MelonL() calls of
the engine's native UI and the Info.plist usage texts in tooling/build-app.sh. Run after adding or changing a string."""
import glob, json, os, re

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
ESCAPES = {"n": "\n", "t": "\t", "r": "\r", '"': '"', "'": "'", "\\": "\\", "0": "\0"}
LITERAL = r'"(?:[^"\\\n]|\\.)*"'


def decode(body):
    body = re.sub(r"\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})", lambda m: chr(int(m[1] or m[2], 16)), body)
    return re.sub(r"\\(.)", lambda m: ESCAPES.get(m[1], m[0]), body)


def swift_literal(source, at):
    """The string literal at `at`: (value, end), or None."""
    if source.startswith('"""', at):
        end = source.index('"""', at + 3)
        while source[end - 1] == "\\":
            end = source.index('"""', end + 1)
        lines = source[at + 3:end].split("\n")[1:]
        indent = len(lines[-1])
        text = "\n".join(line[indent:] for line in lines[:-1])
        return decode(re.sub(r"\\\n", "", text)), end + 3
    m = re.compile(LITERAL).match(source, at)
    return (decode(m[0][1:-1]), m.end()) if m else None


def swift_keys(source):
    for call in re.finditer(r"(?<![A-Za-z0-9_])(?:L10n\.)?(t|tn)\(", source):
        at = call.end()
        if call[1] == "t":
            found = swift_literal(source, at)
            if found:
                yield found[0]
            continue
        # tn(count, "one", "other"): the count may hold commas inside its own brackets.
        depth = 0
        while at < len(source) and not (depth == 0 and source[at] == ","):
            depth += {"(": 1, "[": 1, ")": -1, "]": -1}.get(source[at], 0)
            at += 1
        one = swift_literal(source, at + 1 + len(source[at + 1:]) - len(source[at + 1:].lstrip()))
        if not one:
            continue
        at = re.compile(r"\s*,\s*").match(source, one[1]).end()
        other = swift_literal(source, at)
        if other:
            yield {"one": one[0], "other": other[0]}


def objc_keys(source):
    for call in re.finditer(r"MelonL\(\s*(?=@\")", source):
        at, parts = call.end(), []
        while True:
            m = re.compile(r"\s*@(" + LITERAL + ")").match(source, at)
            if not m:
                break
            parts.append(decode(m[1][1:-1]))
            at = m.end()
        yield "".join(parts)


keys = []
for path in sorted(glob.glob(os.path.join(ROOT, "macos/Sources/Melon/**/*.swift"), recursive=True)):
    if not path.endswith("/L10n.swift"):
        keys += swift_keys(open(path, encoding="utf-8").read())
for path in sorted(glob.glob(os.path.join(ROOT, "engine/overlay/melon/embedder/*.mm"))):
    keys += objc_keys(open(path, encoding="utf-8").read())
keys += re.findall(r"UsageDescription</key><string>([^<]+)</string>", open(os.path.join(ROOT, "tooling/build-app.sh"), encoding="utf-8").read())

plural_texts = {k["other"] for k in keys if isinstance(k, dict)}
unique = {}
for key in keys:
    name = key["other"] if isinstance(key, dict) else key
    if isinstance(key, str) and (not re.search(r"[^\W\d_]", re.sub(r"\{\w+\}", "", key)) or key in plural_texts):
        continue
    unique[name] = key
out = os.path.join(ROOT, "packages/i18n/keys/mac.json")
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "w", encoding="utf-8") as f:
    json.dump([unique[k] for k in sorted(unique)], f, ensure_ascii=False, indent=1)
    f.write("\n")
print(f"{len(unique)} keys")
