from __future__ import annotations

import collections
import fnmatch
import hashlib
import json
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


def _hash_file_safe(root_real: str, rel_path: str) -> str | None:
    cur = Path(root_real)
    for part in Path(rel_path).parts:
        cur = cur / part
        if cur.is_symlink():
            return None
    real = Path(os.path.realpath(cur))
    root_p = Path(root_real)
    try:
        real.relative_to(root_p)
    except ValueError:
        return None
    try:
        with open(real, "rb") as fh:
            return hashlib.file_digest(fh, "sha256").hexdigest()
    except OSError:
        return None


def hash_missing_items(conn: sqlite3.Connection, root_id: int | None = None) -> int:
    """Compute SHA-256 once for present items missing a hash (read-only 'rb')."""
    where = "WHERE i.hash IS NULL AND i.availability = 'present'"
    params: list[Any] = []
    if root_id is not None:
        where += " AND i.root_id = ?"
        params.append(root_id)
    rows = conn.execute(
        f"""
        SELECT i.id, i.rel_path, r.path AS root_path
        FROM items i JOIN roots r ON r.id = i.root_id
        {where}
        """,
        params,
    ).fetchall()
    hashed = 0
    for idx, r in enumerate(rows, 1):
        root_real = os.path.realpath(r["root_path"])
        digest = _hash_file_safe(root_real, r["rel_path"])
        if digest:
            conn.execute("UPDATE items SET hash = ? WHERE id = ?", (digest, r["id"]))
            hashed += 1
        if idx % 25 == 0:
            conn.commit()
    if hashed:
        conn.commit()
    return hashed


