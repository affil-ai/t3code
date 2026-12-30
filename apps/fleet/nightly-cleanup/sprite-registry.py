#!/usr/bin/python3 -I
"""Registry command for Sprites made with ../sprites: sprite-registry.py API_CONFIG [NAME=LABEL ...] NAME

Prints the T3 environment id registered for the Sprite NAME. API_CONFIG is the file name under
~/.config/sprites which must be this Sprite's API. A row's label must be the Sprite's name, or
exactly the LABEL given for it. Any mismatch prints nothing and fails.
"""
import json
from pathlib import Path
import re
import sys

SPRITES = Path.home() / ".config/sprites"


def environment(config, *args):
    *pairs, name = args
    labels = dict(pair.split("=") for pair in pairs)
    if len(labels) != len(pairs) or len(set(labels.values())) != len(labels) or not all(labels.values()):
        raise ValueError("ambiguous labels")
    rows = [line.split("\t") for line in (SPRITES / "registry.tsv").read_text().splitlines()
            if line.startswith(name + "\t")]
    if len(rows) != 1 or len(rows[0]) != 5:
        raise ValueError("missing or ambiguous Sprite")
    _, host, identity, project, label = rows[0]
    if not (label == labels.get(name, name) and host and project and re.fullmatch("[a-f0-9-]{36}", identity)):
        raise ValueError("Sprite registration mismatch")
    backend = SPRITES / config
    if ((SPRITES / (name + ".api")).read_text().strip() != str(backend)
            or not json.loads(backend.read_bytes()).get("beta")):
        raise ValueError("wrong Sprite API")
    return identity


if __name__ == "__main__":
    try:
        print(environment(*sys.argv[1:]))
    except Exception as error:
        sys.exit(f"sprite-registry: {type(error).__name__}")
