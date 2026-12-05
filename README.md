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

## Tests

```sh
.venv/bin/pytest -v
```

## Library audit (Phase 0)

Read-only, stdlib-only inventory of a library folder. It does no hashing, writes nothing and follows no links:

```sh
python3 scripts/nas_audit.py /volume1/<share> --examples > audit.md
```

Review `audit.md` before sharing it, because folder names and sample paths may be private. Audit files are git-ignored.
