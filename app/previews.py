from __future__ import annotations

import io
import mmap
import multiprocessing
import os
import resource
import struct
import zipfile
from concurrent.futures import ProcessPoolExecutor, TimeoutError as FutureTimeout
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

import pypdfium2 as pdfium
from PIL import Image, ImageDraw, ImageFile, ImageFont, ImageOps

RASTER_EXTS = {"png", "jpg", "jpeg", "webp", "gif", "tif", "tiff", "bmp"}
PSD_EXTS = {"psd", "psdt"}
PDF_EXTS = {"pdf", "ai", "ait"}
FONT_EXTS = {"ttf", "otf", "woff"}
AFFINITY_EXTS = {"af", "afdesign", "afphoto", "afpub"}
PROCREATE_EXTS = {"procreate", "brush", "brushset"}
ARCHIVE_EXTS = {"zip"}
PREVIEW_EXTS = RASTER_EXTS | PSD_EXTS | PDF_EXTS | FONT_EXTS | AFFINITY_EXTS | PROCREATE_EXTS | ARCHIVE_EXTS

MAX_SOURCE_BYTES = 1024 * 1024 * 1024
# Pillow raises DecompressionBombError at 2 * MAX_PIXELS (350 MP): covers real print/texture assets up to ~315 MP while rejecting 400 MP+ bombs.
MAX_PIXELS = 175_000_000
MAX_ZIP_MEMBERS = 1000
MAX_ZIP_MEMBER_BYTES = 25 * 1024 * 1024
MAX_ZIP_RATIO = 100
MAX_EMBEDDED_PNG_BYTES = 32 * 1024 * 1024

SMALL_PX = 480
LARGE_PX = 1600
WORKER_MEM_BYTES = 1536 * 1024 * 1024
WORKER_CPU_SECONDS = 30
PER_FILE_TIMEOUT = 45.0

AFFINITY_MAGIC = b"\x00\xffKA"
PNG_SIG = b"\x89PNG\r\n\x1a\n"
PNG_IEND_FULL = b"\x00\x00\x00\x00IEND\xaeB\x60\x82"


class NoPreviewError(Exception):
    """Raised when a valid file simply contains no extractable preview."""


def _worker_init() -> None:
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    ImageFile.LOAD_TRUNCATED_IMAGES = True
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (WORKER_CPU_SECONDS, WORKER_CPU_SECONDS))
    except (OSError, ValueError):
        pass
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        limit = WORKER_MEM_BYTES if hard == resource.RLIM_INFINITY else min(WORKER_MEM_BYTES, hard)
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    except (OSError, ValueError):
        pass


def thumb_paths(cache_dir: Path, item_id: str) -> tuple[Path, Path]:
    sub = cache_dir / item_id[:2]
    return sub / f"{item_id}-s.webp", sub / f"{item_id}-l.webp"


