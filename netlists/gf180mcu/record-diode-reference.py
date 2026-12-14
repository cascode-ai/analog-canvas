"""Replay the independent GF180MCU diode reference with native ngspice 46.

Use the release archive pinned in scripts/build-ngspice-wasm.sh. Build the
native executable without the Emscripten patch. Earlier releases change
high-injection behavior and AC multiplicity in this fixture.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path
import subprocess
import tempfile


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def table(path, rows, columns):
    samples = [list(map(float, line.split())) for line in path.read_text().splitlines()]
    if len(samples) != rows or any(
        len(row) != columns or not all(map(math.isfinite, row)) for row in samples
    ):
        raise ValueError(f"{path}: expected {rows} rows and {columns} finite columns")
    return samples


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cards", type=Path,
        default=here.parent.parent / "apps/editor/src/features/simulation/browser-ngspice/gf180mcu",
    )
    parser.add_argument("--decks", type=Path, required=True,
                        help="Directory for rendered decks and native logs")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.decks.mkdir(parents=True, exist_ok=True)

    conditions_path = here / "diode-conditions.json"
    conditions = json.loads(conditions_path.read_text())
    template_path = here / "diode-native.sp"
    template = template_path.read_text()
    version = subprocess.run(
        ["ngspice", "--version"], capture_output=True, text=True, check=True
    ).stdout
    if "ngspice-46 " not in version:
        raise SystemExit("Expected native ngspice 46. Found " + version)
    report = {
        "version": version.strip(),
        "upstreamRevision": conditions["upstreamRevision"],
        "inputs": {
            "diode-conditions.json": sha256(conditions_path),
            "diode-native.sp": sha256(template_path),
            **conditions["cards"],
        },
        "cases": {},
    }
    variant_count = len(conditions["variants"])
    with tempfile.TemporaryDirectory(prefix="gf180-diode-") as work:
        scratch = Path(work)
        for name, expected in conditions["cards"].items():
            data = (args.cards / name).read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"{name}: upstream hash mismatch")
            (scratch / name).write_bytes(data)
        for master in conditions["masters"]:
            report["cases"][master] = {}
            for corner in conditions["corners"]:
                key = f"{master}-{corner}"
                deck = template.replace("@MASTER@", master).replace("@CORNER@", corner)
                deck_path = args.decks / f"{key}.sp"
                deck_path.write_bytes(deck.encode("utf-8"))
                (scratch / "reference.sp").write_bytes(deck_path.read_bytes())
                for file in ("diode.dc", "diode.reverse", "diode.forward"):
                    (scratch / file).unlink(missing_ok=True)
                process = subprocess.run(
                    ["ngspice", "-n", "-b", "reference.sp"], cwd=scratch,
                    text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    timeout=45,
                )
                (args.decks / f"{key}.log").write_text(process.stdout)
                if process.returncode or "error:" in process.stdout.lower():
                    raise RuntimeError(f"{key} failed. See {args.decks / (key + '.log')}")
                warnings = [s.strip() for s in process.stdout.splitlines() if "warning:" in s.lower()]
                known = f"Warning: {master}: IKR too small - model effect disabled!"
                if any(s != known for s in warnings):
                    raise RuntimeError(f"{key}: {warnings}")
                report["cases"][master][corner] = {
                    "warnings": warnings,
                    "deckSha256": sha256(deck_path),
                    "dc": table(scratch / "diode.dc", 19, 1 + variant_count),
                    "reverse": table(scratch / "diode.reverse", 1, 1 + 2 * variant_count)[0],
                    "forward": table(scratch / "diode.forward", 1, 1 + 2 * variant_count)[0],
                }
    args.out.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
