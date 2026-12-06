#!/usr/bin/env python3
"""Generate PNG PWA and iOS home-screen icons matching web/public/icon.svg."""
from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw

OUT_DIR = Path(__file__).resolve().parent.parent / "web" / "public"
BG = (24, 24, 27, 255)       # #18181b (zinc-900, matches icon.svg)
AMBER = (245, 158, 11, 255)  # #f59e0b (amber-500 accent)


def render_icon(size: int, dest: Path, *, scale: float = 1.0) -> None:
    ss = 2048
    img = Image.new("RGBA", (ss, ss), BG)
    draw = ImageDraw.Draw(img)

    # Coordinate transform matching 64x64 viewBox in web/public/icon.svg, centered with `scale`.
    def pt(v: float) -> int:
        centered = (v - 32.0) * scale + 32.0
        return round((centered / 64.0) * ss)

    stroke = max(1, round((3.5 * scale / 64.0) * ss))
    radius = round((6.0 * scale / 64.0) * ss)

    draw.rounded_rectangle([pt(12), pt(14), pt(52), pt(50)], radius=radius, outline=AMBER, width=stroke)
    draw.line([(pt(12), pt(26)), (pt(52), pt(26))], fill=AMBER, width=stroke)
    draw.line([(pt(26), pt(26)), (pt(26), pt(50))], fill=AMBER, width=stroke)

    final = img.resize((size, size), Image.Resampling.LANCZOS).convert("RGB")
    dest.parent.mkdir(parents=True, exist_ok=True)
    final.save(dest, format="PNG", optimize=True)


def main() -> None:
    render_icon(180, OUT_DIR / "apple-touch-icon.png", scale=0.92)
    render_icon(192, OUT_DIR / "icon-192.png", scale=1.0)
    render_icon(512, OUT_DIR / "icon-512.png", scale=1.0)
    render_icon(512, OUT_DIR / "icon-512-maskable.png", scale=0.72)
    print(f"Generated PWA icons in {OUT_DIR}")


if __name__ == "__main__":
    main()
