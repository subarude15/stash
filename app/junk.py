from __future__ import annotations

import collections
import os
import sqlite3
from typing import Any

DEFAULT_JUNK_PATTERNS = [
    "telegram",
    "all4designer",
    "IMPORTANT[",
    "WARNING [",
    "License[",
]

_RECURRING_DOC_KEYWORDS = ("license", "licence", "readme", "read me", "read_me")


def _parent_folder(rel_path: str) -> str:
    idx = rel_path.rfind("/")
    return rel_path[:idx] if idx > 0 else ""


def find_junk_candidates(
    conn: sqlite3.Connection,
    patterns: list[str] | tuple[str, ...],
    *,
    root_id: int | None = None,
    dismissed_keys: set[str] | None = None,
    hydrate_items_fn: Any = None,
) -> dict[str, Any]:
    where = "WHERE i.availability = 'present'"
    params: list[Any] = []
    if root_id is not None:
        where += " AND i.root_id = ?"
        params.append(root_id)

    rows = conn.execute(
        f"""
        SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
        FROM items i JOIN roots r ON r.id = i.root_id
        {where}
        ORDER BY i.rel_path ASC
        """,
        params,
    ).fetchall()

    dismissed = dismissed_keys or set()
    clean_patterns = [p.strip() for p in patterns if p and p.strip()]

    groups_meta: dict[str, dict[str, Any]] = {}
    claimed_ids: set[str] = set()

    def _add_to_group(key: str, label: str, reason: str, row: sqlite3.Row) -> None:
        if key in dismissed:
            claimed_ids.add(row["id"])
            return
        g = groups_meta.get(key)
        if g is None:
            g = {
                "key": key,
                "label": label,
                "reason": reason,
                "rows": [],
                "total_size": 0,
            }
            groups_meta[key] = g
        g["rows"].append(row)
        g["total_size"] += int(row["size"] or 0)
        claimed_ids.add(row["id"])

    # 1. Configured filename patterns (e.g. telegram, all4designer, IMPORTANT[, WARNING [, License[)
    for row in rows:
        name = os.path.basename(row["rel_path"])
        low_name = name.lower()
        for pat in clean_patterns:
            if pat.lower() in low_name:
                key = f"pattern:{pat.lower()}"
                _add_to_group(key, f'Matches "{pat}"', f'Filename contains "{pat}"', row)
                break

    # 2. Zero-byte files
    for row in rows:
        if row["id"] in claimed_ids:
            continue
        if int(row["size"] or 0) == 0:
            _add_to_group("zero_bytes", "Zero-byte empty files (0 B)", "Empty 0-byte file", row)

    # 3. Recurring .url files & .txt license/readme files across 2+ folders
    doc_buckets: dict[str, list[sqlite3.Row]] = collections.defaultdict(list)
    for row in rows:
        if row["id"] in claimed_ids:
            continue
        ext = (row["ext"] or "").lower()
        name = os.path.basename(row["rel_path"]).lower()
        is_url = ext == "url"
        is_doc_txt = ext == "txt" and any(kw in name for kw in _RECURRING_DOC_KEYWORDS)
        if is_url or is_doc_txt:
            doc_buckets[name].append(row)

    for norm_name, bucket_rows in doc_buckets.items():
        folders = {_parent_folder(r["rel_path"]) for r in bucket_rows}
        if len(folders) >= 2:
            key = f"recurring:{norm_name}"
            for r in bucket_rows:
                _add_to_group(
                    key,
                    f'Recurring "{norm_name}" ({len(folders)} folders)',
                    f"Same .url/.txt doc across {len(folders)} folders",
                    r,
                )

    # 4. Repeats: same filename + exact same byte size in 3 or more folders
    repeat_buckets: dict[tuple[str, int], list[sqlite3.Row]] = collections.defaultdict(list)
    for row in rows:
        if row["id"] in claimed_ids:
            continue
        name = os.path.basename(row["rel_path"]).lower()
        sz = int(row["size"] or 0)
        repeat_buckets[(name, sz)].append(row)

    for (norm_name, sz), bucket_rows in repeat_buckets.items():
        folders = {_parent_folder(r["rel_path"]) for r in bucket_rows}
        if len(folders) >= 3:
            key = f"repeat:{norm_name}:{sz}"
            for r in bucket_rows:
                _add_to_group(
                    key,
                    f'Repeated "{norm_name}" ({len(folders)} folders)',
                    f"Identical filename and size ({sz} B) in {len(folders)} folders",
                    r,
                )

    ordered = sorted(
        groups_meta.values(),
        key=lambda g: (-len(g["rows"]), -g["total_size"], g["label"].lower()),
    )

    out_groups: list[dict[str, Any]] = []
    for g in ordered:
        group_rows = g["rows"]
        hydrated = hydrate_items_fn(conn, group_rows[:200]) if hydrate_items_fn else [dict(r) for r in group_rows[:200]]
        out_groups.append(
            {
                "key": g["key"],
                "label": g["label"],
                "reason": g["reason"],
                "count": len(group_rows),
                "total_size": g["total_size"],
                "item_ids": [r["id"] for r in group_rows],
                "items": hydrated,
            }
        )

    return {
        "groups": out_groups,
        "dismissed_count": len(dismissed),
    }
