#!/usr/bin/env python3
"""seed.py <MELON_HOME> <name:icon:hex:folder> ... : isolated Melon Core state with these Spaces (first one opens)."""
import json, os, sys, time, uuid
home = sys.argv[1]; now = int(time.time() * 1000)
for i, spec in enumerate([x for x in sys.argv[2].split(chr(10)) if x.strip()]):
    name, icon, accent, folder, ssh = (spec.split("|") + ["", ""])[:5]
    sid = str(uuid.uuid4()); d = os.path.join(home, "spaces", sid); os.makedirs(d, exist_ok=True)
    sp = {"id": sid, "name": name, "icon": icon, "accent": accent, "profileId": sid, "pinned": [], "noteFolders": [], "createdAt": now + i, "updatedAt": now + i}
    if folder: sp["folder"] = {"path": folder}
    if folder and ssh: sp["folder"]["ssh"] = ssh
    json.dump(sp, open(os.path.join(d, "space.json"), "w"), indent=2)