def _save_atomic_webp(im: Image.Image, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{dest.name}.{os.getpid()}.tmp")
    try:
        im.save(tmp, format="WEBP", quality=82, method=4)
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def _write_thumbnails(img: Image.Image, small_dest: Path, large_dest: Path) -> tuple[int, int]:
    w, h = img.size
    # Downscale in-place before mode conversion/copying to cut peak RAM on 100-315 MP canvases.
    img.thumbnail((LARGE_PX, LARGE_PX), Image.Resampling.LANCZOS)
    if img.mode.startswith("I;16"):
        img = img.convert("I")
    if img.mode == "I":
        img = img.point(lambda v: v * (1.0 / 256.0)).convert("L")
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGBA" if "A" in img.getbands() else "RGB")

    _save_atomic_webp(img, large_dest)
    small = img.copy()
    small.thumbnail((SMALL_PX, SMALL_PX), Image.Resampling.LANCZOS)
    _save_atomic_webp(small, small_dest)
    return w, h


def _decode_raster_bytes(data: bytes) -> Image.Image:
    with Image.open(io.BytesIO(data)) as im:
        im.load()
        ImageOps.exif_transpose(im, in_place=True)
        return im


def _open_raster(src_path: str) -> Image.Image:
    with open(src_path, "rb") as fh:
        with Image.open(fh) as img:
            img.load()
            ImageOps.exif_transpose(img, in_place=True)
            return img


def _open_pdf_or_ai(src_path: str, ext: str) -> Image.Image:
    with open(src_path, "rb") as fh:
        head = fh.read(1024)
    if ext in {"ai", "ait"} and b"%PDF-" not in head:
        raise NoPreviewError("Illustrator file saved without PDF compatibility")
    doc = pdfium.PdfDocument(src_path)
    try:
        if len(doc) == 0:
            raise NoPreviewError("Empty PDF")
        page = doc[0]
        pw, ph = page.get_size()
        scale = min(3.0, max(0.5, LARGE_PX / max(1.0, pw, ph)))
        bmp = page.render(scale=scale)
        return bmp.to_pil().convert("RGB")
    finally:
        doc.close()


def _open_font(src_path: str) -> Image.Image:
    font_big = ImageFont.truetype(src_path, size=240)
    font_sub = ImageFont.truetype(src_path, size=44)
    family, style = font_big.getname()
    label = f"{family} — {style}".strip(" —") if style else (family or Path(src_path).stem)

    im = Image.new("RGB", (960, 720), (30, 30, 34))
    d = ImageDraw.Draw(im)
    d.rectangle((28, 28, 932, 692), outline=(63, 63, 70), width=2)
    d.line((64, 520, 896, 520), fill=(245, 158, 11), width=3)

    sample = "Aa"
    bbox = d.textbbox((0, 0), sample, font=font_big)
    if bbox[2] - bbox[0] <= 2:
        sample = Path(src_path).stem[:6]
    d.text((480, 260), sample, fill=(244, 244, 245), font=font_big, anchor="mm")
    d.text((480, 440), "Aa Bb Cc 0123456789", fill=(161, 161, 170), font=font_sub, anchor="mm")
    try:
        ui_font = ImageFont.load_default(size=28)
    except TypeError:
        ui_font = ImageFont.load_default()
    d.text((480, 606), label[:44], fill=(228, 228, 231), font=ui_font, anchor="mm")
    return im


def _open_affinity(src_path: str) -> Image.Image:
    """Port of Asset-Hoard/afphoto: locate largest uncompressed embedded PNG via mmap."""
    size = os.path.getsize(src_path)
    if size < 32:
        raise NoPreviewError("No embedded PNG preview")
    with open(src_path, "rb") as fh:
        with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            if mm[:4] != AFFINITY_MAGIC:
                raise NoPreviewError("Missing Affinity magic")
            best_area = 0
            best_slice: tuple[int, int] | None = None
            pos = 0
            while True:
                idx = mm.find(PNG_SIG, pos)
                if idx == -1:
                    break
                pos = idx + len(PNG_SIG)
                if idx + 24 > size or mm[idx + 12 : idx + 16] != b"IHDR":
                    continue
                w, h = struct.unpack(">II", mm[idx + 16 : idx + 24])
                end_idx = mm.find(PNG_IEND_FULL, pos, min(size, idx + MAX_EMBEDDED_PNG_BYTES))
                if end_idx == -1:
                    continue
                end = end_idx + len(PNG_IEND_FULL)
                area = w * h
                if w > 0 and h > 0 and area <= MAX_PIXELS and area > best_area:
                    best_area = area
                    best_slice = (idx, end)
            if not best_slice:
                raise NoPreviewError("No embedded PNG preview")
            raw_png = bytes(mm[best_slice[0] : best_slice[1]])
    return _decode_raster_bytes(raw_png)


def _safe_zip_member_bytes(z: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes | None:
    if info.is_dir() or info.file_size <= 0 or info.file_size > MAX_ZIP_MEMBER_BYTES:
        return None
    if info.compress_size > 0 and (info.file_size / info.compress_size) > MAX_ZIP_RATIO:
        return None
    with z.open(info, "r") as member:
        data = member.read(MAX_ZIP_MEMBER_BYTES + 1)
    if len(data) > MAX_ZIP_MEMBER_BYTES:
        return None
    return data


def _open_procreate(src_path: str, ext: str) -> Image.Image:
    with zipfile.ZipFile(src_path, "r") as z:
        infos = z.infolist()[:MAX_ZIP_MEMBERS]
        by_lower = {i.filename.lower(): i for i in infos if not i.is_dir() and "__macosx" not in i.filename.lower()}
        if ext == "brushset":
            thumbs = [
                info
                for name, info in sorted(by_lower.items())
                if name.endswith("quicklook/thumbnail.png") or name.endswith("quicklook/thumbnail.jpg")
            ][:4]
            if not thumbs:
                raise NoPreviewError("No brushset thumbnails")
            decoded: list[Image.Image] = []
            for info in thumbs:
                raw = _safe_zip_member_bytes(z, info)
                if raw:
                    decoded.append(_decode_raster_bytes(raw))
            if not decoded:
                raise NoPreviewError("No readable brushset thumbnails")
            if len(decoded) == 1:
                return decoded[0]
            sheet = Image.new("RGB", (960, 720), (24, 24, 27))
            slots = [(24, 24), (492, 24), (24, 372), (492, 372)]
            for idx, tile in enumerate(decoded[:4]):
                tile.thumbnail((444, 324), Image.Resampling.LANCZOS)
                rgb = tile.convert("RGB")
                sx, sy = slots[idx]
                ox = sx + (444 - rgb.width) // 2
                oy = sy + (324 - rgb.height) // 2
                sheet.paste(rgb, (ox, oy))
            return sheet

        for cand in ("quicklook/thumbnail.png", "quicklook/thumbnail.jpg", "shape.png", "grain.png"):
            info = by_lower.get(cand)
            if info:
                raw = _safe_zip_member_bytes(z, info)
                if raw:
                    return _decode_raster_bytes(raw)
    raise NoPreviewError("No embedded Procreate thumbnail")


def _open_zip_cover(src_path: str) -> Image.Image:
    cover_keywords = ("cover", "preview", "thumb", "promo", "banner", "poster", "sheet", "sample")
    with zipfile.ZipFile(src_path, "r") as z:
        infos = z.infolist()[:MAX_ZIP_MEMBERS]
        candidates: list[tuple[int, int, zipfile.ZipInfo]] = []
        for info in infos:
            low = info.filename.lower()
            if info.is_dir() or "__macosx" in low or os.path.basename(low).startswith("._"):
                continue
            ext = os.path.splitext(low)[1].lstrip(".")
            if ext not in {"png", "jpg", "jpeg", "webp", "gif"}:
                continue
            if info.file_size <= 0 or info.file_size > MAX_ZIP_MEMBER_BYTES:
                continue
            if info.compress_size > 0 and (info.file_size / info.compress_size) > MAX_ZIP_RATIO:
                continue
            prio = 1 if any(k in low for k in cover_keywords) else 0
            candidates.append((prio, info.file_size, info))
        candidates.sort(key=lambda t: (t[0], t[1]), reverse=True)
        for _prio, _sz, info in candidates[:3]:
            raw = _safe_zip_member_bytes(z, info)
            if raw:
                try:
                    return _decode_raster_bytes(raw)
                except Exception:
                    continue
    raise NoPreviewError("No safe preview image inside ZIP")


def list_zip_members(src_path: Path, limit: int = 200) -> tuple[list[dict[str, Any]], int]:
    """Read only the ZIP central directory without extracting any file."""
    # shortcut: central-directory listing capped at 200 entries in Inspector; paginate if larger packs need browsing
    with zipfile.ZipFile(src_path, "r") as z:
        infos = [i for i in z.infolist() if "__MACOSX" not in i.filename]
        members = [
            {"name": i.filename, "size": i.file_size, "is_dir": i.is_dir()}
            for i in infos[:limit]
        ]
        return members, len(infos)


def _render_preview_worker(src_path: str, ext: str, small_dest: str, large_dest: str) -> tuple[str, int | None, int | None]:
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    size = os.path.getsize(src_path)
    if size == 0:
        raise ValueError("Empty file")
    # Multi-GB ZIPs are safe because ZipFile reads only the central directory + 1 small cover entry.
    if ext != "zip" and size > MAX_SOURCE_BYTES:
        raise ValueError("File exceeds preview size cap")

    try:
        if ext in RASTER_EXTS or ext in PSD_EXTS:
            img = _open_raster(src_path)
        elif ext in PDF_EXTS:
            img = _open_pdf_or_ai(src_path, ext)
        elif ext in FONT_EXTS:
            img = _open_font(src_path)
        elif ext in AFFINITY_EXTS:
            img = _open_affinity(src_path)
        elif ext in PROCREATE_EXTS:
            img = _open_procreate(src_path, ext)
        elif ext in ARCHIVE_EXTS:
            img = _open_zip_cover(src_path)
        else:
            return "none", None, None
    except NoPreviewError:
        return "none", None, None

    w, h = _write_thumbnails(img, Path(small_dest), Path(large_dest))
    return "ok", w, h


def generate_pending_previews(
    conn: Any,
    cache_dir: Path,
    workers: int = 2,
    root_id: int | None = None,
    item_ids: list[str] | None = None,
    path_overrides: dict[str, str] | None = None,
) -> dict[str, int]:
    where = "WHERE i.preview = 'pending' AND i.availability = 'present'"
    params: list[Any] = []
    if root_id is not None:
        where += " AND i.root_id = ?"
        params.append(root_id)
    if item_ids is not None:
        if not item_ids:
            return {"ok": 0, "none": 0, "failed": 0}
        ph = ",".join("?" * len(item_ids))
        where += f" AND i.id IN ({ph})"
        params.extend(item_ids)

    rows = conn.execute(
        f"""
        SELECT i.id, i.ext, i.size, r.path AS root_path, i.rel_path
        FROM items i JOIN roots r ON r.id = i.root_id
        {where}
        """,
        params,
    ).fetchall()

    stats = {"ok": 0, "none": 0, "failed": 0}
    jobs: list[tuple[str, str, str, Path, Path]] = []
    overrides = path_overrides or {}

    for row in rows:
        ext = row["ext"].lower()
        if ext not in PREVIEW_EXTS:
            conn.execute("UPDATE items SET preview = 'none', preview_w = NULL, preview_h = NULL WHERE id = ?", (row["id"],))
            stats["none"] += 1
            continue
        if row["size"] == 0 or (ext != "zip" and row["size"] > MAX_SOURCE_BYTES):
            conn.execute("UPDATE items SET preview = 'failed', preview_w = NULL, preview_h = NULL WHERE id = ?", (row["id"],))
            stats["failed"] += 1
            continue

        override_root = overrides.get(row["id"])
        root_real = os.path.realpath(override_root if override_root else row["root_path"])
        src_path = os.path.join(root_real, row["rel_path"])
        if os.path.islink(src_path) or not os.path.realpath(src_path).startswith(root_real + os.sep):
            conn.execute("UPDATE items SET preview = 'failed' WHERE id = ?", (row["id"],))
            stats["failed"] += 1
            continue

        s_dest, l_dest = thumb_paths(cache_dir, row["id"])
        jobs.append((row["id"], ext, src_path, s_dest, l_dest))

    conn.commit()
    if not jobs:
        return stats

    mp_ctx = multiprocessing.get_context("spawn")
    max_w = max(1, workers)
    pool = ProcessPoolExecutor(max_workers=max_w, mp_context=mp_ctx, initializer=_worker_init)

    def _record(item_id: str, status: str, w: int | None = None, h: int | None = None) -> None:
        conn.execute("UPDATE items SET preview = ?, preview_w = ?, preview_h = ? WHERE id = ?", (status, w, h, item_id))
        stats[status] += 1

    since_commit = 0
    try:
        for i in range(0, len(jobs), max_w):
            chunk = jobs[i : i + max_w]
            futs = [(job, pool.submit(_render_preview_worker, job[2], job[1], str(job[3]), str(job[4]))) for job in chunk]
            for idx, (job, fut) in enumerate(futs):
                try:
                    _record(job[0], *fut.result(timeout=PER_FILE_TIMEOUT))
                except BrokenProcessPool:
                    pool.shutdown(wait=False, cancel_futures=True)
                    pool = ProcessPoolExecutor(max_workers=max_w, mp_context=mp_ctx, initializer=_worker_init)
                    for rem in chunk[idx:]:
                        try:
                            rfut = pool.submit(_render_preview_worker, rem[2], rem[1], str(rem[3]), str(rem[4]))
                            _record(rem[0], *rfut.result(timeout=PER_FILE_TIMEOUT))
                        except BrokenProcessPool:
                            _record(rem[0], "failed")
                            pool.shutdown(wait=False, cancel_futures=True)
                            pool = ProcessPoolExecutor(max_workers=max_w, mp_context=mp_ctx, initializer=_worker_init)
                        except (FutureTimeout, Exception):
                            _record(rem[0], "failed")
                    break
                except (FutureTimeout, Exception):
                    _record(job[0], "failed")
            since_commit += len(chunk)
            if since_commit >= 25:
                conn.commit()
                since_commit = 0
        conn.commit()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    return stats
