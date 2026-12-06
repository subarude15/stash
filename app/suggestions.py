from __future__ import annotations

import collections
import math
import os
import re
import sqlite3
from typing import Any

from .scanner import _classify_initial

_STOP_WORDS = {
    "img", "dsc", "pxl", "copy", "final", "edit", "edited", "new",
    "file", "untitled", "screenshot", "photo", "image", "asset",
    "v1", "v2", "v3", "rev", "the", "and", "for", "with", "from",
}


def _tokenize(text: str) -> set[str]:
    out: set[str] = set()
    for raw in re.split(r"[^a-zA-Z0-9]+", text.lower()):
        if len(raw) >= 2 and raw not in _STOP_WORDS and not raw.isdigit():
            out.add(raw)
    return out


def parent_folder(rel_path: str) -> str:
    idx = rel_path.rfind("/")
    return rel_path[:idx] if idx > 0 else ""


def _build_folder_profiles(
    conn: sqlite3.Connection,
    loose_folders: set[str],
) -> list[dict[str, Any]]:
    rows = conn.execute(
        """
        SELECT i.id, i.rel_path, i.ext, i.kind, i.title
        FROM items i
        WHERE i.availability != 'missing'
        """
    ).fetchall()

    tags_by_item: dict[str, list[str]] = collections.defaultdict(list)
    for tr in conn.execute(
        """
        SELECT it.item_id, t.name
        FROM item_tags it JOIN tags t ON t.id = it.tag_id
        """
    ):
        tags_by_item[tr["item_id"]].append(tr["name"].lower())

    by_folder: dict[str, dict[str, Any]] = {}
    for r in rows:
        folder = parent_folder(r["rel_path"])
        if folder in loose_folders:
            continue
        prof = by_folder.get(folder)
        if prof is None:
            prof = {
                "folder": folder,
                "folder_tokens": _tokenize(folder),
                "item_tokens": collections.Counter(),
                "ext_counts": collections.Counter(),
                "tag_counts": collections.Counter(),
                "tag_counts_by_ext": collections.defaultdict(collections.Counter),
                "total": 0,
            }
            by_folder[folder] = prof
        prof["total"] += 1
        ext = (r["ext"] or "").lower()
        if ext:
            prof["ext_counts"][ext] += 1
        toks = _tokenize(os.path.basename(r["rel_path"])) | _tokenize(r["title"])
        for t in toks:
            prof["item_tokens"][t] += 1
        for tg in tags_by_item.get(r["id"], ()):
            prof["tag_counts"][tg] += 1
            if ext:
                prof["tag_counts_by_ext"][ext][tg] += 1

    return list(by_folder.values())


