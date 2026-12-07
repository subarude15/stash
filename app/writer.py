from __future__ import annotations

import errno
import fnmatch
import os
import re
import threading
import uuid
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import AsyncIterator, Iterable


class WriterError(Exception):
    status_code = 400


class WriteDisabledError(WriterError):
    status_code = 403


class UnsafePathError(WriterError):
    status_code = 403


class ConflictError(WriterError):
    status_code = 409


class FileTooLargeError(WriterError):
    status_code = 413


_WRITE_LOCK = threading.Lock()


def _is_excluded(name: str, excludes: Iterable[str]) -> bool:
    return any(fnmatch.fnmatch(name, pat) for pat in excludes)


def sanitize_filename(raw_name: str) -> str:
    """Strip any client directory components and reject invalid/unsafe filenames."""
    if not raw_name or "\x00" in raw_name:
        raise UnsafePathError("Invalid filename")
    # Handle Windows or POSIX separators submitted by mobile/desktop browsers.
    base = PureWindowsPath(raw_name).name
    base = PurePosixPath(base).name.strip()
    if not base or base in {".", ".."} or "/" in base or "\\" in base:
        raise UnsafePathError("Invalid filename")
    if base.startswith(".stash-upload-"):
        raise UnsafePathError("Reserved temporary filename")
    return base


def normalize_rel_folder(raw_folder: str | None, *, excludes: Iterable[str] = ()) -> str:
    """Validate and normalize a folder path relative to the write root ('' means root)."""
    raw = (raw_folder or "").strip().replace("\\", "/")
    if "\x00" in raw:
        raise UnsafePathError("Invalid folder path")
    if not raw or raw in {".", "/"}:
        return ""
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise UnsafePathError("Absolute paths are not allowed")
    parts: list[str] = []
    for seg in raw.split("/"):
        if not seg:
            continue
        if seg in {".", ".."}:
            raise UnsafePathError("Path traversal segments are not allowed")
        if _is_excluded(seg, excludes):
            raise UnsafePathError(f"Path matches excluded pattern: {seg}")
        parts.append(seg)
    return "/".join(parts)


def normalize_subfolder_name(raw_name: str | None, *, excludes: Iterable[str] = ()) -> str:
    if not raw_name or not raw_name.strip():
        return ""
    cleaned = normalize_rel_folder(raw_name, excludes=excludes)
    if not cleaned:
        return ""
    return cleaned


def resolve_target_folder(
    folder: str | None,
    new_subfolder: str | None = None,
    *,
    excludes: Iterable[str] = (),
) -> str:
    base = normalize_rel_folder(folder, excludes=excludes)
    sub = normalize_subfolder_name(new_subfolder, excludes=excludes)
    if base and sub:
        return f"{base}/{sub}"
    return base or sub


def validate_rel_file(rel_path: str, *, excludes: Iterable[str] = ()) -> list[str]:
    if not rel_path or "\x00" in rel_path:
        raise UnsafePathError("Invalid file path")
    norm = rel_path.replace("\\", "/")
    if norm.startswith("/") or re.match(r"^[A-Za-z]:", norm):
        raise UnsafePathError("Absolute paths are not allowed")
    parts = [p for p in norm.split("/") if p != ""]
    if not parts:
        raise UnsafePathError("Empty file path")
    for seg in parts:
        if seg in {".", ".."}:
            raise UnsafePathError("Path traversal segments are not allowed")
        if _is_excluded(seg, excludes):
            raise UnsafePathError(f"Path matches excluded pattern: {seg}")
    return parts


def _resolve_root_real(write_root: str | Path) -> Path:
    root = Path(write_root)
    if not root.is_dir():
        raise WriterError("Configured write root directory does not exist")
    return Path(os.path.realpath(root))


def _apply_ownership_and_mode(path: Path, mode: int, uid: int | None, gid: int | None) -> None:
    try:
        os.chmod(path, mode)
    except OSError:
        pass
    if os.geteuid() == 0 and (uid is not None or gid is not None):
        try:
            os.chown(path, uid if uid is not None else -1, gid if gid is not None else -1)
        except OSError:
            pass


