"""Cut the PDF exporter's CJK faces from Noto Sans SC (#2179).

    python3 scripts/generate-cjk-pdf-faces.py SOURCE OUTPUT_DIRECTORY

Called by generate-cjk-pdf-faces.mjs. SOURCE is the variable Noto Sans SC.
Regular and Bold, with oblique counterparts, are cut into faces jsPDF can embed: the first
holds CJK punctuation, kana, full-width forms and the 3,755 everyday hanzi of
GB 2312 level 1, so most drawings fetch one face; the other ideographs follow
in code-point order, SLICE_GLYPHS to a face. jsPDF reads only a format 4
cmap, so the faces stay in the Basic Multilingual Plane. Prints the cut as
JSON: the first face's characters and each later face's first code point.

A subset is a Modified Version under the OFL and "Source" is its Reserved
Font Name; the faces are named ICM CJK, with the copyright, trademark and
license records kept as published.
"""
import io
import json
import sys

from fontTools import subset
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

# Keep in step with CJK_BLOCKS in packages/exporters/src/cjk-pdf-faces.ts.
BLOCKS = [
    (0x3000, 0x33FF),  # punctuation, kana, bopomofo, enclosed and squared forms
    (0x4E00, 0x9FFF),  # CJK Unified Ideographs
    (0xF900, 0xFAFF),  # compatibility ideographs
    (0xFE10, 0xFE1F),  # vertical forms
    (0xFE30, 0xFE4F),  # compatibility forms
    (0xFF00, 0xFFEF),  # half-width and full-width forms
]
SLICE_GLYPHS = 1500
LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
KEPT_NAMES = {0, 7, 13, 14}  # copyright, trademark, license, license URL


def gb2312_level_1():
    """The level-1 hanzi, rows 16 to 55 of GB 2312."""
    out = []
    for high in range(0xB0, 0xD8):
        for low in range(0xA1, 0xFF):
            try:
                out.append(ord(bytes([high, low]).decode("gb2312")))
            except UnicodeDecodeError:
                pass
    return out


def name_face(font, letter, style):
    family = f"ICM CJK {letter}"
    suffix = "" if style == "Regular" else "-" + style.replace(" ", "")
    face_name = family if style == "Regular" else f"{family} {style}"
    postscript = f"ICMCJK-{letter}{suffix}"
    names = {
        1: family,
        2: style,
        3: f"{postscript};{font['head'].fontRevision:.3f}",
        4: face_name,
        6: postscript,
    }
    table = font["name"]
    table.names = [
        record
        for record in table.names
        if record.nameID in KEPT_NAMES or record.nameID == 5
    ]
    for name_id, text in names.items():
        table.setName(text, name_id, 3, 1, 0x409)


def oblique(font):
    glyphs = font.getGlyphSet()
    outlines = {}
    for name in font.getGlyphOrder():
        outline = DecomposingRecordingPen(glyphs)
        glyphs[name].draw(outline)
        pen = TTGlyphPen(None)
        outline.replay(TransformPen(pen, (1, 0, 0.2, 1, 0, 0)))
        outlines[name] = pen.glyph()
    for name, outline in outlines.items():
        font["glyf"][name] = outline
    font["post"].italicAngle = -11.31
    font["hhea"].caretSlopeRise = 5
    font["hhea"].caretSlopeRun = 1


def cut(source, unicodes, letter, style, path):
    font = TTFont(io.BytesIO(source), recalcTimestamp=False)
    options = subset.Options()
    options.hinting = False
    options.layout_features = []
    options.drop_tables += ["GSUB", "GPOS", "GDEF", "BASE", "vhea", "vmtx", "STAT"]
    options.name_IDs = ["*"]
    options.notdef_outline = True
    options.recalc_bounds = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=unicodes)
    subsetter.subset(font)
    # jsPDF reads the format 4 table alone.
    font["cmap"].tables = [
        table for table in font["cmap"].tables if table.format == 4
    ]
    if style != "Regular":
        bold = style.startswith("Bold")
        italic = style.endswith("Italic")
        if italic:
            oblique(font)
        font["OS/2"].fsSelection &= ~0x61
        font["OS/2"].fsSelection |= (0x20 if bold else 0) | (1 if italic else 0)
        font["head"].macStyle &= ~3
        font["head"].macStyle |= int(bold) | (2 if italic else 0)
    name_face(font, letter, style)
    font.save(path)


def main():
    source, output = sys.argv[1:]
    font = TTFont(source, recalcTimestamp=False)
    created = font["head"].created
    faces = {}
    for weight in (400, 700):
        instance = instancer.instantiateVariableFont(font, {"wght": weight})
        instance["head"].modified = created
        buffer = io.BytesIO()
        instance.save(buffer)
        faces[weight] = buffer.getvalue()

    held = sorted(
        point
        for point in font.getBestCmap()
        if any(first <= point <= last for first, last in BLOCKS)
    )
    everyday = set(gb2312_level_1())
    common = [
        point
        for point in held
        if point < 0x3100 or point >= 0xFF00 or point in everyday
    ]
    first = set(common)
    rest = [point for point in held if point not in first]
    slices = [common] + [
        rest[start : start + SLICE_GLYPHS]
        for start in range(0, len(rest), SLICE_GLYPHS)
    ]
    if len(slices) > len(LETTERS):
        raise SystemExit("More CJK faces than letters to name them")
    for index, unicodes in enumerate(slices):
        letter = LETTERS[index]
        for style, weight in (("Regular", 400), ("Bold", 700),
                              ("Italic", 400), ("Bold Italic", 700)):
            suffix = "" if style == "Regular" else "-" + style.replace(" ", "")
            cut(faces[weight], unicodes, letter, style,
                f"{output}/ICMCJK-{letter}{suffix}.ttf")
    json.dump(
        {
            "common": "".join(chr(point) for point in common),
            "starts": [unicodes[0] for unicodes in slices[1:]],
            "faces": len(slices),
        },
        sys.stdout,
        ensure_ascii=False,
    )


main()
