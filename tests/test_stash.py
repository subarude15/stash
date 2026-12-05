from __future__ import annotations

import hashlib
import os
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