def _ensure_safe_dir(
    root_real: Path,
    rel_folder: str,
    excludes: Iterable[str],
    uid: int | None,
    gid: int | None,
) -> Path:
    cur = root_real
    if not rel_folder:
        return cur
    for seg in rel_folder.split("/"):
        if seg in {".", ".."} or _is_excluded(seg, excludes):
            raise UnsafePathError(f"Unsafe directory segment: {seg}")
        cur = cur / seg
        if cur.is_symlink():
            raise UnsafePathError("Symlinks are not allowed inside write root")
        if cur.exists():
            if not cur.is_dir():
                raise UnsafePathError(f"Expected directory but found file: {seg}")
            cur_real = Path(os.path.realpath(cur))
            try:
                cur_real.relative_to(root_real)
            except ValueError as exc:
                raise UnsafePathError("Resolved directory escapes write root") from exc
        else:
            cur.mkdir(mode=0o775)
            _apply_ownership_and_mode(cur, 0o775, uid, gid)
    final_real = Path(os.path.realpath(cur))
    try:
        final_real.relative_to(root_real)
    except ValueError as exc:
        raise UnsafePathError("Resolved directory escapes write root") from exc
    return final_real


def _resolve_existing_file(
    root_real: Path,
    rel_path: str,
    excludes: Iterable[str],
) -> Path:
    parts = validate_rel_file(rel_path, excludes=excludes)
    cur = root_real
    for seg in parts:
        cur = cur / seg
        if cur.is_symlink():
            raise UnsafePathError("Symlinks are not allowed inside write root")
    target_real = Path(os.path.realpath(cur))
    try:
        target_real.relative_to(root_real)
    except ValueError as exc:
        raise UnsafePathError("Resolved file escapes write root") from exc
    if target_real == root_real or not target_real.is_file():
        raise WriterError("Source file does not exist on write mount")
    return target_real


def _candidate_names(filename: str) -> Iterable[str]:
    yield filename
    stem, ext = os.path.splitext(filename)
    n = 2
    while True:
        yield f"{stem} ({n}){ext}"
        n += 1


def _promote_temp_no_overwrite(tmp_path: Path, dest_dir: Path, filename: str) -> Path:
    """Atomically promote tmp_path into dest_dir without ever overwriting an existing file."""
    for cand in _candidate_names(filename):
        dst = dest_dir / cand
        if dst.is_symlink():
            raise UnsafePathError("Destination is a symlink")
        if dst.exists():
            continue
        try:
            os.link(tmp_path, dst)
            tmp_path.unlink(missing_ok=True)
            return dst
        except FileExistsError:
            continue
        except OSError as exc:
            if exc.errno in (errno.EPERM, errno.EOPNOTSUPP, errno.EXDEV):
                if dst.exists():
                    continue
                os.rename(tmp_path, dst)
                return dst
            raise
    raise WriterError("Unable to allocate unique filename")


def parse_ids_from_env(cfg_uid: int | None = None, cfg_gid: int | None = None) -> tuple[int | None, int | None]:
    uid = cfg_uid
    gid = cfg_gid
    if uid is None and os.environ.get("PUID", "").strip().isdigit():
        uid = int(os.environ["PUID"].strip())
    if gid is None and os.environ.get("PGID", "").strip().isdigit():
        gid = int(os.environ["PGID"].strip())
    return uid, gid


async def stream_upload_file(
    write_root: str | Path,
    folder: str | None,
    raw_filename: str,
    chunks: AsyncIterator[bytes],
    *,
    excludes: Iterable[str] = (),
    max_bytes: int = 2 * 1024 * 1024 * 1024,
    new_subfolder: str | None = None,
    uid: int | None = None,
    gid: int | None = None,
) -> tuple[str, int, int]:
    """Stream chunks to a staging temp file inside write_root, then atomically promote without overwriting."""
    filename = sanitize_filename(raw_filename)
    if _is_excluded(filename, excludes):
        raise UnsafePathError(f"Filename matches excluded pattern: {filename}")
    rel_folder = resolve_target_folder(folder, new_subfolder, excludes=excludes)
    root_real = _resolve_root_real(write_root)
    puid, pgid = parse_ids_from_env(uid, gid)

    with _WRITE_LOCK:
        dest_dir = _ensure_safe_dir(root_real, rel_folder, excludes, puid, pgid)
    tmp_path = dest_dir / f".stash-upload-{uuid.uuid4().hex}.tmp"
    total = 0
    try:
        with open(tmp_path, "wb") as fh:
            async for chunk in chunks:
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    raise FileTooLargeError(f"File exceeds {max_bytes // (1024 * 1024)} MB upload cap")
                fh.write(chunk)
            fh.flush()
            os.fsync(fh.fileno())
        _apply_ownership_and_mode(tmp_path, 0o664, puid, pgid)

        with _WRITE_LOCK:
            # Re-verify directory didn't turn into a symlink while streaming.
            dest_dir = _ensure_safe_dir(root_real, rel_folder, excludes, puid, pgid)
            final_path = _promote_temp_no_overwrite(tmp_path, dest_dir, filename)
            st = final_path.stat(follow_symlinks=False)
            final_rel = os.path.relpath(final_path, root_real).replace(os.sep, "/")
            return final_rel, st.st_size, st.st_mtime_ns
    except Exception:
        # Clean up only our temporary staging file; never delete library files.
        tmp_path.unlink(missing_ok=True)
        raise


