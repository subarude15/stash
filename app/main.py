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
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.background import BackgroundTask

from . import db, duplicates, junk, scanner, suggestions, writer
from .previews import list_zip_members, thumb_paths
from .scanner import DEFAULT_EXCLUDES, scan_all

mimed = mimetypes.add_type("application/manifest+json", ".webmanifest")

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
    timezone_name = str(sched_raw.get("timezone", "America/New_York")).strip()
    _parse_hhmm(rescan_time)
    _parse_hhmm(backup_time)
    ZoneInfo(timezone_name)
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
    trash_dir = writer._validate_trash_dir_name(str(write_raw.get("trash_dir", "_Stash_Trash")))
    trash_retention_days = max(0, int(write_raw.get("trash_retention_days", 0)))

    excludes = list(raw.get("exclude", DEFAULT_EXCLUDES))
    if trash_dir not in excludes:
        excludes.append(trash_dir)

    junk_raw = raw.get("junk") or {}
    junk_patterns = list(junk_raw.get("patterns", junk.DEFAULT_JUNK_PATTERNS))
    return {
        "data_dir": data_dir,
        "cache_dir": cache_dir,
        "backups_dir": data_dir / "backups",
        "db_path": data_dir / "stash.db",
        "scan_interval_seconds": int(raw.get("scan_interval_seconds", 0)),
        "preview_workers": int(raw.get("preview_workers", 2)),
        "exclude": excludes,
        "roots": roots,
        "schedule": {
            "rescan_enabled": bool(sched_raw.get("rescan_enabled", True)),
            "rescan_time": rescan_time,
            "backup_enabled": bool(sched_raw.get("backup_enabled", True)),
            "backup_time": backup_time,
            "backup_keep": backup_keep,
            "timezone": timezone_name,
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
            "trash_dir": trash_dir,
            "trash_retention_days": trash_retention_days,
        },
        "junk": {
            "patterns": junk_patterns,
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
    async_job: bool = False


class OrganizeSkipRequest(BaseModel):
    item_id: str | None = None
    reset: bool = False


class TrashRequest(BaseModel):
    item_ids: list[str] | None = Field(default=None, max_length=2000)
    folder: str | None = None
    async_job: bool = False


class TrashRestoreRequest(BaseModel):
    op_ids: list[str] | None = None
    trash_ids: list[str] | None = None
    batch_id: str | None = None
    async_job: bool = False


class TrashEmptyRequest(BaseModel):
    confirm: str = ""
    trash_ids: list[str] | None = None
    batch_id: str | None = None
    all: bool = False
    async_job: bool = False


class JunkDismissRequest(BaseModel):
    key: str | None = None
    reset: bool = False


class DuplicateResolveGroup(BaseModel):
    keep_id: str
    trash_ids: list[str] = Field(min_length=1, max_length=500)


class DuplicateResolveRequest(BaseModel):
    groups: list[DuplicateResolveGroup] = Field(min_length=1, max_length=1000)
    async_job: bool = False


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
        with db_lock:
            db.fail_stale_running_jobs(conn)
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

        def run_trash_retention_purge() -> dict[str, Any]:
            days = cfg["write"]["trash_retention_days"]
            if not cfg["write"]["enabled"] or days <= 0:
                return {"purged": 0}
            cutoff = time.time() - days * 86400
            with db_lock:
                old_rows = [
                    r for r in db.list_trash_items(conn, state="trashed", limit=5000)
                    if r["trashed_at"] < cutoff
                ]
            purged = 0
            purge_batch_id = str(uuid.uuid4())
            for t in old_rows:
                try:
                    writer.purge_trashed_file(
                        cfg["write"]["root"],
                        t["trash_rel_path"],
                        trash_dir=cfg["write"]["trash_dir"],
                    )
                except writer.WriterError as exc:
                    logging.warning("Retention purge failed for %s: %s", t["trash_rel_path"], exc)
                    continue
                with db_lock:
                    db.mark_trash_state(conn, t["id"], "purged")
                    db.record_file_op(
                        conn,
                        op="purge",
                        src=t["trash_rel_path"],
                        dst="",
                        item_id=t["item_id"],
                        batch_id=purge_batch_id,
                    )
                purged += 1
            logging.info("Trash retention purge removed %d item(s) older than %d days", purged, days)
            return {"purged": purged, "days": days}

        async def _scheduler_loop() -> None:
            sched = cfg["schedule"]
            tz = ZoneInfo(sched["timezone"])
            last_backup_day: Any = None
            last_rescan_day: Any = None
            last_purge_day: Any = None
            while not stop_event.is_set():
                now_local = datetime.now(tz)
                targets: list[tuple[datetime, str]] = []
                if sched["backup_enabled"]:
                    targets.append((_next_occurrence(now_local, sched["backup_time"], tz), "backup"))
                if sched["rescan_enabled"]:
                    targets.append((_next_occurrence(now_local, sched["rescan_time"], tz), "rescan"))
                if cfg["write"]["enabled"] and cfg["write"]["trash_retention_days"] > 0:
                    targets.append((_next_occurrence(now_local, "04:00", tz), "trash_purge"))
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
                elif job_kind == "trash_purge" and last_purge_day != cur_local.date():
                    last_purge_day = cur_local.date()
                    try:
                        await asyncio.to_thread(run_trash_retention_purge)
                    except Exception:
                        logging.exception("Scheduled trash retention purge failed")

        sched = cfg["schedule"]
        sched_task = (
            asyncio.create_task(_scheduler_loop())
            if (sched["rescan_enabled"] or sched["backup_enabled"] or (cfg["write"]["enabled"] and cfg["write"]["trash_retention_days"] > 0))
            else None
        )
        app.state.run_trash_retention_purge = run_trash_retention_purge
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
        st["trash_dir"] = cfg["write"]["trash_dir"]
        st["trash_retention_days"] = cfg["write"]["trash_retention_days"]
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
        found_ids = {it["id"] for it in updated}
        failed = [{"id": iid, "error": "Item not found"} for iid in payload.ids if iid not in found_ids]
        return {"items": updated, "failed": failed}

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
            added_items = db._fetch_by_ids(conn, payload.item_ids) if group else []
            if group and dom is not None:
                for it in added_items:
                    if it["availability"] == "present" and suggestions.parent_folder(it["rel_path"]) != dom["folder"]:
                        mismatch_ids.append(it["id"])
        if not group:
            raise HTTPException(status_code=404, detail="Group not found")
        found_ids = {it["id"] for it in added_items}
        failed = [{"id": iid, "error": "Item not found"} for iid in payload.item_ids if iid not in found_ids]
        group["failed"] = failed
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
        for f in folders:
            reason = writer.get_protected_folder_reason(
                f["path"],
                excludes=cfg["exclude"],
                trash_dir=cfg["write"]["trash_dir"],
            )
            f["protected"] = reason is not None
            f["protected_reason"] = reason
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

    def _spawn_job(
        *,
        kind: str,
        label: str,
        batch_id: str,
        total: int,
        item_ids: list[str],
        worker_fn: Any,
    ) -> JSONResponse:
        with db_lock:
            job = db.create_job(
                conn,
                kind=kind,
                label=label,
                batch_id=batch_id,
                total=total,
                item_ids=item_ids,
            )
        job_id = job["id"]

        def _runner() -> None:
            try:
                worker_fn(job_id)
            except Exception as exc:
                logging.exception("Background job %s (%s) failed", job_id, kind)
                with db_lock:
                    db.update_job_progress(
                        conn,
                        job_id,
                        status="failed",
                        error=str(exc)[:300] or "Unexpected error",
                        finished=True,
                    )

        threading.Thread(target=_runner, daemon=True).start()
        return JSONResponse(status_code=202, content={"job_id": job_id, "job": job})

    @app.get("/api/jobs")
    def list_jobs_route(limit: int = Query(15, ge=1, le=50)) -> dict[str, Any]:
        _require_write()
        with db_lock:
            return {"jobs": db.list_jobs(conn, limit=limit)}

    @app.get("/api/jobs/{job_id}")
    def get_job_route(job_id: str) -> dict[str, Any]:
        _require_write()
        with db_lock:
            job = db.get_job(conn, job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        return job

    @app.post("/api/items/move")
    def move_items_route(payload: MoveItemsRequest) -> Any:
        target_root_id = _require_write()
        try:
            writer.resolve_target_folder(payload.folder, payload.new_subfolder, excludes=cfg["exclude"])
        except writer.WriterError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

        with db_lock:
            existing = db._fetch_by_ids(conn, payload.item_ids)
        by_id = {it["id"]: it for it in existing}

        def _execute_move(job_id: str | None = None) -> dict[str, Any]:
            moved_ids_order: list[str] = []
            unchanged_items: list[dict[str, Any]] = []
            moved_ops: list[dict[str, Any]] = []
            moved_ids: set[str] = set()
            failed: list[dict[str, str]] = []
            done_cnt = 0
            last_flush = time.monotonic()

            for idx, iid in enumerate(payload.item_ids):
                it = by_id.get(iid)
                if not it:
                    failed.append({"id": iid, "path": iid, "error": "Item not found"})
                elif it["root_id"] != target_root_id:
                    failed.append({"id": iid, "path": it["rel_path"], "error": "Item belongs to a read-only root"})
                elif it["availability"] != "present":
                    failed.append({"id": iid, "path": it["rel_path"], "error": "Only present items can be moved"})
                else:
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
                        if changed:
                            new_ext = Path(new_rel).suffix.lower().lstrip(".")
                            with db_lock:
                                db.move_item_path(conn, iid, new_rel, new_ext, mtime_ns, commit=False, hydrate=False)
                                op = db.record_file_op(
                                    conn, op="move", src=old_rel, dst=new_rel, item_id=iid, commit=False, hydrate=False
                                )
                            moved_ops.append(op)
                            moved_ids.add(iid)
                            moved_ids_order.append(iid)
                        else:
                            unchanged_items.append(it)
                    except writer.WriterError as exc:
                        failed.append({"id": iid, "path": old_rel, "error": str(exc)})

                done_cnt = idx + 1
                if job_id and (done_cnt % 10 == 0 or (time.monotonic() - last_flush) >= 0.2):
                    with db_lock:
                        db.update_job_progress(conn, job_id, done=done_cnt, commit=False)
                        conn.commit()
                    last_flush = time.monotonic()

            with db_lock:
                if moved_ids:
                    skipped = [x for x in (db.get_meta(conn, "organize_skipped") or []) if x not in moved_ids]
                    db.set_meta(conn, "organize_skipped", skipped)
                conn.commit()
                hydrated_moved = db._fetch_by_ids(conn, moved_ids_order) if moved_ids_order else []

            moved_items = [*hydrated_moved, *unchanged_items]
            res = {"items": moved_items, "ops": moved_ops, "failed": failed}
            if job_id:
                ok_cnt = len(moved_items)
                status = "partial" if ok_cnt > 0 and failed else ("failed" if ok_cnt == 0 and failed else "done")
                err = f"{len(failed)} failed" if failed else ""
                with db_lock:
                    db.update_job_progress(
                        conn,
                        job_id,
                        done=done_cnt,
                        status=status,
                        error=err,
                        result={"count": ok_cnt, "failed": failed, "moved_ids": [i["id"] for i in moved_items]},
                        finished=True,
                    )
            return res

        if payload.async_job:
            valid_pre = [by_id[iid] for iid in payload.item_ids if iid in by_id]
            if not valid_pre:
                raise HTTPException(status_code=404, detail="Item not found")
            if all(it["root_id"] != target_root_id for it in valid_pre):
                raise HTTPException(status_code=403, detail="Item belongs to a read-only root")
            n = len(payload.item_ids)
            return _spawn_job(
                kind="move",
                label=f"Moving {n} {'item' if n == 1 else 'items'}…",
                batch_id="",
                total=n,
                item_ids=list(payload.item_ids),
                worker_fn=_execute_move,
            )

        res = _execute_move(None)
        if not res["items"] and res["failed"]:
            if any("read-only" in f["error"] or "escapes" in f["error"] for f in res["failed"]):
                raise HTTPException(status_code=403, detail=res["failed"][0]["error"])
            if len(res["failed"]) == len(payload.item_ids) and all("not found" in f["error"].lower() for f in res["failed"]):
                raise HTTPException(status_code=404, detail=res["failed"][0]["error"])
        return res

    def _restore_one_trash_row(
        tr: dict[str, Any],
        restore_batch_id: str,
        *,
        commit: bool = True,
        hydrate: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        restored_rel, size, mtime_ns = writer.restore_trashed_file(
            cfg["write"]["root"],
            tr["trash_rel_path"],
            tr["orig_rel_path"],
            trash_dir=cfg["write"]["trash_dir"],
            excludes=cfg["exclude"],
            uid=cfg["write"]["puid"],
            gid=cfg["write"]["pgid"],
        )
        with db_lock:
            item = db.restore_item_row(
                conn,
                tr["metadata"],
                root_id=tr["root_id"],
                restored_rel_path=restored_rel,
                size=size,
                mtime_ns=mtime_ns,
                commit=False,
                hydrate=False,
            )
            db.mark_trash_state(conn, tr["id"], "restored", commit=False)
            if tr.get("op_id"):
                db.mark_file_op_undone(conn, tr["op_id"], commit=False)
            rop = db.record_file_op(
                conn,
                op="restore",
                src=tr["trash_rel_path"],
                dst=restored_rel,
                item_id=item["id"],
                batch_id=restore_batch_id,
                commit=False,
                hydrate=False,
            )
            if commit:
                conn.commit()
            if hydrate:
                item = db.get_item(conn, item["id"]) or item
                rop = db.get_file_op(conn, rop["id"]) or rop
        return item, rop

    @app.post("/api/trash")
    def trash_items_route(payload: TrashRequest) -> Any:
        target_root_id = _require_write()
        ids = list(dict.fromkeys(payload.item_ids or []))
        folder_rel = (payload.folder or "").strip()
        if not ids and not folder_rel:
            raise HTTPException(status_code=400, detail="Provide item_ids or folder to move to Trash")

        batch_id = str(uuid.uuid4())
        batch_slug = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H%M%S')}-{batch_id[:8]}"
        trash_dir = cfg["write"]["trash_dir"]

        folder_files: list[str] = []
        if folder_rel:
            try:
                folder_files = writer.collect_folder_rel_paths(
                    cfg["write"]["root"],
                    folder_rel,
                    excludes=cfg["exclude"],
                    trash_dir=trash_dir,
                )
            except writer.WriterError as exc:
                raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
            if not ids and not folder_files:
                raise HTTPException(status_code=400, detail="Folder contains no files to move to Trash")

        with db_lock:
            snaps = db.batch_snapshot_item_metadata(conn, ids)
            folder_items_by_rel: dict[str, str] = {}
            if folder_files:
                fr_rows = conn.execute(
                    "SELECT id, rel_path FROM items WHERE root_id = ? AND (rel_path = ? OR rel_path LIKE ?)",
                    (target_root_id, folder_rel.strip("/"), f"{folder_rel.strip('/')}/%"),
                ).fetchall()
                missing_snap_ids: list[str] = []
                for fr in fr_rows:
                    folder_items_by_rel[fr["rel_path"]] = fr["id"]
                    if fr["id"] not in snaps:
                        missing_snap_ids.append(fr["id"])
                if missing_snap_ids:
                    snaps.update(db.batch_snapshot_item_metadata(conn, missing_snap_ids))

        # Deduplicate targets before launching work so job `total` matches actual operations cleanly.
        seen_rels: set[str] = set()
        folder_targets: list[str] = []
        for iid in ids:
            snap = snaps.get(iid)
            if snap:
                seen_rels.add(snap["rel_path"])
        for rel in folder_files:
            if rel not in seen_rels:
                seen_rels.add(rel)
                folder_targets.append(rel)

        total_targets = len(ids) + len(folder_targets)
        affected_ids = list(dict.fromkeys([*ids, *(folder_items_by_rel[r] for r in folder_targets if r in folder_items_by_rel)]))

        def _execute_trash(job_id: str | None = None) -> dict[str, Any]:
            trashed_rows: list[dict[str, Any]] = []
            ops: list[dict[str, Any]] = []
            failed: list[dict[str, str]] = []
            removed_catalog_ids: set[str] = set()
            total_bytes = 0
            done_cnt = 0
            last_flush = time.monotonic()

            for iid in ids:
                snap = snaps.get(iid)
                if not snap:
                    failed.append({"id": iid, "path": iid, "error": "Item not found"})
                elif snap["root_id"] != target_root_id:
                    failed.append({"id": iid, "path": snap["rel_path"], "error": "Item belongs to a read-only root"})
                else:
                    try:
                        trash_rel, size, _mtime_ns = writer.trash_file(
                            cfg["write"]["root"],
                            snap["rel_path"],
                            batch_slug,
                            trash_dir=trash_dir,
                            excludes=cfg["exclude"],
                            uid=cfg["write"]["puid"],
                            gid=cfg["write"]["pgid"],
                        )
                        with db_lock:
                            op = db.record_file_op(
                                conn,
                                op="trash",
                                src=snap["rel_path"],
                                dst=trash_rel,
                                item_id=iid,
                                batch_id=batch_id,
                                commit=False,
                                hydrate=False,
                            )
                            tr = db.record_trash_item(
                                conn,
                                batch_id=batch_id,
                                op_id=op["id"],
                                item_id=iid,
                                root_id=snap["root_id"],
                                orig_rel_path=snap["rel_path"],
                                trash_rel_path=trash_rel,
                                title=snap["title"],
                                ext=snap["ext"],
                                size=size,
                                metadata=snap,
                                commit=False,
                                hydrate=False,
                            )
                            db.remove_item_from_catalog(conn, iid, prune_hints=False, commit=False)
                        removed_catalog_ids.add(iid)
                        trashed_rows.append(tr)
                        ops.append(op)
                        total_bytes += size
                    except writer.WriterError as exc:
                        failed.append({"id": iid, "path": snap["rel_path"], "error": str(exc)})

                done_cnt += 1
                if done_cnt % 10 == 0 or (time.monotonic() - last_flush) >= 0.2:
                    with db_lock:
                        if job_id:
                            db.update_job_progress(conn, job_id, done=done_cnt, commit=False)
                        conn.commit()
                    last_flush = time.monotonic()

            for rel in folder_targets:
                iid = folder_items_by_rel.get(rel) or str(uuid.uuid4())
                snap = snaps.get(iid) or {
                    "id": iid,
                    "root_id": target_root_id,
                    "rel_path": rel,
                    "ext": os.path.splitext(rel)[1].lower().lstrip("."),
                    "size": 0,
                    "mtime_ns": 0,
                    "hash": None,
                    "kind": "other",
                    "title": os.path.splitext(os.path.basename(rel))[0] or os.path.basename(rel),
                    "notes": "",
                    "status": "",
                    "favorite": False,
                    "review": "unreviewed",
                    "preview": "none",
                    "preview_w": None,
                    "preview_h": None,
                    "first_seen": time.time(),
                    "apps": [],
                    "tags": [],
                    "groups": [],
                }
                try:
                    trash_rel, size, _mtime_ns = writer.trash_file(
                        cfg["write"]["root"],
                        rel,
                        batch_slug,
                        trash_dir=trash_dir,
                        excludes=cfg["exclude"],
                        uid=cfg["write"]["puid"],
                        gid=cfg["write"]["pgid"],
                    )
                    with db_lock:
                        op = db.record_file_op(
                            conn,
                            op="trash",
                            src=rel,
                            dst=trash_rel,
                            item_id=iid,
                            batch_id=batch_id,
                            commit=False,
                            hydrate=False,
                        )
                        tr = db.record_trash_item(
                            conn,
                            batch_id=batch_id,
                            op_id=op["id"],
                            item_id=iid,
                            root_id=target_root_id,
                            orig_rel_path=rel,
                            trash_rel_path=trash_rel,
                            title=snap["title"],
                            ext=snap["ext"],
                            size=size,
                            metadata=snap,
                            commit=False,
                            hydrate=False,
                        )
                        if folder_items_by_rel.get(rel):
                            db.remove_item_from_catalog(conn, iid, prune_hints=False, commit=False)
                            removed_catalog_ids.add(iid)
                    trashed_rows.append(tr)
                    ops.append(op)
                    total_bytes += size
                except writer.WriterError as exc:
                    failed.append({"id": rel, "path": rel, "error": str(exc)})

                done_cnt += 1
                if done_cnt % 10 == 0 or (time.monotonic() - last_flush) >= 0.2:
                    with db_lock:
                        if job_id:
                            db.update_job_progress(conn, job_id, done=done_cnt, commit=False)
                        conn.commit()
                    last_flush = time.monotonic()

            with db_lock:
                if removed_catalog_ids:
                    db._prune_reconcile_hints(conn, removed_catalog_ids)
                conn.commit()

            res = {
                "batch_id": batch_id,
                "batch_slug": batch_slug,
                "trashed": trashed_rows,
                "failed": failed,
                "ops": ops,
                "total_bytes": total_bytes,
            }
            if job_id:
                ok_cnt = len(trashed_rows)
                status = "partial" if ok_cnt > 0 and failed else ("failed" if ok_cnt == 0 and failed else "done")
                err = f"{len(failed)} failed" if failed else ""
                with db_lock:
                    db.update_job_progress(
                        conn,
                        job_id,
                        done=done_cnt,
                        status=status,
                        error=err,
                        result={
                            "batch_id": batch_id,
                            "count": ok_cnt,
                            "total_bytes": total_bytes,
                            "failed": failed,
                            "trashed_item_ids": [t["item_id"] for t in trashed_rows],
                        },
                        finished=True,
                    )
            return res

        if payload.async_job:
            lbl = (
                f"Moving folder {folder_rel} to Trash…"
                if folder_rel
                else f"Moving {total_targets} {'item' if total_targets == 1 else 'items'} to Trash…"
            )
            return _spawn_job(
                kind="trash_folder" if folder_rel else "trash",
                label=lbl,
                batch_id=batch_id,
                total=total_targets,
                item_ids=affected_ids,
                worker_fn=_execute_trash,
            )

        return _execute_trash(None)

    @app.get("/api/trash")
    def get_trash_route() -> dict[str, Any]:
        _require_write()
        with db_lock:
            items = db.list_trash_items(conn, state="trashed", limit=500)
        batches_map: dict[str, dict[str, Any]] = {}
        total_size = 0
        for it in items:
            total_size += int(it["size"] or 0)
            b = batches_map.get(it["batch_id"])
            if b is None:
                b = {
                    "batch_id": it["batch_id"],
                    "trashed_at": it["trashed_at"],
                    "total_size": 0,
                    "items": [],
                }
                batches_map[it["batch_id"]] = b
            b["total_size"] += int(it["size"] or 0)
            b["items"].append(it)
        batches = sorted(batches_map.values(), key=lambda x: x["trashed_at"], reverse=True)
        return {
            "items": items,
            "batches": batches,
            "total_count": len(items),
            "total_size": total_size,
            "trash_dir": cfg["write"]["trash_dir"],
            "trash_retention_days": cfg["write"]["trash_retention_days"],
        }

    @app.post("/api/trash/restore")
    def restore_trash_route(payload: TrashRestoreRequest) -> Any:
        _require_write()
        targets: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        with db_lock:
            all_trashed = db.list_trash_items(conn, state="trashed", limit=2000)
        by_id = {t["id"]: t for t in all_trashed}
        by_op = {t["op_id"]: t for t in all_trashed}
        for tid in payload.trash_ids or []:
            if tid in by_id and tid not in seen_ids:
                targets.append(by_id[tid])
                seen_ids.add(tid)
        for oid in payload.op_ids or []:
            if oid in by_op and by_op[oid]["id"] not in seen_ids:
                targets.append(by_op[oid])
                seen_ids.add(by_op[oid]["id"])
        if payload.batch_id:
            for t in all_trashed:
                if t["batch_id"] == payload.batch_id and t["id"] not in seen_ids:
                    targets.append(t)
                    seen_ids.add(t["id"])

        requested = len(payload.trash_ids or []) + len(payload.op_ids or [])
        if payload.batch_id and not targets:
            raise HTTPException(status_code=404, detail="Trash batch not found or already restored")

        restore_batch_id = str(uuid.uuid4())

        def _execute_restore(job_id: str | None = None) -> dict[str, Any]:
            restored_ids: list[str] = []
            ops: list[dict[str, Any]] = []
            failed: list[dict[str, str]] = []
            restored_batches: set[str] = set()
            restored_item_ids: set[str] = set()
            done_cnt = 0
            last_flush = time.monotonic()

            for t in targets:
                try:
                    item, rop = _restore_one_trash_row(t, restore_batch_id, commit=False, hydrate=False)
                    restored_ids.append(item["id"])
                    ops.append(rop)
                    restored_batches.add(t["batch_id"])
                    restored_item_ids.add(t["item_id"])
                except writer.WriterError as exc:
                    failed.append({"id": t["id"], "path": t["orig_rel_path"], "error": str(exc)})

                done_cnt += 1
                if done_cnt % 10 == 0 or (time.monotonic() - last_flush) >= 0.2:
                    with db_lock:
                        if job_id:
                            db.update_job_progress(conn, job_id, done=done_cnt, commit=False)
                        conn.commit()
                    last_flush = time.monotonic()

            with db_lock:
                conn.commit()
                reverted_keep_items: list[dict[str, Any]] = []
                if restored_batches:
                    keep_ids = db.reverse_duplicate_merges_for_restore(conn, restored_batches, restored_item_ids)
                    if keep_ids:
                        reverted_keep_items = db._fetch_by_ids(conn, keep_ids)
                restored_items = db._fetch_by_ids(conn, restored_ids) if restored_ids else []

            if requested > 0 and not targets and not failed:
                for tid in payload.trash_ids or []:
                    failed.append({"id": tid, "path": tid, "error": "Trash item not found"})
                for oid in payload.op_ids or []:
                    failed.append({"id": oid, "path": oid, "error": "Trash op not found"})

            res = {
                "restored": restored_items,
                "items": restored_items,
                "reverted_keep_items": reverted_keep_items,
                "ops": ops,
                "failed": failed,
            }
            if job_id:
                ok_cnt = len(restored_items)
                status = "partial" if ok_cnt > 0 and failed else ("failed" if ok_cnt == 0 and failed else "done")
                err = f"{len(failed)} failed" if failed else ""
                with db_lock:
                    db.update_job_progress(
                        conn,
                        job_id,
                        done=done_cnt,
                        status=status,
                        error=err,
                        result={"count": ok_cnt, "failed": failed},
                        finished=True,
                    )
            return res

        if payload.async_job:
            n = len(targets)
            return _spawn_job(
                kind="restore",
                label=f"Restoring {n} {'item' if n == 1 else 'items'}…",
                batch_id=restore_batch_id,
                total=n,
                item_ids=[t["item_id"] for t in targets],
                worker_fn=_execute_restore,
            )

        return _execute_restore(None)

    @app.post("/api/trash/empty")
    def empty_trash_route(payload: TrashEmptyRequest) -> Any:
        _require_write()
        if payload.confirm.strip() != "EMPTY":
            raise HTTPException(status_code=400, detail="Confirmation token 'EMPTY' is required to permanently delete files")

        with db_lock:
            all_trashed = db.list_trash_items(conn, state="trashed", limit=2000)

        targets: list[dict[str, Any]] = []
        if payload.all:
            targets = all_trashed
        else:
            tids = set(payload.trash_ids or [])
            for t in all_trashed:
                if t["id"] in tids or (payload.batch_id and t["batch_id"] == payload.batch_id):
                    targets.append(t)

        purge_batch_id = str(uuid.uuid4())

        def _execute_empty(job_id: str | None = None) -> dict[str, Any]:
            purged: list[str] = []
            ops: list[dict[str, Any]] = []
            failed: list[dict[str, str]] = []
            done_cnt = 0
            last_flush = time.monotonic()

            for t in targets:
                try:
                    writer.purge_trashed_file(
                        cfg["write"]["root"],
                        t["trash_rel_path"],
                        trash_dir=cfg["write"]["trash_dir"],
                    )
                    with db_lock:
                        db.mark_trash_state(conn, t["id"], "purged", commit=False)
                        op = db.record_file_op(
                            conn,
                            op="purge",
                            src=t["trash_rel_path"],
                            dst="",
                            item_id=t["item_id"],
                            batch_id=purge_batch_id,
                            commit=False,
                            hydrate=False,
                        )
                    purged.append(t["id"])
                    ops.append(op)
                except writer.WriterError as exc:
                    failed.append({"id": t["id"], "path": t["orig_rel_path"], "error": str(exc)})

                done_cnt += 1
                if done_cnt % 10 == 0 or (time.monotonic() - last_flush) >= 0.2:
                    with db_lock:
                        if job_id:
                            db.update_job_progress(conn, job_id, done=done_cnt, commit=False)
                        conn.commit()
                    last_flush = time.monotonic()

            with db_lock:
                conn.commit()

            res = {"purged": purged, "ops": ops, "failed": failed}
            if job_id:
                ok_cnt = len(purged)
                status = "partial" if ok_cnt > 0 and failed else ("failed" if ok_cnt == 0 and failed else "done")
                err = f"{len(failed)} failed" if failed else ""
                with db_lock:
                    db.update_job_progress(
                        conn,
                        job_id,
                        done=done_cnt,
                        status=status,
                        error=err,
                        result={"count": ok_cnt, "failed": failed},
                        finished=True,
                    )
            return res

        if payload.async_job:
            n = len(targets)
            return _spawn_job(
                kind="empty_trash",
                label=f"Permanently deleting {n} {'item' if n == 1 else 'items'}…",
                batch_id=purge_batch_id,
                total=n,
                item_ids=[],
                worker_fn=_execute_empty,
            )

        return _execute_empty(None)

    @app.get("/api/junk/candidates")
    def junk_candidates_route() -> dict[str, Any]:
        _require_write()
        with db_lock:
            dismissed = set(db.get_meta(conn, "junk_dismissed") or [])
            return junk.find_junk_candidates(
                conn,
                cfg["junk"]["patterns"],
                root_id=write_root_id,
                dismissed_keys=dismissed,
                hydrate_items_fn=db._hydrate_items,
            )

    @app.post("/api/junk/dismiss")
    def junk_dismiss_route(payload: JunkDismissRequest) -> dict[str, Any]:
        _require_write()
        with db_lock:
            if payload.reset:
                db.set_meta(conn, "junk_dismissed", [])
                return {"dismissed_count": 0}
            cur = list(db.get_meta(conn, "junk_dismissed") or [])
            if payload.key and payload.key not in cur:
                cur.append(payload.key)
                db.set_meta(conn, "junk_dismissed", cur)
            return {"dismissed_count": len(cur)}

    @app.get("/api/duplicates")
    def get_duplicates_route() -> dict[str, Any]:
        rid = _pick_write_root_id() if cfg["write"]["enabled"] else None
        with db_lock:
            return duplicates.find_duplicate_groups(
                conn,
                root_id=rid,
                trash_dir=cfg["write"]["trash_dir"],
                loose_folders=cfg["write"]["loose_folders"],
                hydrate_items_fn=db._hydrate_items,
            )

    @app.post("/api/duplicates/resolve")
    def resolve_duplicates_route(payload: DuplicateResolveRequest) -> Any:
        target_root_id = _require_write()
        batch_id = str(uuid.uuid4())
        batch_slug = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H%M%S')}-{batch_id[:8]}"
        trash_dir = cfg["write"]["trash_dir"]

        # Pre-validate and batch-snapshot all groups cleanly under db_lock
        plan: list[tuple[str, list[dict[str, Any]]]] = []
        pre_failed: list[dict[str, str]] = []
        seen_trash_ids: set[str] = set()
        all_trash_ids: list[str] = []

        with db_lock:
            keep_ids_req = [grp.keep_id for grp in payload.groups]
            keep_rows_by_id: dict[str, sqlite3.Row] = {}
            if keep_ids_req:
                ph = ",".join("?" * len(keep_ids_req))
                for row in conn.execute(
                    f"SELECT id, root_id, hash, availability FROM items WHERE id IN ({ph})",
                    tuple(keep_ids_req),
                ).fetchall():
                    keep_rows_by_id[row["id"]] = row

            per_group_tids: list[tuple[str, list[str], str]] = []
            for grp in payload.groups:
                keep_id = grp.keep_id
                clean_tids = [tid for tid in dict.fromkeys(grp.trash_ids) if tid != keep_id and tid not in seen_trash_ids]
                if not clean_tids:
                    raise HTTPException(status_code=400, detail="At least one duplicate copy distinct from keep_id is required")
                keep_row = keep_rows_by_id.get(keep_id)
                if not keep_row:
                    raise HTTPException(status_code=404, detail=f"Kept item not found: {keep_id}")
                if keep_row["availability"] != "present":
                    raise HTTPException(status_code=400, detail="Kept item must be present")
                if not keep_row["hash"]:
                    raise HTTPException(status_code=400, detail="Kept item has no SHA-256 hash")
                if keep_row["root_id"] != target_root_id:
                    raise HTTPException(status_code=403, detail="Kept item belongs to a read-only root")
                per_group_tids.append((keep_id, clean_tids, keep_row["hash"]))
                for tid in clean_tids:
                    seen_trash_ids.add(tid)
                    all_trash_ids.append(tid)

            snaps_by_id = db.batch_snapshot_item_metadata(conn, all_trash_ids)

            for keep_id, clean_tids, keep_hash in per_group_tids:
                snaps: list[dict[str, Any]] = []
                for tid in clean_tids:
                    snap = snaps_by_id.get(tid)
                    if not snap:
                        pre_failed.append({"id": tid, "path": tid, "error": "Item not found"})
                        continue
                    if snap["root_id"] != target_root_id:
                        pre_failed.append({"id": tid, "path": snap.get("rel_path") or tid, "error": "Item belongs to a read-only root"})
                        continue
                    if snap.get("hash") != keep_hash:
                        raise HTTPException(status_code=400, detail=f"Item {tid} does not share the same hash as {keep_id}")
                    snaps.append(snap)
                if snaps:
                    plan.append((keep_id, snaps))

        all_planned_ids = [snap["id"] for _kid, snaps in plan for snap in snaps]
        total_work = len(all_planned_ids)

        def _execute_resolve(job_id: str | None = None) -> dict[str, Any]:
            trashed_rows: list[dict[str, Any]] = []
            trashed_item_ids_done: list[str] = []
            ops: list[dict[str, Any]] = []
            merges: list[dict[str, Any]] = []
            kept_ids: list[str] = []
            failed = list(pre_failed)
            removed_ids: set[str] = set()
            total_bytes = 0
            done_cnt = 0
            last_flush = time.monotonic()

            for keep_id, snaps in plan:
                group_trashed_snaps: list[dict[str, Any]] = []
                for snap in snaps:
                    tid = snap["id"]
                    try:
                        trash_rel, size, _mtime_ns = writer.trash_file(
                            cfg["write"]["root"],
                            snap["rel_path"],
                            batch_slug,
                            trash_dir=trash_dir,
                            excludes=cfg["exclude"],
                            uid=cfg["write"]["puid"],
                            gid=cfg["write"]["pgid"],
                        )
                    except writer.WriterError as exc:
                        failed.append({"id": tid, "path": snap.get("rel_path") or tid, "error": str(exc)})
                        done_cnt += 1
                        continue

                    with db_lock:
                        op = db.record_file_op(
                            conn,
                            op="trash",
                            src=snap["rel_path"],
                            dst=trash_rel,
                            item_id=tid,
                            batch_id=batch_id,
                            commit=False,
                            hydrate=False,
                        )
                        tr = db.record_trash_item(
                            conn,
                            batch_id=batch_id,
                            op_id=op["id"],
                            item_id=tid,
                            root_id=snap["root_id"],
                            orig_rel_path=snap["rel_path"],
                            trash_rel_path=trash_rel,
                            title=snap["title"],
                            ext=snap["ext"],
                            size=size,
                            metadata=snap,
                            commit=False,
                            hydrate=False,
                        )
                        db.remove_item_from_catalog(conn, tid, prune_hints=False, commit=False)
                        removed_ids.add(tid)
                        done_cnt += 1
                        if done_cnt % 10 == 0 or (time.monotonic() - last_flush) >= 0.2:
                            if job_id:
                                db.update_job_progress(conn, job_id, done=done_cnt, commit=False)
                            conn.commit()
                            last_flush = time.monotonic()

                    trashed_rows.append(tr)
                    trashed_item_ids_done.append(tid)
                    ops.append(op)
                    total_bytes += size
                    group_trashed_snaps.append(snap)

                if group_trashed_snaps:
                    with db_lock:
                        merge_rec = db.merge_duplicate_metadata(
                            conn,
                            batch_id=batch_id,
                            keep_item_id=keep_id,
                            source_snaps=group_trashed_snaps,
                        )
                    if merge_rec:
                        merges.append(merge_rec)
                    kept_ids.append(keep_id)

            with db_lock:
                if removed_ids:
                    db._prune_reconcile_hints(conn, removed_ids)
                conn.commit()
                kept_items = db._fetch_by_ids(conn, kept_ids) if kept_ids else []

            res = {
                "batch_id": batch_id,
                "batch_slug": batch_slug,
                "kept_items": kept_items,
                "merges": merges,
                "trashed": trashed_rows,
                "failed": failed,
                "ops": ops,
                "total_bytes": total_bytes,
            }
            if job_id:
                ok_cnt = len(trashed_item_ids_done)
                status = "partial" if ok_cnt > 0 and failed else ("failed" if ok_cnt == 0 and failed else "done")
                err = f"{len(failed)} failed" if failed else ""
                with db_lock:
                    db.update_job_progress(
                        conn,
                        job_id,
                        done=done_cnt,
                        status=status,
                        error=err,
                        result={
                            "batch_id": batch_id,
                            "count": ok_cnt,
                            "total_bytes": total_bytes,
                            "trashed_item_ids": trashed_item_ids_done,
                            "failed": failed,
                        },
                        finished=True,
                    )
            return res

        if payload.async_job:
            g_cnt = len(plan)
            return _spawn_job(
                kind="duplicates_resolve",
                label=f"Resolving {g_cnt} duplicate {'group' if g_cnt == 1 else 'groups'} ({total_work} {'copy' if total_work == 1 else 'copies'})…",
                batch_id=batch_id,
                total=total_work,
                item_ids=all_planned_ids,
                worker_fn=_execute_resolve,
            )

        return _execute_resolve(None)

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
        if op["undone"]:
            raise HTTPException(status_code=409, detail="Operation has already been undone")

        if op["op"] == "trash":
            with db_lock:
                all_trashed = db.list_trash_items(conn, state="trashed", limit=1000)
            tr = next((t for t in all_trashed if t["op_id"] == op_id), None)
            if not tr:
                raise HTTPException(status_code=404, detail="Trashed item already restored or purged")
            try:
                updated_item, undo_op = _restore_one_trash_row(tr, str(uuid.uuid4()))
            except writer.WriterError as exc:
                raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
            with db_lock:
                db.reverse_duplicate_merges_for_restore(conn, [tr["batch_id"]], {tr["item_id"]})
                orig_op = db.get_file_op(conn, op_id)
            return {"status": "undone", "op": orig_op, "undo_op": undo_op, "item": updated_item}

        if op["op"] != "move":
            raise HTTPException(status_code=400, detail="Only move and trash operations can be undone")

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
