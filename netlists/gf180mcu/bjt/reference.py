"""Replay literal native X calls with ngspice 42 and write the signed reference."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import subprocess

REVISION = "84d7b62dc6fb5809ba8db99e76f70d49a7488981"
ASSET_SHA256 = {
    "design.spice": "7e222f050318388f37543a64fbd0be55cc15e4b93f57501a09f7c159c4c9e561",
    "sm141064.spice": "69a7ab877344a6d477fdd11440457f64e7ad88a624504a737a161da463de8bc8",
}
CORNERS = ("bjt_typical", "bjt_ff", "bjt_ss")
TOLERANCE = {"relative": 1e-4, "currentA": 1e-11, "acA": 1e-14, "beta": 1e-4}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_table(path, count, columns):
    rows = [list(map(float, line.split())) for line in path.read_text().splitlines()]
    if len(rows) != count or any(len(row) != columns for row in rows):
        raise RuntimeError(f"Unexpected dimensions in {path}")
    if any(not math.isfinite(value) for row in rows for value in row):
        raise RuntimeError(f"Non-finite native value in {path}")
    return rows


def columns(models, modes):
    sensor = {"ic": "vc", "ib": "eb", "is": "vs"}
    return [
        (model, copies, observable, f"i({sensor[observable]}{index}{suffix})")
        for index, model in enumerate(models, 1)
        if modes != ("is",) or model.startswith("npn_")
        for copies, suffix in (("1", "a"), ("2", "b"))
        for observable in modes
    ]


def execute(ngspice, work, deck, commands, probes, count, complex_result=False):
    deck = deck.replace("@ANALYSES@", "\n".join([
        *commands, "wrdata result.dat " + " ".join(item[3] for item in probes),
    ]))
    work.mkdir(parents=True, exist_ok=True)
    for asset in ASSET_SHA256:
        shutil.copyfile(work.parent / asset, work / asset)
    (work / "reference.sp").write_text(deck, encoding="ascii", newline="\n")
    process = subprocess.run(
        [ngspice, "-n", "-b", "reference.sp"], cwd=work,
        capture_output=True, text=True, check=False,
    )
    log = process.stdout + process.stderr
    (work / "ngspice.log").write_text(log, encoding="utf-8")
    if process.returncode or re.search(r"(^\s*error|fatal|singular matrix)", log, re.M | re.I):
        raise RuntimeError(f"Native ngspice failed. Read {work / 'ngspice.log'}")
    stride = 2 if complex_result else 1
    table = read_table(work / "result.dat", count, 1 + stride * len(probes))
    measured = {}
    for column, (model, copies, observable, _) in enumerate(probes):
        index = 1 + stride * column
        values = [-row[index] for row in table]
        if complex_result:
            values = [[real, -row[index + 1]] for real, row in zip(values, table, strict=True)]
        measured.setdefault(model, {}).setdefault(copies, {})[observable] = values
    if not complex_result:
        for copies_map in measured.values():
            for row in copies_map.values():
                row["beta"] = [ic / ib for ic, ib in zip(row["ic"], row["ib"], strict=True)]
    return {"deckSha256": sha(deck.encode("ascii")), "scale": [row[0] for row in table], "models": measured}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, required=True, help="directory with exact upstream assets")
    parser.add_argument("--work", type=Path, required=True, help="isolated output directory")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--ngspice", default="ngspice")
    args = parser.parse_args()
    version = subprocess.check_output([args.ngspice, "-v"], text=True)
    if not re.search(r"\bngspice-42\b", version):
        raise RuntimeError(f"Reference requires ngspice-42. Found {version}")

    work = args.work.resolve()
    work.mkdir(parents=True, exist_ok=True)
    for asset, expected in ASSET_SHA256.items():
        data = (args.models / asset).read_bytes()
        if sha(data) != expected:
            raise RuntimeError(f"Unexpected pinned bytes in {asset}")
        (work / asset).write_bytes(data)
    design = (work / "design.spice").read_text(encoding="ascii")
    for switch in ("sw_stat_global", "sw_stat_mismatch"):
        if not re.search(rf"^\.param\s+{switch}=0\s*$", design, re.M):
            raise RuntimeError(f"Deterministic switch missing or enabled: {switch}")

    template = Path(__file__).with_name("native.sp").read_text(encoding="ascii")
    models = re.findall(r"^\* ((?:npn|pnp)_\w+)$", template, re.M)
    if len(models) != 10 or len(set(models)) != 10:
        raise RuntimeError("Native fixture must name ten distinct public bipolar models")
    cards = (work / "sm141064.spice").read_text(encoding="utf-8")
    header = cards.split(".lib", 1)[0]
    public = re.findall(r"^\*\s+((?:npn|pnp)_\w+)\s+Subcircuit", header, re.M)
    body = cards.split(".lib bjt_mc\n", 1)[1].split(".endl bjt_mc", 1)[0]
    declarations = re.findall(r"^\.subckt (\w+) (.*)$", body, re.M)
    if sorted(models) != sorted(public) or sorted(models) != sorted(name for name, _ in declarations):
        raise RuntimeError("Pinned BJT release header, subcircuits and fixture disagree")
    for name, interface in declarations:
        expected = "c b e s" if name.startswith("npn_") else "c b e"
        if interface.split() != (expected + " par=1 dtemp=0").split():
            raise RuntimeError(f"Unexpected native interface for {name}: {interface}")
        if not re.search(rf"^q0 {expected} {name} dtemp=dtemp\s*$", body, re.M):
            raise RuntimeError(f"Unexpected native Q call for {name}")
    output = {
        "revision": REVISION,
        "simulator": "ngspice-42",
        "temperatureC": 27,
        "nativeTemplateSha256": sha(template.encode("ascii")),
        "assets": ASSET_SHA256,
        "tolerance": TOLERANCE,
        "corners": {},
    }
    for corner in CORNERS:
        corner_rows = {}
        for mode, command, probes, count in (
            ("op", "op", columns(models, ("ic", "ib")), 1),
            ("dc", "dc vbias 0.55 0.75 0.05", columns(models, ("ic", "ib")), 5),
            ("base", "ac dec 1 1meg 10meg", columns(models, ("ic", "ib")), 2),
            ("substrate", "ac dec 1 1meg 10meg", columns(models, ("is",)), 2),
        ):
            deck = (template.replace("@CORNER@", corner)
                    .replace("@BASE_AC@", "1" if mode == "base" else "0")
                    .replace("@SUB_AC_1@", "1" if mode == "substrate" else "0")
                    .replace("@SUB_AC_0.5@", "0.5" if mode == "substrate" else "0"))
            corner_rows[mode] = execute(
                args.ngspice, work / f"{corner}-{mode}", deck, [command],
                probes, count, complex_result=mode in ("base", "substrate"),
            )
        output["corners"][corner] = corner_rows
    args.output.write_text(json.dumps(output, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