def move_file(
    write_root: str | Path,
    src_rel: str,
    target_folder: str | None,
    *,
    excludes: Iterable[str] = (),
    new_subfolder: str | None = None,
    exact_dst_rel: str | None = None,
    uid: int | None = None,
    gid: int | None = None,
) -> tuple[str, int, bool]:
    """
    Atomically move an existing file within write_root without overwriting or deleting.
    Returns (final_dst_rel, mtime_ns, changed).
    """
    root_real = _resolve_root_real(write_root)
    puid, pgid = parse_ids_from_env(uid, gid)

    with _WRITE_LOCK:
        src_real = _resolve_existing_file(root_real, src_rel, excludes)
        src_norm = os.path.relpath(src_real, root_real).replace(os.sep, "/")

        if exact_dst_rel is not None:
            parts = validate_rel_file(exact_dst_rel, excludes=excludes)
            rel_folder = "/".join(parts[:-1])
            dest_name = parts[-1]
            dest_dir = _ensure_safe_dir(root_real, rel_folder, excludes, puid, pgid)
            dst_path = dest_dir / dest_name
            if dst_path.is_symlink():
                raise UnsafePathError("Destination is a symlink")
            dst_real = Path(os.path.realpath(dst_path))
            try:
                dst_real.relative_to(root_real)
            except ValueError as exc:
                raise UnsafePathError("Destination escapes write root") from exc
            if dst_path == src_real:
                st = src_real.stat(follow_symlinks=False)
                return src_norm, st.st_mtime_ns, False
            if dst_path.exists():
                raise ConflictError(f"Original location is already occupied: {exact_dst_rel}")
        else:
            rel_folder = resolve_target_folder(target_folder, new_subfolder, excludes=excludes)
            dest_dir = _ensure_safe_dir(root_real, rel_folder, excludes, puid, pgid)
            if dest_dir == src_real.parent:
                st = src_real.stat(follow_symlinks=False)
                return src_norm, st.st_mtime_ns, False
            chosen: Path | None = None
            for cand in _candidate_names(src_real.name):
                candidate_path = dest_dir / cand
                if candidate_path.is_symlink():
                    raise UnsafePathError("Destination is a symlink")
                if not candidate_path.exists():
                    chosen = candidate_path
                    break
            assert chosen is not None
            dst_path = chosen

        os.rename(src_real, dst_path)
        st = dst_path.stat(follow_symlinks=False)
        final_rel = os.path.relpath(dst_path, root_real).replace(os.sep, "/")
        return final_rel, st.st_mtime_ns, final_rel != src_norm


PROTECTED_ROOT_CHILDREN = {"00_active", "01_assets", "_zip_backups", "_software_installers"}
PROTECTED_PARENT_DIRS = {"00_active", "01_assets"}


def _validate_trash_dir_name(trash_dir: str) -> str:
    td = (trash_dir or "").strip().replace("\\", "/").strip("/")
    if not td or "/" in td or td in {".", ".."} or "\x00" in td:
        raise UnsafePathError("Invalid trash directory configuration")
    return td


