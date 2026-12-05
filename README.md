# Stash

Self-hosted, visual-first catalog for creative files on a NAS. Read-only indexing, rich previews, and tags, collections, projects and packs as metadata, so you remember *what* a file is, not *where* it is.

**Status:** Phase 1 complete (working vertical slice on synthetic fixtures). See [PROJECT_PLAN.md](PROJECT_PLAN.md) for the roadmap and [AGENTS.md](AGENTS.md) for project rules.

## Run locally (synthetic fixture library)

```sh
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
.venv/bin/python scripts/make_fixtures.py   # creates ./dev-library and ./stash.toml

cd web && npm install && npm run build && cd ..
.venv/bin/python -m app                    # http://127.0.0.1:8000
```

For frontend hot reload during development, run `.venv/bin/python -m app` in one terminal and `cd web && npm run dev` in another.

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
