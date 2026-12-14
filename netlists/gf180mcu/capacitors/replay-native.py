"""Generate a native-only capacitor reference from the byte-pinned upstream cards."""

import argparse
import hashlib
import itertools
import json
import math
import pathlib
import re
import shutil
import subprocess


HERE = pathlib.Path(__file__).resolve().parent
INPUTS = ("conditions.json", "native-ac.sp", "replay-native.py")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git_blob(data):
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()


def branches(conditions, master):
    elements, vectors = [], []
    for index, (size, bias) in enumerate(itertools.product(
        conditions["dimensionsUm"], conditions["biasV"]
    )):
        bottom = conditions["bottomDcV"]
        elements += [
            f"Vdrive{index} top{index} 0 DC {bottom + bias} AC {conditions['topAcV']}",
            f"Vreturn{index} bottom{index} 0 DC {bottom}",
            f"Xsample{index} top{index} bottom{index} {master}"
            f" c_length={size['length']}u c_width={size['width']}u",
        ]
        vectors += [f"i(vdrive{index})", f"i(vreturn{index})"]
    return elements, vectors


def measure(ngspice, work, template, conditions, family, master, variation):
    corner = f"{family}_{variation}"
    lines, vectors = branches(conditions, master)
    values = {
        "MOSCAP_CORNER": corner if family == "moscap" else "moscap_typical",
        "MIMCAP_CORNER": corner if family == "mimcap" else "mimcap_typical",
        "TEMPERATURE": conditions["temperatureC"],
        "BRANCHES": "\n".join(lines),
        "FIRST_HZ": conditions["frequencyHz"][0],
        "LAST_HZ": conditions["frequencyHz"][-1],
        "VECTORS": " ".join(vectors),
    }
    deck = re.sub(r"@([A-Z_]+)@", lambda match: str(values[match[1]]), template)
    name = f"{master}-{corner}"
    deck_path = work / f"{name}.sp"
    deck_path.write_bytes(deck.encode())
    destination = work / "points.txt"
    destination.unlink(missing_ok=True)
    run = subprocess.run(
        [ngspice, "-n", "-b", deck_path.name], cwd=work, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False,
    )
    (work / f"{name}.log").write_text(run.stdout)
    if run.returncode or re.search(r"\b(error|warning|failed)\b", run.stdout, re.I):
        raise RuntimeError(f"ngspice failed for {name}: {run.stdout}")
    table = destination.read_text().splitlines()
    destination.replace(work / f"{name}.txt")
    rows = [list(map(float, line.split())) for line in table[1:]]
    expected_frequencies = conditions["frequencyHz"]
    if len(rows) != len(expected_frequencies) or any(
        not math.isclose(row[0], target, rel_tol=1e-12)
        for row, target in zip(rows, expected_frequencies)
    ):
        raise ValueError(f"unexpected AC points in {name}")
    if any(len(line) != 1 + 2 * len(vectors) for line in rows):
        raise ValueError(f"missing plate current vectors in {name}")
    if not all(math.isfinite(number) for line in rows for number in line):
        raise ValueError(f"non-finite plate current vector in {name}")

    for index, (size, bias) in enumerate(itertools.product(
        conditions["dimensionsUm"], conditions["biasV"]
    )):
        for line, hz in zip(rows, expected_frequencies, strict=True):
            y1r, y1i, y2r, y2i = (
                -current / conditions["topAcV"]
                for current in line[1 + 4 * index:5 + 4 * index]
            )
            yield {
                "master": master, "corner": corner, "analysis": "ac",
                "temperatureC": conditions["temperatureC"], "frequencyHz": hz,
                "lengthUm": size["length"], "widthUm": size["width"], "biasV": bias,
                "deckSha256": sha(deck.encode()),
                "reference": [y1r, y1i, y2r, y2i, y1i / (2 * math.pi * hz)],
            }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cards", type=pathlib.Path)
    parser.add_argument("work", type=pathlib.Path)
    parser.add_argument("output", type=pathlib.Path)
    args = parser.parse_args()
    ngspice = shutil.which("ngspice")
    if not ngspice:
        parser.error("native ngspice 42 was not found")
    version = subprocess.check_output([ngspice, "--version"], text=True)
    if "ngspice-42 " not in version:
        parser.error(f"expected ngspice 42, got {version}")
    args.work.mkdir(parents=True, exist_ok=True)
    conditions = json.loads((HERE / "conditions.json").read_bytes())
    dependencies = {}
    for name, expected in conditions["dependencies"].items():
        data = (args.cards / name).read_bytes()
        if git_blob(data) != expected:
            raise ValueError(f"{name} does not match the pinned GF180MCU revision")
        dependencies[name] = {"gitBlob": expected, "sha256": sha(data)}
        (args.work / name).write_bytes(data)
    metadata = {
        "kind": "native-reference",
        "revision": conditions["revision"],
        "simulator": "ngspice-42",
        "nativeSimulatorSha256": sha(pathlib.Path(ngspice).read_bytes()),
        "settings": "-n -b, default ngspice startup, pinned design switches both off",
        "dependencies": dependencies,
        "fixtureSha256": {name: sha((HERE / name).read_bytes()) for name in INPUTS},
        "units": ["S", "S", "S", "S", "F"],
        "observables": ["Re(Y1)", "Im(Y1)", "Re(Y2)", "Im(Y2)", "C1"],
    }
    template = (HERE / "native-ac.sp").read_text()
    rows = [
        row for family, masters in conditions["masters"].items()
        for master in masters for variation in conditions["variations"]
        for row in measure(ngspice, args.work, template, conditions, family, master, variation)
    ]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text("".join(
        json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n"
        for row in [metadata, *rows]
    ))
    print(f"{len(rows)} native AC conditions written to {args.output}")


if __name__ == "__main__":
    main()
