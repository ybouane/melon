"""Checks the catalogs against the key lists (docs/I18N.md): python3 -I packages/i18n/scripts/catalogs.py"""
import glob, json, os, re, sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
CATEGORIES = {"fr": "one other", "es": "one other", "pt-BR": "one other", "de": "one other", "ru": "one few many other",
              "zh-Hans": "other", "ja": "other", "ar": "zero one two few many other"}
holes = lambda text: sorted(set(re.findall(r"\{\w+\}", text)))

keys, plural = set(), {}
for path in glob.glob(f"{ROOT}/keys/*.json"):
    for entry in json.load(open(path, encoding="utf-8")):
        key = entry if isinstance(entry, str) else entry["other"]
        keys.add(key)
        if not isinstance(entry, str):
            plural[key] = entry["one"]

failed = 0
for code, categories in CATEGORIES.items():
    path = f"{ROOT}/locales/{code}.json"
    catalog = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
    problems = [f"missing: {k!r}" for k in sorted(keys - set(catalog))]
    problems += [f"unused: {k!r}" for k in sorted(set(catalog) - keys)]
    for key in sorted(keys & set(catalog)):
        value = catalog[key]
        if (key in plural) != isinstance(value, dict):
            problems.append(f"wrong shape: {key!r}")
        elif key in plural:
            allowed = set(holes(key)) | set(holes(plural[key]))
            if not set(categories.split()) <= set(value):
                problems.append(f"plural forms missing: {key!r}")
            if any(not set(holes(form)) <= allowed for form in value.values()) or holes(value.get("other", "")) != holes(key):
                problems.append(f"placeholders: {key!r}")
        elif holes(value) != holes(key):
            problems.append(f"placeholders: {key!r} -> {value!r}")
    failed += len(problems)
    print(f"{code}: {len(catalog)} entries, {len(problems)} problems")
    for line in problems[:int(os.environ.get("SHOW", "5"))]:
        print("  " + line)
sys.exit(1 if failed else 0)
