from __future__ import annotations

import fnmatch
import os
import re
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any

from . import db
from .previews import generate_pending_previews

DEFAULT_EXCLUDES = [
    "@eaDir", "#recycle", "#snapshot", ".git", "node_modules", "__MACOSX",
    ".DS_Store", "._*", "Thumbs.db", "desktop.ini", "*~lock~",
]


def _is_excluded(name: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatch(name, pat) for pat in patterns)


KEYWORD_TAGS: list[tuple[tuple[str, ...], str]] = [
    (("halftone",), "halftone"),
    (("distress", "grunge", "grain", "paper", "texture"), "texture"),
    (("distress",), "distressed"),
    (("vintage", "retro"), "vintage"),
    (("logo", "crest", "badge", "emblem", "monogram"), "logo"),
    (("mockup",), "mockup"),
    (("cricut", "cut"), "cricut"),
    (("screenprint", "plastisol", "dtf", "print"), "print"),
    (("merch", "tee", "shirt", "apparel"), "merch"),
    (("brush", "stipple"), "brush"),
    (("template",), "template"),
    (("license", "ofl"), "license"),
]


def _classify_initial(rel_path: str, filename: str, ext: str) -> tuple[str, list[str], str, list[str]]:
    """Deterministic Level-1 + Level-2 metadata. Applied only to unreviewed items."""
    stem = os.path.splitext(filename)[0]
    title = stem.replace("_", " ").strip() if ("_" in stem and " " not in stem) else stem
    title = title or filename
    lower = f"{rel_path}/{filename}".lower()
    tokens = set(re.split(r"[^a-z0-9]+", lower))

    tags = sorted({tag for kws, tag in KEYWORD_TAGS if any(k in tokens or k in lower for k in kws)})

    if ext in {"af"}:
        return "source", ["Affinity Designer", "Affinity Photo", "Affinity Publisher"], title, tags
    if ext in {"afdesign"}:
        return "source", ["Affinity Designer"], title, tags
    if ext in {"afphoto"}:
        return "source", ["Affinity Photo"], title, tags
    if ext in {"afpub"}:
        return "source", ["Affinity Publisher"], title, tags
    if ext in {"afbrushes", "afmacro", "afmacros"}:
        return "brush" if ext == "afbrushes" else "script", ["Affinity Designer", "Affinity Photo"], title, tags
    if ext in {"procreate"}:
        return "source", ["Procreate"], title, tags
    if ext in {"brush", "brushset"}:
        return "brush", ["Procreate"], title, tags
    if ext in {"sut"}:
        return "brush", ["Clip Studio Paint"], title, tags
    if ext in {"abr"}:
        return "brush", ["Photoshop"], title, tags
    if ext in {"atn", "pat", "acb", "grd", "csf"}:
        return "other", ["Photoshop"], title, tags
    if ext in {"psd", "psb", "psdt"}:
        return "source", ["Photoshop", "Affinity Photo"], title, tags
    if ext in {"ai", "ait"}:
        return "vector", ["Illustrator", "Affinity Designer"], title, tags
    if ext in {"svg", "eps", "cdr"}:
        return "vector", ["Affinity Designer", "Illustrator", "Cricut"], title, tags
    if ext in {"otf", "ttf", "woff", "woff2"}:
        return "font", [], title, tags
    if ext in {"pdf"}:
        return "document", [], title, tags
    if ext in {"zip", "rar", "7z"}:
        return "archive", [], title, tags
    if ext in {"py", "js", "ts", "sh", "jsx"}:
        return "script", [], title, tags
    if ext in {"png", "jpg", "jpeg", "webp", "gif", "tif", "tiff", "bmp", "heic", "jxl"}:
        if any(k in lower for k in ("texture", "halftone", "distress", "grain", "paper", "grunge")):
            return "texture", [], title, tags
        if "mockup" in lower:
            return "mockup", [], title, tags
        if "screenshot" in lower:
            return "screenshot", [], title, tags
        if any(k in lower for k in ("reference", "inspo", "inspiration", "idea")):
            return "reference", [], title, tags
        return "image", [], title, tags
    return "other", [], title, tags


