from __future__ import annotations

import os
import re
import sqlite3
from typing import Any

import uuid

SCHEMA_VERSION = 2

ALLOWED_REVIEWS = {"unreviewed", "reviewed", "deferred"}
ALLOWED_STATUSES = {"", "concept", "active", "finished", "abandoned"}
ALLOWED_KINDS = {
    "image", "texture", "mockup", "screenshot", "reference",
    "vector", "brush", "font", "source", "document", "archive", "script", "other",
}
ALLOWED_GROUP_TYPES = {"collection", "project", "pack"}
ALLOWED_ROLES = {"", "source", "reference", "export", "mockup", "print-ready"}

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
    if ver < SCHEMA_VERSION:
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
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
    out = []
    for r in rows:
        d = dict(r)
        d["favorite"] = bool(d["favorite"])
        d["is_fixture"] = bool(d["is_fixture"])
        d["apps"] = apps_map[d["id"]]
        d["tags"] = tags_map[d["id"]]
        d["groups"] = groups_map[d["id"]]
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


def list_items(
    conn: sqlite3.Connection,
    *,
    view: str = "library",
    q: str = "",
    kind: str = "",
    app: str = "",
    tag: str = "",
    ext: str = "",
    review: str = "",
    favorite: bool | None = None,
    availability: str = "",
    root_id: int | None = None,
    group_id: str = "",
    sort: str = "recent",
    limit: int = 120,
    offset: int = 0,
) -> tuple[list[dict[str, Any]], int]:
    where: list[str] = []
    params: list[Any] = []
    joins = "JOIN roots r ON r.id = i.root_id"

    fts = _fts_query(q)
    if fts:
        joins += " JOIN items_fts f ON f.rowid = i.rowid"
        where.append("items_fts MATCH ?")
        params.append(fts)

    if view == "inbox":
        where.append("i.review = 'unreviewed'")
    elif view == "ideas":
        where.append("(i.kind IN ('reference', 'screenshot') OR i.status = 'concept')")
    elif view == "favorites":
        where.append("i.favorite = 1")

    if kind:
        where.append("i.kind = ?")
        params.append(kind)
    if ext:
        where.append("i.ext = ?")
        params.append(ext.lower().lstrip("."))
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
    if group_id:
        where.append("EXISTS (SELECT 1 FROM group_items gi WHERE gi.item_id = i.id AND gi.group_id = ?)")
        params.append(group_id)
    if app:
        where.append("EXISTS (SELECT 1 FROM item_apps ia WHERE ia.item_id = i.id AND ia.app = ?)")
        params.append(app)
    if tag:
        where.append(
            "EXISTS (SELECT 1 FROM item_tags it JOIN tags t ON t.id = it.tag_id "
            "WHERE it.item_id = i.id AND t.name = ?)"
        )
        params.append(tag.strip())

    where_sql = ("WHERE " + " AND ".join(where)) if where else ""
    total = conn.execute(f"SELECT COUNT(*) FROM items i {joins} {where_sql}", params).fetchone()[0]

    order = {
        "recent": "i.mtime_ns DESC, i.rel_path ASC",
        "name": "i.title COLLATE NOCASE ASC, i.rel_path ASC",
        "size": "i.size DESC, i.rel_path ASC",
    }.get(sort, "i.mtime_ns DESC, i.rel_path ASC")

    rows = conn.execute(
        f"""
        SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
        FROM items i {joins} {where_sql}
        ORDER BY {order}
        LIMIT ? OFFSET ?
        """,
        [*params, limit, offset],
    ).fetchall()
    return _hydrate_items(conn, rows), total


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
                SUM(CASE WHEN review = 'unreviewed' THEN 1 ELSE 0 END) AS inbox,
                SUM(CASE WHEN kind IN ('reference', 'screenshot') OR status = 'concept' THEN 1 ELSE 0 END) AS ideas,
                SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END) AS favorites,
                SUM(CASE WHEN availability = 'missing' THEN 1 ELSE 0 END) AS missing,
                SUM(CASE WHEN availability = 'inaccessible' THEN 1 ELSE 0 END) AS inaccessible
            FROM items
            """
        ).fetchone()
    )
    for k, v in counts.items():
        counts[k] = v or 0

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
    groups = list_groups(conn)
    return {
        "scanning": scanning,
        "roots": roots,
        "counts": counts,
        "facets": {"kinds": kinds, "apps": apps, "tags": tags, "exts": exts},
        "groups": groups,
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

