# Stash

Self-hosted, visual-first catalog for creative files on a NAS. Read-only indexing, rich previews, and tags, collections, projects and packs as metadata, so you remember *what* a file is, not *where* it is.

**Status:** Phase 2c (Previews, verified on synthetic fixtures) and Phase 3 (Docker deploy config, verified in hardened container) complete. See [PROJECT_PLAN.md](PROJECT_PLAN.md) for the roadmap and [AGENTS.md](AGENTS.md) for project rules.

## Run locally (synthetic fixture library)

```sh
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
.venv/bin/python scripts/make_fixtures.py   # creates ./dev-library and ./stash.toml

cd web && npm install && npm run build && cd ..
.venv/bin/python -m app                    # http://127.0.0.1:8000
```

For frontend hot reload during development, run `.venv/bin/python -m app` in one terminal and `cd web && npm run dev` in another.

## Deploy with Docker (NAS / DS723+)

The container runs as a non-root UID/GID with a read-only root filesystem, dropped Linux capabilities, a 2 GB memory cap, and **read-only library mounts** (`:ro`):

1. Copy config and verify your NAS user ID so Stash can read your library without write permissions:
   ```sh
   id -u && id -g
   cp stash.docker.example.toml stash.toml
   mkdir -p data
   ```
2. Edit `stash.toml` (git-ignored) and set `[[roots]]` paths inside `/library` (e.g. `path = "/library/Design"`), plus any folder exclusions (such as installer archives). Keep `data_dir = "/data"` on **local** NAS storage — never on a network share.
3. Mount your read-only host library path in a local `.env` (or `compose.override.yaml`):
   ```sh
   cat > .env <<'EOF'
   PUID=1026
   PGID=100
   STASH_LIBRARY_PATH=/volume1/path/to/your/library
   # Leave STASH_BIND=127.0.0.1 when cloudflared runs on the same host (default).
   # Set STASH_BIND=0.0.0.0 only if you also want direct LAN access when offline.
   STASH_BIND=127.0.0.1
   EOF
   ```
4. Build and start:
   ```sh
   docker compose up -d --build
   docker compose ps
   ```
5. **Cloudflare Tunnel + Access:** Point your `cloudflared` service ingress to `http://127.0.0.1:8000` behind Cloudflare Access (Google login restricted to your account). Stash uses relative `/api/...` routes so HTTPS works without CORS changes. Note Cloudflare's 100 MB request-body cap if restoring large database backups remotely.
6. **Hardware check (DS723+):** Verify available memory with `free -h` and keep `preview_workers = 2` for dual-core CPUs.

## Backup and recovery

- **From the UI / API:** Download a consistent live SQLite snapshot via `GET /api/backup/db`, or portable metadata JSON via `GET /api/export/metadata.json`.
- **Restore:** Upload a `.db` backup via `POST /api/restore/db` (validated for schema/integrity before swapping and backed up automatically prior to replacement), or stop the container and replace `./data/stash.db` manually (removing any stale `-wal`/`-shm` files).
- **Preview cache (`/data/cache`):** Purely derived WebP thumbnails — safe to omit from backups; any missing thumbnails regenerate on scan.

## Guarded uploads, moves, and iOS Shortcut setup

Writes are **disabled by default**. Scanning always stays read-only on `/library:ro`. To enable uploads and folder moves:

1. Mount a separate read-write path in `compose.yaml` (e.g. `- "/volume1/Design:/library-write:rw"`).
2. Add `[write]` to `stash.toml`:
   ```toml
   [write]
   enabled = true
   root = "/library-write"
   max_upload_mb = 2048
   loose_folders = ["", "00_Active"]
   ```
   Every write goes through `app/writer.py`, rejects path escapes/symlinks/excludes, auto-suffixes collisions (`file (2).ext`), writes atomically via a temp file, never deletes files, and records every op in `file_ops`.

### Example iOS Shortcut (`POST /api/upload`)

For automated uploads from iPhone/iPad (e.g. Share Sheet → Shortcut):

1. **Receive Files** from Share Sheet (or **Select Photos / File**).
2. **Ask for Input** (optional) for `folder` (e.g. `Textures/Halftone`) and `tags` (comma-separated, e.g. `halftone, texture`).
3. **Get Contents of URL**:
   - **URL:** `https://stash.punkandrally.com/api/upload`
   - **Method:** `POST`
   - **Headers:**
     - `CF-Access-Client-Id`: `<your Cloudflare Access service token ID>`
     - `CF-Access-Client-Secret`: `<your Cloudflare Access service token secret>`
   - **Request Body:** `Form` (multipart/form-data)
     - `files` (`File`): Shortcut Input / selected file(s)
     - `folder` (`Text`): target relative folder (leave empty for root)
     - `new_subfolder` (`Text`, optional): new subfolder created inside `folder`
     - `tags` (`Text`, optional): comma-separated tags (e.g. `halftone, print`)
     - `group` (`Text`, optional): existing collection/project/pack name or ID
     - `note` (`Text`, optional): notes stored on the new catalog item

*(Note: Cloudflare Access restricts request bodies over Tunnel to 100 MB unless chunked or on Enterprise; keep remote Shortcut uploads under 100 MB, and configure your Cloudflare Access policy to allow your Service Token.)*

## Tests

```sh
.venv/bin/pytest -v
cd web && npm test && npm run build
```

## Library audit (Phase 0)

Read-only, stdlib-only inventory of a library folder. It does no hashing, writes nothing and follows no links:

```sh
python3 scripts/nas_audit.py /volume1/<share> --examples > audit.md
```

Review `audit.md` before sharing it, because folder names and sample paths may be private. Audit files are git-ignored.

### Phone multi-select, recoverable Trash & Junk Finder

- **Multi-select mode**: tap the **Select** button in the top bar or long-press any card on mobile to select multiple assets (`Select all`, `Clear`, `Done`), bulk **Tag**, **Group**, **Move**, **Favorite**, or **Delete** from the bottom bar.
- **Recoverable Trash (`[write]`)**: deleting items or folders moves them into `[write].trash_dir` (default `_Stash_Trash`, automatically excluded from scans) under dated batch folders while keeping all catalog metadata intact. A 10-second **Undo** toast appears immediately after trashing, and the **Trash** tab in Settings lets you restore batches/items or permanently **Empty** trash after typing `EMPTY` (`trash_retention_days = 0` disables auto-purge; values `> 0` purge older trashed batches automatically).
- **Junk Finder (`Inbox → Cleanup`)**: surfaces likely promo/license files matching `[junk].patterns`, zero-byte files, recurring `.url`/`.txt` readme/license files across packs, and identical name+size files repeated across 3+ folders. Nothing is ever auto-trashed; you review and confirm `Trash all in group`, `Pick some`, or `Not junk`.
