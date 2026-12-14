"""Replay the pinned GF180MCU resistor and eFuse reference decks with native ngspice."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CARDS = ROOT / "apps/editor/src/features/simulation/browser-ngspice/gf180mcu"
INPUTS = ("resistor-cases.json", "resistors.sp", "efuse.sp", "replay-resistors.py")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def git_blob(path):
    content = path.read_bytes()
    return hashlib.sha1(f"blob {len(content)}\0".encode() + content).hexdigest()


def read_wrdata(path, names, complex_values=False):
    values = [float(value) for value in path.read_text().split()]
    width = 2 if complex_values else 1
    require(len(values) == 1 + len(names) * width, f"Unexpected dimensions in {path}")
    require(all(math.isfinite(value) for value in values), f"Non-finite output in {path}")
    if complex_values:
        return dict(zip(names, zip(values[1::2], values[2::2], strict=True), strict=True))
    return dict(zip(names, values[1:], strict=True))


def run(work, binary, settings, fixture, corner, condition, rows):
    source = fixture.read_text().removesuffix(".end\n")
    if fixture.name == "resistors.sp":
        source = source.replace(".lib sm141064.spice res_typical", f".lib sm141064.spice {corner}")
    source = source.replace(".temp 27", f".temp {condition['temperatureC']}")
    source = source.replace(".param vdrive=0.1", f".param vdrive={condition['driveV']}")
    branches = [f"i(vp{probe})" for _, _, probe, _ in rows]
    bodies = [f"i(vs{probe})" for _, _, probe, body in rows if body]
    currents = " ".join(branches)
    ac_currents = " ".join(branches + bodies)
    frequency = settings["frequencyHz"]
    deck = work / "witness.cir"
    deck.write_text(
        source + f""".control
set numdgt=16
set wr_singlescale
op
wrdata dc.dat {currents}
ac lin 1 {frequency} {frequency}
wrdata ac.dat {ac_currents}
quit
.endc
.end
"""
    )
    completed = subprocess.run(
        [binary, *settings["nativeArguments"], deck.name],
        cwd=work, capture_output=True, text=True, check=False,
    )
    log = completed.stdout + completed.stderr
    require(completed.returncode == 0 and not re.search(r"\b(error|fatal)\b", log, re.I), log)
    dc = read_wrdata(work / "dc.dat", branches)
    ac = read_wrdata(work / "ac.dat", branches + bodies, complex_values=True)
    result = []
    for master, variant, probe, body in rows:
        name = f"i(vp{probe})"
        values = {
            "resistanceOhm": -condition["driveV"] / dc[name],
            "dcSourceA": dc[name],
            "acSourceA": ac[name],
        }
        if body:
            values["acBodyA"] = ac[f"i(vs{probe})"]
        result.append({"master": master, "variant": variant, "values": values})
    for filename in ("dc.dat", "ac.dat"):
        (work / filename).unlink()
    return {"corner": corner, "condition": condition["id"], "deckSha256": sha256(deck), "rows": result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    settings = json.loads((HERE / "resistor-cases.json").read_text())
    binary = shutil.which("ngspice")
    require(binary, "ngspice 42 must be on PATH")
    version = subprocess.check_output([binary, "--version"], text=True, stderr=subprocess.STDOUT)
    require(re.search(rf"\b{re.escape(settings['nativeVersion'])}\b", version), version)
    resistor_rows = [
        (resistor["master"], geometry["id"], resistor["probe"] + geometry["id"], resistor["body"])
        for resistor in settings["resistors"]
        for geometry in settings["resistorGeometries"]
    ]
    fuse_rows = [("efuse", state, f"f{probe}", None)
                 for state, probe in zip(settings["fuseStates"], "ozbe", strict=True)]
    with tempfile.TemporaryDirectory(prefix="gf180-resistor-native-") as temp:
        work = Path(temp)
        for name, blob in settings["nativeSourceBlobs"].items():
            asset = CARDS / name
            require(git_blob(asset) == blob, f"{name} differs from pinned Git blob {blob}")
            shutil.copyfile(asset, work / name)
        runs = [
            run(work, binary, settings, HERE / "resistors.sp", corner, condition, resistor_rows + fuse_rows)
            for corner in settings["resistorCorners"]
            for condition in settings["resistorConditions"]
        ] + [
            run(work, binary, settings, HERE / "efuse.sp", "efuse", condition, fuse_rows)
            for condition in settings["fuseConditions"]
        ]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({
        "revision": settings["revision"],
        "nativeVersion": settings["nativeVersion"],
        "nativeExecutableSha256": sha256(Path(binary)),
        "sourceSha256": {name: sha256(CARDS / name) for name in settings["nativeSourceBlobs"]},
        "stimulusSha256": {name: sha256(HERE / name) for name in INPUTS},
        "runs": runs,
    }, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Recorded {sum(len(run['rows']) for run in runs)} native case rows in {args.output}")


if __name__ == "__main__":
    main()