def get_protected_folder_reason(
    folder: str | None,
    *,
    excludes: Iterable[str] = (),
    trash_dir: str = "_Stash_Trash",
) -> str | None:
    """Return a plain refusal message if `folder` is protected from whole-folder trashing."""
    td = _validate_trash_dir_name(trash_dir)
    raw = (folder or "").strip().replace("\\", "/")
    if "\x00" in raw:
        return "Invalid folder path"
    if not raw or raw in {".", "/"}:
        return "Cannot trash the Design root folder"
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        return "Absolute paths are not allowed"

    parts = [seg for seg in raw.split("/") if seg]
    if not parts:
        return "Cannot trash the Design root folder"
    for seg in parts:
        if seg in {".", ".."}:
            return "Path traversal segments are not allowed"
        if _is_excluded(seg, excludes):
            return f"Cannot trash excluded system folder '{seg}'"

    top = parts[0].lower()
    if top == td.lower():
        return f"Cannot trash '{td}' itself"
    if top in {"_zip_backups", "_software_installers"}:
        return f"Cannot trash protected folder '{parts[0]}'"
    if len(parts) == 1 and top in PROTECTED_PARENT_DIRS:
        return f"Cannot trash protected top-level folder '{parts[0]}'"
    if len(parts) == 2 and top in PROTECTED_PARENT_DIRS:
        return f"Cannot trash protected type folder '{parts[0]}/{parts[1]}'"
    return None


def collect_folder_rel_paths(
    write_root: str | Path,
    folder: str,
    *,
    excludes: Iterable[str] = (),
    trash_dir: str = "_Stash_Trash",
) -> list[str]:
    """Safely collect relative paths of regular files under `folder` inside write_root."""
    td = _validate_trash_dir_name(trash_dir)
    protected_reason = get_protected_folder_reason(folder, excludes=excludes, trash_dir=td)
    if protected_reason:
        raise UnsafePathError(protected_reason)
    root_real = _resolve_root_real(write_root)
    rel_folder = normalize_rel_folder(folder, excludes=excludes)
    if not rel_folder or rel_folder == td or rel_folder.startswith(td + "/"):
        raise UnsafePathError("Cannot collect root or trash folder")

    cur = root_real
    for seg in rel_folder.split("/"):
        cur = cur / seg
        if cur.is_symlink():
            raise UnsafePathError("Symlinks are not allowed inside write root")
    dir_real = Path(os.path.realpath(cur))
    try:
        dir_real.relative_to(root_real)
    except ValueError as exc:
        raise UnsafePathError("Folder escapes write root") from exc
    if not dir_real.is_dir():
        raise WriterError("Target folder does not exist")

    out: list[str] = []
    stack: list[Path] = [dir_real]
    while stack:
        d = stack.pop()
        with os.scandir(d) as it:
            entries = sorted(it, key=lambda e: e.name)
        for entry in entries:
            if entry.is_symlink() or _is_excluded(entry.name, excludes) or entry.name == td:
                continue
            ep = Path(os.path.realpath(entry.path))
            try:
                ep.relative_to(root_real)
            except ValueError:
                continue
            if entry.is_dir(follow_symlinks=False):
                stack.append(Path(entry.path))
            elif entry.is_file(follow_symlinks=False):
                out.append(os.path.relpath(ep, root_real).replace(os.sep, "/"))
    return sorted(out)


def trash_file(
    write_root: str | Path,
    src_rel: str,
    batch_slug: str,
    *,
    trash_dir: str = "_Stash_Trash",
    excludes: Iterable[str] = (),
    uid: int | None = None,
    gid: int | None = None,
) -> tuple[str, int, int]:
    """
    Atomically move a library file into <trash_dir>/<batch_slug>/<src_rel> without overwriting.
    Returns (trash_rel_path, size, mtime_ns).
    """
    td = _validate_trash_dir_name(trash_dir)
    bs = _validate_trash_dir_name(batch_slug)
    root_real = _resolve_root_real(write_root)
    puid, pgid = parse_ids_from_env(uid, gid)
    non_trash_excludes = [p for p in excludes if p != td]

    with _WRITE_LOCK:
        src_real = _resolve_existing_file(root_real, src_rel, [*non_trash_excludes, td])
        src_norm = os.path.relpath(src_real, root_real).replace(os.sep, "/")
        if src_norm == td or src_norm.startswith(td + "/"):
            raise UnsafePathError("File is already inside trash")

        src_parent = os.path.dirname(src_norm).replace(os.sep, "/")
        dest_rel_folder = f"{td}/{bs}/{src_parent}" if src_parent else f"{td}/{bs}"
        dest_dir = _ensure_safe_dir(root_real, dest_rel_folder, non_trash_excludes, puid, pgid)

        chosen: Path | None = None
        for cand in _candidate_names(src_real.name):
            cand_path = dest_dir / cand
            if cand_path.is_symlink():
                raise UnsafePathError("Destination is a symlink")
            if not cand_path.exists():
                chosen = cand_path
                break
        assert chosen is not None
        os.rename(src_real, chosen)
        st = chosen.stat(follow_symlinks=False)
        trash_rel = os.path.relpath(chosen, root_real).replace(os.sep, "/")
        return trash_rel, st.st_size, st.st_mtime_ns


