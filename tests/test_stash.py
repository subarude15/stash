from __future__ import annotations

import hashlib
import io
import os
import shutil
import struct
import zipfile
import zlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import create_app


def _tree_hashes(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file() and not p.is_symlink():
            out[str(p.relative_to(root))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def _write_cfg(tmp_path: Path, root: Path, excludes: list[str] | None = None) -> Path:
    cfg = tmp_path / "stash.toml"
    data = tmp_path / "data"
    cache = tmp_path / "data" / "cache"
    exc = excludes or ["@eaDir", "#recycle", "._*", ".DS_Store"]
    exc_toml = ", ".join(f'"{e}"' for e in exc)
    cfg.write_text(
        f'data_dir = "{data}"\n'
        f'cache_dir = "{cache}"\n'
        f'preview_workers = 1\n'
        f'exclude = [{exc_toml}]\n\n'
        f'[[roots]]\n'
        f'name = "Fixture library"\n'
        f'path = "{root}"\n'
        f'display_path = "Fixture library"\n'
        f'is_fixture = true\n',
        encoding="utf-8",
    )
    return cfg


def _make_sample_lib(root: Path, outside: Path) -> None:
    (root / "Logos").mkdir(parents=True, exist_ok=True)
    (root / "Textures").mkdir(parents=True, exist_ok=True)
    (root / "@eaDir" / "Logos").mkdir(parents=True, exist_ok=True)
    outside.mkdir(parents=True, exist_ok=True)

    im = Image.new("RGBA", (320, 200), (240, 200, 120, 255))
    im.save(root / "Logos" / "barrel_crest_v1.png", format="PNG")

    im2 = Image.new("RGB", (600, 400), (40, 40, 44))
    im2.save(root / "Textures" / "halftone_dots.jpg", format="JPEG")

    (root / "Logos" / "cut_badge.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
        encoding="utf-8",
    )
    (root / "Logos" / "master.afdesign").write_bytes(b"\x00\xffKAtest")
    # Excluded Synology metadata
    (root / "@eaDir" / "Logos" / "thumb.jpg").write_bytes(b"ignore")
    (root / "._barrel_crest_v1.png").write_bytes(b"ignore")
    # Malformed / edge-case files
    (root / "Textures" / "broken.png").write_bytes(b"\x89PNG\r\n\x1a\nnot-valid-png")
    (root / "Textures" / "empty.jpg").write_bytes(b"")
    (root / "Textures" / "mystery.xyz").write_bytes(b"unknown-binary")
    # Decompression bomb header (huge IHDR dimensions, tiny compressed payload)
    ihdr = zlib.crc32(b"IHDR")  # overwritten properly below
    raw_ihdr = b"IHDR" + (20000).to_bytes(4, "big") + (20000).to_bytes(4, "big") + b"\x08\x02\x00\x00\x00"
    ihdr_chunk = (13).to_bytes(4, "big") + raw_ihdr + zlib.crc32(raw_ihdr).to_bytes(4, "big")
    iend_chunk = (0).to_bytes(4, "big") + b"IEND" + zlib.crc32(b"IEND").to_bytes(4, "big")
    (root / "Textures" / "bomb.png").write_bytes(b"\x89PNG\r\n\x1a\n" + ihdr_chunk + iend_chunk)
    del ihdr

    # Symlink escape outside root
    secret = outside / "secret.txt"
    secret.write_text("top-secret", encoding="utf-8")
    os.symlink(secret, root / "escape.txt")
    os.symlink(outside, root / "escape_dir")


def test_phase1_acceptance(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    outside = tmp_path / "outside"
    _make_sample_lib(lib, outside)
    before_hashes = _tree_hashes(lib)
    cfg = _write_cfg(tmp_path, lib)

    # 1. Scan populates catalog, ignores excludes & symlinks, survives malformed/bomb files, does not touch source files.
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        results = app.state.run_scan_sync()
        assert results[0]["status"] == "ok"
        assert _tree_hashes(lib) == before_hashes

        res = client.get("/api/items").json()
        paths = {i["rel_path"]: i for i in res["items"]}
        assert "Logos/barrel_crest_v1.png" in paths
        assert "Textures/halftone_dots.jpg" in paths
        assert "Logos/cut_badge.svg" in paths
        assert "Logos/master.afdesign" in paths
        assert "Textures/broken.png" in paths
        assert "Textures/empty.jpg" in paths
        assert "Textures/bomb.png" in paths
        assert "Textures/mystery.xyz" in paths
        # Excluded and symlinks never indexed
        assert "@eaDir/Logos/thumb.jpg" not in paths
        assert "._barrel_crest_v1.png" not in paths
        assert "escape.txt" not in paths
        assert "escape_dir/secret.txt" not in paths

        assert paths["Logos/barrel_crest_v1.png"]["preview"] == "ok"
        assert paths["Textures/broken.png"]["preview"] == "failed"
        assert paths["Textures/empty.jpg"]["preview"] == "failed"
        assert paths["Textures/bomb.png"]["preview"] == "failed"
        assert paths["Logos/master.afdesign"]["preview"] == "none"

        # Thumbnail endpoint serves WebP
        png_id = paths["Logos/barrel_crest_v1.png"]["id"]
        thumb = client.get(f"/api/items/{png_id}/thumb/s")
        assert thumb.status_code == 200
        assert thumb.headers["content-type"] == "image/webp"

        # 2. Repeated scans do not create duplicates
        app.state.run_scan_sync()
        assert client.get("/api/items").json()["total"] == len(paths)

        # 3. Edit metadata (tags, review, kind, favorite) + FTS search (title, path, tag, prefix)
        patch = client.patch(
            "/api/items",
            json={
                "ids": [png_id],
                "kind": "vector",
                "review": "reviewed",
                "favorite": True,
                "add_tags": ["smokey", "badge"],
            },
        )
        assert patch.status_code == 200
        updated = patch.json()["items"][0]
        assert updated["kind"] == "vector"
        assert updated["review"] == "reviewed"
        assert updated["favorite"] is True
        assert updated["tags"] == ["badge", "logo", "smokey"]

        # Search by tag, path, prefix
        assert client.get("/api/items?q=smok").json()["total"] == 1
        assert client.get("/api/items?q=halft").json()["total"] == 1
        assert client.get("/api/items?q=Logos").json()["total"] >= 2

        # 4. File retrieval security headers & traversal / symlink resistance
        svg_id = paths["Logos/cut_badge.svg"]["id"]
        dl = client.get(f"/api/items/{svg_id}/file")
        assert dl.status_code == 200
        assert "attachment" in dl.headers["content-disposition"]
        assert dl.headers["x-content-type-options"] == "nosniff"
        assert dl.headers["content-security-policy"] == "sandbox"
        assert client.get("/api/items/does-not-exist/file").status_code == 404
        assert client.get("/api/items/..%2F..%2Fetc%2Fpasswd/file").status_code == 404

    # 5. Metadata survives restart AND rescan (even when file facts change, user-approved metadata stays!)
    p_png = lib / "Logos" / "barrel_crest_v1.png"
    Image.new("RGBA", (400, 260), (200, 120, 40, 255)).save(p_png, format="PNG")
    app2 = create_app(cfg, scan_on_startup=False)
    with TestClient(app2) as client2:
        app2.state.run_scan_sync()
        item = client2.get(f"/api/items/{png_id}").json()
        assert item["kind"] == "vector"
        assert item["review"] == "reviewed"
        assert item["favorite"] is True
        assert item["tags"] == ["badge", "logo", "smokey"]
        assert item["preview"] == "ok"
        assert item["preview_w"] == 400

    # 6. Unavailable root (empty dir or missing dir) marks items inaccessible & preserves metadata
    backup_lib = tmp_path / "lib_moved"
    lib.rename(backup_lib)
    lib.mkdir()  # Empty directory simulates unmounted NAS share!
    app3 = create_app(cfg, scan_on_startup=False)
    with TestClient(app3) as client3:
        res3 = app3.state.run_scan_sync()
        assert res3[0]["status"] == "unavailable"
        st = client3.get("/api/state").json()
        assert st["roots"][0]["status"] == "unavailable"
        assert st["counts"]["inaccessible"] == len(paths)
        assert st["counts"]["missing"] == 0
        item = client3.get(f"/api/items/{png_id}").json()
        assert item["availability"] == "inaccessible"
        assert item["tags"] == ["badge", "logo", "smokey"]

    # Root completely deleted -> also unavailable, never deletes catalog rows
    lib.rmdir()
    app4 = create_app(cfg, scan_on_startup=False)
    with TestClient(app4) as client4:
        res4 = app4.state.run_scan_sync()
        assert res4[0]["status"] == "unavailable"
        assert client4.get(f"/api/items/{png_id}").json()["availability"] == "inaccessible"

    # Root comes back -> items return to present
    backup_lib.rename(lib)
    app5 = create_app(cfg, scan_on_startup=False)
    with TestClient(app5) as client5:
        res5 = app5.state.run_scan_sync()
        assert res5[0]["status"] == "ok"
        assert client5.get(f"/api/items/{png_id}").json()["availability"] == "present"
        assert _tree_hashes(lib) == {
            **before_hashes,
            "Logos/barrel_crest_v1.png": hashlib.sha256(p_png.read_bytes()).hexdigest(),
        }


def test_file_retrieval_blocks_db_tampered_traversal_and_symlink(tmp_path: Path) -> None:
    from app import db

    lib = tmp_path / "lib"
    outside = tmp_path / "outside"
    lib.mkdir()
    outside.mkdir()
    secret = outside / "secret.txt"
    secret.write_text("nope", encoding="utf-8")
    real_file = lib / "ok.png"
    Image.new("RGB", (64, 64), (10, 20, 30)).save(real_file, format="PNG")

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        items = client.get("/api/items").json()["items"]
        assert len(items) == 1
        iid = items[0]["id"]

        # Simulate DB path tampering or symlink swap after scan
        conn = db.connect(tmp_path / "data" / "stash.db")
        conn.execute("UPDATE items SET rel_path = '../outside/secret.txt' WHERE id = ?", (iid,))
        conn.commit()
        assert client.get(f"/api/items/{iid}/file").status_code == 403

        os.symlink(secret, lib / "sym.png")
        conn.execute("UPDATE items SET rel_path = 'sym.png' WHERE id = ?", (iid,))
        conn.commit()
        assert client.get(f"/api/items/{iid}/file").status_code == 403
        assert client.get("/api/items/..%2F..%2Fetc/thumb/s").status_code in (403, 404)
        assert client.get("/api/items/../thumb/s").status_code in (403, 404)
        assert client.get("/api/items/..%20/thumb/s").status_code in (403, 404)
        assert client.patch("/api/items", json={"ids": [iid], "title": "   "}).status_code == 422
        conn.close()


def test_bulk_patch_and_views(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    lib.mkdir()
    Image.new("RGB", (80, 80), (10, 10, 10)).save(lib / "a.png", format="PNG")
    Image.new("RGB", (80, 80), (20, 20, 20)).save(lib / "screenshot_ref.png", format="PNG")
    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        inbox = client.get("/api/items?view=inbox").json()
        assert inbox["total"] == 2
        ideas = client.get("/api/items?view=ideas").json()
        assert ideas["total"] == 1

        ids = [i["id"] for i in inbox["items"]]
        client.patch("/api/items", json={"ids": ids, "review": "reviewed", "add_tags": ["print", "v1"]})
        assert client.get("/api/items?view=inbox").json()["total"] == 0
        assert client.get("/api/items?tag=print").json()["total"] == 2
        client.patch("/api/items", json={"ids": [ids[0]], "remove_tags": ["print"]})
        assert client.get("/api/items?tag=print").json()["total"] == 1


def test_groups_projects_packs_and_rules(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    (lib / "Textures").mkdir(parents=True)
    (lib / "Logos").mkdir(parents=True)
    Image.new("RGB", (64, 64), (10, 10, 10)).save(lib / "Textures" / "vintage_halftone_grain.png", format="PNG")
    (lib / "Logos" / "crest_v1.af").write_bytes(b"\x00\xffKAtest-v3")

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        items = {i["rel_path"]: i for i in client.get("/api/items").json()["items"]}
        tex = items["Textures/vintage_halftone_grain.png"]
        af = items["Logos/crest_v1.af"]

        # Level-2 deterministic rules suggested tags & Affinity v3 apps on unreviewed items
        assert "halftone" in tex["tags"]
        assert "vintage" in tex["tags"]
        assert "texture" in tex["tags"]
        assert af["kind"] == "source"
        assert "Affinity Designer" in af["apps"]
        assert "logo" in af["tags"]

        # Mark reviewed + edit tags -> rescan after file change never overwrites user metadata
        client.patch("/api/items", json={"ids": [tex["id"]], "review": "reviewed", "set_tags": ["keep-me"]})
        Image.new("RGB", (96, 96), (20, 20, 20)).save(lib / "Textures" / "vintage_halftone_grain.png", format="PNG")
        app.state.run_scan_sync()
        assert client.get(f"/api/items/{tex['id']}").json()["tags"] == ["keep-me"]

        # Create project, collection, pack
        proj = client.post("/api/groups", json={"type": "project", "name": "Autumn Drop", "status": "active"}).json()
        col = client.post("/api/groups", json={"type": "collection", "name": "Print Textures"}).json()
        pack = client.post("/api/groups", json={"type": "pack", "name": "Starter Kit"}).json()

        client.post(f"/api/groups/{proj['id']}/items", json={"item_ids": [af["id"]], "role": "source"})
        client.post(f"/api/groups/{proj['id']}/items", json={"item_ids": [tex["id"]], "role": "reference"})
        client.post(f"/api/groups/{col['id']}/items", json={"item_ids": [tex["id"]]})
        client.post(f"/api/groups/{pack['id']}/items", json={"item_ids": [tex["id"]]})

        # Filter by group_id
        proj_items = client.get(f"/api/items?group_id={proj['id']}").json()
        assert proj_items["total"] == 2
        fetched_af = client.get(f"/api/items/{af['id']}").json()
        assert fetched_af["groups"] == [{"id": proj["id"], "type": "project", "name": "Autumn Drop", "role": "source"}]

        # Update role & patch project status
        client.post(f"/api/groups/{proj['id']}/items", json={"item_ids": [af["id"]], "role": "print-ready"})
        client.patch(f"/api/groups/{proj['id']}", json={"status": "finished", "notes": "Sent to printer"})
        assert client.get(f"/api/items/{af['id']}").json()["groups"][0]["role"] == "print-ready"

        # Remove item from collection; delete pack -> items remain in catalog
        client.post(f"/api/groups/{col['id']}/remove", json={"item_ids": [tex["id"]]})
        assert client.get(f"/api/items?group_id={col['id']}").json()["total"] == 0
        assert client.delete(f"/api/groups/{pack['id']}").status_code == 200
        assert client.get(f"/api/items/{tex['id']}").status_code == 200

    # Persists across restart
    app2 = create_app(cfg, scan_on_startup=False)
    with TestClient(app2) as client2:
        st = client2.get("/api/state").json()
        names = {g["name"]: g for g in st["groups"]}
        assert names["Autumn Drop"]["status"] == "finished"
        assert names["Autumn Drop"]["item_count"] == 2
        assert "Starter Kit" not in names


def test_phase2b_moves_duplicates_reconcile_and_backup(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    (lib / "A").mkdir(parents=True)
    (lib / "B").mkdir(parents=True)
    p1 = lib / "A" / "unique_art.png"
    p2 = lib / "A" / "dup_art.png"
    p3 = lib / "B" / "dup_copy.png"
    Image.new("RGB", (64, 64), (11, 22, 33)).save(p1, format="PNG")
    Image.new("RGB", (72, 72), (200, 100, 50)).save(p2, format="PNG")
    p3.write_bytes(p2.read_bytes())  # exact duplicate at separate path

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        by_path = {i["rel_path"]: i for i in client.get("/api/items").json()["items"]}
        assert len(by_path) == 3

        # Duplicate detection keeps both items & reports both under duplicates=true
        dups = client.get("/api/items?duplicates=true").json()
        assert dups["total"] == 2
        assert client.get("/api/state").json()["counts"]["duplicates"] == 2

        # Tag unique_art, mark reviewed, add to a collection, then move it to B/moved_art.png
        uid = by_path["A/unique_art.png"]["id"]
        col = client.post("/api/groups", json={"type": "collection", "name": "Keep"}).json()
        client.patch("/api/items", json={"ids": [uid], "review": "reviewed", "set_tags": ["moved-ok"]})
        client.post(f"/api/groups/{col['id']}/items", json={"item_ids": [uid]})

        p1.rename(lib / "B" / "moved_art.png")
        res = app.state.run_scan_sync()
        assert res[0]["moved"] == 1
        moved_item = client.get(f"/api/items/{uid}").json()
        assert moved_item["rel_path"] == "B/moved_art.png"
        assert moved_item["availability"] == "present"
        assert moved_item["tags"] == ["moved-ok"]
        assert moved_item["groups"][0]["name"] == "Keep"

        # Ambiguous move: remove p2 and p3, create 1 new file with their hash -> must NOT merge silently
        dup_bytes = p2.read_bytes()
        dup_id_1 = by_path["A/dup_art.png"]["id"]
        client.patch("/api/items", json={"ids": [dup_id_1], "review": "reviewed", "set_tags": ["from-old"]})
        p2.unlink()
        p3.unlink()
        (lib / "B" / "reappeared.png").write_bytes(dup_bytes)
        app.state.run_scan_sync()

        inbox = client.get("/api/items?view=inbox").json()["items"]
        reappeared = next(i for i in inbox if i["rel_path"] == "B/reappeared.png")
        assert reappeared["id"] != dup_id_1
        assert len(reappeared["reconcile_candidates"]) == 2

        # Reconcile by merging metadata from dup_id_1
        merged = client.post(f"/api/items/{reappeared['id']}/reconcile", json={"target_id": dup_id_1}).json()
        assert merged["tags"] == ["from-old"]
        assert merged["reconcile_candidates"] == []
        assert client.get(f"/api/items/{dup_id_1}").status_code == 404

        # Export DB & JSON backups
        db_backup = client.get("/api/backup/db")
        assert db_backup.status_code == 200
        assert db_backup.content.startswith(b"SQLite format 3\x00")
        json_backup = client.get("/api/backup/json")
        assert json_backup.status_code == 200
        assert json_backup.json()["groups"][0]["name"] == "Keep"

        # Reject invalid restore payload
        assert client.post("/api/restore/db", content=b"not-a-db").status_code == 400

        # Mutate catalog (delete collection), then restore DB backup -> collection returns!
        client.delete(f"/api/groups/{col['id']}")
        assert client.get("/api/state").json()["groups"] == []
        assert client.post("/api/restore/db", content=db_backup.content).status_code == 200
        assert client.get("/api/state").json()["groups"][0]["name"] == "Keep"


def test_safety_valve_and_forget(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    lib.mkdir()
    for idx in range(55):
        (lib / f"f_{idx:02d}.txt").write_text(f"file {idx}", encoding="utf-8")

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        assert client.get("/api/items").json()["total"] == 55

        # Delete 52 files (> 50 and > 25%) -> safety valve triggers; nothing marked missing yet
        for idx in range(52):
            (lib / f"f_{idx:02d}.txt").unlink()
        res = app.state.run_scan_sync()
        assert res[0]["status"] == "needs_attention"
        st = client.get("/api/state").json()
        assert st["roots"][0]["status"] == "needs_attention"
        assert st["counts"]["missing"] == 0

        # Confirm missing -> items marked missing; present items cannot be forgotten
        root_id = st["roots"][0]["id"]
        res2 = app.state.run_scan_sync(confirm_missing_root_id=root_id)
        assert res2[0]["status"] == "ok"
        assert res2[0]["missing"] == 52
        all_items = client.get("/api/items?limit=100").json()["items"]
        present_ids = [i["id"] for i in all_items if i["availability"] == "present"]
        missing_ids = [i["id"] for i in all_items if i["availability"] == "missing"]
        assert client.post("/api/items/forget", json={"ids": present_ids}).json()["forgotten"] == 0
        assert client.post("/api/items/forget", json={"ids": missing_ids}).json()["forgotten"] == 52
        assert client.get("/api/items").json()["total"] == 3


def test_phase2c_previews_and_safety(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    lib.mkdir()

    def png_bytes(color: tuple[int, int, int] = (245, 158, 11), size: tuple[int, int] = (120, 90)) -> bytes:
        buf = io.BytesIO()
        Image.new("RGBA", size, (*color, 255)).save(buf, format="PNG")
        return buf.getvalue()

    # PDF + PDF-compatible .ai + legacy PostScript .ai
    Image.new("RGB", (200, 150), (240, 240, 235)).save(lib / "spec.pdf", format="PDF")
    Image.new("RGB", (200, 150), (30, 30, 34)).save(lib / "vector_pdf.ai", format="PDF")
    (lib / "legacy_ps.ai").write_bytes(b"%!PS-Adobe-3.0\n%%Title: Legacy\n")

    # Uncompressed planar RGB PSD
    w, h = 64, 48
    psd_header = struct.pack(">4sH6sHIIHH", b"8BPS", 1, b"\x00" * 6, 3, h, w, 8, 3)
    psd_planes = (b"\xf5" * (w * h)) + (b"\x9e" * (w * h)) + (b"\x0b" * (w * h))
    (lib / "layers.psd").write_bytes(psd_header + struct.pack(">IIIH", 0, 0, 0, 0) + psd_planes)

    # Affinity .afdesign + .af v3 (with PNG) and .af without PNG
    (lib / "art.afdesign").write_bytes(b"\x00\xffKA\x0b\x00\x00\x00nsrP" + png_bytes((20, 80, 160)) + b"tail")
    (lib / "v3.af").write_bytes(b"\x00\xffKA\x0c\x00\x00\x00nsrP" + png_bytes((160, 80, 20)) + b"tail")
    (lib / "noprev.af").write_bytes(b"\x00\xffKAno-embedded-png-here")

    # Procreate & Brushset
    with zipfile.ZipFile(lib / "sketch.procreate", "w") as z:
        z.writestr("Document.archive", b"dummy")
        z.writestr("QuickLook/Thumbnail.png", png_bytes((220, 220, 210)))
    with zipfile.ZipFile(lib / "pack.brushset", "w") as z:
        for i in range(4):
            z.writestr(f"b{i}/QuickLook/Thumbnail.png", png_bytes((40 + i * 30, 40, 60), (80, 50)))

    # Font specimen (.otf)
    font_src = next(
        p
        for p in (
            Path("/usr/share/fonts/opentype/tlwg/Loma.otf"),
            Path("/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        )
        if p.is_file()
    )
    shutil.copy2(font_src, lib / f"display{font_src.suffix}")

    # ZIP with valid cover + path traversal entry (must never be written to disk)
    with zipfile.ZipFile(lib / "bundle.zip", "w") as z:
        z.writestr("README.txt", "hello")
        z.writestr("../../evil.png", png_bytes((255, 0, 0)))
        z.writestr("cover.png", png_bytes((10, 120, 90)))

    # ZIP compression ratio bomb (>100:1 ratio) must be skipped safely without crashing scan
    with zipfile.ZipFile(lib / "bomb.zip", "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("preview.png", b"\x00" * (200 * 1024))

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        items = {i["rel_path"]: i for i in client.get("/api/items?limit=100").json()["items"]}

        for ok_name in (
            "spec.pdf",
            "vector_pdf.ai",
            "layers.psd",
            "art.afdesign",
            "v3.af",
            "sketch.procreate",
            "pack.brushset",
            f"display{font_src.suffix}",
            "bundle.zip",
        ):
            assert items[ok_name]["preview"] == "ok", f"expected preview=ok for {ok_name}, got {items[ok_name]}"
            thumb_res = client.get(f"/api/items/{items[ok_name]['id']}/thumb/s")
            assert thumb_res.status_code == 200
            assert thumb_res.headers["content-type"].startswith("image/webp")

        for none_name in ("legacy_ps.ai", "noprev.af", "bomb.zip"):
            assert items[none_name]["preview"] == "none", f"expected preview=none for {none_name}"

        # ZIP traversal entry never extracted anywhere under tmp_path
        assert not (tmp_path / "evil.png").exists()
        assert not any(p.name == "evil.png" for p in tmp_path.rglob("*"))

        # Archive member inspection endpoint
        members_res = client.get(f"/api/items/{items['bundle.zip']['id']}/members")
        assert members_res.status_code == 200
        body = members_res.json()
        assert body["total"] == 3
        names = {m["name"] for m in body["members"]}
        assert "README.txt" in names and "cover.png" in names

        # Non-ZIP item rejected with 400
        assert client.get(f"/api/items/{items['layers.psd']['id']}/members").status_code == 400


def test_high_res_tiff_16bit_truncated_jpg_and_retry_failed(tmp_path: Path) -> None:
    import sqlite3

    lib = tmp_path / "lib"
    lib.mkdir()

    # 1. 144 MP TIFF (12000x12000 > old 80 MP cutoff, < new 350 MP bomb cutoff)
    Image.new("RGB", (12000, 12000), (40, 80, 120)).save(lib / "poster_144mp.tif", format="TIFF", compression="tiff_lzw")

    # 2. 16-bit grayscale TIFF (mid-gray 32768 must not wash out to 255 white)
    Image.new("I;16", (400, 300), 32768).save(lib / "grain_16bit.tif", format="TIFF")

    # 3. Slightly truncated JPEG (missing final bytes after partial image data)
    jbuf = io.BytesIO()
    Image.new("RGB", (400, 300), (180, 100, 40)).save(jbuf, format="JPEG", quality=90)
    raw_jpg = jbuf.getvalue()
    (lib / "truncated_tail.jpg").write_bytes(raw_jpg[:-32])

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        items = {i["rel_path"]: i for i in client.get("/api/items?limit=100").json()["items"]}

        assert items["poster_144mp.tif"]["preview"] == "ok"
        assert items["poster_144mp.tif"]["preview_w"] == 12000
        assert items["poster_144mp.tif"]["preview_h"] == 12000
        assert items["grain_16bit.tif"]["preview"] == "ok"
        assert items["truncated_tail.jpg"]["preview"] == "ok"

        # Check 16-bit preview is mid-gray, not washed out white
        thumb = client.get(f"/api/items/{items['grain_16bit.tif']['id']}/thumb/s")
        assert thumb.status_code == 200
        with Image.open(io.BytesIO(thumb.content)) as tim:
            px = tim.convert("RGB").getpixel((tim.width // 2, tim.height // 2))
            assert 90 <= px[0] <= 165, f"16-bit preview washed out: {px}"

        # Approve metadata on one item, simulate previous 'failed' preview, verify retry_failed recovers without overwriting metadata
        target = items["grain_16bit.tif"]
        client.patch(
            "/api/items",
            json={"ids": [target["id"]], "title": "Approved 16-bit Grain", "review": "reviewed", "add_tags": ["grain"]},
        )
        db_conn = sqlite3.connect(app.state.cfg["db_path"])
        db_conn.execute("UPDATE items SET preview = 'failed' WHERE id = ?", (target["id"],))
        db_conn.commit()
        db_conn.close()

        st = client.get("/api/state").json()
        assert st["counts"]["failed_previews"] == 1

        # Plain rescan does not touch previously failed unchanged files
        app.state.run_scan_sync()
        assert client.get("/api/state").json()["counts"]["failed_previews"] == 1

        # Retry failed previews recovers it while preserving user-approved metadata
        app.state.run_scan_sync(retry_failed=True)
        assert client.get("/api/state").json()["counts"]["failed_previews"] == 0
        after = {i["rel_path"]: i for i in client.get("/api/items?limit=100").json()["items"]}["grain_16bit.tif"]
        assert after["preview"] == "ok"
        assert after["title"] == "Approved 16-bit Grain"
        assert after["review"] == "reviewed"
        assert after["tags"] == ["grain", "texture"]

        # POST /api/scan?retry_failed=true endpoint accepts query param cleanly
        res = client.post("/api/scan?retry_failed=true")
        assert res.status_code == 202


def test_pwa_manifest_and_icons(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    lib.mkdir()
    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        res = client.get("/manifest.webmanifest")
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("application/manifest+json")
        manifest = res.json()
        assert manifest["name"] == "Stash"
        assert manifest["short_name"] == "Stash"
        assert manifest["display"] == "standalone"
        assert manifest["start_url"] == "/"
        assert manifest["scope"] == "/"
        sizes_purposes = {(ic["sizes"], ic.get("purpose")) for ic in manifest["icons"]}
        assert ("192x192", "any") in sizes_purposes
        assert ("512x512", "any") in sizes_purposes
        assert ("512x512", "maskable") in sizes_purposes

        for icon_path in ("/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-512-maskable.png"):
            ires = client.get(icon_path)
            assert ires.status_code == 200
            assert ires.headers["content-type"] == "image/png"

        index_res = client.get("/")
        assert index_res.status_code == 200
        html = index_res.text
        assert 'crossorigin="use-credentials"' in html
        assert 'apple-mobile-web-app-capable" content="yes"' in html
        assert 'apple-mobile-web-app-status-bar-style" content="black-translucent"' in html
        assert 'viewport-fit=cover' in html
        assert 'apple-touch-icon.png' in html


def test_schedule_defaults_and_skip_when_scanning(tmp_path: Path) -> None:
    lib = tmp_path / "lib"
    lib.mkdir()
    Image.new("RGB", (64, 64), (245, 158, 11)).save(lib / "a.png", format="PNG")
    cfg = _write_cfg(tmp_path, lib)  # no [schedule] section

    app = create_app(cfg, scan_on_startup=False)
    sched = app.state.cfg["schedule"]
    assert sched["rescan_enabled"] is True
    assert sched["rescan_time"] == "03:30"
    assert sched["timezone"] == "America/New_York"

    with TestClient(app) as client:
        # Scheduled scan runs incremental scan cleanly and records state
        res = app.state.run_scheduled_scan()
        assert len(res) == 1
        assert res[0]["added"] == 1
        st = client.get("/api/state").json()
        assert st["last_scheduled_scan_status"] == "ok"
        assert st["last_scheduled_scan_started"] is not None
        assert st["last_scheduled_scan_finished"] is not None
        assert st["last_scheduled_scan_counts"] == {"added": 1, "changed": 0, "removed": 0}

        # While another scan holds scan_lock, scheduled scan skips and records skipped
        acquired = app.state.scan_lock.acquire(blocking=False)
        assert acquired
        try:
            skipped = app.state.run_scheduled_scan()
            assert skipped == []
        finally:
            app.state.scan_lock.release()

        st2 = client.get("/api/state").json()
        assert st2["last_scheduled_scan_status"] == "skipped"


def test_nightly_backup_integrity_gzip_and_retention(tmp_path: Path) -> None:
    import gzip
    import sqlite3

    lib = tmp_path / "lib"
    lib.mkdir()
    Image.new("RGB", (64, 64), (245, 158, 11)).save(lib / "a.png", format="PNG")
    cfg = tmp_path / "stash.toml"
    data = tmp_path / "data"
    cache = data / "cache"
    cfg.write_text(
        f"""
data_dir = "{data.as_posix()}"
cache_dir = "{cache.as_posix()}"
scan_interval_seconds = 0
preview_workers = 1

[schedule]
rescan_enabled = true
rescan_time = "03:30"
backup_enabled = true
backup_time = "03:00"
backup_keep = 3
timezone = "America/New_York"

[[roots]]
name = "Test"
path = "{lib.as_posix()}"
""",
        encoding="utf-8",
    )

    app = create_app(cfg, scan_on_startup=False)
    assert app.state.cfg["schedule"]["backup_keep"] == 3
    assert app.state.cfg["schedule"]["backup_time"] == "03:00"

    with TestClient(app) as client:
        app.state.run_scan_sync()

        # 1. Trigger backup via POST /api/backups -> creates .db.gz inside data/backups/ and removes uncompressed .db
        res = client.post("/api/backups")
        assert res.status_code == 200
        body = res.json()
        assert body["backup"]["integrity_ok"] is True
        assert body["backup"]["name"].startswith("stash-") and body["backup"]["name"].endswith(".db.gz")
        assert body["backup"]["size"] > 0

        backups_dir = data / "backups"
        assert list(backups_dir.glob("*.db")) == []
        gz_files = list(backups_dir.glob("stash-*.db.gz"))
        assert len(gz_files) == 1

        # Verify gzipped SQLite opens cleanly and passes PRAGMA integrity_check with real data
        raw_db = gzip.decompress(gz_files[0].read_bytes())
        check_db = tmp_path / "verify.db"
        check_db.write_bytes(raw_db)
        c = sqlite3.connect(str(check_db))
        assert c.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert c.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 1
        c.close()

        # 2. Failed integrity check deletes bad backup and records failure
        def corrupt_db(p: Path) -> None:
            p.write_bytes(b"corrupt-sqlite-bytes")

        try:
            app.state.run_backup_sync(_before_check=corrupt_db)
            assert False, "expected backup integrity check failure"
        except Exception:
            pass
        assert list(backups_dir.glob("*.db")) == []
        listed = client.get("/api/backups").json()
        assert listed["last_backup"]["status"] == "failed"
        assert len(listed["backups"]) == 1  # corrupt backup was deleted

        # 3. Retention pruning: create 4 more backups -> total 5 attempted, only newest backup_keep=3 kept
        for _ in range(4):
            assert client.post("/api/backups").status_code == 200
        listed2 = client.get("/api/backups").json()
        assert len(listed2["backups"]) == 3
        assert len(list(backups_dir.glob("stash-*.db.gz"))) == 3
        assert all(b["integrity_ok"] is True for b in listed2["backups"])


def test_bucket_filters_recent_sorts_and_v4_to_v5_migration(tmp_path: Path) -> None:
    import sqlite3
    import time
    from app import db as db_mod

    # 1. Verify safe v4 -> v5 migration on a populated DB (including backfilling missing/zero first_seen from mtime)
    mig_path = tmp_path / "v4_legacy.db"
    raw = sqlite3.connect(str(mig_path))
    raw.executescript(
        """
        CREATE TABLE roots (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, path TEXT NOT NULL, display_path TEXT NOT NULL, is_fixture INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ok', scan_started REAL, scan_finished REAL, scan_error TEXT);
        CREATE TABLE items (id TEXT PRIMARY KEY, root_id INTEGER NOT NULL, rel_path TEXT NOT NULL, ext TEXT NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, hash TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', review TEXT NOT NULL DEFAULT 'unreviewed', availability TEXT NOT NULL DEFAULT 'present', preview TEXT NOT NULL DEFAULT 'pending', preview_w INTEGER, preview_h INTEGER, reconcile_hint TEXT NOT NULL DEFAULT '', first_seen REAL, last_seen REAL NOT NULL, UNIQUE(root_id, rel_path));
        CREATE TABLE item_apps (item_id TEXT NOT NULL, app TEXT NOT NULL, PRIMARY KEY(item_id, app));
        CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL COLLATE NOCASE);
        CREATE TABLE item_tags (item_id TEXT NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY(item_id, tag_id));
        CREATE VIRTUAL TABLE items_fts USING fts5(title, path, notes, tags);
        CREATE TABLE groups (id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', cover_item_id TEXT, created REAL NOT NULL);
        CREATE TABLE group_items (group_id TEXT NOT NULL, item_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', PRIMARY KEY(group_id, item_id));
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version = 4;
        """
    )
    raw.execute("INSERT INTO roots(id, name, path, display_path) VALUES (1, 'L', '/tmp/L', 'L')")
    ts_old_ns = int((time.time() - 40 * 86400) * 1e9)
    raw.execute(
        "INSERT INTO items(id, root_id, rel_path, ext, size, mtime_ns, kind, title, first_seen, last_seen) "
        "VALUES ('i1', 1, 'a.psd', 'psd', 500, ?, 'source', 'Old PSD', NULL, 100.0)",
        (ts_old_ns,),
    )
    raw.commit()
    raw.close()

    migrated = db_mod.connect(mig_path)
    db_mod.init_db(migrated)
    assert migrated.execute("PRAGMA user_version").fetchone()[0] == 5
    cols = {r[1] for r in migrated.execute("PRAGMA table_info(items)")}
    assert {"favorite", "first_seen"} <= cols
    row = migrated.execute("SELECT favorite, first_seen FROM items WHERE id = 'i1'").fetchone()
    assert row["favorite"] == 0
    assert abs(row["first_seen"] - ts_old_ns / 1e9) < 2.0
    idxs = {r[1] for r in migrated.execute("PRAGMA index_list(items)")}
    assert {"idx_items_ext", "idx_items_first_seen", "idx_items_favorite", "idx_items_title_nocase"} <= idxs
    migrated.close()

    # 2. Seed catalog items across buckets and ages, test API buckets, counts, Recent, sort orders, and query plans
    lib = tmp_path / "lib"
    lib.mkdir()
    for fname in ("pack.brushset", "crest.afdesign", "doc.ai", "poster.psd", "grain.png", "guide.pdf", "sans.otf", "notes.txt"):
        (lib / fname).write_bytes(b"synthetic")
    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()

        # Adjust first_seen & sizes & titles deterministically to test Recent 7/30/90 and sort orders
        now = time.time()
        c = db_mod.connect(app.state.cfg["db_path"])
        c.execute("UPDATE items SET first_seen = ?, size = 100 WHERE rel_path = 'pack.brushset'", (now - 2 * 86400,))
        c.execute("UPDATE items SET first_seen = ?, size = 900 WHERE rel_path = 'crest.afdesign'", (now - 15 * 86400,))
        c.execute("UPDATE items SET first_seen = ?, size = 500 WHERE rel_path = 'poster.psd'", (now - 60 * 86400,))
        c.execute("UPDATE items SET first_seen = ?, size = 300 WHERE rel_path = 'grain.png'", (now - 120 * 86400,))
        c.execute("UPDATE items SET title = 'Zebra Guide' WHERE rel_path = 'guide.pdf'")
        c.execute("UPDATE items SET title = 'Alpha Brush' WHERE rel_path = 'pack.brushset'")
        c.commit()

        # Confirm indexes are picked up by SQLite planner
        plan_ext = " ".join(str(r[3]) for r in c.execute("EXPLAIN QUERY PLAN SELECT * FROM items WHERE ext = 'psd'"))
        plan_fav = " ".join(str(r[3]) for r in c.execute("EXPLAIN QUERY PLAN SELECT * FROM items WHERE favorite = 1 ORDER BY first_seen DESC"))
        plan_name = " ".join(str(r[3]) for r in c.execute("EXPLAIN QUERY PLAN SELECT * FROM items ORDER BY title COLLATE NOCASE ASC, rel_path ASC LIMIT 50"))
        plan_rec = " ".join(str(r[3]) for r in c.execute("EXPLAIN QUERY PLAN SELECT * FROM items WHERE first_seen >= ? ORDER BY first_seen DESC", (now - 86400,)))
        assert "idx_items_ext" in plan_ext
        assert "idx_items_favorite" in plan_fav
        assert "idx_items_title_nocase" in plan_name
        assert "idx_items_first_seen" in plan_rec
        c.close()

        # Sync FTS after manual title edit
        c2 = db_mod.connect(app.state.cfg["db_path"])
        for r in c2.execute("SELECT id FROM items"):
            db_mod.sync_fts(c2, r["id"])
        c2.commit()
        c2.close()

        # Bucket counts & multi-select (brushes + affinity -> pack.brushset + crest.afdesign)
        all_res = client.get("/api/items").json()
        buckets = {b["id"]: b["count"] for b in all_res["buckets"]}
        assert buckets["brushes"] == 1
        assert buckets["procreate"] == 1  # .brushset appears in both Brushes and Procreate
        assert buckets["affinity"] == 1
        assert buckets["other"] == 1

        multi = client.get("/api/items?types=brushes&types=affinity").json()
        assert {i["rel_path"] for i in multi["items"]} == {"pack.brushset", "crest.afdesign"}
        assert dict((b["id"], b["count"]) for b in multi["buckets"])["photoshop"] == 1

        # Contextual bucket counts update with search `q`
        q_res = client.get("/api/items?q=zebra").json()
        assert q_res["total"] == 1
        q_buckets = {b["id"]: b["count"] for b in q_res["buckets"]}
        assert q_buckets["pdf"] == 1
        assert q_buckets["brushes"] == 0

        # Recent filter: 7d, 30d, 90d
        r7 = {i["rel_path"] for i in client.get("/api/items?recent_days=7").json()["items"]}
        r30 = {i["rel_path"] for i in client.get("/api/items?recent_days=30").json()["items"]}
        r90 = {i["rel_path"] for i in client.get("/api/items?recent_days=90").json()["items"]}
        assert "pack.brushset" in r7 and "crest.afdesign" not in r7
        assert "crest.afdesign" in r30 and "poster.psd" not in r30
        assert "poster.psd" in r90 and "grain.png" not in r90

        # Sort orders: name, size, newest, relevance
        by_name = [i["title"] for i in client.get("/api/items?sort=name").json()["items"]]
        assert by_name[0] == "Alpha Brush" and by_name[-1] == "Zebra Guide"
        by_size = [i["rel_path"] for i in client.get("/api/items?sort=size").json()["items"]]
        assert by_size[0] == "crest.afdesign"
        by_newest = [i["rel_path"] for i in client.get("/api/items?sort=newest").json()["items"]]
        assert by_newest[-1] == "grain.png"
        rel_res = client.get("/api/items?q=guide&sort=relevance").json()
        assert rel_res["items"][0]["rel_path"] == "guide.pdf"


def test_favorites_endpoints_persistence_rescan_move_and_backup(tmp_path: Path) -> None:
    import gzip

    lib = tmp_path / "lib"
    lib.mkdir()
    p1 = lib / "brush_alpha.png"
    p2 = lib / "other.png"
    Image.new("RGB", (64, 64), (200, 120, 40)).save(p1, format="PNG")
    Image.new("RGB", (64, 64), (40, 120, 200)).save(p2, format="PNG")

    cfg = _write_cfg(tmp_path, lib)
    app = create_app(cfg, scan_on_startup=False)
    with TestClient(app) as client:
        app.state.run_scan_sync()
        items = {i["rel_path"]: i for i in client.get("/api/items").json()["items"]}
        item_id = items["brush_alpha.png"]["id"]

        # PUT/DELETE /api/items/{id}/favorite + favorite=true filter
        put_res = client.put(f"/api/items/{item_id}/favorite")
        assert put_res.status_code == 200
        assert put_res.json()["favorite"] is True

        favs = client.get("/api/items?favorite=true").json()
        assert favs["total"] == 1
        assert favs["items"][0]["id"] == item_id

        # Backup while favorited (to verify backup preserves favorites)
        b_res = client.post("/api/backups")
        assert b_res.status_code == 200
        gz_path = (tmp_path / "data" / "backups" / b_res.json()["backup"]["name"])

        # Rescan after file content changes -> favorite is preserved
        Image.new("RGB", (80, 80), (10, 220, 50)).save(p1, format="PNG")
        app.state.run_scan_sync()
        after_edit = client.get(f"/api/items/{item_id}").json()
        assert after_edit["favorite"] is True

        # Move/rename file -> hash matches 1-to-1 -> UUID and favorite are preserved
        moved = lib / "renamed_brush.png"
        p1.rename(moved)
        app.state.run_scan_sync()
        after_move = client.get(f"/api/items/{item_id}").json()
        assert after_move["rel_path"] == "renamed_brush.png"
        assert after_move["favorite"] is True

        # DELETE removes favorite
        del_res = client.delete(f"/api/items/{item_id}/favorite")
        assert del_res.status_code == 200
        assert del_res.json()["favorite"] is False
        assert client.get("/api/items?favorite=true").json()["total"] == 0

        # Restore from backup -> favorite=True returns cleanly
        raw_db = gzip.decompress(gz_path.read_bytes())
        restore_res = client.post("/api/restore/db", content=raw_db)
        assert restore_res.status_code == 200
        restored_favs = client.get("/api/items?favorite=true").json()
        assert restored_favs["total"] == 1
        assert restored_favs["items"][0]["id"] == item_id










