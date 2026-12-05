from __future__ import annotations

import multiprocessing
import os
import resource
from concurrent.futures import ProcessPoolExecutor, TimeoutError as FutureTimeout
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

RASTER_EXTS = {"png", "jpg", "jpeg", "webp", "gif", "tif", "tiff", "bmp"}
MAX_RASTER_BYTES = 256 * 1024 * 1024
MAX_PIXELS = 40_000_000
SMALL_PX = 480
LARGE_PX = 1600
WORKER_MEM_BYTES = 512 * 1024 * 1024
WORKER_CPU_SECONDS = 15
PER_FILE_TIMEOUT = 20.0


def _worker_init() -> None:
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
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


def _render_raster_worker(src_path: str, small_dest: str, large_dest: str) -> tuple[int, int]:
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    if os.path.getsize(src_path) == 0 or os.path.getsize(src_path) > MAX_RASTER_BYTES:
        raise ValueError("file size outside preview bounds")
    with open(src_path, "rb") as fh:
        with Image.open(fh) as img:
            img.load()
            img = ImageOps.exif_transpose(img)
            w, h = img.size
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGBA" if "A" in img.getbands() else "RGB")

            large = img.copy()
            large.thumbnail((LARGE_PX, LARGE_PX), Image.Resampling.LANCZOS)
            _save_atomic_webp(large, Path(large_dest))

            small = large.copy()
            small.thumbnail((SMALL_PX, SMALL_PX), Image.Resampling.LANCZOS)
            _save_atomic_webp(small, Path(small_dest))
            return w, h


def generate_pending_previews(
    conn: Any,
    cache_dir: Path,
    workers: int = 2,
    root_id: int | None = None,
) -> dict[str, int]:
    where = "WHERE i.preview = 'pending' AND i.availability = 'present'"
    params: list[Any] = []
    if root_id is not None:
        where += " AND i.root_id = ?"
        params.append(root_id)

    rows = conn.execute(
        f"""
        SELECT i.id, i.ext, i.size, r.path AS root_path, i.rel_path
        FROM items i JOIN roots r ON r.id = i.root_id
        {where}
        """,
        params,
    ).fetchall()

    stats = {"ok": 0, "none": 0, "failed": 0}
    raster_jobs: list[tuple[str, str, Path, Path]] = []

    for row in rows:
        ext = row["ext"].lower()
        if ext not in RASTER_EXTS:
            conn.execute("UPDATE items SET preview = 'none', preview_w = NULL, preview_h = NULL WHERE id = ?", (row["id"],))
            stats["none"] += 1
            continue
        if row["size"] == 0 or row["size"] > MAX_RASTER_BYTES:
            conn.execute("UPDATE items SET preview = 'failed', preview_w = NULL, preview_h = NULL WHERE id = ?", (row["id"],))
            stats["failed"] += 1
            continue

        root_real = os.path.realpath(row["root_path"])
        src_path = os.path.join(root_real, row["rel_path"])
        if os.path.islink(src_path) or not os.path.realpath(src_path).startswith(root_real + os.sep):
            conn.execute("UPDATE items SET preview = 'failed' WHERE id = ?", (row["id"],))
            stats["failed"] += 1
            continue

        s_dest, l_dest = thumb_paths(cache_dir, row["id"])
        raster_jobs.append((row["id"], src_path, s_dest, l_dest))

    conn.commit()
    if not raster_jobs:
        return stats

    mp_ctx = multiprocessing.get_context("spawn")
    pool = ProcessPoolExecutor(max_workers=max(1, workers), mp_context=mp_ctx, initializer=_worker_init)
    try:
        for item_id, src_path, s_dest, l_dest in raster_jobs:
            try:
                fut = pool.submit(_render_raster_worker, src_path, str(s_dest), str(l_dest))
                w, h = fut.result(timeout=PER_FILE_TIMEOUT)
                conn.execute(
                    "UPDATE items SET preview = 'ok', preview_w = ?, preview_h = ? WHERE id = ?",
                    (w, h, item_id),
                )
                stats["ok"] += 1
            except BrokenProcessPool:
                conn.execute("UPDATE items SET preview = 'failed', preview_w = NULL, preview_h = NULL WHERE id = ?", (item_id,))
                stats["failed"] += 1
                pool.shutdown(wait=False, cancel_futures=True)
                pool = ProcessPoolExecutor(max_workers=max(1, workers), mp_context=mp_ctx, initializer=_worker_init)
            except (FutureTimeout, Exception):
                conn.execute("UPDATE items SET preview = 'failed', preview_w = NULL, preview_h = NULL WHERE id = ?", (item_id,))
                stats["failed"] += 1
        conn.commit()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    return stats
