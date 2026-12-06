from __future__ import annotations

import asyncio
import gzip
import json
import logging
import mimetypes
import os
import shutil
import sqlite3
import tempfile
import threading
import time
import tomllib
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.background import BackgroundTask

from . import db, scanner, suggestions, writer
from .previews import list_zip_members, thumb_paths
from .scanner import DEFAULT_EXCLUDES, scan_all

mimetypes.add_type("application/manifest+json", ".webmanifest")

REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIST = REPO_ROOT / "web" / "dist"


def _parse_hhmm(raw: str) -> tuple[int, int]:
    parts = raw.strip().split(":")
    if len(parts) != 2:
        raise ValueError(f"Invalid HH:MM schedule time: {raw}")
    h, m = int(parts[0]), int(parts[1])
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise ValueError(f"Invalid HH:MM schedule time: {raw}")
    return h, m


def _next_occurrence(now_dt: datetime, hhmm: str, tz: ZoneInfo) -> datetime:
    h, m = _parse_hhmm(hhmm)
    local_now = now_dt.astimezone(tz)
    target = local_now.replace(hour=h, minute=m, second=0, microsecond=0)
    if target <= local_now:
        target = (local_now + timedelta(days=1)).replace(hour=h, minute=m, second=0, microsecond=0)
    return target


def load_config(config_path: str | Path | None = None) -> dict[str, Any]:
    path = Path(config_path or os.environ.get("STASH_CONFIG") or (REPO_ROOT / "stash.toml"))
    if not path.exists():
        raise FileNotFoundError(
            f"Config file not found at {path}. Run `python scripts/make_fixtures.py` for a synthetic "
            f"dev library, or copy stash.example.toml to stash.toml."
        )
    with open(path, "rb") as fh:
        raw = tomllib.load(fh)
    base = path.parent.resolve()
    data_dir = (base / raw.get("data_dir", "./data")).resolve()
    cache_dir = (base / raw.get("cache_dir", "./data/cache")).resolve()
    roots = []
    for r in raw.get("roots", []):
        r_path = Path(r["path"])
        if not r_path.is_absolute():
            r_path = (base / r_path).resolve()
        roots.append(
            {
                "name": r["name"],
                "path": str(r_path),
                "display_path": r.get("display_path") or str(r_path),
                "is_fixture": bool(r.get("is_fixture", False)),
            }
        )
    sched_raw = raw.get("schedule") or {}
    rescan_time = str(sched_raw.get("rescan_time", "03:30")).strip()
    backup_time = str(sched_raw.get("backup_time", "03:00")).strip()
    backup_keep = max(1, int(sched_raw.get("backup_keep", 14)))
    timezone = str(sched_raw.get("timezone", "America/New_York")).strip()
    _parse_hhmm(rescan_time)
    _parse_hhmm(backup_time)
    ZoneInfo(timezone)
    write_raw = raw.get("write") or {}
    write_root_raw = str(write_raw.get("root", "/library-write")).strip() or "/library-write"
    write_root = Path(write_root_raw)
    if not write_root.is_absolute():
        write_root = (base / write_root).resolve()
    max_upload_mb = max(1, int(write_raw.get("max_upload_mb", 2048)))
    loose_raw = write_raw.get("loose_folders", ["", "00_Active"])
    loose_folders: list[str] = []
    for lf in loose_raw:
        norm = str(lf).strip().replace("\\", "/").strip("/")
        if norm == ".":
            norm = ""
        if norm not in loose_folders:
            loose_folders.append(norm)
    write_target_root = str(write_raw.get("target_root", "")).strip()
    puid_raw = write_raw.get("puid")
    pgid_raw = write_raw.get("pgid")
    return {
        "data_dir": data_dir,
        "cache_dir": cache_dir,
        "backups_dir": data_dir / "backups",
        "db_path": data_dir / "stash.db",
        "scan_interval_seconds": int(raw.get("scan_interval_seconds", 0)),
        "preview_workers": int(raw.get("preview_workers", 2)),
        "exclude": list(raw.get("exclude", DEFAULT_EXCLUDES)),
        "roots": roots,
        "schedule": {
            "rescan_enabled": bool(sched_raw.get("rescan_enabled", True)),
            "rescan_time": rescan_time,
            "backup_enabled": bool(sched_raw.get("backup_enabled", True)),
            "backup_time": backup_time,
            "backup_keep": backup_keep,
            "timezone": timezone,
        },
        "write": {
            "enabled": bool(write_raw.get("enabled", False)),
            "root": write_root,
            "max_upload_mb": max_upload_mb,
            "max_upload_bytes": max_upload_mb * 1024 * 1024,
            "loose_folders": loose_folders,
            "target_root": write_target_root,
            "puid": int(puid_raw) if puid_raw is not None else None,
            "pgid": int(pgid_raw) if pgid_raw is not None else None,
        },
    }


class PatchItemsRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=500)
    kind: str | None = None
    title: str | None = None
    notes: str | None = None
    status: str | None = None
    favorite: bool | None = None
    review: str | None = None
    apps: list[str] | None = None
    add_tags: list[str] | None = None
    remove_tags: list[str] | None = None
    set_tags: list[str] | None = None

    @field_validator("kind")
    @classmethod
    def _v_kind(cls, v: str | None) -> str | None:
        if v is not None and v not in db.ALLOWED_KINDS:
            raise ValueError(f"Unsupported kind: {v}")
        return v

    @field_validator("status")
    @classmethod
    def _v_status(cls, v: str | None) -> str | None:
        if v is not None and v not in db.ALLOWED_STATUSES:
            raise ValueError(f"Unsupported status: {v}")
        return v

    @field_validator("title")
    @classmethod
    def _v_title(cls, v: str | None) -> str | None:
        if v is not None:
            v = v.strip()
            if not v:
                raise ValueError("Title cannot be empty")
        return v

    @field_validator("review")
    @classmethod
    def _v_review(cls, v: str | None) -> str | None:
        if v is not None and v not in db.ALLOWED_REVIEWS:
            raise ValueError(f"Unsupported review state: {v}")
        return v


class CreateGroupRequest(BaseModel):
    type: str
    name: str
    status: str = ""
    notes: str = ""

    @field_validator("type")
    @classmethod
    def _v_type(cls, v: str) -> str:
        if v not in db.ALLOWED_GROUP_TYPES:
            raise ValueError(f"Unsupported group type: {v}")
        return v

    @field_validator("name")
    @classmethod
    def _v_name(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Name cannot be empty")
        return v

    @field_validator("status")
    @classmethod
    def _v_status(cls, v: str) -> str:
        if v not in db.ALLOWED_STATUSES:
            raise ValueError(f"Unsupported status: {v}")
        return v


class PatchGroupRequest(BaseModel):
    name: str | None = None
    status: str | None = None
    notes: str | None = None
    cover_item_id: str | None = None

    @field_validator("name")
    @classmethod
    def _v_name(cls, v: str | None) -> str | None:
        if v is not None:
            v = v.strip()
            if not v:
                raise ValueError("Name cannot be empty")
        return v

    @field_validator("status")
    @classmethod
    def _v_status(cls, v: str | None) -> str | None:
        if v is not None and v not in db.ALLOWED_STATUSES:
            raise ValueError(f"Unsupported status: {v}")
        return v


class GroupItemsRequest(BaseModel):
    item_ids: list[str] = Field(min_length=1, max_length=500)
    role: str = ""

    @field_validator("role")
    @classmethod
    def _v_role(cls, v: str) -> str:
        if v not in db.ALLOWED_ROLES:
            raise ValueError(f"Unsupported role: {v}")
        return v


class ForgetRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=2000)


class ReconcileRequest(BaseModel):
    target_id: str | None = None


class UploadSuggestRequest(BaseModel):
    filenames: list[str] = Field(default_factory=list, max_length=200)


class MoveItemsRequest(BaseModel):
    item_ids: list[str] = Field(min_length=1, max_length=500)
    folder: str = ""
    new_subfolder: str = ""


class OrganizeSkipRequest(BaseModel):
    item_id: str | None = None
    reset: bool = False


