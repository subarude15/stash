#!/usr/bin/env python3
"""Generate a synthetic fixture creative library in ./dev-library and a local ./stash.toml (if missing)."""
from __future__ import annotations

import io
import math
import shutil
import struct
import zipfile
from pathlib import Path
from PIL import Image, ImageDraw

REPO_ROOT = Path(__file__).resolve().parent.parent
LIB = REPO_ROOT / "dev-library"


def _badge_png(path: Path, bg: tuple[int, int, int, int], fg: tuple[int, int, int], title: str, size=(800, 600)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGBA", size, bg)
    d = ImageDraw.Draw(im)
    w, h = size
    cx, cy = w // 2, h // 2
    r = min(w, h) // 3
    d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=fg, width=10)
    d.ellipse((cx - r + 24, cy - r + 24, cx + r - 24, cy + r - 24), outline=fg, width=3)
    d.rectangle((cx - r - 30, cy - 28, cx + r + 30, cy + 28), fill=bg, outline=fg, width=4)
    d.text((cx, cy), title, fill=fg, anchor="mm")
    im.save(path, format="PNG")


def _halftone_png(path: Path, size=(700, 700)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", size, (24, 24, 27))
    d = ImageDraw.Draw(im)
    step = 26
    for y in range(step // 2, size[1], step):
        for x in range(step // 2, size[0], step):
            dist = math.hypot(x - size[0] * 0.5, y - size[1] * 0.5) / (size[0] * 0.65)
            rad = max(2, int((1 - min(dist, 0.9)) * 11))
            d.ellipse((x - rad, y - rad, x + rad, y + rad), fill=(228, 224, 212))
    im.save(path, format="PNG")


def _grain_jpg(path: Path, size=(960, 540)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", size, (218, 206, 186))
    d = ImageDraw.Draw(im)
    for i in range(0, size[0], 14):
        d.line([(i, 0), (i + 40, size[1])], fill=(195, 182, 160), width=2)
    for j in range(0, size[1], 18):
        d.line([(0, j), (size[0], j + 15)], fill=(170, 155, 134), width=1)
    im.save(path, format="JPEG", quality=88)


def _poster_webp(path: Path, size=(540, 900)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", size, (28, 25, 23))
    d = ImageDraw.Draw(im)
    d.rectangle((28, 28, size[0] - 28, size[1] - 28), outline=(217, 155, 67), width=6)
    d.polygon([(270, 180), (430, 460), (110, 460)], outline=(244, 244, 245), width=6)
    d.text((270, 620), "SMALL BATCH\nPOSTER", fill=(244, 244, 245), anchor="mm")
    im.save(path, format="WEBP", quality=85)


def _swatch_gif(path: Path, size=(480, 480)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", size, (39, 39, 42))
    d = ImageDraw.Draw(im)
    colors = [(217, 155, 67), (180, 83, 9), (244, 244, 245), (113, 113, 122)]
    for idx, col in enumerate(colors):
        x0 = 40 + idx * 100
        d.rectangle((x0, 80, x0 + 84, 400), fill=col)
    im.save(path, format="GIF")


def _svg_badge(path: Path, label: str, accent: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240">
  <rect width="400" height="240" rx="16" fill="#18181b"/>
  <rect x="16" y="16" width="368" height="208" rx="10" fill="none" stroke="{accent}" stroke-width="4"/>
  <circle cx="80" cy="120" r="34" fill="none" stroke="{accent}" stroke-width="5"/>
  <text x="235" y="128" fill="#f4f4f5" font-family="sans-serif" font-size="24" font-weight="700" text-anchor="middle">{label}</text>
</svg>"""
    path.write_text(svg, encoding="utf-8")


def main() -> None:
    _badge_png(LIB / "Logos/crest_badge_v2.png", (245, 239, 224, 255), (28, 25, 23), "CREST CO. 1984")
    _badge_png(LIB / "Logos/emblem_transparent.png", (0, 0, 0, 0), (245, 158, 11), "ALPHA EMBLEM", size=(640, 640))
    _badge_png(LIB / "Mockups/tee_chest_mockup.png", (36, 36, 40, 255), (228, 228, 231), "MERCH PRINT", size=(1000, 700))
    _badge_png(LIB / "Inspiration/reference_signage.png", (41, 37, 36, 255), (251, 191, 36), "NEON SIGN REF", size=(900, 500))
    _badge_png(LIB / "Inspiration/screenshot_layout_01.png", (24, 24, 27, 255), (161, 161, 170), "TYPE GRID REF", size=(1200, 650))
    _halftone_png(LIB / "Textures/halftone_radial_01.png")
    _grain_jpg(LIB / "Textures/distressed_paper_grain.jpg")
    _poster_webp(LIB / "Print/tall_poster_concept.webp")
    _swatch_gif(LIB / "Palettes/warm_amber_swatches.gif")
    _svg_badge(LIB / "Vectors/cricut_cut_label.svg", "CUT READY", "#f59e0b")
    _svg_badge(LIB / "Vectors/monogram_shield.svg", "SHIELD SVG", "#e4e4e7")

    def png_bytes(bg: tuple[int, int, int, int], fg: tuple[int, int, int], title: str, size=(600, 450)) -> bytes:
        im = Image.new("RGBA", size, bg)
        d = ImageDraw.Draw(im)
        w, h = size
        d.rectangle((24, 24, w - 24, h - 24), outline=fg, width=6)
        d.text((w // 2, h // 2), title, fill=fg, anchor="mm")
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return buf.getvalue()

    def write_rel(rel: str, data: bytes) -> None:
        p = LIB / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    # Affinity (.afdesign + v3 .af) with embedded PNG inside Affinity container
    write_rel(
        "Source/crest_master_v3.afdesign",
        b"\x00\xffKA\x0b\x00\x00\x00nsrP" + png_bytes((24, 28, 34, 255), (245, 158, 11), "AFFINITY DESIGNER") + b"\x00" * 64,
    )
    write_rel(
        "Source/badge_v3_doc.af",
        b"\x00\xffKA\x0c\x00\x00\x00nsrP" + png_bytes((32, 26, 22, 255), (251, 191, 36), "AFFINITY V3 DOC") + b"\x00" * 64,
    )

    # Procreate document (ZIP with QuickLook/Thumbnail.png)
    procreate_path = LIB / "Source/ink_sketch_02.procreate"
    procreate_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(procreate_path, "w") as z:
        z.writestr("Document.archive", b"bplist00synthetic-procreate")
        z.writestr("QuickLook/Thumbnail.png", png_bytes((250, 248, 242, 255), (30, 30, 34), "PROCREATE SKETCH"))

    # Procreate brushset (ZIP with numbered brush QuickLook/Thumbnail.png files)
    brushset_path = LIB / "Brushes/stipple_pack.brushset"
    brushset_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(brushset_path, "w") as z:
        z.writestr("brushset.plist", b"plist-brushset")
        for idx, label in enumerate(("STIPPLE 01", "DOT GRAIN", "INK BLEED", "DRY BRUSH")):
            z.writestr(f"b{idx}/QuickLook/Thumbnail.png", png_bytes((28, 28, 32, 255), (245, 158, 11), label, size=(320, 180)))

    # PSD uncompressed planar RGB composite
    psd_w, psd_h = 640, 480
    psd_im = Image.new("RGB", (psd_w, psd_h), (26, 29, 36))
    psd_draw = ImageDraw.Draw(psd_im)
    psd_draw.rectangle((40, 40, psd_w - 40, psd_h - 40), fill=(42, 46, 56), outline=(245, 158, 11), width=6)
    psd_draw.text((psd_w // 2, psd_h // 2), "PSD COMPOSITE", fill=(244, 244, 245), anchor="mm")
    psd_header = struct.pack(">4sH6sHIIHH", b"8BPS", 1, b"\x00" * 6, 3, psd_h, psd_w, 8, 3)
    psd_planes = psd_im.getchannel("R").tobytes() + psd_im.getchannel("G").tobytes() + psd_im.getchannel("B").tobytes()
    write_rel("Source/poster_layers.psd", psd_header + struct.pack(">IIIH", 0, 0, 0, 0) + psd_planes)

    # Font specimen fixture (.otf)
    font_dst = LIB / "Fonts/CondensedDisplay.otf"
    font_dst.parent.mkdir(parents=True, exist_ok=True)
    font_src = next(
        (
            p
            for p in (
                Path("/usr/share/fonts/opentype/tlwg/Loma.otf"),
                Path("/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf"),
                Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
            )
            if p.is_file()
        ),
        None,
    )
    if font_src:
        shutil.copy2(font_src, font_dst)

    # PDF & PDF-compatible AI fixtures
    for rel, bg, fg, title in [
        ("Print/brand_guidelines_p1.pdf", (245, 241, 232), (24, 24, 27), "BRAND SPEC PDF"),
        ("Vectors/badge_vector_pdf.ai", (24, 24, 27), (245, 158, 11), "ILLUSTRATOR PDF"),
    ]:
        out = LIB / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        doc_im = Image.new("RGB", (600, 450), bg)
        doc_d = ImageDraw.Draw(doc_im)
        doc_d.rectangle((28, 28, 572, 422), outline=fg, width=6)
        doc_d.text((300, 225), title, fill=fg, anchor="mm")
        doc_im.save(out, format="PDF")

    zp = LIB / "Packs/halftone_starter_bundle.zip"
    zp.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zp, "w") as z:
        z.writestr("README.txt", "Synthetic starter bundle fixture\n")
        z.writestr("LICENSE.txt", "Synthetic test license\n")
        z.writestr("preview.png", png_bytes((24, 24, 27, 255), (245, 158, 11), "HALFTONE BUNDLE"))

    cfg = REPO_ROOT / "stash.toml"
    if not cfg.exists():
        shutil.copy2(REPO_ROOT / "stash.example.toml", cfg)
    print(f"Created fixtures in {LIB} and config at {cfg}")


if __name__ == "__main__":
    main()
