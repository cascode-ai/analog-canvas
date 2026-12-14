"""Replay GF180 MOS references directly with native ngspice (Python 3.10+)."""

import argparse
import hashlib
import json
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "apps/editor/src/features/simulation/browser-ngspice/gf180mcu"
CORNERS = ("typical", "ff", "ss", "fs", "sf")
MODEL_FILES = ("design.spice", "sm141064.spice", "smbb000149.spice")
REVISION = "84d7b62dc6fb5809ba8db99e76f70d49a7488981"
# Declare before comparing browser output. Same BSIM cards, different ngspice
# versions and architectures. The absolute floor covers near-zero currents.
TOLERANCE = {"relative": 3e-5, "A": 1e-11, "S": 1e-10}
# name, nominal voltage, W/L for second geometry. Width is total, with two fingers.
MASTERS = (
    ("nfet_03v3", 3.3, "4u", "0.6u"),
    ("pfet_03v3", 3.3, "4u", "0.6u"),
    ("nfet_03v3_dss", 3.3, "4u", "0.6u"),
    ("pfet_03v3_dss", 3.3, "4u", "0.6u"),
    ("nfet_05v0", 5, "4u", "0.8u"),
    ("pfet_05v0", 5, "4u", "0.8u"),
    ("nfet_06v0", 6, "4u", "0.9u"),
    ("pfet_06v0", 6, "4u", "0.9u"),
    ("nfet_06v0_dss", 6, "4u", "0.9u"),
    ("pfet_06v0_dss", 6, "4u", "0.9u"),
    ("nfet_06v0_nvt", 6, "6u", "2.4u"),
    ("nfet_10v0_asym", 10, "18u", "1.2u"),
    ("pfet_10v0_asym", 10, "18u", "1.2u"),
)


def circuit():
    sources = ["Vvg vg 0 0.5 AC 1", "Vvd vd 0 0.5", "Vbv bv 0 -0.2"]
    calls = []
    names = []
    channels = []
    for index, (master, voltage, width, length) in enumerate(MASTERS):
        scale = voltage if master.startswith("n") else -voltage
        # Endpoint fractions feed signed VGS/VDS; the source is grounded.
        sources.append(f"Eg{index} g{index} 0 vg 0 {scale}")
        common = f"w={width} l={length} nf=2"
        junctions = "ad=4p as=0 pd=20u ps=5u"
        sab = " s_sab=0 d_sab=1u" if master.endswith("_dss") else ""
        cases = (
            ("default", "", False),
            ("fingers", f"{common} {junctions}{sab}", False),
            ("multiplier", f"{common} {junctions}{sab} m=2", False),
            ("parallel", f"{common} {junctions}{sab}", False),
            ("reversed", f"{common} {junctions}{sab}", True),
        )
        for label, arguments, reversed_call in cases:
            name = f"{index}{label}"
            drive = f"d{name}"
            sources.extend((f"Ed{name} bias{name} 0 vd 0 {scale}",
                            f"Vd{name} bias{name} {drive} 0",
                            f"Eb{name} bulk{name} 0 bv 0 {1 if scale > 0 else -1}",
                            f"Vb{name} bulk{name} b{name} 0"))
            drain, source = ("0", drive) if reversed_call else (drive, "0")
            calls.append(f"Xu{name} {drain} g{index} {source} b{name} {master} {arguments}".rstrip())
            if label == "parallel":
                calls.append(f"Xpair{name} {drain} g{index} {source} b{name} {master} {arguments}")
            names.append(name)
            channels.append({"master": master, "case": label, "arguments": arguments,
                             "signedDriveV": scale, "reversed": reversed_call})
    return sources + calls, names, channels


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_vectors(path, channels):
    lines = path.read_text().splitlines()
    rows = [list(map(float, line.split())) for line in lines[1:]]
    if any(len(row) != channels + 1 for row in rows) or not rows:
        raise ValueError(f"Invalid native vector shape: {path}")
    return [row[0] for row in rows], [list(col) for col in zip(*(row[1:] for row in rows))]


def replay(work, simulator):
    lines, names, channels = circuit()
    vector_names = " ".join(f"sense{name}" for name in names)
    current = [f"let sense{name} = -i(vd{name})" for name in names]
    body = [f"let sense{name} = -i(vb{name})" for name in names]
    gm = [
        f"let sense{name} = -real(i(vd{name}))/{ch['signedDriveV']}"
        for name, ch in zip(names, channels)
    ]
    results = {}
    deck_digests = {}
    for corner in CORNERS:
        deck = work / f"native-mos-{corner}.sp"
        deck.write_text("\n".join([
            "GF180 native MOS acceptance",
            ".include design.spice",
            f".lib sm141064.spice {corner}",
            f".lib smbb000149.spice {corner}",
            ".temp 27",
            *lines,
            ".control",
            "set wr_singlescale",
            "set wr_vecnames",
            "set numdgt=17",
            "dc vvg 0 1 0.25",
            *current,
            f"wrdata gate.tsv {vector_names}",
            "dc vvd 0.025 1 0.325",
            *current,
            f"wrdata drain.tsv {vector_names}",
            "dc vbv -0.2 0.55 0.375",
            *body,
            f"wrdata body.tsv {vector_names}",
            "ac lin 1 1 1",
            *gm,
            f"wrdata gm.tsv {vector_names}",
            "op",
            *current,
            f"wrdata op.tsv {vector_names}",
            "quit",
            ".endc",
            ".end",
            "",
        ]), encoding="ascii", newline="\n")
        deck_digests[corner] = sha(deck)
        for table in ("gate.tsv", "drain.tsv", "body.tsv", "gm.tsv", "op.tsv"):
            (work / table).unlink(missing_ok=True)
        run = subprocess.run([simulator, "-n", "-b", deck.name], cwd=work,
                             capture_output=True, text=True, check=False)
        report = run.stdout + run.stderr
        (work / f"{corner}.log").write_text(report)
        if run.returncode or "error" in report.lower():
            raise RuntimeError(report)
        vectors = {}
        for observable in ("gate", "drain", "body", "gm", "op"):
            sweep, values = read_vectors(work / f"{observable}.tsv", len(names))
            vectors[observable] = {"sweep": [0.5] if observable == "op" else sweep, "values": values}
        results[corner] = vectors
    version = subprocess.check_output([simulator, "--version"], text=True)
    return {
        "revision": REVISION,
        "fixtureSha256": hashlib.sha256(Path(__file__).read_text(encoding="utf8").encode()).hexdigest(),
        "simulator": next(line.strip("* ") for line in version.splitlines() if "ngspice-" in line),
        "temperatureC": 27,
        "modelSha256": {name: sha(work / name) for name in MODEL_FILES},
        "deckSha256": deck_digests,
        "tolerances": TOLERANCE,
        "channels": channels,
        "corners": results,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--ngspice", default="ngspice")
    args = parser.parse_args()
    args.scratch.mkdir(parents=True, exist_ok=True)
    for name in MODEL_FILES:
        shutil.copyfile(MODELS / name, args.scratch / name)
    result = replay(args.scratch, args.ngspice)
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n",
                           encoding="utf8", newline="\n")


if __name__ == "__main__":
    main()