def _resolve_item_file(conn: Any, item_id: str) -> tuple[Path, str]:
    row = conn.execute(
        """
        SELECT i.rel_path, r.path AS root_path
        FROM items i JOIN roots r ON r.id = i.root_id
        WHERE i.id = ?
        """,
        (item_id,),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Item not found")

    rel = row["rel_path"]
    if not rel or os.path.isabs(rel) or ".." in Path(rel).parts:
        raise HTTPException(status_code=403, detail="Invalid item path")

    root_real = Path(os.path.realpath(row["root_path"]))
    # Check each path segment for symlinks before resolving.
    cur = root_real
    for part in Path(rel).parts:
        cur = cur / part
        if cur.is_symlink():
            raise HTTPException(status_code=403, detail="Symlinks are not served")

    target_real = Path(os.path.realpath(cur))
    try:
        target_real.relative_to(root_real)
    except ValueError:
        raise HTTPException(status_code=403, detail="Path escapes root")

    if not target_real.is_file():
        raise HTTPException(status_code=404, detail="File not accessible on disk")
    return target_real, Path(rel).name


def create_app(config_path: str | Path | None = None, *, scan_on_startup: bool = True) -> FastAPI:
    cfg = load_config(config_path)
    scan_lock = threading.Lock()
    db_lock = threading.Lock()
    backup_lock = threading.Lock()
    state = {"scanning": False}
    conn = db.connect(cfg["db_path"])
    db.init_db(conn)
    root_ids_by_name = db.sync_roots(conn, cfg["roots"])

    def _pick_write_root_id() -> int | None:
        target_name = cfg["write"]["target_root"]
        if target_name and target_name in root_ids_by_name:
            return root_ids_by_name[target_name]
        w_path = cfg["write"]["root"]
        w_real = os.path.realpath(w_path) if w_path.exists() else str(w_path)
        for r in cfg["roots"]:
            if os.path.realpath(r["path"]) == w_real:
                return root_ids_by_name.get(r["name"])
        if cfg["roots"]:
            return root_ids_by_name.get(cfg["roots"][0]["name"])
        return None

    write_root_id = _pick_write_root_id()

    def _require_write() -> int:
        if not cfg["write"]["enabled"]:
            raise HTTPException(status_code=403, detail="Library writes are disabled")
        if write_root_id is None:
            raise HTTPException(status_code=400, detail="No target library root configured for writes")
        return write_root_id

    def run_scan_sync(confirm_missing_root_id: int | None = None, retry_failed: bool = False) -> list[dict[str, Any]]:
        if not scan_lock.acquire(blocking=False):
            return []
        state["scanning"] = True
        scan_conn = db.connect(cfg["db_path"])
        try:
            return scan_all(
                scan_conn,
                cfg["exclude"],
                cfg["cache_dir"],
                workers=cfg["preview_workers"],
                confirm_missing_root_id=confirm_missing_root_id,
                retry_failed=retry_failed,
            )
        finally:
            scan_conn.close()
            state["scanning"] = False
            scan_lock.release()

    def run_scheduled_scan() -> list[dict[str, Any]]:
        now = time.time()
        if state["scanning"] or not scan_lock.acquire(blocking=False):
            logging.info("Scheduled rescan skipped: scan already in progress")
            with db_lock:
                prev = db.get_meta(conn, "last_scheduled_scan") or {}
                db.set_meta(
                    conn,
                    "last_scheduled_scan",
                    {
                        "started": now,
                        "finished": now,
                        "status": "skipped",
                        "counts": prev.get("counts"),
                    },
                )
            return []
        state["scanning"] = True
        scan_conn = db.connect(cfg["db_path"])
        started = time.time()
        results: list[dict[str, Any]] = []
        status = "ok"
        logging.info("Starting scheduled rescan")
        try:
            results = scan_all(
                scan_conn,
                cfg["exclude"],
                cfg["cache_dir"],
                workers=cfg["preview_workers"],
                retry_failed=False,
            )
            if results and not all(r.get("status") == "ok" for r in results):
                status = next((str(r.get("status")) for r in results if r.get("status") != "ok"), "error")
            return results
        except Exception:
            logging.exception("Scheduled rescan failed")
            status = "error"
            return []
        finally:
            scan_conn.close()
            state["scanning"] = False
            scan_lock.release()
            counts = {
                "added": sum(int(r.get("added", 0)) for r in results),
                "changed": sum(int(r.get("updated", 0)) for r in results),
                "removed": sum(int(r.get("missing", 0)) for r in results),
            }
            logging.info(
                "Finished scheduled rescan: status=%s added=%d changed=%d removed=%d",
                status,
                counts["added"],
                counts["changed"],
                counts["removed"],
            )
            with db_lock:
                db.set_meta(
                    conn,
                    "last_scheduled_scan",
                    {
                        "started": started,
                        "finished": time.time(),
                        "status": status,
                        "counts": counts,
                    },
                )

    def list_backups() -> dict[str, Any]:
        backups_dir: Path = cfg["backups_dir"]
        with db_lock:
            verified = set((db.get_meta(conn, "verified_backups") or []))
            last_backup = db.get_meta(conn, "last_backup")
        entries: list[dict[str, Any]] = []
        if backups_dir.is_dir():
            paths = sorted(
                backups_dir.glob("stash-*.db.gz"),
                key=lambda p: (p.stat().st_mtime_ns, p.name),
                reverse=True,
            )
            for p in paths:
                st = p.stat()
                entries.append(
                    {
                        "name": p.name,
                        "size": st.st_size,
                        "created": st.st_mtime,
                        "integrity_ok": p.name in verified,
                    }
                )
        sched = cfg["schedule"]
        return {
            "backups": entries,
            "last_backup": last_backup,
            "backup_time": sched["backup_time"],
            "backup_keep": sched["backup_keep"],
            "timezone": sched["timezone"],
        }

    def run_backup_sync(*, _before_check: Any = None) -> dict[str, Any]:
        with backup_lock:
            started = time.time()
            backups_dir: Path = cfg["backups_dir"]
            backups_dir.mkdir(parents=True, exist_ok=True)
            tz = ZoneInfo(cfg["schedule"]["timezone"])
            stamp = datetime.now(tz).strftime("%Y%m%d-%H%M%S")
            stem = f"stash-{stamp}"
            suffix = 1
            while (backups_dir / f"{stem}.db.gz").exists() or (backups_dir / f"{stem}.db").exists():
                stem = f"stash-{stamp}-{suffix}"
                suffix += 1
            db_tmp = backups_dir / f"{stem}.db"
            gz_path = backups_dir / f"{stem}.db.gz"
            gz_tmp = backups_dir / f".{stem}.db.gz.tmp"
            try:
                with db_lock:
                    dst = sqlite3.connect(str(db_tmp))
                    try:
                        conn.backup(dst)
                    finally:
                        dst.close()

                if _before_check is not None:
                    _before_check(db_tmp)

                chk_conn = sqlite3.connect(str(db_tmp))
                try:
                    chk = chk_conn.execute("PRAGMA integrity_check").fetchone()[0]
                finally:
                    chk_conn.close()
                if chk != "ok":
                    raise ValueError(f"Backup integrity_check failed: {chk}")

                with open(db_tmp, "rb") as src_fh, gzip.open(gz_tmp, "wb") as gz_fh:
                    shutil.copyfileobj(src_fh, gz_fh)
                os.replace(gz_tmp, gz_path)
                db_tmp.unlink(missing_ok=True)

                keep = cfg["schedule"]["backup_keep"]
                all_files = sorted(
                    backups_dir.glob("stash-*.db.gz"),
                    key=lambda p: (p.stat().st_mtime_ns, p.name),
                    reverse=True,
                )
                for old in all_files[keep:]:
                    old.unlink(missing_ok=True)
                kept_names = [p.name for p in all_files[:keep]]

                st = gz_path.stat()
                record = {
                    "started": started,
                    "finished": time.time(),
                    "status": "ok",
                    "file": gz_path.name,
                    "size": st.st_size,
                    "error": None,
                }
                with db_lock:
                    db.set_meta(conn, "last_backup", record)
                    db.set_meta(conn, "verified_backups", kept_names)
                return {
                    "name": gz_path.name,
                    "size": st.st_size,
                    "created": st.st_mtime,
                    "integrity_ok": True,
                }
            except Exception as exc:
                db_tmp.unlink(missing_ok=True)
                gz_tmp.unlink(missing_ok=True)
                gz_path.unlink(missing_ok=True)
                with db_lock:
                    db.set_meta(
                        conn,
                        "last_backup",
                        {
                            "started": started,
                            "finished": time.time(),
                            "status": "failed",
                            "file": None,
                            "size": 0,
                            "error": str(exc)[:200],
                        },
                    )
                raise

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if scan_on_startup:
            with db_lock:
                empty = conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
            if empty and cfg["roots"]:
                threading.Thread(target=run_scan_sync, daemon=True).start()
        stop_event = threading.Event()
        interval = cfg["scan_interval_seconds"]
        if interval > 0:
            def loop() -> None:
                while not stop_event.wait(interval):
                    run_scan_sync()
            threading.Thread(target=loop, daemon=True).start()

        async def _scheduler_loop() -> None:
            sched = cfg["schedule"]
            tz = ZoneInfo(sched["timezone"])
            last_backup_day: Any = None
            last_rescan_day: Any = None
            while not stop_event.is_set():
                now_local = datetime.now(tz)
                targets: list[tuple[datetime, str]] = []
                if sched["backup_enabled"]:
                    targets.append((_next_occurrence(now_local, sched["backup_time"], tz), "backup"))
                if sched["rescan_enabled"]:
                    targets.append((_next_occurrence(now_local, sched["rescan_time"], tz), "rescan"))
                if not targets:
                    return
                target, job_kind = min(targets, key=lambda t: t[0])
                logging.info("Next %s at %s", job_kind, target.isoformat())
                delay = max(1.0, (target - now_local).total_seconds())
                try:
                    await asyncio.sleep(min(delay, 3600.0))
                except asyncio.CancelledError:
                    return
                cur_local = datetime.now(tz)
                if cur_local < target:
                    continue
                if job_kind == "backup" and last_backup_day != cur_local.date():
                    last_backup_day = cur_local.date()
                    logging.info("Starting scheduled backup")
                    try:
                        res = await asyncio.to_thread(run_backup_sync)
                        logging.info("Finished scheduled backup: file=%s size=%d", res["name"], res["size"])
                    except Exception:
                        logging.exception("Scheduled backup failed")
                elif job_kind == "rescan" and last_rescan_day != cur_local.date():
                    last_rescan_day = cur_local.date()
                    try:
                        await asyncio.to_thread(run_scheduled_scan)
                    except Exception:
                        logging.exception("Scheduled rescan task failed")

        sched = cfg["schedule"]
        sched_task = (
            asyncio.create_task(_scheduler_loop()) if (sched["rescan_enabled"] or sched["backup_enabled"]) else None
        )
        yield
        stop_event.set()
        if sched_task is not None:
            sched_task.cancel()
            await asyncio.gather(sched_task, return_exceptions=True)
        with scan_lock:
            pass
        with backup_lock:
            pass
        conn.close()

    app = FastAPI(title="Stash", lifespan=lifespan)
    app.state.run_scan_sync = run_scan_sync
    app.state.run_scheduled_scan = run_scheduled_scan
    app.state.run_backup_sync = run_backup_sync
    app.state.scan_lock = scan_lock
    app.state.cfg = cfg

    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/state")
    def get_state() -> dict[str, Any]:
        with db_lock:
            st = db.get_state(conn, state["scanning"])
        st["write_enabled"] = cfg["write"]["enabled"]
        st["loose_folders"] = cfg["write"]["loose_folders"]
        st["max_upload_mb"] = cfg["write"]["max_upload_mb"]
        return st

    @app.post("/api/scan", status_code=202)
    def trigger_scan(retry_failed: bool = False) -> dict[str, Any]:
        if state["scanning"]:
            return {"status": "already_scanning"}
        threading.Thread(target=run_scan_sync, kwargs={"retry_failed": retry_failed}, daemon=True).start()
        return {"status": "started"}

    @app.post("/api/roots/{root_id}/confirm-missing", status_code=202)
    def confirm_missing(root_id: int) -> dict[str, Any]:
        if state["scanning"]:
            return {"status": "already_scanning"}
        with db_lock:
            exists = conn.execute("SELECT 1 FROM roots WHERE id = ?", (root_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="Root not found")
        threading.Thread(target=run_scan_sync, kwargs={"confirm_missing_root_id": root_id}, daemon=True).start()
        return {"status": "started"}

    @app.get("/api/items")
    def list_items(
        view: str = "library",
        q: str = "",
        kind: str = "",
        app_filter: str = Query("", alias="app"),
        tag: str = "",
        ext: str = "",
        types: list[str] = Query(default=[]),
        recent_days: int | None = Query(None, ge=1, le=3650),
        review: str = "",
        favorite: bool | None = None,
        availability: str = "",
        root_id: int | None = None,
        group_id: str = "",
        duplicates: bool = False,
        sort: str = "newest",
        limit: int = Query(120, ge=1, le=500),
        offset: int = Query(0, ge=0),
    ) -> dict[str, Any]:
        flat_types = [t.strip().lower() for raw_t in types for t in raw_t.split(",") if t.strip()]
        with db_lock:
            items, total, buckets = db.list_items(
                conn,
                view=view,
                q=q,
                kind=kind,
                app=app_filter,
                tag=tag,
                ext=ext,
                types=flat_types or None,
                recent_days=recent_days,
                review=review,
                favorite=favorite,
                availability=availability,
                root_id=root_id,
                group_id=group_id,
                duplicates=duplicates,
                sort=sort,
                limit=limit,
                offset=offset,
            )
        return {"items": items, "total": total, "buckets": buckets}

    @app.get("/api/items/{item_id}")
    def get_item(item_id: str) -> dict[str, Any]:
        with db_lock:
            item = db.get_item(conn, item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        return item

    @app.patch("/api/items")
    def patch_items(payload: PatchItemsRequest) -> dict[str, Any]:
        changes = payload.model_dump(exclude={"ids"}, exclude_unset=True)
        with db_lock:
            updated = db.patch_items(conn, payload.ids, changes)
        if not updated:
            raise HTTPException(status_code=404, detail="No matching items")
        return {"items": updated}

    @app.put("/api/items/{item_id}/favorite")
    def set_favorite(item_id: str) -> dict[str, Any]:
        with db_lock:
            updated = db.patch_items(conn, [item_id], {"favorite": True})
        if not updated:
            raise HTTPException(status_code=404, detail="Item not found")
        return updated[0]

    @app.delete("/api/items/{item_id}/favorite")
    def clear_favorite(item_id: str) -> dict[str, Any]:
        with db_lock:
            updated = db.patch_items(conn, [item_id], {"favorite": False})
        if not updated:
            raise HTTPException(status_code=404, detail="Item not found")
        return updated[0]

    @app.post("/api/items/forget")
    def forget_items(payload: ForgetRequest) -> dict[str, int]:
        with db_lock:
            forgotten = db.forget_items(conn, payload.ids)
        return {"forgotten": forgotten}

    @app.post("/api/items/{item_id}/reconcile")
    def reconcile_item(item_id: str, payload: ReconcileRequest) -> dict[str, Any]:
        with db_lock:
            item = db.reconcile_item(conn, item_id, payload.target_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item or merge target not found")
        return item

    @app.get("/api/backups")
    def get_backups() -> dict[str, Any]:
        return list_backups()

    @app.post("/api/backups")
    def post_backup() -> dict[str, Any]:
        try:
            created = run_backup_sync()
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Backup failed: {exc}") from exc
        data = list_backups()
        data["backup"] = created
        return data

    @app.get("/api/backup/db")
    def backup_db() -> FileResponse:
        fd, tmp_name = tempfile.mkstemp(prefix="stash-backup-", suffix=".db")
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            with db_lock:
                dst = sqlite3.connect(str(tmp_path))
                try:
                    conn.backup(dst)
                finally:
                    dst.close()
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
        return FileResponse(
            tmp_path,
            media_type="application/x-sqlite3",
            filename="stash-backup.db",
            headers={"Content-Disposition": 'attachment; filename="stash-backup.db"'},
            background=BackgroundTask(lambda: tmp_path.unlink(missing_ok=True)),
        )

    @app.get("/api/backup/json")
    def backup_json() -> Response:
        with db_lock:
            data = db.export_metadata(conn)
        return Response(
            content=json.dumps(data, indent=2),
            media_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="stash-metadata.json"'},
        )

    @app.post("/api/restore/db")
    async def restore_db(request: Request) -> dict[str, str]:
        raw = await request.body()
        if not raw or len(raw) > 200 * 1024 * 1024:
            raise HTTPException(status_code=400, detail="Backup file empty or exceeds 200 MB cap")
        if not raw.startswith(b"SQLite format 3\x00"):
            raise HTTPException(status_code=400, detail="File is not a valid SQLite database")
        fd, tmp_name = tempfile.mkstemp(prefix="stash-restore-", suffix=".db")
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            tmp_path.write_bytes(raw)
            with scan_lock:
                with db_lock:
                    try:
                        db.validate_and_restore_db(conn, tmp_path)
                    except (sqlite3.DatabaseError, ValueError) as exc:
                        raise HTTPException(status_code=400, detail=str(exc))
                    db.sync_roots(conn, cfg["roots"])
        finally:
            tmp_path.unlink(missing_ok=True)
        return {"status": "restored"}

    @app.post("/api/groups", status_code=201)
    def create_group(payload: CreateGroupRequest) -> dict[str, Any]:
        with db_lock:
            return db.create_group(
                conn,
                group_type=payload.type,
                name=payload.name,
                status=payload.status,
                notes=payload.notes,
                created=time.time(),
            )

    @app.patch("/api/groups/{group_id}")
    def patch_group(group_id: str, payload: PatchGroupRequest) -> dict[str, Any]:
        changes = payload.model_dump(exclude_unset=True)
        with db_lock:
            group = db.patch_group(conn, group_id, changes)
        if not group:
            raise HTTPException(status_code=404, detail="Group not found")
        return group

    @app.delete("/api/groups/{group_id}")
    def delete_group(group_id: str) -> dict[str, str]:
        with db_lock:
            ok = db.delete_group(conn, group_id)
        if not ok:
            raise HTTPException(status_code=404, detail="Group not found")
        return {"status": "deleted"}

    @app.post("/api/groups/{group_id}/items")
    def add_group_items(group_id: str, payload: GroupItemsRequest) -> dict[str, Any]:
        with db_lock:
            dom = (
                db.get_group_dominant_folder(conn, group_id, exclude_item_ids=set(payload.item_ids))
                if cfg["write"]["enabled"]
                else None
            )
            group = db.set_group_items(conn, group_id, payload.item_ids, role=payload.role)
            mismatch_ids: list[str] = []
            if group and dom is not None:
                added_items = db._fetch_by_ids(conn, payload.item_ids)
                for it in added_items:
                    if it["availability"] == "present" and suggestions.parent_folder(it["rel_path"]) != dom["folder"]:
                        mismatch_ids.append(it["id"])
        if not group:
            raise HTTPException(status_code=404, detail="Group not found")
        if dom is not None and mismatch_ids:
            group["suggested_move"] = {
                "folder": dom["folder"],
                "count": dom["count"],
                "total": dom["total"],
                "item_ids": mismatch_ids,
            }
        return group

    @app.post("/api/groups/{group_id}/remove")
    def remove_group_items(group_id: str, payload: GroupItemsRequest) -> dict[str, Any]:
        with db_lock:
            group = db.remove_group_items(conn, group_id, payload.item_ids)
        if not group:
            raise HTTPException(status_code=404, detail="Group not found")
        return group

    @app.get("/api/folders")
    def list_folders_route() -> dict[str, Any]:
        _require_write()
        with db_lock:
            folders = db.list_folders(conn, root_id=write_root_id)
        return {"write_enabled": True, "folders": folders}

    @app.post("/api/upload/suggest")
    def upload_suggest(payload: UploadSuggestRequest) -> dict[str, Any]:
        _require_write()
        with db_lock:
            return suggestions.suggest_upload_batch(conn, payload.filenames, cfg["write"]["loose_folders"])

    @app.post("/api/upload", status_code=201)
    async def upload_files(
        files: list[UploadFile] = File(...),
        folder: str = Form(""),
        new_subfolder: str = Form(""),
        tags: list[str] = Form(default=[]),
        group_id: str = Form(""),
        group: str = Form(""),
        note: str = Form(""),
    ) -> dict[str, Any]:
        target_root_id = _require_write()
        if not files:
            raise HTTPException(status_code=400, detail="No files provided")

        try:
            writer.resolve_target_folder(folder, new_subfolder, excludes=cfg["exclude"])
            for uf in files:
                fname = writer.sanitize_filename(uf.filename or "")
                if writer._is_excluded(fname, cfg["exclude"]):
                    raise writer.UnsafePathError(f"Filename matches excluded pattern: {fname}")
        except writer.WriterError as exc:
            for uf in files:
                await uf.close()
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

        flat_tags = [t.strip() for raw_t in tags for t in raw_t.split(",") if t.strip()]
        resolved_group_id: str | None = None
        group_ref = (group_id or group).strip()
        if group_ref:
            with db_lock:
                gr = conn.execute(
                    "SELECT id FROM groups WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1",
                    (group_ref, group_ref),
                ).fetchone()
            if gr:
                resolved_group_id = gr["id"]

        created_items: list[dict[str, Any]] = []
        created_ops: list[dict[str, Any]] = []

        async def _iter_chunks(uf: UploadFile):
            while True:
                chunk = await uf.read(1024 * 1024)
                if not chunk:
                    break
                yield chunk

        for uf in files:
            try:
                final_rel, _size, _mtime_ns = await writer.stream_upload_file(
                    cfg["write"]["root"],
                    folder,
                    uf.filename or "",
                    _iter_chunks(uf),
                    excludes=cfg["exclude"],
                    max_bytes=cfg["write"]["max_upload_bytes"],
                    new_subfolder=new_subfolder,
                    uid=cfg["write"]["puid"],
                    gid=cfg["write"]["pgid"],
                )
            except writer.WriterError as exc:
                raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
            finally:
                await uf.close()

            with db_lock:
                item = scanner.ingest_file(
                    conn,
                    root_id=target_root_id,
                    fs_root=cfg["write"]["root"],
                    rel_path=final_rel,
                    cache_dir=cfg["cache_dir"],
                    workers=cfg["preview_workers"],
                    tags=flat_tags,
                    group_id=resolved_group_id,
                    notes=note,
                )
                op = db.record_file_op(conn, op="upload", src="", dst=final_rel, item_id=item["id"])
            created_items.append(item)
            created_ops.append(op)

        return {"items": created_items, "ops": created_ops}

    @app.post("/api/items/move")
    def move_items_route(payload: MoveItemsRequest) -> dict[str, Any]:
        target_root_id = _require_write()
        try:
            writer.resolve_target_folder(payload.folder, payload.new_subfolder, excludes=cfg["exclude"])
        except writer.WriterError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

        with db_lock:
            existing = db._fetch_by_ids(conn, payload.item_ids)
        if not existing:
            raise HTTPException(status_code=404, detail="No matching items")
        by_id = {it["id"]: it for it in existing}
        for iid in payload.item_ids:
            it = by_id.get(iid)
            if not it:
                raise HTTPException(status_code=404, detail=f"Item not found: {iid}")
            if it["root_id"] != target_root_id:
                raise HTTPException(status_code=403, detail="Item belongs to a read-only root")
            if it["availability"] != "present":
                raise HTTPException(status_code=409, detail="Only present items can be moved")

        moved_items: list[dict[str, Any]] = []
        moved_ops: list[dict[str, Any]] = []
        moved_ids: set[str] = set()

        for iid in payload.item_ids:
            it = by_id[iid]
            old_rel = it["rel_path"]
            try:
                new_rel, mtime_ns, changed = writer.move_file(
                    cfg["write"]["root"],
                    old_rel,
                    payload.folder,
                    excludes=cfg["exclude"],
                    new_subfolder=payload.new_subfolder,
                    uid=cfg["write"]["puid"],
                    gid=cfg["write"]["pgid"],
                )
            except writer.WriterError as exc:
                raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

            with db_lock:
                if changed:
                    new_ext = Path(new_rel).suffix.lower().lstrip(".")
                    updated = db.move_item_path(conn, iid, new_rel, new_ext, mtime_ns)
                    op = db.record_file_op(conn, op="move", src=old_rel, dst=new_rel, item_id=iid)
                    moved_ops.append(op)
                    moved_ids.add(iid)
                    if updated:
                        moved_items.append(updated)
                else:
                    moved_items.append(it)

        if moved_ids:
            with db_lock:
                skipped = [x for x in (db.get_meta(conn, "organize_skipped") or []) if x not in moved_ids]
                db.set_meta(conn, "organize_skipped", skipped)

        return {"items": moved_items, "ops": moved_ops}

    @app.get("/api/organize/suggestions")
    def organize_suggestions(limit: int = Query(100, ge=1, le=500)) -> dict[str, Any]:
        _require_write()
        with db_lock:
            skipped = set(db.get_meta(conn, "organize_skipped") or [])
            sugs = suggestions.list_organize_suggestions(
                conn,
                cfg["write"]["loose_folders"],
                skipped_ids=skipped,
                hydrate_items_fn=db._hydrate_items,
                limit=limit,
            )
        return {
            "loose_folders": cfg["write"]["loose_folders"],
            "suggestions": sugs,
            "skipped_count": len(skipped),
        }

    @app.post("/api/organize/skip")
    def organize_skip(payload: OrganizeSkipRequest) -> dict[str, Any]:
        _require_write()
        with db_lock:
            if payload.reset:
                db.set_meta(conn, "organize_skipped", [])
                return {"skipped_count": 0}
            cur = list(db.get_meta(conn, "organize_skipped") or [])
            if payload.item_id and payload.item_id not in cur:
                cur.append(payload.item_id)
                db.set_meta(conn, "organize_skipped", cur)
            return {"skipped_count": len(cur)}

    @app.get("/api/file-ops")
    def get_file_ops(limit: int = Query(50, ge=1, le=200)) -> dict[str, Any]:
        _require_write()
        with db_lock:
            ops = db.list_file_ops(conn, limit=limit)
        return {"ops": ops}

    @app.post("/api/file-ops/{op_id}/undo")
    def undo_file_op(op_id: str) -> dict[str, Any]:
        _require_write()
        with db_lock:
            op = db.get_file_op(conn, op_id)
        if not op:
            raise HTTPException(status_code=404, detail="Operation not found")
        if op["op"] != "move":
            raise HTTPException(status_code=400, detail="Only move operations can be undone (files are never deleted)")
        if op["undone"]:
            raise HTTPException(status_code=409, detail="Operation has already been undone")

        try:
            restored_rel, mtime_ns, _changed = writer.move_file(
                cfg["write"]["root"],
                op["dst"],
                "",
                excludes=cfg["exclude"],
                exact_dst_rel=op["src"],
                uid=cfg["write"]["puid"],
                gid=cfg["write"]["pgid"],
            )
        except writer.WriterError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

        with db_lock:
            updated_item = None
            if op["item_id"]:
                new_ext = Path(restored_rel).suffix.lower().lstrip(".")
                updated_item = db.move_item_path(conn, op["item_id"], restored_rel, new_ext, mtime_ns)
            db.mark_file_op_undone(conn, op_id)
            undo_op = db.record_file_op(
                conn,
                op="undo",
                src=op["dst"],
                dst=restored_rel,
                item_id=op["item_id"],
            )
            orig_op = db.get_file_op(conn, op_id)
        return {"status": "undone", "op": orig_op, "undo_op": undo_op, "item": updated_item}

    @app.get("/api/items/{item_id}/thumb/{size}")
    def get_thumb(item_id: str, size: str) -> FileResponse:
        if size not in ("s", "l"):
            raise HTTPException(status_code=400, detail="Invalid size")
        s_path, l_path = thumb_paths(cfg["cache_dir"], item_id)
        target = (s_path if size == "s" else l_path).resolve()
        if not target.is_relative_to(cfg["cache_dir"].resolve()):
            raise HTTPException(status_code=403, detail="Invalid item id")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="Thumbnail not available")
        return FileResponse(
            target,
            media_type="image/webp",
            headers={
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "public, max-age=3600",
            },
        )

    @app.get("/api/items/{item_id}/file")
    def get_file(item_id: str) -> FileResponse:
        with db_lock:
            target, filename = _resolve_item_file(conn, item_id)
        safe_name = filename.replace('"', "")
        return FileResponse(
            target,
            filename=safe_name,
            headers={
                "Content-Disposition": f'attachment; filename="{safe_name}"',
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "sandbox",
            },
        )

    @app.get("/api/items/{item_id}/members")
    def get_item_members(item_id: str) -> dict[str, Any]:
        with db_lock:
            target, _ = _resolve_item_file(conn, item_id)
        if target.suffix.lower().lstrip(".") not in {"zip", "procreate", "brush", "brushset"}:
            raise HTTPException(status_code=400, detail="Not a ZIP-based archive")
        try:
            members, total = list_zip_members(target)
        except (zipfile.BadZipFile, OSError) as exc:
            raise HTTPException(status_code=422, detail="Unable to read archive contents") from exc
        return {"members": members, "total": total}

    if WEB_DIST.is_dir():
        assets_dir = WEB_DIST / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

        @app.get("/{full_path:path}")
        def serve_spa(full_path: str) -> Response:
            if full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="Not found")
            candidate = (WEB_DIST / full_path).resolve()
            if full_path and candidate.is_file() and candidate.is_relative_to(WEB_DIST.resolve()):
                return FileResponse(candidate)
            return FileResponse(WEB_DIST / "index.html")

    return app


def main() -> None:
    import uvicorn
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    uvicorn.run(
        create_app(),
        host=os.environ.get("STASH_HOST", "127.0.0.1"),
        port=int(os.environ.get("STASH_PORT", "8000")),
    )