def restore_trashed_file(
    write_root: str | Path,
    trash_rel_path: str,
    orig_rel_path: str,
    *,
    trash_dir: str = "_Stash_Trash",
    excludes: Iterable[str] = (),
    uid: int | None = None,
    gid: int | None = None,
) -> tuple[str, int, int]:
    """
    Restore a file from <trash_dir> back to orig_rel_path without ever overwriting
    (auto-suffixes ' (2)' if the original path is occupied).
    Returns (restored_rel_path, size, mtime_ns).
    """
    td = _validate_trash_dir_name(trash_dir)
    root_real = _resolve_root_real(write_root)
    puid, pgid = parse_ids_from_env(uid, gid)
    non_trash_excludes = [p for p in excludes if p != td]

    with _WRITE_LOCK:
        trash_parts = validate_rel_file(trash_rel_path, excludes=())
        if len(trash_parts) < 2 or trash_parts[0] != td:
            raise UnsafePathError("Trash path must sit inside configured trash_dir")
        src_real = _resolve_existing_file(root_real, trash_rel_path, non_trash_excludes)
        trash_root_real = Path(os.path.realpath(root_real / td))
        try:
            src_real.relative_to(trash_root_real)
        except ValueError as exc:
            raise UnsafePathError("Trash path escapes trash_dir") from exc

        orig_parts = validate_rel_file(orig_rel_path, excludes=[*non_trash_excludes, td])
        orig_folder = "/".join(orig_parts[:-1])
        orig_name = orig_parts[-1]
        dest_dir = _ensure_safe_dir(root_real, orig_folder, [*non_trash_excludes, td], puid, pgid)

        chosen: Path | None = None
        for cand in _candidate_names(orig_name):
            cand_path = dest_dir / cand
            if cand_path.is_symlink():
                raise UnsafePathError("Destination is a symlink")
            if not cand_path.exists():
                chosen = cand_path
                break
        assert chosen is not None
        os.rename(src_real, chosen)
        st = chosen.stat(follow_symlinks=False)
        restored_rel = os.path.relpath(chosen, root_real).replace(os.sep, "/")
        return restored_rel, st.st_size, st.st_mtime_ns


def purge_trashed_file(
    write_root: str | Path,
    trash_rel_path: str,
    *,
    trash_dir: str = "_Stash_Trash",
) -> None:
    """
    ONLY real delete path in the codebase. Strictly validates that trash_rel_path resolves
    inside realpath(write_root / trash_dir), has no symlinks or '..', and is a regular file.
    """
    td = _validate_trash_dir_name(trash_dir)
    root_real = _resolve_root_real(write_root)

    with _WRITE_LOCK:
        parts = validate_rel_file(trash_rel_path, excludes=())
        if len(parts) < 2 or parts[0] != td:
            raise UnsafePathError("Refusing to delete outside trash_dir")

        trash_root = root_real / td
        if trash_root.is_symlink() or not trash_root.is_dir():
            raise UnsafePathError("Trash directory invalid or symlinked")
        trash_root_real = Path(os.path.realpath(trash_root))
        try:
            trash_root_real.relative_to(root_real)
        except ValueError as exc:
            raise UnsafePathError("Trash directory escapes write root") from exc

        cur = root_real
        for seg in parts:
            cur = cur / seg
            if cur.is_symlink():
                raise UnsafePathError("Refusing to traverse symlink during purge")
        target_real = Path(os.path.realpath(cur))
        try:
            target_real.relative_to(trash_root_real)
        except ValueError as exc:
            raise UnsafePathError("Target escapes trash_dir") from exc
        if target_real == trash_root_real or not target_real.is_file():
            raise WriterError("Trashed file not found inside trash_dir")

        target_real.unlink()