def scan_root(
    conn: sqlite3.Connection,
    root_row: sqlite3.Row,
    excludes: list[str],
    cache_dir: Path,
    workers: int = 2,
    confirm_missing: bool = False,
    retry_failed: bool = False,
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
        return {"status": "unavailable", "seen": 0, "added": 0, "updated": 0, "missing": 0, "moved": 0}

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
        return {"status": "unavailable", "seen": 0, "added": 0, "updated": 0, "missing": 0, "moved": 0}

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
        return {"status": "unavailable", "seen": 0, "added": 0, "updated": 0, "missing": 0, "moved": 0}

    existing_by_path: dict[str, sqlite3.Row] = {
        r["rel_path"]: r
        for r in conn.execute(
            "SELECT id, rel_path, size, mtime_ns, hash, availability, review FROM items WHERE root_id = ?",
            (root_id,),
        )
    }

    seen_paths: set[str] = set()
    inaccessible_prefixes: list[str] = []
    errors: list[str] = []
    now = time.time()
    added = 0
    updated = 0
    moved = 0
    unchanged_ids: list[str] = []
    new_fts_ids: list[str] = []
    new_files: list[tuple[str, str, int, int, str]] = []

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
                new_files.append((rel_path, ext, st.st_size, st.st_mtime_ns, entry.name))

    if unchanged_ids:
        conn.executemany("UPDATE items SET last_seen = ? WHERE id = ?", [(now, iid) for iid in unchanged_ids])

    # Move reconciliation: hash new files only when an unseen item with a known hash has matching size.
    unseen_by_hash: dict[str, list[sqlite3.Row]] = collections.defaultdict(list)
    unseen_sizes: set[int] = set()
    for rel_path, prev in existing_by_path.items():
        if rel_path in seen_paths or any(rel_path.startswith(pref) for pref in inaccessible_prefixes):
            continue
        if prev["hash"] and prev["availability"] in ("present", "missing"):
            unseen_by_hash[prev["hash"]].append(prev)
            unseen_sizes.add(prev["size"])

    new_with_hash: dict[str, list[tuple[str, str, int, int, str]]] = collections.defaultdict(list)
    unmatched_new: list[tuple[str, str, int, int, str, str | None, str]] = []
    for nf in new_files:
        rel_path, ext, size, mtime_ns, name = nf
        if size in unseen_sizes:
            digest = _hash_file_safe(root_real, rel_path)
            if digest and digest in unseen_by_hash:
                new_with_hash[digest].append(nf)
                continue
            unmatched_new.append((rel_path, ext, size, mtime_ns, name, digest, ""))
        else:
            unmatched_new.append((rel_path, ext, size, mtime_ns, name, None, ""))

    reconciled_ids: set[str] = set()
    for digest, nfs in new_with_hash.items():
        cands = unseen_by_hash[digest]
        if len(nfs) == 1 and len(cands) == 1:
            # Confident 1-to-1 move: preserve UUID and all user metadata.
            rel_path, ext, _size, mtime_ns, _name = nfs[0]
            target = cands[0]
            conn.execute(
                """
                UPDATE items
                SET rel_path = ?, ext = ?, mtime_ns = ?, availability = 'present', last_seen = ?
                WHERE id = ?
                """,
                (rel_path, ext, mtime_ns, now, target["id"]),
            )
            new_fts_ids.append(target["id"])
            reconciled_ids.add(target["id"])
            moved += 1
        else:
            # Ambiguous match: never silently merge; create unreviewed items with move hints.
            hint = json.dumps([c["id"] for c in cands])
            for rel_path, ext, size, mtime_ns, name in nfs:
                unmatched_new.append((rel_path, ext, size, mtime_ns, name, digest, hint))

    for rel_path, ext, size, mtime_ns, name, digest, hint in unmatched_new:
        item_id = str(uuid.uuid4())
        kind, apps, title, tags = _classify_initial(rel_path, name, ext)
        conn.execute(
            """
            INSERT INTO items(
                id, root_id, rel_path, ext, size, mtime_ns, hash,
                kind, title, availability, preview, reconcile_hint, first_seen, last_seen
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', 'pending', ?, ?, ?)
            """,
            (item_id, root_id, rel_path, ext, size, mtime_ns, digest, kind, title, hint, now, now),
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

    for iid in new_fts_ids:
        db.sync_fts(conn, iid)

    # Mass-missing safety valve
    would_go_missing: list[sqlite3.Row] = []
    for rel_path, prev in existing_by_path.items():
        if rel_path in seen_paths or prev["id"] in reconciled_ids:
            continue
        if any(rel_path.startswith(pref) for pref in inaccessible_prefixes):
            conn.execute("UPDATE items SET availability = 'inaccessible' WHERE id = ?", (prev["id"],))
        else:
            would_go_missing.append(prev)

    present_missing = sum(1 for p in would_go_missing if p["availability"] == "present")
    threshold = max(50, int(0.25 * prev_present))
    safety_triggered = (not confirm_missing) and prev_present > 0 and present_missing > threshold

    missing_count = 0
    if not safety_triggered:
        for prev in would_go_missing:
            conn.execute("UPDATE items SET availability = 'missing' WHERE id = ?", (prev["id"],))
            missing_count += 1

    if retry_failed:
        conn.execute(
            "UPDATE items SET preview = 'pending' WHERE root_id = ? AND availability = 'present' AND preview = 'failed'",
            (root_id,),
        )
    conn.commit()
    preview_stats = generate_pending_previews(conn, cache_dir, workers=workers, root_id=root_id)
    hashed_count = hash_missing_items(conn, root_id=root_id)

    if safety_triggered:
        status = "needs_attention"
        err_msg = f"{present_missing} items not found (> {threshold} threshold); confirm to mark missing"
    else:
        status = "ok"
        err_msg = "; ".join(errors[:5]) if errors else None

    conn.execute(
        "UPDATE roots SET status = ?, scan_finished = ?, scan_error = ? WHERE id = ?",
        (status, time.time(), err_msg, root_id),
    )
    conn.commit()

    return {
        "status": status,
        "seen": len(seen_paths),
        "added": added,
        "updated": updated,
        "moved": moved,
        "missing": missing_count,
        "hashed": hashed_count,
        "previews": preview_stats,
        "errors": len(errors),
    }


def scan_all(
    conn: sqlite3.Connection,
    excludes: list[str],
    cache_dir: Path,
    workers: int = 2,
    confirm_missing_root_id: int | None = None,
    retry_failed: bool = False,
) -> list[dict[str, Any]]:
    roots = conn.execute("SELECT * FROM roots ORDER BY id").fetchall()
    return [
        scan_root(
            conn,
            r,
            excludes,
            cache_dir,
            workers=workers,
            confirm_missing=(r["id"] == confirm_missing_root_id),
            retry_failed=retry_failed,
        )
        for r in roots
    ]


def ingest_file(
    conn: sqlite3.Connection,
    *,
    root_id: int,
    fs_root: str | Path,
    rel_path: str,
    cache_dir: Path,
    workers: int = 2,
    tags: list[str] | None = None,
    group_id: str | None = None,
    notes: str = "",
) -> dict[str, Any]:
    """Immediately index a single newly written file, apply upload metadata, and generate its preview."""
    root_real = os.path.realpath(fs_root)
    rel_norm = rel_path.replace("\\", "/").strip("/")
    cur = Path(root_real)
    for part in Path(rel_norm).parts:
        cur = cur / part
        if cur.is_symlink():
            raise ValueError("Cannot ingest symlink")
    file_real = Path(os.path.realpath(cur))
    file_real.relative_to(Path(root_real))
    st = file_real.stat(follow_symlinks=False)

    filename = file_real.name
    ext = os.path.splitext(filename)[1].lower().lstrip(".")
    kind, apps, title, auto_tags = _classify_initial(rel_norm, filename, ext)
    digest = _hash_file_safe(root_real, rel_norm)
    now = time.time()

    existing = conn.execute(
        "SELECT id FROM items WHERE root_id = ? AND rel_path = ?",
        (root_id, rel_norm),
    ).fetchone()
    if existing:
        item_id = existing["id"]
        conn.execute(
            """
            UPDATE items
            SET ext = ?, size = ?, mtime_ns = ?, hash = ?, availability = 'present', preview = 'pending', last_seen = ?
            WHERE id = ?
            """,
            (ext, st.st_size, st.st_mtime_ns, digest, now, item_id),
        )
    else:
        item_id = str(uuid.uuid4())
        conn.execute(
            """
            INSERT INTO items(
                id, root_id, rel_path, ext, size, mtime_ns, hash,
                kind, title, notes, availability, preview, reconcile_hint, first_seen, last_seen
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', 'pending', '', ?, ?)
            """,
            (item_id, root_id, rel_norm, ext, st.st_size, st.st_mtime_ns, digest, kind, title, notes, now, now),
        )
        if apps:
            conn.executemany(
                "INSERT OR IGNORE INTO item_apps(item_id, app) VALUES (?, ?)",
                [(item_id, app) for app in apps],
            )

    if notes and existing:
        conn.execute("UPDATE items SET notes = ? WHERE id = ?", (notes, item_id))

    all_tags = list(auto_tags)
    for raw_tag in tags or []:
        if raw_tag and raw_tag.strip():
            all_tags.append(raw_tag.strip())
    for tag_name in all_tags:
        tid = db._ensure_tag(conn, tag_name)
        if tid is not None:
            conn.execute(
                "INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)",
                (item_id, tid),
            )

    if group_id:
        db.set_group_items(conn, group_id, [item_id])

    db.sync_fts(conn, item_id)
    conn.commit()
    generate_pending_previews(
        conn,
        cache_dir,
        workers=workers,
        item_ids=[item_id],
        path_overrides={item_id: root_real},
    )
    return db.get_item(conn, item_id)  # type: ignore[return-value]

