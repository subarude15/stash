from __future__ import annotations

import collections
import os
import sqlite3
from typing import Any, Iterable

_PREFERRED_TOP_FOLDERS = {"01_assets", "00_active"}
_DOWNLOADISH_SEGMENTS = {
    "downloads",
    "download",
    "unsorted",
    "inbox",
    "tmp",
    "temp",
    "misc",
    "new folder",
}
_TRIVIAL_DOC_KEYWORDS = ("license", "licence", "readme", "read me", "read_me")
_TRIVIAL_MAX_BYTES = 16 * 1024


def _path_tier(rel_path: str, loose_folders: Iterable[str] = ()) -> int:
    norm = (rel_path or "").replace("\\", "/").strip("/")
    if not norm or "/" not in norm:
        return 0
    segs = [s.lower() for s in norm.split("/") if s]
    if not segs:
        return 0
    if segs[0] in _PREFERRED_TOP_FOLDERS:
        return 2
    parent = "/".join(segs[:-1])
    loose_norm = {str(lf).strip().replace("\\", "/").strip("/").lower() for lf in loose_folders} - _PREFERRED_TOP_FOLDERS
    if parent in loose_norm or any(seg in _DOWNLOADISH_SEGMENTS for seg in segs[:-1]):
        return 0
    return 1


def _keep_sort_key(item: dict[str, Any], loose_folders: Iterable[str] = ()) -> tuple[Any, ...]:
    fav = 1 if item.get("favorite") else 0
    tags = item.get("tags") or []
    groups = item.get("groups") or []
    reviewed = 1 if item.get("review") == "reviewed" else 0
    has_notes = 1 if (item.get("notes") or "").strip() else 0
    meta_score = len(tags) + len(groups) + (2 * reviewed) + has_notes
    tier = _path_tier(str(item.get("rel_path") or ""), loose_folders)
    mtime_ns = int(item.get("mtime_ns") or 0)
    age_ns = mtime_ns if mtime_ns > 0 else int(float(item.get("first_seen") or 0.0) * 1_000_000_000)
    return (
        -fav,
        -meta_score,
        -reviewed,
        -len(tags),
        -tier,
        age_ns,
        str(item.get("rel_path") or "").lower(),
    )


def suggest_keep_item(items: list[dict[str, Any]], loose_folders: Iterable[str] = ()) -> dict[str, Any]:
    return min(items, key=lambda it: _keep_sort_key(it, loose_folders))


def _is_trivial_group(items: list[dict[str, Any]], copy_size: int) -> bool:
    if copy_size <= 0:
        return True
    if copy_size <= _TRIVIAL_MAX_BYTES:
        for it in items:
            ext = str(it.get("ext") or "").lower()
            name = os.path.basename(str(it.get("rel_path") or "")).lower()
            if ext == "url":
                return True
            if ext == "txt" and any(kw in name for kw in _TRIVIAL_DOC_KEYWORDS):
                return True
    return False


def find_duplicate_groups(
    conn: sqlite3.Connection,
    *,
    root_id: int | None = None,
    trash_dir: str = "_Stash_Trash",
    loose_folders: Iterable[str] = (),
    hydrate_items_fn: Any = None,
) -> dict[str, Any]:
    td = (trash_dir or "_Stash_Trash").strip().replace("\\", "/").strip("/")
    where = "WHERE i.availability = 'present' AND i.hash IS NOT NULL AND i.hash != ''"
    params: list[Any] = []
    if td:
        where += " AND NOT (i.rel_path = ? OR i.rel_path LIKE ?)"
        params.extend([td, f"{td}/%"])
    if root_id is not None:
        where += " AND i.root_id = ?"
        params.append(root_id)

    rows = conn.execute(
        f"""
        SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
        FROM items i JOIN roots r ON r.id = i.root_id
        {where}
        ORDER BY i.hash, i.rel_path ASC
        """,
        params,
    ).fetchall()

    by_hash: dict[str, list[sqlite3.Row]] = collections.defaultdict(list)
    for r in rows:
        by_hash[r["hash"]].append(r)

    dup_hashes = [(h, grp) for h, grp in by_hash.items() if len(grp) >= 2]
    all_dup_rows = [r for _h, grp in dup_hashes for r in grp]
    if hydrate_items_fn and all_dup_rows:
        hydrated_all = hydrate_items_fn(conn, all_dup_rows)
        hydrated_by_id = {it["id"]: it for it in hydrated_all}
    else:
        hydrated_by_id = {r["id"]: dict(r) for r in all_dup_rows}

    groups_out: list[dict[str, Any]] = []
    total_reclaimable = 0
    total_redundant_count = 0

    for h, grp_rows in dup_hashes:
        items = [hydrated_by_id[r["id"]] for r in grp_rows if r["id"] in hydrated_by_id]
        if len(items) < 2:
            continue
        sorted_items = sorted(items, key=lambda it: _keep_sort_key(it, loose_folders))
        keep = sorted_items[0]
        copy_size = int(keep.get("size") or 0)
        reclaimable = sum(int(it.get("size") or 0) for it in sorted_items[1:])
        trivial = _is_trivial_group(sorted_items, copy_size)

        total_reclaimable += reclaimable
        total_redundant_count += len(sorted_items) - 1
        groups_out.append(
            {
                "hash": h,
                "count": len(sorted_items),
                "copy_size": copy_size,
                "reclaimable_bytes": reclaimable,
                "is_trivial": trivial,
                "suggested_keep_id": keep["id"],
                "items": sorted_items,
            }
        )

    groups_out.sort(key=lambda g: (1 if g["is_trivial"] else 0, -g["reclaimable_bytes"], -g["count"], g["hash"]))

    return {
        "groups": groups_out,
        "group_count": len(groups_out),
        "total_reclaimable_bytes": total_reclaimable,
        "total_redundant_count": total_redundant_count,
    }