def scan_root(
    conn: sqlite3.Connection,
    root_row: sqlite3.Row,
    excludes: list[str],
    cache_dir: Path,
    workers: int = 2,
) -> dict[str, Any]:
    root_id = root_row["id"]
    started = time.time()
    conn.execute(
        "UPDATE roots SET status = 'scanning', scan_started = ?, scan_error = NULL WHERE id = ?",
        (started, root_id),
    )
    conn.commit()

    raw_path = root_row["path"]
    if not os.path.isdir(raw_path):
        conn.execute(
            "UPDATE roots SET status = 'unavailable', scan_finished = ?, scan_error = ? WHERE id = ?",
            (time.time(), "Root directory not found or not mounted", root_id),
        )
        conn.execute("UPDATE items SET availability = 'inaccessible' WHERE root_id = ?", (root_id,))
        conn.commit()
        return {"status": "unavailable", "seen": 0, "added": 0, "updated": 0, "missing": 0}

    root_real = os.path.realpath(raw_path)
    try:
        with os.scandir(root_real) as it:
            top_entries = list(it)
    except OSError as exc:
        conn.execute(
            "UPDATE roots SET status = 'unavailable', scan_finished = ?, scan_error = ? WHERE id = ?",
            (time.time(), str(exc), root_id),
        )
        conn.execute("UPDATE items SET availability = 'inaccessible' WHERE root_id = ?", (root_id,))
        conn.commit()
        return {"status": "unavailable", "seen": 0, "added": 0, "updated": 0, "missing": 0}

    prev_present = conn.execute(
        "SELECT COUNT(*) FROM items WHERE root_id = ? AND availability = 'present'",
        (root_id,),
    ).fetchone()[0]
    if len(top_entries) == 0 and prev_present > 0:
        conn.execute(
            "UPDATE roots SET status = 'unavailable', scan_finished = ?, scan_error = ? WHERE id = ?",
            (time.time(), "Root directory is empty while items exist in catalog (possible unmounted share)", root_id),
        )
        conn.execute("UPDATE items SET availability = 'inaccessible' WHERE root_id = ?", (root_id,))
        conn.commit()
        return {"status": "unavailable", "seen": 0, "added": 0, "updated": 0, "missing": 0}

    existing_by_path: dict[str, sqlite3.Row] = {
        r["rel_path"]: r
        for r in conn.execute(
            "SELECT id, rel_path, size, mtime_ns, availability, review FROM items WHERE root_id = ?",
            (root_id,),
        )
    }

    seen_paths: set[str] = set()
    inaccessible_prefixes: list[str] = []
    errors: list[str] = []
    now = time.time()
    added = 0
    updated = 0
    unchanged_ids: list[str] = []
    new_fts_ids: list[str] = []

    stack: list[str] = [root_real]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                entries = list(it)
        except OSError as exc:
            rel_dir = os.path.relpath(current, root_real).replace(os.sep, "/")
            if rel_dir != ".":
                inaccessible_prefixes.append(rel_dir + "/")
            errors.append(str(exc))
            continue

        for entry in entries:
            if entry.is_symlink() or _is_excluded(entry.name, excludes):
                continue
            entry_real = os.path.realpath(entry.path)
            if entry_real != root_real and not entry_real.startswith(root_real + os.sep):
                continue

            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                is_file = entry.is_file(follow_symlinks=False)
            except OSError as exc:
                errors.append(str(exc))
                continue

            if is_dir:
                stack.append(entry.path)
                continue
            if not is_file:
                continue

            try:
                st = entry.stat(follow_symlinks=False)
            except OSError as exc:
                errors.append(str(exc))
                continue

            rel_path = os.path.relpath(entry.path, root_real).replace(os.sep, "/")
            seen_paths.add(rel_path)
            ext = os.path.splitext(entry.name)[1].lower().lstrip(".")

            prev = existing_by_path.get(rel_path)
            if prev is not None:
                if prev["size"] == st.st_size and prev["mtime_ns"] == st.st_mtime_ns and prev["availability"] == "present":
                    unchanged_ids.append(prev["id"])
                else:
                    changed_facts = prev["size"] != st.st_size or prev["mtime_ns"] != st.st_mtime_ns
                    if changed_facts:
                        conn.execute(
                            """
                            UPDATE items
                            SET ext = ?, size = ?, mtime_ns = ?, hash = NULL,
                                availability = 'present', preview = 'pending', last_seen = ?
                            WHERE id = ?
                            """,
                            (ext, st.st_size, st.st_mtime_ns, now, prev["id"]),
                        )
                    else:
                        conn.execute(
                            "UPDATE items SET availability = 'present', last_seen = ? WHERE id = ?",
                            (now, prev["id"]),
                        )
                    updated += 1
            else:
                item_id = str(uuid.uuid4())
                kind, apps, title, tags = _classify_initial(rel_path, entry.name, ext)
                conn.execute(
                    """
                    INSERT INTO items(
                        id, root_id, rel_path, ext, size, mtime_ns,
                        kind, title, availability, preview, first_seen, last_seen
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'present', 'pending', ?, ?)
                    """,
                    (item_id, root_id, rel_path, ext, st.st_size, st.st_mtime_ns, kind, title, now, now),
                )
                if apps:
                    conn.executemany(
                        "INSERT OR IGNORE INTO item_apps(item_id, app) VALUES (?, ?)",
                        [(item_id, app) for app in apps],
                    )
                for tag_name in tags:
                    tid = db._ensure_tag(conn, tag_name)
                    if tid is not None:
                        conn.execute(
                            "INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)",
                            (item_id, tid),
                        )
                new_fts_ids.append(item_id)
                added += 1

    if unchanged_ids:
        conn.executemany("UPDATE items SET last_seen = ? WHERE id = ?", [(now, iid) for iid in unchanged_ids])

    for iid in new_fts_ids:
        db.sync_fts(conn, iid)

    missing_count = 0
    for rel_path, prev in existing_by_path.items():
        if rel_path in seen_paths:
            continue
        if any(rel_path.startswith(pref) for pref in inaccessible_prefixes):
            conn.execute("UPDATE items SET availability = 'inaccessible' WHERE id = ?", (prev["id"],))
        else:
            conn.execute("UPDATE items SET availability = 'missing' WHERE id = ?", (prev["id"],))
            missing_count += 1

    conn.commit()
    preview_stats = generate_pending_previews(conn, cache_dir, workers=workers, root_id=root_id)

    err_msg = "; ".join(errors[:5]) if errors else None
    conn.execute(
        "UPDATE roots SET status = 'ok', scan_finished = ?, scan_error = ? WHERE id = ?",
        (time.time(), err_msg, root_id),
    )
    conn.commit()

    return {
        "status": "ok",
        "seen": len(seen_paths),
        "added": added,
        "updated": updated,
        "missing": missing_count,
        "previews": preview_stats,
        "errors": len(errors),
    }


def scan_all(
    conn: sqlite3.Connection,
    excludes: list[str],
    cache_dir: Path,
    workers: int = 2,
) -> list[dict[str, Any]]:
    roots = conn.execute("SELECT * FROM roots ORDER BY id").fetchall()
    return [scan_root(conn, r, excludes, cache_dir, workers=workers) for r in roots]