def _score_file_against_profiles(
    profiles: list[dict[str, Any]],
    filename: str,
    ext: str,
    *,
    title: str = "",
    existing_tags: list[str] | tuple[str, ...] = (),
    current_folder: str | None = None,
) -> dict[str, Any]:
    norm_ext = ext.lower().lstrip(".")
    file_tokens = _tokenize(os.path.splitext(filename)[0]) | _tokenize(title)
    kind, _apps, _clean_title, kw_tags = _classify_initial(filename, filename, norm_ext)
    all_file_tokens = file_tokens | {t.lower() for t in existing_tags} | set(kw_tags)

    best_score = 0.0
    best_prof: dict[str, Any] | None = None
    best_reasons: list[str] = []

    for prof in profiles:
        folder = prof["folder"]
        if current_folder is not None and folder == current_folder:
            continue
        score = 0.0
        reasons: list[str] = []

        folder_overlap = sorted(all_file_tokens & prof["folder_tokens"])
        if folder_overlap:
            score += 6.0 * len(folder_overlap)
            reasons.append(f"matches folder keyword '{', '.join(folder_overlap[:2])}'")

        ext_cnt = prof["ext_counts"].get(norm_ext, 0)
        if ext_cnt > 0:
            ratio = ext_cnt / max(1, prof["total"])
            score += 3.5 * ratio + min(2.0, math.log1p(ext_cnt) * 0.6)
            reasons.append(f"{ext_cnt} .{norm_ext} file(s) here")

        item_overlap = [t for t in all_file_tokens if prof["item_tokens"].get(t, 0) > 0]
        if item_overlap:
            score += 2.0 * min(3, len(item_overlap))
            if not folder_overlap:
                reasons.append(f"similar items ({', '.join(sorted(item_overlap)[:2])})")

        tag_overlap = [t for t in all_file_tokens if prof["tag_counts"].get(t, 0) > 0]
        if tag_overlap:
            score += 1.5 * min(3, len(tag_overlap))

        if score > 0:
            score += 0.25 * math.log1p(prof["total"])

        if score > best_score:
            best_score = score
            best_prof = prof
            best_reasons = reasons

    suggested_tags: list[str] = list(kw_tags)
    if best_prof is not None and best_score >= 1.5:
        ext_tags = best_prof["tag_counts_by_ext"].get(norm_ext)
        if ext_tags:
            for tg, cnt in ext_tags.most_common(4):
                if cnt >= 1 and tg not in suggested_tags:
                    suggested_tags.append(tg)
        for tg, cnt in best_prof["tag_counts"].most_common(4):
            if cnt >= max(2, best_prof["total"] // 2) and tg not in suggested_tags:
                suggested_tags.append(tg)
        for seg in best_prof["folder"].split("/"):
            seg_tok = seg.lower().strip()
            if seg_tok and seg_tok not in suggested_tags and seg_tok in all_file_tokens:
                suggested_tags.append(seg_tok)
        confidence = "high" if best_score >= 6.0 else "medium"
        reason = f"{best_prof['folder']}: " + "; ".join(best_reasons[:2]) if best_reasons else f"Fits {best_prof['folder']}"
        suggested_folder = best_prof["folder"]
    else:
        confidence = "low"
        suggested_folder = ""
        if suggested_tags:
            reason = f"Tags from filename/type ({kind})"
        else:
            reason = f"Classified as {kind}"

    # Filter out tags the item already carries if proposing new tags.
    existing_set = {t.lower() for t in existing_tags}
    clean_tags = [t for t in suggested_tags if t not in existing_set][:5]
    return {
        "folder": suggested_folder,
        "tags": clean_tags,
        "kind": kind,
        "score": round(best_score, 2),
        "confidence": confidence,
        "reason": reason,
    }


def suggest_upload_batch(
    conn: sqlite3.Connection,
    filenames: list[str],
    loose_folders: list[str] | tuple[str, ...],
) -> dict[str, Any]:
    loose_set = {f.strip("/") for f in loose_folders}
    profiles = _build_folder_profiles(conn, loose_set)
    per_file: list[dict[str, Any]] = []
    folder_scores: collections.Counter[str] = collections.Counter()
    tag_scores: collections.Counter[str] = collections.Counter()
    best_reason = ""
    best_single_score = -1.0

    for name in filenames:
        ext = os.path.splitext(name)[1].lower().lstrip(".")
        sug = _score_file_against_profiles(profiles, os.path.basename(name), ext)
        per_file.append({"filename": name, **sug})
        if sug["folder"]:
            folder_scores[sug["folder"]] += sug["score"]
        for tg in sug["tags"]:
            tag_scores[tg] += 1
        if sug["score"] > best_single_score:
            best_single_score = sug["score"]
            best_reason = sug["reason"]

    top_folder = folder_scores.most_common(1)[0][0] if folder_scores else ""
    top_tags = [tg for tg, _cnt in tag_scores.most_common(6)]
    return {
        "folder": top_folder,
        "tags": top_tags,
        "reason": best_reason or "Ready to save",
        "files": per_file,
    }


def list_organize_suggestions(
    conn: sqlite3.Connection,
    loose_folders: list[str] | tuple[str, ...],
    *,
    skipped_ids: set[str] | None = None,
    hydrate_items_fn: Any = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    loose_set = {f.strip("/") for f in loose_folders}
    if not loose_set:
        return []
    profiles = _build_folder_profiles(conn, loose_set)

    rows = conn.execute(
        """
        SELECT i.*, r.name AS root_name, r.display_path AS root_display_path, r.is_fixture AS is_fixture
        FROM items i JOIN roots r ON r.id = i.root_id
        WHERE i.availability = 'present'
        ORDER BY i.first_seen DESC, i.rel_path ASC
        """
    ).fetchall()

    skipped = skipped_ids or set()
    loose_rows = []
    for r in rows:
        if r["id"] in skipped:
            continue
        cur_folder = parent_folder(r["rel_path"])
        if cur_folder in loose_set:
            loose_rows.append(r)

    if not loose_rows:
        return []
    loose_rows = loose_rows[:limit]
    hydrated = hydrate_items_fn(conn, loose_rows) if hydrate_items_fn else [dict(r) for r in loose_rows]

    out: list[dict[str, Any]] = []
    for item in hydrated:
        cur_folder = parent_folder(item["rel_path"])
        sug = _score_file_against_profiles(
            profiles,
            os.path.basename(item["rel_path"]),
            item["ext"],
            title=item.get("title", ""),
            existing_tags=item.get("tags", []),
            current_folder=cur_folder,
        )
        out.append(
            {
                "item": item,
                "current_folder": cur_folder,
                "suggested_folder": sug["folder"],
                "suggested_tags": sug["tags"],
                "score": sug["score"],
                "confidence": sug["confidence"],
                "reason": sug["reason"],
            }
        )
    return out
