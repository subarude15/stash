from __future__ import annotations

import collections
import json
import os
import re
import sqlite3
import time
import uuid
from typing import Any

SCHEMA_VERSION = 9

ALLOWED_REVIEWS = {"unreviewed", "reviewed", "deferred"}
ALLOWED_STATUSES = {"", "concept", "active", "finished", "abandoned"}
ALLOWED_KINDS = {
    "image", "texture", "mockup", "screenshot", "reference",
    "vector", "brush", "font", "source", "document", "archive", "script", "other",
}
ALLOWED_GROUP_TYPES = {"collection", "project", "pack"}
ALLOWED_ROLES = {"", "source", "reference", "export", "mockup", "print-ready"}

TYPE_BUCKETS: list[tuple[str, str, tuple[str, ...]]] = [
    ("brushes", "Brushes", ("abr", "brushset", "brush", "tpl")),
    ("affinity", "Affinity", ("af", "afdesign", "afphoto")),
    ("procreate", "Procreate", ("procreate", "brushset")),
    ("illustrator", "Illustrator", ("ai", "eps")),
    ("photoshop", "Photoshop", ("psd", "psdt")),
    ("images", "Images", ("png", "jpg", "jpeg", "tif", "tiff", "webp")),
    ("pdf", "PDF", ("pdf",)),
    ("fonts", "Fonts", ("otf", "ttf")),
]
BUCKET_EXTS: dict[str, tuple[str, ...]] = {bid: exts for bid, _lbl, exts in TYPE_BUCKETS}
NAMED_BUCKET_EXTS: tuple[str, ...] = tuple(sorted({ext for _bid, _lbl, exts in TYPE_BUCKETS for ext in exts}))

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS roots (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    path TEXT NOT NULL,
    display_path TEXT NOT NULL,
    is_fixture INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    scan_started REAL,
    scan_finished REAL,
    scan_error TEXT
);

CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    root_id INTEGER NOT NULL REFERENCES roots(id),
    rel_path TEXT NOT NULL,
    ext TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL,
    hash TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    favorite INTEGER NOT NULL DEFAULT 0,
    review TEXT NOT NULL DEFAULT 'unreviewed',
    availability TEXT NOT NULL DEFAULT 'present',
    preview TEXT NOT NULL DEFAULT 'pending',
    preview_w INTEGER,
    preview_h INTEGER,
    reconcile_hint TEXT NOT NULL DEFAULT '',
    first_seen REAL NOT NULL,
    last_seen REAL NOT NULL,
    UNIQUE(root_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_items_root ON items(root_id, availability);
CREATE INDEX IF NOT EXISTS idx_items_review ON items(review);
CREATE INDEX IF NOT EXISTS idx_items_preview ON items(preview);

CREATE TABLE IF NOT EXISTS item_apps (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    app TEXT NOT NULL,
    PRIMARY KEY(item_id, app)
);

CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS item_tags (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY(item_id, tag_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
    title, path, notes, tags,
    tokenize='unicode61 remove_diacritics 2'
);
"""

SCHEMA_V2_SQL = """
CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK(type IN ('collection', 'project', 'pack')),
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    cover_item_id TEXT,
    created REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS group_items (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(group_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_group_items_item ON group_items(item_id);
"""

SCHEMA_V4_SQL = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

SCHEMA_V5_SQL = """
CREATE INDEX IF NOT EXISTS idx_items_ext ON items(ext);
CREATE INDEX IF NOT EXISTS idx_items_first_seen ON items(first_seen DESC, mtime_ns DESC);
CREATE INDEX IF NOT EXISTS idx_items_favorite ON items(favorite, first_seen DESC);
CREATE INDEX IF NOT EXISTS idx_items_title_nocase ON items(title COLLATE NOCASE, rel_path);
CREATE INDEX IF NOT EXISTS idx_items_size ON items(size DESC, rel_path);
"""

SCHEMA_V6_SQL = """
CREATE TABLE IF NOT EXISTS file_ops (
    id TEXT PRIMARY KEY,
    op TEXT NOT NULL CHECK(op IN ('upload', 'move', 'undo')),
    src TEXT NOT NULL DEFAULT '',
    dst TEXT NOT NULL,
    item_id TEXT,
    ts REAL NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_file_ops_ts ON file_ops(ts DESC);
"""

SCHEMA_V7_UPGRADE_SQL = """
CREATE TABLE IF NOT EXISTS file_ops_v7 (
    id TEXT PRIMARY KEY,
    op TEXT NOT NULL CHECK(op IN ('upload', 'move', 'undo', 'trash', 'restore', 'purge')),
    src TEXT NOT NULL DEFAULT '',
    dst TEXT NOT NULL,
    item_id TEXT,
    batch_id TEXT NOT NULL DEFAULT '',
    ts REAL NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0
);
INSERT INTO file_ops_v7(id, op, src, dst, item_id, batch_id, ts, undone)
SELECT id, op, src, dst, item_id, '', ts, undone FROM file_ops;
DROP TABLE file_ops;
ALTER TABLE file_ops_v7 RENAME TO file_ops;
CREATE INDEX IF NOT EXISTS idx_file_ops_ts ON file_ops(ts DESC);
CREATE INDEX IF NOT EXISTS idx_file_ops_batch ON file_ops(batch_id);

CREATE TABLE IF NOT EXISTS trash_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    root_id INTEGER NOT NULL,
    orig_rel_path TEXT NOT NULL,
    trash_rel_path TEXT NOT NULL,
    title TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL,
    trashed_at REAL NOT NULL,
    state TEXT NOT NULL DEFAULT 'trashed' CHECK(state IN ('trashed', 'restored', 'purged'))
);
CREATE INDEX IF NOT EXISTS idx_trash_state ON trash_items(state, trashed_at DESC);
CREATE INDEX IF NOT EXISTS idx_trash_batch ON trash_items(batch_id);
CREATE INDEX IF NOT EXISTS idx_trash_op ON trash_items(op_id);
"""

SCHEMA_V8_UPGRADE_SQL = """
CREATE TABLE IF NOT EXISTS duplicate_merges (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    keep_item_id TEXT NOT NULL,
    source_item_ids_json TEXT NOT NULL DEFAULT '[]',
    added_tags_json TEXT NOT NULL DEFAULT '[]',
    added_groups_json TEXT NOT NULL DEFAULT '[]',
    prev_favorite INTEGER NOT NULL DEFAULT 0,
    new_favorite INTEGER NOT NULL DEFAULT 0,
    reverted INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dup_merges_batch ON duplicate_merges(batch_id, reverted);
CREATE INDEX IF NOT EXISTS idx_dup_merges_keep ON duplicate_merges(keep_item_id);
"""

SCHEMA_V9_UPGRADE_SQL = """
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    batch_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('running', 'done', 'partial', 'failed')),
    done INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    item_ids_json TEXT NOT NULL DEFAULT '[]',
    result_json TEXT NOT NULL DEFAULT '{}',
    started_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    finished_at REAL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_finished ON jobs(finished_at DESC);
"""


def connect(db_path: str | os.PathLike[str]) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def init_db(conn: sqlite3.Connection) -> None:
    ver = conn.execute("PRAGMA user_version").fetchone()[0]
    if ver < 1:
        conn.executescript(SCHEMA_SQL)
    if ver < 2:
        conn.executescript(SCHEMA_V2_SQL)
    if ver < 3:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)")}
        if "reconcile_hint" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN reconcile_hint TEXT NOT NULL DEFAULT ''")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_items_hash ON items(hash)")
    if ver < 4:
        conn.executescript(SCHEMA_V4_SQL)
    if ver < 5:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)")}
        if "favorite" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0")
        if "first_seen" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN first_seen REAL")
        conn.execute(
            "UPDATE items SET first_seen = COALESCE(NULLIF(mtime_ns, 0) / 1000000000.0, strftime('%s', 'now')) "
            "WHERE first_seen IS NULL OR first_seen <= 0"
        )
        conn.executescript(SCHEMA_V5_SQL)
    if ver < 6:
        conn.executescript(SCHEMA_V6_SQL)
    if ver < 7:
        conn.executescript(SCHEMA_V7_UPGRADE_SQL)
    if ver < 8:
        conn.executescript(SCHEMA_V8_UPGRADE_SQL)
    if ver < 9:
        conn.executescript(SCHEMA_V9_UPGRADE_SQL)
    if ver < SCHEMA_VERSION:
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        conn.commit()


def get_meta(conn: sqlite3.Connection, key: str) -> Any:
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    if not row:
        return None
    try:
        return json.loads(row["value"])
    except (ValueError, TypeError):
        return None


def set_meta(conn: sqlite3.Connection, key: str, value: Any) -> None:
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, json.dumps(value)),
    )
    conn.commit()


def sync_roots(conn: sqlite3.Connection, root_configs: list[dict[str, Any]]) -> dict[str, int]:
    """Upsert configured roots. Roots are configured on the server only."""
    ids: dict[str, int] = {}
    for r in root_configs:
        abs_path = os.path.abspath(r["path"])
        display = r.get("display_path") or abs_path
        is_fix = 1 if r.get("is_fixture") else 0
        conn.execute(
            """
            INSERT INTO roots(name, path, display_path, is_fixture)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                path = excluded.path,
                display_path = excluded.display_path,
                is_fixture = excluded.is_fixture
            """,
            (r["name"], abs_path, display, is_fix),
        )
        row = conn.execute("SELECT id FROM roots WHERE name = ?", (r["name"],)).fetchone()
        ids[r["name"]] = row["id"]
    conn.commit()
    return ids


def sync_fts(conn: sqlite3.Connection, item_id: str) -> None:
    row = conn.execute(
        "SELECT rowid, title, rel_path, notes FROM items WHERE id = ?",
        (item_id,),
    ).fetchone()
    if not row:
        return
    tag_rows = conn.execute(
        """
        SELECT t.name FROM tags t
        JOIN item_tags it ON it.tag_id = t.id
        WHERE it.item_id = ?
        ORDER BY t.name
        """,
        (item_id,),
    ).fetchall()
    tags_str = " ".join(r["name"] for r in tag_rows)
    conn.execute("DELETE FROM items_fts WHERE rowid = ?", (row["rowid"],))
    conn.execute(
        "INSERT INTO items_fts(rowid, title, path, notes, tags) VALUES (?, ?, ?, ?, ?)",
        (row["rowid"], row["title"], row["rel_path"], row["notes"], tags_str),
    )


def _fts_query(q: str) -> str | None:
    tokens = [t for t in re.split(r"[^\w]+", q.strip()) if t]
    if not tokens:
        return None
    return " ".join(f'"{t}"*' for t in tokens)


def _hydrate_items(conn: sqlite3.Connection, rows: list[sqlite3.Row]) -> list[dict[str, Any]]:
    if not rows:
        return []
    ids = [r["id"] for r in rows]
    ph = ",".join("?" * len(ids))
    apps_map: dict[str, list[str]] = {i: [] for i in ids}
    for r in conn.execute(f"SELECT item_id, app FROM item_apps WHERE item_id IN ({ph}) ORDER BY app", ids):
        apps_map[r["item_id"]].append(r["app"])
    tags_map: dict[str, list[str]] = {i: [] for i in ids}
    for r in conn.execute(
        f"""
        SELECT it.item_id, t.name FROM item_tags it
        JOIN tags t ON t.id = it.tag_id
        WHERE it.item_id IN ({ph})
        ORDER BY t.name
        """,
        ids,
    ):
        tags_map[r["item_id"]].append(r["name"])
    groups_map: dict[str, list[dict[str, str]]] = {i: [] for i in ids}
    for r in conn.execute(
        f"""
        SELECT gi.item_id, g.id, g.type, g.name, gi.role
        FROM group_items gi
        JOIN groups g ON g.id = gi.group_id
        WHERE gi.item_id IN ({ph})
        ORDER BY g.type, g.name COLLATE NOCASE
        """,
        ids,
    ):
        groups_map[r["item_id"]].append(
            {"id": r["id"], "type": r["type"], "name": r["name"], "role": r["role"]}
        )
    cand_ids: set[str] = set()
    parsed_hints: dict[str, list[str]] = {}
    for r in rows:
        hint = r["reconcile_hint"] if "reconcile_hint" in r.keys() else ""
        if hint:
            try:
                cids = [str(x) for x in json.loads(hint)]
                parsed_hints[r["id"]] = cids
                cand_ids.update(cids)
            except (ValueError, TypeError):
                pass
    cands_by_id: dict[str, dict[str, Any]] = {}
    if cand_ids:
        cph = ",".join("?" * len(cand_ids))
        for cr in conn.execute(
            f"SELECT id, rel_path, title, kind, availability, review FROM items WHERE id IN ({cph})",
            list(cand_ids),
        ):
            cands_by_id[cr["id"]] = dict(cr)

    out = []
    for r in rows:
        d = dict(r)
        d["favorite"] = bool(d["favorite"])
        d["is_fixture"] = bool(d["is_fixture"])
        d["apps"] = apps_map[d["id"]]
        d["tags"] = tags_map[d["id"]]
        d["groups"] = groups_map[d["id"]]
        d["reconcile_candidates"] = [
            cands_by_id[cid] for cid in parsed_hints.get(d["id"], []) if cid in cands_by_id
        ]
        out.append(d)
    return out


def _fetch_by_ids(conn: sqlite3.Connection, ids: list[str]) -> list[dict[str, Any]]:
    if not ids:
        return []
    ph = ",".join("?" * len(ids))
    rows = conn.execute(
        f"""
        SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
        FROM items i JOIN roots r ON r.id = i.root_id
        WHERE i.id IN ({ph})
        """,
        ids,
    ).fetchall()
    by_id = {d["id"]: d for d in _hydrate_items(conn, rows)}
    return [by_id[i] for i in ids if i in by_id]


def get_item(conn: sqlite3.Connection, item_id: str) -> dict[str, Any] | None:
    items = _fetch_by_ids(conn, [item_id])
    return items[0] if items else None


def _bucket_counts(
    conn: sqlite3.Connection,
    joins: str,
    where_sql: str,
    params: list[Any],
) -> list[dict[str, Any]]:
    ext_counts: dict[str, int] = {}
    for row in conn.execute(f"SELECT i.ext, COUNT(*) AS c FROM items i {joins} {where_sql} GROUP BY i.ext", params):
        ext_counts[row[0]] = int(row[1])
    out: list[dict[str, Any]] = []
    for bid, label, exts in TYPE_BUCKETS:
        out.append({"id": bid, "label": label, "count": sum(ext_counts.get(e, 0) for e in exts)})
    other_cnt = sum(c for e, c in ext_counts.items() if e not in NAMED_BUCKET_EXTS)
    out.append({"id": "other", "label": "Other", "count": other_cnt})
    return out


def list_items(
    conn: sqlite3.Connection,
    *,
    view: str = "library",
    q: str = "",
    kind: str = "",
    app: str = "",
    tag: str = "",
    ext: str = "",
    types: list[str] | None = None,
    recent_days: int | None = None,
    review: str = "",
    favorite: bool | None = None,
    availability: str = "",
    root_id: int | None = None,
    group_id: str = "",
    duplicates: bool = False,
    sort: str = "newest",
    limit: int = 120,
    offset: int = 0,
) -> tuple[list[dict[str, Any]], int, list[dict[str, Any]]]:
    where: list[str] = []
    params: list[Any] = []
    joins = "JOIN roots r ON r.id = i.root_id"

    fts = _fts_query(q)
    if fts:
        where.append("i.rowid IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)")
        params.append(fts)

    if view == "inbox":
        where.append("(i.review = 'unreviewed' OR i.reconcile_hint != '')")
    elif view == "ideas":
        where.append("(i.kind IN ('reference', 'screenshot') OR i.status = 'concept')")
    elif view == "favorites":
        where.append("i.favorite = 1")

    if kind:
        where.append("i.kind = ?")
        params.append(kind)
    if review:
        where.append("i.review = ?")
        params.append(review)
    if favorite is not None:
        where.append("i.favorite = ?")
        params.append(1 if favorite else 0)
    if availability:
        where.append("i.availability = ?")
        params.append(availability)
    if root_id is not None:
        where.append("i.root_id = ?")
        params.append(root_id)
    if recent_days is not None and recent_days > 0:
        where.append("i.first_seen >= ?")
        params.append(time.time() - recent_days * 86400)
    if group_id:
        where.append("EXISTS (SELECT 1 FROM group_items gi WHERE gi.item_id = i.id AND gi.group_id = ?)")
        params.append(group_id)
    if duplicates:
        where.append(
            "i.hash IS NOT NULL AND i.availability = 'present' AND EXISTS ("
            "SELECT 1 FROM items i2 WHERE i2.hash = i.hash AND i2.availability = 'present' AND i2.id != i.id)"
        )
    if app:
        where.append("EXISTS (SELECT 1 FROM item_apps ia WHERE ia.item_id = i.id AND ia.app = ?)")
        params.append(app)
    if tag:
        where.append(
            "EXISTS (SELECT 1 FROM item_tags it JOIN tags t ON t.id = it.tag_id "
            "WHERE it.item_id = i.id AND t.name = ?)"
        )
        params.append(tag.strip())

    # Compute per-bucket counts against the current search + non-type filters so chips stay accurate.
    base_where_sql = ("WHERE " + " AND ".join(where)) if where else ""
    buckets = _bucket_counts(conn, joins, base_where_sql, params)

    if ext:
        where.append("i.ext = ?")
        params.append(ext.lower().lstrip("."))

    if types:
        norm = [t.strip().lower() for t in types if t.strip()]
        named_exts = sorted({e for t in norm if t in BUCKET_EXTS for e in BUCKET_EXTS[t]})
        want_other = "other" in norm
        named_ph = ",".join("?" * len(named_exts))
        other_ph = ",".join("?" * len(NAMED_BUCKET_EXTS))
        if named_exts and want_other:
            where.append(f"(i.ext IN ({named_ph}) OR i.ext NOT IN ({other_ph}))")
            params.extend(named_exts)
            params.extend(NAMED_BUCKET_EXTS)
        elif named_exts:
            where.append(f"i.ext IN ({named_ph})")
            params.extend(named_exts)
        elif want_other:
            where.append(f"i.ext NOT IN ({other_ph})")
            params.extend(NAMED_BUCKET_EXTS)

    where_sql = ("WHERE " + " AND ".join(where)) if where else ""
    total = conn.execute(f"SELECT COUNT(*) FROM items i {joins} {where_sql}", params).fetchone()[0]

    newest_order = "i.first_seen DESC, i.mtime_ns DESC, i.rel_path ASC"
    if fts and sort == "relevance" and not duplicates:
        rest_sql = (" AND " + " AND ".join(where[1:])) if len(where) > 1 else ""
        rows = conn.execute(
            f"""
            SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
            FROM items_fts f
            CROSS JOIN items i ON i.rowid = f.rowid
            JOIN roots r ON r.id = i.root_id
            WHERE items_fts MATCH ?{rest_sql}
            ORDER BY bm25(items_fts) ASC, i.first_seen DESC, i.rel_path ASC
            LIMIT ? OFFSET ?
            """,
            [*params, limit, offset],
        ).fetchall()
    else:
        order = (
            "i.hash ASC, i.rel_path ASC"
            if duplicates
            else {
                "newest": newest_order,
                "recent": newest_order,
                "name": "i.title COLLATE NOCASE ASC, i.rel_path ASC",
                "size": "i.size DESC, i.rel_path ASC",
            }.get(sort, newest_order)
        )
        rows = conn.execute(
            f"""
            SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
            FROM items i {joins} {where_sql}
            ORDER BY {order}
            LIMIT ? OFFSET ?
            """,
            [*params, limit, offset],
        ).fetchall()
    return _hydrate_items(conn, rows), total, buckets


def _ensure_tag(conn: sqlite3.Connection, name: str) -> int | None:
    clean = " ".join(name.strip().split()).lower()
    if not clean:
        return None
    conn.execute("INSERT OR IGNORE INTO tags(name) VALUES (?)", (clean,))
    row = conn.execute("SELECT id FROM tags WHERE name = ?", (clean,)).fetchone()
    return row["id"]


def patch_items(conn: sqlite3.Connection, ids: list[str], changes: dict[str, Any]) -> list[dict[str, Any]]:
    if not ids:
        return []
    ph = ",".join("?" * len(ids))
    existing = [r["id"] for r in conn.execute(f"SELECT id FROM items WHERE id IN ({ph})", ids)]
    if not existing:
        return []

    sets: list[str] = []
    vals: list[Any] = []
    for col in ("kind", "title", "notes", "status", "review"):
        if col in changes and changes[col] is not None:
            sets.append(f"{col} = ?")
            vals.append(changes[col])
    if "favorite" in changes and changes["favorite"] is not None:
        sets.append("favorite = ?")
        vals.append(1 if changes["favorite"] else 0)

    if sets:
        eph = ",".join("?" * len(existing))
        conn.execute(f"UPDATE items SET {', '.join(sets)} WHERE id IN ({eph})", [*vals, *existing])

    if "apps" in changes and changes["apps"] is not None:
        apps = sorted({a.strip() for a in changes["apps"] if a.strip()})
        eph = ",".join("?" * len(existing))
        conn.execute(f"DELETE FROM item_apps WHERE item_id IN ({eph})", existing)
        conn.executemany(
            "INSERT OR IGNORE INTO item_apps(item_id, app) VALUES (?, ?)",
            [(iid, app) for iid in existing for app in apps],
        )

    if "set_tags" in changes and changes["set_tags"] is not None:
        tag_ids = [tid for name in changes["set_tags"] if (tid := _ensure_tag(conn, name)) is not None]
        eph = ",".join("?" * len(existing))
        conn.execute(f"DELETE FROM item_tags WHERE item_id IN ({eph})", existing)
        conn.executemany(
            "INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)",
            [(iid, tid) for iid in existing for tid in tag_ids],
        )

    if changes.get("add_tags"):
        tag_ids = [tid for name in changes["add_tags"] if (tid := _ensure_tag(conn, name)) is not None]
        conn.executemany(
            "INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)",
            [(iid, tid) for iid in existing for tid in tag_ids],
        )

    if changes.get("remove_tags"):
        names = [n.strip().lower() for n in changes["remove_tags"] if n.strip()]
        if names:
            nph = ",".join("?" * len(names))
            tids = [r["id"] for r in conn.execute(f"SELECT id FROM tags WHERE name IN ({nph})", names)]
            if tids:
                eph = ",".join("?" * len(existing))
                tph = ",".join("?" * len(tids))
                conn.execute(
                    f"DELETE FROM item_tags WHERE item_id IN ({eph}) AND tag_id IN ({tph})",
                    [*existing, *tids],
                )

    for iid in existing:
        sync_fts(conn, iid)

    conn.commit()
    return _fetch_by_ids(conn, existing)


def get_state(conn: sqlite3.Connection, scanning: bool) -> dict[str, Any]:
    roots = [
        {
            **dict(r),
            "is_fixture": bool(r["is_fixture"]),
            "item_count": conn.execute("SELECT COUNT(*) FROM items WHERE root_id = ?", (r["id"],)).fetchone()[0],
        }
        for r in conn.execute("SELECT * FROM roots ORDER BY id")
    ]
    counts = dict(
        conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN review = 'unreviewed' OR reconcile_hint != '' THEN 1 ELSE 0 END) AS inbox,
                SUM(CASE WHEN kind IN ('reference', 'screenshot') OR status = 'concept' THEN 1 ELSE 0 END) AS ideas,
                SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END) AS favorites,
                SUM(CASE WHEN availability = 'missing' THEN 1 ELSE 0 END) AS missing,
                SUM(CASE WHEN availability = 'inaccessible' THEN 1 ELSE 0 END) AS inaccessible,
                SUM(CASE WHEN availability = 'present' AND preview = 'failed' THEN 1 ELSE 0 END) AS failed_previews,
                SUM(CASE WHEN hash IS NOT NULL AND availability = 'present' AND EXISTS (
                    SELECT 1 FROM items i2 WHERE i2.hash = items.hash AND i2.availability = 'present' AND i2.id != items.id
                ) THEN 1 ELSE 0 END) AS duplicates
            FROM items
            """
        ).fetchone()
    )
    for k, v in counts.items():
        counts[k] = v or 0
    counts["trash"] = conn.execute("SELECT COUNT(*) FROM trash_items WHERE state = 'trashed'").fetchone()[0]

    kinds = [r[0] for r in conn.execute("SELECT DISTINCT kind FROM items ORDER BY kind")]
    apps = [r[0] for r in conn.execute("SELECT DISTINCT app FROM item_apps ORDER BY app")]
    tags = [
        {"name": r["name"], "count": r["c"]}
        for r in conn.execute(
            """
            SELECT t.name, COUNT(*) AS c FROM tags t
            JOIN item_tags it ON it.tag_id = t.id
            GROUP BY t.id ORDER BY c DESC, t.name ASC
            """
        )
    ]
    exts = [r[0] for r in conn.execute("SELECT DISTINCT ext FROM items WHERE ext != '' ORDER BY ext")]
    buckets = _bucket_counts(conn, "", "", [])
    groups = list_groups(conn)
    sched = get_meta(conn, "last_scheduled_scan") or {}
    return {
        "scanning": scanning,
        "roots": roots,
        "counts": counts,
        "facets": {"kinds": kinds, "apps": apps, "tags": tags, "exts": exts, "buckets": buckets},
        "groups": groups,
        "last_scheduled_scan_started": sched.get("started"),
        "last_scheduled_scan_finished": sched.get("finished"),
        "last_scheduled_scan_status": sched.get("status"),
        "last_scheduled_scan_counts": sched.get("counts"),
    }


def list_groups(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        """
        SELECT g.*,
               COUNT(gi.item_id) AS item_count,
               COALESCE(
                   g.cover_item_id,
                   (SELECT i.id FROM group_items gi2
                    JOIN items i ON i.id = gi2.item_id
                    WHERE gi2.group_id = g.id AND i.availability = 'present' AND (i.preview = 'ok' OR i.ext = 'svg')
                    LIMIT 1)
               ) AS preview_item_id,
               (SELECT i.ext FROM items i WHERE i.id = COALESCE(
                   g.cover_item_id,
                   (SELECT i2.id FROM group_items gi2
                    JOIN items i2 ON i2.id = gi2.item_id
                    WHERE gi2.group_id = g.id AND i2.availability = 'present' AND (i2.preview = 'ok' OR i2.ext = 'svg')
                    LIMIT 1)
               )) AS preview_item_ext
        FROM groups g
        LEFT JOIN group_items gi ON gi.group_id = g.id
        GROUP BY g.id
        ORDER BY g.type, g.name COLLATE NOCASE
        """
    ).fetchall()
    return [dict(r) for r in rows]


def get_group(conn: sqlite3.Connection, group_id: str) -> dict[str, Any] | None:
    for g in list_groups(conn):
        if g["id"] == group_id:
            return g
    return None


def create_group(
    conn: sqlite3.Connection,
    *,
    group_type: str,
    name: str,
    status: str = "",
    notes: str = "",
    created: float,
) -> dict[str, Any]:
    gid = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO groups(id, type, name, status, notes, created) VALUES (?, ?, ?, ?, ?, ?)",
        (gid, group_type, name, status, notes, created),
    )
    conn.commit()
    return get_group(conn, gid)  # type: ignore[return-value]


def patch_group(conn: sqlite3.Connection, group_id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
    if not conn.execute("SELECT 1 FROM groups WHERE id = ?", (group_id,)).fetchone():
        return None
    sets: list[str] = []
    vals: list[Any] = []
    for col in ("name", "status", "notes", "cover_item_id"):
        if col in changes:
            sets.append(f"{col} = ?")
            vals.append(changes[col])
    if sets:
        conn.execute(f"UPDATE groups SET {', '.join(sets)} WHERE id = ?", [*vals, group_id])
        conn.commit()
    return get_group(conn, group_id)


def delete_group(conn: sqlite3.Connection, group_id: str) -> bool:
    cur = conn.execute("DELETE FROM groups WHERE id = ?", (group_id,))
    conn.commit()
    return cur.rowcount > 0


def set_group_items(
    conn: sqlite3.Connection,
    group_id: str,
    item_ids: list[str],
    role: str = "",
) -> dict[str, Any] | None:
    if not conn.execute("SELECT 1 FROM groups WHERE id = ?", (group_id,)).fetchone():
        return None
    if item_ids:
        ph = ",".join("?" * len(item_ids))
        valid = [r["id"] for r in conn.execute(f"SELECT id FROM items WHERE id IN ({ph})", item_ids)]
        conn.executemany(
            """
            INSERT INTO group_items(group_id, item_id, role)
            VALUES (?, ?, ?)
            ON CONFLICT(group_id, item_id) DO UPDATE SET role = excluded.role
            """,
            [(group_id, iid, role) for iid in valid],
        )
        conn.commit()
    return get_group(conn, group_id)


def remove_group_items(conn: sqlite3.Connection, group_id: str, item_ids: list[str]) -> dict[str, Any] | None:
    if not conn.execute("SELECT 1 FROM groups WHERE id = ?", (group_id,)).fetchone():
        return None
    if item_ids:
        ph = ",".join("?" * len(item_ids))
        conn.execute(
            f"DELETE FROM group_items WHERE group_id = ? AND item_id IN ({ph})",
            [group_id, *item_ids],
        )
        conn.commit()
    return get_group(conn, group_id)


def _prune_reconcile_hints(conn: sqlite3.Connection, removed_ids: set[str]) -> None:
    for hr in conn.execute("SELECT id, reconcile_hint FROM items WHERE reconcile_hint != ''").fetchall():
        try:
            cids = [c for c in json.loads(hr["reconcile_hint"]) if c not in removed_ids]
            conn.execute(
                "UPDATE items SET reconcile_hint = ? WHERE id = ?",
                (json.dumps(cids) if cids else "", hr["id"]),
            )
        except (ValueError, TypeError):
            pass


def forget_items(conn: sqlite3.Connection, ids: list[str]) -> int:
    """Explicitly delete non-present catalog rows (missing or inaccessible). Never deletes source files."""
    if not ids:
        return 0
    ph = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT id, rowid, availability FROM items WHERE id IN ({ph})",
        ids,
    ).fetchall()
    eligible = [r for r in rows if r["availability"] != "present"]
    if not eligible:
        return 0
    for r in eligible:
        conn.execute("DELETE FROM items_fts WHERE rowid = ?", (r["rowid"],))
    eph = ",".join("?" * len(eligible))
    eids = [r["id"] for r in eligible]
    conn.execute(f"DELETE FROM items WHERE id IN ({eph})", eids)
    _prune_reconcile_hints(conn, set(eids))
    conn.commit()
    return len(eligible)


def reconcile_item(conn: sqlite3.Connection, item_id: str, target_id: str | None) -> dict[str, Any] | None:
    """Resolve an ambiguous move: keep separate (target_id=None) or merge metadata from target_id."""
    if not conn.execute("SELECT 1 FROM items WHERE id = ?", (item_id,)).fetchone():
        return None
    if not target_id:
        conn.execute("UPDATE items SET reconcile_hint = '' WHERE id = ?", (item_id,))
        conn.commit()
        return get_item(conn, item_id)

    src = conn.execute("SELECT rowid, * FROM items WHERE id = ?", (target_id,)).fetchone()
    if not src or src["id"] == item_id:
        return None

    conn.execute(
        """
        UPDATE items
        SET kind = ?, title = ?, notes = ?, status = ?, favorite = ?, review = ?, reconcile_hint = ''
        WHERE id = ?
        """,
        (src["kind"], src["title"], src["notes"], src["status"], src["favorite"], src["review"], item_id),
    )
    apps = [r["app"] for r in conn.execute("SELECT app FROM item_apps WHERE item_id = ?", (target_id,))]
    if apps:
        conn.execute("DELETE FROM item_apps WHERE item_id = ?", (item_id,))
        conn.executemany(
            "INSERT OR IGNORE INTO item_apps(item_id, app) VALUES (?, ?)",
            [(item_id, a) for a in apps],
        )
    tids = [r["tag_id"] for r in conn.execute("SELECT tag_id FROM item_tags WHERE item_id = ?", (target_id,))]
    if tids:
        conn.executemany(
            "INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)",
            [(item_id, tid) for tid in tids],
        )
    groups = conn.execute("SELECT group_id, role FROM group_items WHERE item_id = ?", (target_id,)).fetchall()
    if groups:
        conn.executemany(
            "INSERT OR IGNORE INTO group_items(group_id, item_id, role) VALUES (?, ?, ?)",
            [(g["group_id"], item_id, g["role"]) for g in groups],
        )
    conn.execute("DELETE FROM items_fts WHERE rowid = ?", (src["rowid"],))
    conn.execute("DELETE FROM items WHERE id = ?", (target_id,))
    _prune_reconcile_hints(conn, {target_id})
    sync_fts(conn, item_id)
    conn.commit()
    return get_item(conn, item_id)


def export_metadata(conn: sqlite3.Connection) -> dict[str, Any]:
    roots = [dict(r) for r in conn.execute("SELECT * FROM roots ORDER BY id")]
    groups = list_groups(conn)
    rows = conn.execute(
        """
        SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
        FROM items i JOIN roots r ON r.id = i.root_id
        ORDER BY i.root_id, i.rel_path
        """
    ).fetchall()
    return {
        "schema_version": SCHEMA_VERSION,
        "exported_at": time.time(),
        "roots": roots,
        "groups": groups,
        "items": _hydrate_items(conn, rows),
    }


def validate_and_restore_db(live_conn: sqlite3.Connection, src_path: str | os.PathLike[str]) -> None:
    """Validate an uploaded SQLite database and restore it into live_conn via sqlite3.Connection.backup."""
    src = sqlite3.connect(str(src_path), timeout=10.0)
    try:
        src.row_factory = sqlite3.Row
        chk = src.execute("PRAGMA quick_check").fetchone()[0]
        if chk != "ok":
            raise ValueError(f"SQLite integrity check failed: {chk}")
        ver = src.execute("PRAGMA user_version").fetchone()[0]
        if ver < 1:
            raise ValueError("Uploaded database has no Stash schema version")
        tables = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        required = {"roots", "items", "item_apps", "tags", "item_tags", "items_fts"}
        missing = required - tables
        if missing:
            raise ValueError(f"Uploaded database is missing required tables: {', '.join(sorted(missing))}")
        init_db(src)
        src.backup(live_conn)
        live_conn.commit()
    finally:
        src.close()


def record_file_op(
    conn: sqlite3.Connection,
    *,
    op: str,
    src: str,
    dst: str,
    item_id: str | None,
    batch_id: str = "",
    ts: float | None = None,
    commit: bool = True,
    hydrate: bool = True,
) -> dict[str, Any]:
    op_id = str(uuid.uuid4())
    now = ts if ts is not None else time.time()
    conn.execute(
        "INSERT INTO file_ops(id, op, src, dst, item_id, batch_id, ts, undone) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
        (op_id, op, src, dst, item_id, batch_id, now),
    )
    if commit:
        conn.commit()
    if hydrate:
        return get_file_op(conn, op_id)  # type: ignore[return-value]
    return {
        "id": op_id,
        "op": op,
        "src": src,
        "dst": dst,
        "item_id": item_id,
        "batch_id": batch_id,
        "ts": now,
        "undone": False,
    }


def get_file_op(conn: sqlite3.Connection, op_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT f.*,
               COALESCE(i.title, t.title) AS item_title,
               COALESCE(i.ext, t.ext) AS item_ext,
               COALESCE(i.availability, t.state) AS item_availability
        FROM file_ops f
        LEFT JOIN items i ON i.id = f.item_id
        LEFT JOIN trash_items t ON t.op_id = f.id
        WHERE f.id = ?
        """,
        (op_id,),
    ).fetchone()
    if not row:
        return None
    d = dict(row)
    d["undone"] = bool(d["undone"])
    return d


def list_file_ops(conn: sqlite3.Connection, limit: int = 50) -> list[dict[str, Any]]:
    rows = conn.execute(
        """
        SELECT f.*,
               COALESCE(i.title, t.title) AS item_title,
               COALESCE(i.ext, t.ext) AS item_ext,
               COALESCE(i.availability, t.state) AS item_availability
        FROM file_ops f
        LEFT JOIN items i ON i.id = f.item_id
        LEFT JOIN trash_items t ON t.op_id = f.id
        ORDER BY f.ts DESC, f.rowid DESC
        LIMIT ?
        """,
        (limit,),
    ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["undone"] = bool(d["undone"])
        out.append(d)
    return out


def mark_file_op_undone(conn: sqlite3.Connection, op_id: str, *, commit: bool = True) -> None:
    conn.execute("UPDATE file_ops SET undone = 1 WHERE id = ?", (op_id,))
    if commit:
        conn.commit()


def _snapshot_from_hydrated(item: dict[str, Any], raw_hash: str | None, first_seen: float) -> dict[str, Any]:
    return {
        "id": item["id"],
        "root_id": item["root_id"],
        "rel_path": item["rel_path"],
        "ext": item["ext"],
        "size": item["size"],
        "mtime_ns": item["mtime_ns"],
        "hash": raw_hash,
        "kind": item["kind"],
        "title": item["title"],
        "notes": item["notes"],
        "status": item["status"],
        "favorite": bool(item["favorite"]),
        "review": item["review"],
        "preview": item["preview"],
        "preview_w": item["preview_w"],
        "preview_h": item["preview_h"],
        "first_seen": first_seen,
        "apps": list(item["apps"]),
        "tags": list(item["tags"]),
        "groups": [{"id": g["id"], "role": g.get("role", "")} for g in item["groups"]],
    }


def snapshot_item_metadata(conn: sqlite3.Connection, item_id: str) -> dict[str, Any] | None:
    res = batch_snapshot_item_metadata(conn, [item_id])
    return res.get(item_id)


def batch_snapshot_item_metadata(conn: sqlite3.Connection, item_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Hydrate metadata snapshots for a list of item IDs in bulk instead of N+1 queries."""
    clean_ids = list(dict.fromkeys(x for x in item_ids if x))
    if not clean_ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for start in range(0, len(clean_ids), 400):
        chunk = clean_ids[start : start + 400]
        ph = ",".join("?" * len(chunk))
        rows = conn.execute(
            f"""
            SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
            FROM items i JOIN roots r ON r.id = i.root_id
            WHERE i.id IN ({ph})
            """,
            chunk,
        ).fetchall()
        raw_by_id = {r["id"]: r for r in rows}
        for hydrated in _hydrate_items(conn, rows):
            raw = raw_by_id[hydrated["id"]]
            out[hydrated["id"]] = _snapshot_from_hydrated(hydrated, raw["hash"], float(raw["first_seen"] or 0.0))
    return out


def remove_item_from_catalog(
    conn: sqlite3.Connection,
    item_id: str,
    *,
    prune_hints: bool = True,
    commit: bool = True,
) -> None:
    row = conn.execute("SELECT rowid FROM items WHERE id = ?", (item_id,)).fetchone()
    if not row:
        return
    conn.execute("DELETE FROM items_fts WHERE rowid = ?", (row["rowid"],))
    conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
    if prune_hints:
        _prune_reconcile_hints(conn, {item_id})
    if commit:
        conn.commit()


def record_trash_item(
    conn: sqlite3.Connection,
    *,
    batch_id: str,
    op_id: str,
    item_id: str,
    root_id: int,
    orig_rel_path: str,
    trash_rel_path: str,
    title: str,
    ext: str,
    size: int,
    metadata: dict[str, Any],
    trashed_at: float | None = None,
    commit: bool = True,
    hydrate: bool = True,
) -> dict[str, Any]:
    tid = str(uuid.uuid4())
    ts = trashed_at if trashed_at is not None else time.time()
    conn.execute(
        """
        INSERT INTO trash_items(
            id, batch_id, op_id, item_id, root_id, orig_rel_path, trash_rel_path,
            title, ext, size, metadata_json, trashed_at, state
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'trashed')
        """,
        (tid, batch_id, op_id, item_id, root_id, orig_rel_path, trash_rel_path, title, ext, size, json.dumps(metadata), ts),
    )
    if commit:
        conn.commit()
    if hydrate:
        return get_trash_item(conn, tid)  # type: ignore[return-value]
    return {
        "id": tid,
        "batch_id": batch_id,
        "op_id": op_id,
        "item_id": item_id,
        "root_id": root_id,
        "orig_rel_path": orig_rel_path,
        "trash_rel_path": trash_rel_path,
        "title": title,
        "ext": ext,
        "size": size,
        "trashed_at": ts,
        "state": "trashed",
        "preview": metadata.get("preview", "none"),
        "tags": metadata.get("tags", []),
        "favorite": bool(metadata.get("favorite", False)),
        "metadata": metadata,
    }


def _hydrate_trash_row(r: sqlite3.Row) -> dict[str, Any]:
    d = dict(r)
    try:
        meta = json.loads(d.pop("metadata_json") or "{}")
    except (ValueError, TypeError):
        meta = {}
    d["preview"] = meta.get("preview", "none")
    d["tags"] = meta.get("tags", [])
    d["favorite"] = bool(meta.get("favorite", False))
    d["metadata"] = meta
    return d


def get_trash_item(conn: sqlite3.Connection, trash_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM trash_items WHERE id = ?", (trash_id,)).fetchone()
    return _hydrate_trash_row(row) if row else None


def list_trash_items(
    conn: sqlite3.Connection,
    *,
    state: str = "trashed",
    limit: int = 500,
) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM trash_items WHERE state = ? ORDER BY trashed_at DESC, rowid DESC LIMIT ?",
        (state, limit),
    ).fetchall()
    return [_hydrate_trash_row(r) for r in rows]


def mark_trash_state(conn: sqlite3.Connection, trash_id: str, new_state: str, *, commit: bool = True) -> None:
    conn.execute("UPDATE trash_items SET state = ? WHERE id = ?", (new_state, trash_id))
    if commit:
        conn.commit()


def restore_item_row(
    conn: sqlite3.Connection,
    metadata: dict[str, Any],
    *,
    root_id: int,
    restored_rel_path: str,
    size: int,
    mtime_ns: int,
    commit: bool = True,
    hydrate: bool = True,
) -> dict[str, Any]:
    now = time.time()
    wanted_id = str(metadata.get("id") or str(uuid.uuid4()))
    collision = conn.execute("SELECT 1 FROM items WHERE id = ?", (wanted_id,)).fetchone()
    item_id = str(uuid.uuid4()) if collision else wanted_id

    ext = os.path.splitext(restored_rel_path)[1].lower().lstrip(".") or str(metadata.get("ext") or "")
    first_seen = float(metadata.get("first_seen") or now)
    conn.execute(
        """
        INSERT INTO items(
            id, root_id, rel_path, ext, size, mtime_ns, hash,
            kind, title, notes, status, favorite, review,
            availability, preview, preview_w, preview_h, reconcile_hint,
            first_seen, last_seen
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', ?, ?, ?, '', ?, ?)
        """,
        (
            item_id,
            root_id,
            restored_rel_path,
            ext,
            size,
            mtime_ns,
            metadata.get("hash"),
            metadata.get("kind") or "other",
            metadata.get("title") or os.path.splitext(os.path.basename(restored_rel_path))[0],
            metadata.get("notes") or "",
            metadata.get("status") or "",
            1 if metadata.get("favorite") else 0,
            metadata.get("review") or "unreviewed",
            metadata.get("preview") or "pending",
            metadata.get("preview_w"),
            metadata.get("preview_h"),
            first_seen,
            now,
        ),
    )

    apps = metadata.get("apps") or []
    if apps:
        conn.executemany(
            "INSERT OR IGNORE INTO item_apps(item_id, app) VALUES (?, ?)",
            [(item_id, a) for a in apps if a],
        )

    for tg in metadata.get("tags") or []:
        tid = _ensure_tag(conn, str(tg))
        if tid is not None:
            conn.execute("INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)", (item_id, tid))

    for grp in metadata.get("groups") or []:
        gid = grp.get("id") if isinstance(grp, dict) else None
        role = grp.get("role", "") if isinstance(grp, dict) else ""
        if gid and conn.execute("SELECT 1 FROM groups WHERE id = ?", (gid,)).fetchone():
            conn.execute(
                "INSERT OR IGNORE INTO group_items(group_id, item_id, role) VALUES (?, ?, ?)",
                (gid, item_id, role),
            )

    sync_fts(conn, item_id)
    if commit:
        conn.commit()
    if hydrate:
        return get_item(conn, item_id)  # type: ignore[return-value]
    return {"id": item_id, "rel_path": restored_rel_path}


def move_item_path(
    conn: sqlite3.Connection,
    item_id: str,
    new_rel_path: str,
    new_ext: str,
    new_mtime_ns: int,
    *,
    commit: bool = True,
    hydrate: bool = True,
) -> dict[str, Any] | None:
    cur = conn.execute(
        """
        UPDATE items
        SET rel_path = ?, ext = ?, mtime_ns = ?, availability = 'present', last_seen = ?
        WHERE id = ?
        """,
        (new_rel_path, new_ext, new_mtime_ns, time.time(), item_id),
    )
    if cur.rowcount == 0:
        return None
    sync_fts(conn, item_id)
    if commit:
        conn.commit()
    if hydrate:
        return get_item(conn, item_id)
    return {"id": item_id, "rel_path": new_rel_path}


def list_folders(conn: sqlite3.Connection, root_id: int | None = None) -> list[dict[str, Any]]:
    where = "WHERE availability != 'missing'"
    params: list[Any] = []
    if root_id is not None:
        where += " AND root_id = ?"
        params.append(root_id)

    direct_counts: collections.Counter[str] = collections.Counter()
    subtree_counts: collections.Counter[str] = collections.Counter()
    subtree_sizes: collections.Counter[str] = collections.Counter()
    last_seen_map: dict[str, float] = {}
    all_folders: set[str] = {""}

    for rel, fs, sz in conn.execute(f"SELECT rel_path, first_seen, size FROM items {where}", params):
        idx = rel.rfind("/")
        folder = rel[:idx] if idx > 0 else ""
        size_val = int(sz or 0)
        direct_counts[folder] += 1
        all_folders.add(folder)
        if folder:
            parts = folder.split("/")
            for k in range(1, len(parts) + 1):
                anc = "/".join(parts[:k])
                all_folders.add(anc)
                subtree_counts[anc] += 1
                subtree_sizes[anc] += size_val
                if fs > last_seen_map.get(anc, 0.0):
                    last_seen_map[anc] = fs
        subtree_counts[""] += 1
        subtree_sizes[""] += size_val
        if fs > last_seen_map.get("", 0.0):
            last_seen_map[""] = fs

    recent_ops_count: collections.Counter[str] = collections.Counter()
    recent_ops_ts: dict[str, float] = {}
    for op_row in conn.execute("SELECT dst, ts FROM file_ops WHERE op IN ('upload', 'move') AND undone = 0"):
        dst = op_row["dst"]
        idx = dst.rfind("/")
        folder = dst[:idx] if idx > 0 else ""
        all_folders.add(folder)
        if folder:
            parts = folder.split("/")
            for k in range(1, len(parts) + 1):
                all_folders.add("/".join(parts[:k]))
        recent_ops_count[folder] += 1
        if op_row["ts"] > recent_ops_ts.get(folder, 0.0):
            recent_ops_ts[folder] = op_row["ts"]

    folders = []
    for path in sorted(all_folders, key=lambda p: (p.lower(), p)):
        last_used = max(recent_ops_ts.get(path, 0.0), last_seen_map.get(path, 0.0))
        folders.append(
            {
                "path": path,
                "name": path.rsplit("/", 1)[-1] if path else "Library root",
                "depth": path.count("/") + 1 if path else 0,
                "item_count": direct_counts.get(path, 0),
                "total_count": subtree_counts.get(path, 0),
                "total_size": subtree_sizes.get(path, 0),
                "recent_count": recent_ops_count.get(path, 0),
                "last_used": last_used,
            }
        )
    return folders


def get_group_dominant_folder(
    conn: sqlite3.Connection,
    group_id: str,
    *,
    exclude_item_ids: set[str] | None = None,
) -> dict[str, Any] | None:
    rows = conn.execute(
        """
        SELECT i.id, i.rel_path
        FROM group_items gi
        JOIN items i ON i.id = gi.item_id
        WHERE gi.group_id = ? AND i.availability = 'present'
        """,
        (group_id,),
    ).fetchall()
    excl = exclude_item_ids or set()
    members = [r for r in rows if r["id"] not in excl]
    if not members:
        return None
    counts: collections.Counter[str] = collections.Counter()
    for r in members:
        rel = r["rel_path"]
        idx = rel.rfind("/")
        folder = rel[:idx] if idx > 0 else ""
        counts[folder] += 1
    top_folder, top_cnt = counts.most_common(1)[0]
    total = len(members)
    if top_cnt <= total / 2:
        return None
    if top_cnt < 2 and (total != 1 or not top_folder):
        return None
    return {"folder": top_folder, "count": top_cnt, "total": total}


def merge_duplicate_metadata(
    conn: sqlite3.Connection,
    *,
    batch_id: str,
    keep_item_id: str,
    source_snaps: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """
    Merge tags, groups, and favorite from `source_snaps` onto `keep_item_id`,
    recording the exact delta in `duplicate_merges` so Undo/Restore reverses it.
    """
    keep_item = get_item(conn, keep_item_id)
    if not keep_item or not source_snaps:
        return None

    keep_tags_lower = {t.lower() for t in keep_item["tags"]}
    added_tags: list[str] = []
    seen_new_tags: set[str] = set()
    for snap in source_snaps:
        for tg in snap.get("tags") or []:
            clean = str(tg).strip()
            low = clean.lower()
            if clean and low not in keep_tags_lower and low not in seen_new_tags:
                seen_new_tags.add(low)
                added_tags.append(clean)

    keep_group_ids = {g["id"] for g in keep_item["groups"]}
    added_groups: list[dict[str, str]] = []
    seen_new_groups: set[str] = set()
    for snap in source_snaps:
        for grp in snap.get("groups") or []:
            gid = grp.get("id") if isinstance(grp, dict) else None
            role = (grp.get("role") or "") if isinstance(grp, dict) else ""
            if gid and gid not in keep_group_ids and gid not in seen_new_groups:
                if conn.execute("SELECT 1 FROM groups WHERE id = ?", (gid,)).fetchone():
                    seen_new_groups.add(gid)
                    added_groups.append({"id": gid, "role": role})

    prev_fav = 1 if keep_item["favorite"] else 0
    src_fav = any(bool(snap.get("favorite")) for snap in source_snaps)
    new_fav = 1 if (prev_fav or src_fav) else 0

    for tg in added_tags:
        tid = _ensure_tag(conn, tg)
        if tid is not None:
            conn.execute("INSERT OR IGNORE INTO item_tags(item_id, tag_id) VALUES (?, ?)", (keep_item_id, tid))

    for grp in added_groups:
        conn.execute(
            "INSERT OR IGNORE INTO group_items(group_id, item_id, role) VALUES (?, ?, ?)",
            (grp["id"], keep_item_id, grp["role"]),
        )

    if new_fav and not prev_fav:
        conn.execute("UPDATE items SET favorite = 1 WHERE id = ?", (keep_item_id,))

    merge_id = str(uuid.uuid4())
    source_ids = [str(s["id"]) for s in source_snaps if s.get("id")]
    conn.execute(
        """
        INSERT INTO duplicate_merges(
            id, batch_id, keep_item_id, source_item_ids_json,
            added_tags_json, added_groups_json, prev_favorite, new_favorite,
            reverted, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        """,
        (
            merge_id,
            batch_id,
            keep_item_id,
            json.dumps(source_ids),
            json.dumps(added_tags),
            json.dumps(added_groups),
            prev_fav,
            new_fav,
            time.time(),
        ),
    )
    sync_fts(conn, keep_item_id)
    conn.commit()
    return {
        "id": merge_id,
        "keep_item_id": keep_item_id,
        "added_tags": added_tags,
        "added_groups": added_groups,
        "prev_favorite": bool(prev_fav),
        "new_favorite": bool(new_fav),
    }


def reverse_duplicate_merges_for_restore(
    conn: sqlite3.Connection,
    batch_ids: list[str] | set[str],
    restored_item_ids: set[str] | None = None,
) -> list[str]:
    """
    Reverse recorded metadata merges when trashed duplicate copies are restored/undone.
    If some sibling copies in the same batch remain trashed, re-apply only those siblings.
    Returns updated keep_item_ids.
    """
    clean_batches = sorted({b for b in batch_ids if b})
    if not clean_batches:
        return []
    ph = ",".join("?" * len(clean_batches))
    rows = conn.execute(
        f"SELECT * FROM duplicate_merges WHERE reverted = 0 AND batch_id IN ({ph})",
        clean_batches,
    ).fetchall()
    if not rows:
        return []

    updated_keeps: list[str] = []
    for r in rows:
        try:
            source_ids = [str(x) for x in json.loads(r["source_item_ids_json"] or "[]")]
            added_tags = [str(x) for x in json.loads(r["added_tags_json"] or "[]")]
            added_groups = [g for g in json.loads(r["added_groups_json"] or "[]") if isinstance(g, dict) and g.get("id")]
        except (ValueError, TypeError):
            source_ids, added_tags, added_groups = [], [], []

        if restored_item_ids is not None and source_ids and not (restored_item_ids & set(source_ids)):
            continue

        keep_id = r["keep_item_id"]
        keep_exists = conn.execute("SELECT 1 FROM items WHERE id = ?", (keep_id,)).fetchone() is not None
        if keep_exists:
            if added_tags:
                names = [t.strip().lower() for t in added_tags if t.strip()]
                if names:
                    nph = ",".join("?" * len(names))
                    tids = [tr["id"] for tr in conn.execute(f"SELECT id FROM tags WHERE name IN ({nph})", names)]
                    if tids:
                        tph = ",".join("?" * len(tids))
                        conn.execute(
                            f"DELETE FROM item_tags WHERE item_id = ? AND tag_id IN ({tph})",
                            [keep_id, *tids],
                        )
            if added_groups:
                gids = [str(g["id"]) for g in added_groups]
                gph = ",".join("?" * len(gids))
                conn.execute(
                    f"DELETE FROM group_items WHERE item_id = ? AND group_id IN ({gph})",
                    [keep_id, *gids],
                )
            if int(r["new_favorite"]) == 1 and int(r["prev_favorite"]) == 0:
                conn.execute("UPDATE items SET favorite = 0 WHERE id = ?", (keep_id,))
            sync_fts(conn, keep_id)
            updated_keeps.append(keep_id)

        conn.execute("UPDATE duplicate_merges SET reverted = 1 WHERE id = ?", (r["id"],))
        conn.commit()

        # If partial restore left other siblings from the same batch still trashed, re-apply those siblings cleanly.
        if keep_exists and source_ids:
            still_trashed = conn.execute(
                f"SELECT item_id, metadata_json FROM trash_items WHERE batch_id = ? AND state = 'trashed'",
                (r["batch_id"],),
            ).fetchall()
            rem_snaps = []
            for st in still_trashed:
                if st["item_id"] in source_ids:
                    try:
                        rem_snaps.append(json.loads(st["metadata_json"] or "{}"))
                    except (ValueError, TypeError):
                        pass
            if rem_snaps:
                merge_duplicate_metadata(conn, batch_id=r["batch_id"], keep_item_id=keep_id, source_snaps=rem_snaps)

    return updated_keeps





def _hydrate_job_row(r: sqlite3.Row) -> dict[str, Any]:
    d = dict(r)
    try:
        d["item_ids"] = json.loads(d.pop("item_ids_json") or "[]")
    except (ValueError, TypeError):
        d["item_ids"] = []
    try:
        d["result"] = json.loads(d.pop("result_json") or "{}")
    except (ValueError, TypeError):
        d["result"] = {}
    return d


def create_job(
    conn: sqlite3.Connection,
    *,
    kind: str,
    label: str,
    batch_id: str = "",
    total: int = 0,
    item_ids: list[str] | None = None,
) -> dict[str, Any]:
    job_id = str(uuid.uuid4())
    now = time.time()
    conn.execute(
        """
        INSERT INTO jobs(
            id, kind, label, batch_id, status, done, total, error,
            item_ids_json, result_json, started_at, updated_at, finished_at
        )
        VALUES (?, ?, ?, ?, 'running', 0, ?, '', ?, '{}', ?, ?, NULL)
        """,
        (job_id, kind, label, batch_id, int(total), json.dumps(item_ids or []), now, now),
    )
    conn.commit()
    return get_job(conn, job_id)  # type: ignore[return-value]


def update_job_progress(
    conn: sqlite3.Connection,
    job_id: str,
    *,
    done: int | None = None,
    total: int | None = None,
    status: str | None = None,
    error: str | None = None,
    result: dict[str, Any] | None = None,
    finished: bool = False,
    commit: bool = True,
) -> None:
    sets: list[str] = ["updated_at = ?"]
    vals: list[Any] = [time.time()]
    if done is not None:
        sets.append("done = ?")
        vals.append(int(done))
    if total is not None:
        sets.append("total = ?")
        vals.append(int(total))
    if status is not None:
        sets.append("status = ?")
        vals.append(status)
    if error is not None:
        sets.append("error = ?")
        vals.append(error)
    if result is not None:
        sets.append("result_json = ?")
        vals.append(json.dumps(result))
    if finished:
        sets.append("finished_at = ?")
        vals.append(time.time())
    conn.execute(f"UPDATE jobs SET {', '.join(sets)} WHERE id = ?", [*vals, job_id])
    if commit:
        conn.commit()


def get_job(conn: sqlite3.Connection, job_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return _hydrate_job_row(row) if row else None


def list_jobs(
    conn: sqlite3.Connection,
    *,
    limit: int = 15,
    finished_within_seconds: float = 300.0,
) -> list[dict[str, Any]]:
    cutoff = time.time() - finished_within_seconds
    rows = conn.execute(
        """
        SELECT * FROM jobs
        WHERE status = 'running' OR finished_at >= ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT ?
        """,
        (cutoff, limit),
    ).fetchall()
    return [_hydrate_job_row(r) for r in rows]


def fail_stale_running_jobs(conn: sqlite3.Connection) -> int:
    now = time.time()
    cur = conn.execute(
        """
        UPDATE jobs
        SET status = 'failed',
            error = 'Interrupted by server restart',
            updated_at = ?,
            finished_at = ?
        WHERE status = 'running'
        """,
        (now, now),
    )
    conn.commit()
    return cur.rowcount
