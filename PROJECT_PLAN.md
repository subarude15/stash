# Stash — Project Plan

Canonical record of requirements, architecture, decisions, milestones and acceptance criteria. Keep it current. Rules for agents live in [AGENTS.md](AGENTS.md).

**Status:** Phase 2c (Previews) & Phase 3 (Docker deploy config) complete and verified on synthetic fixtures (2026-12-04). Next: deploy to DS723+ (upon approval), real-sample spot-check, then Phase 4.

## 1. Product

Stash is a self-hosted, visual-first catalog of the creative files on a Synology DS723+. It indexes existing folders **read-only**, shows recognizable previews, and adds organization (tags, kinds, apps, collections, projects, packs, review inbox) as metadata **without moving or duplicating files**. You should only need to remember *what* a file is, not *where* it is.

It is not an editor, a filesystem, cloud storage, an enterprise DAM, a SaaS product or a chatbot. AI is optional and comes later.

Core concepts map onto a small model:

| Concept | Implementation |
|---|---|
| Asset / idea / file | `items` row (one per physical file). Ideas are a preset view (kinds `reference`/`screenshot`, or status `concept`), not a separate entity. |
| Collection, project, pack | One `groups` table with `type`. Projects add `status` and per-item `role`. Smart collections (Phase 4) add a saved filter. |
| Inbox | Preset view `review = 'unreviewed'`, plus possible-move and reconciliation prompts. |
| Favorites | `items.favorite` flag. |

Distinct dimensions (never conflated): **kind** (brush, font, image, vector, source, texture…), **apps** (many per item: Affinity, Procreate, Photoshop…), **creative status** (concept, active, finished, abandoned), **project role** (source, reference, export, mockup, print-ready), **review** (unreviewed, reviewed, deferred), **availability** (present, missing, inaccessible).

## 2. Environment verification (2026-12-04)

- Repo `subarude15/stash`, branch `main`, origin `https://github.com/subarude15/stash.git`, one commit (`2aea28a first commit`), clean tree. The original `README.md` was UTF-16LE with CRLF line endings; it is replaced with UTF-8.
- The dev VM is a remote Linux VM with Python 3.12, SQLite with FTS5, Node 22, Docker and `gh`. **It cannot reach the NAS, the NUC or the home network**, and has no SMB/NFS mounts. NAS discovery is blocked here (see §9).
- Ponytail was not installed (no workspace or global rules, no `agy` CLI). It is now installed **workspace-scoped** (no global changes): `.agents/rules/ponytail.md` (always-on rules) plus `.agents/skills/ponytail-review` and `ponytail-audit`, pinned to upstream commit `ebd8654`, MIT. The global alternative `agy plugin install https://github.com/DietrichGebert/ponytail` was not run (needs approval and is not required).

## 3. Architecture

One container, one process, one database.

- **Backend:** Python 3.12, FastAPI + Uvicorn, stdlib `sqlite3` (WAL) with FTS5. No ORM. It serves the API, the built SPA (`StaticFiles`), thumbnails and original downloads.
- **Background work:** in-process threads, one scan at a time. Previews are generated in a bounded `ProcessPoolExecutor` (default 2 workers, with memory and CPU rlimits and a per-file timeout). The work queue is the database itself: `preview='pending'` and `hash IS NULL`. Scans run on a configurable interval plus a manual "Rescan" button. No job service, no filesystem watching.
- **Frontend:** React + TypeScript + Vite + Tailwind CSS v4, a handful of files. No router (view state in `URLSearchParams` and History API), no state library, plain `fetch`. Native `<dialog>`, `<datalist>` (tag autocomplete), `<input type=range>` (density), `loading="lazy"` and `content-visibility` for large grids. `lucide-react` for icons.
- **PWA:** web manifest, icons and Apple meta tags. No service worker initially: it is not required for installation on iOS or current Chromium, and offline use means "the backend is reachable", not offline caching.
- **Config:** a `stash.toml` file read with stdlib `tomllib` (roots: `name`, `path`, `display_path` for copy-path such as a UNC share, `exclude` globs; scan interval; worker count; cache and data dirs). An example file is committed and the real one is ignored. **Roots are configured only on the server.**
- **Storage separation:** `/library/*` read-only mounts | `/data/stash.db` (local disk) | `/data/cache/` thumbnails | logs to stdout.
- **Deploy (Phase 3):** Docker Compose on the DS723+ (Container Manager) with read-only bind mounts. This is the recommended host because native local paths give reliable mtime, inode and availability, and no SMB is involved. The NUC is a fallback for heavy preview work only after benchmarking. In that case the database stays on the NUC's local disk and the library is mounted read-only over SMB/NFS.

Why not the alternatives: Postgres, Redis and Celery add services with no requirement behind them. Next.js adds SSR, which this app does not need. A router or state library is unnecessary for about five views. An ORM is unnecessary for about seven tables.

## 4. Data model (minimal)

Phase 1 tables:

```sql
roots(id INTEGER PRIMARY KEY, name TEXT UNIQUE, path TEXT, display_path TEXT,
      status TEXT,                -- ok | unavailable | needs_attention | scanning
      scan_started REAL, scan_finished REAL, scan_error TEXT)

items(id TEXT PRIMARY KEY,         -- UUID4: permanent identity, never the path
      root_id INTEGER REFERENCES roots, rel_path TEXT, UNIQUE(root_id, rel_path),
      ext TEXT, size INTEGER, mtime_ns INTEGER, hash TEXT,          -- sha256, lazy
      kind TEXT, title TEXT, notes TEXT, status TEXT, favorite INTEGER DEFAULT 0,
      review TEXT DEFAULT 'unreviewed', availability TEXT DEFAULT 'present',
      preview TEXT DEFAULT 'pending', preview_w INTEGER, preview_h INTEGER,  -- pending|ok|none|failed
      first_seen REAL, last_seen REAL)

item_apps(item_id, app, PRIMARY KEY(item_id, app))
tags(id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE)
item_tags(item_id, tag_id, PRIMARY KEY(item_id, tag_id))
items_fts USING fts5(title, path, notes, tags, tokenize='unicode61 remove_diacritics 2')  -- rowid = items.rowid
```

Added in Phase 2 (not before):

```sql
groups(id TEXT PRIMARY KEY, type TEXT CHECK(type IN ('collection','project','pack')),
       name TEXT, status TEXT, notes TEXT, cover_item_id TEXT, created REAL)
group_items(group_id, item_id, role TEXT, PRIMARY KEY(group_id, item_id))
```

Preview files are addressed by item id (`cache/ab/<uuid>-{s,l}.webp`), so no preview table is needed. Scan state lives on `roots`. Schema changes use `PRAGMA user_version` plus ordered SQL statements; no migration framework.

## 5. Indexing and reconciliation

Per root, per scan:

1. **Availability gate.** If the root path is missing, unlistable, or empty while it previously had items, set the root to `unavailable` and its items to `inaccessible`, and stop. Nothing is marked missing.
2. **Walk** with `os.scandir`. Never follow symlinks (symlinked files and directories are skipped). Apply excludes; defaults: `@eaDir`, `#recycle`, `#snapshot`, `.git`, `node_modules`, `__MACOSX`, `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`. Directories that error are recorded, and their known items become `inaccessible`, not missing.
3. **Known path, same size and mtime:** only `last_seen` is touched. No re-hash, no re-preview.
   **Known path, changed:** update file facts, clear `hash`, set `preview='pending'`. All user metadata is kept.
4. **New paths vs unseen items (move detection).** Hash new files only when an unseen item has the same size. Exactly one unseen item and exactly one new file with the same hash means a confident move: update `rel_path` and keep the UUID, tags and groups. Any other overlap creates a new unreviewed item, and the Inbox shows a "possible move" prompt (merge metadata, or keep separate).
5. **Remaining unseen items become `missing`**, except through a safety valve: if more than max(50, 25 %) of a root's items would go missing in one scan, nothing is marked, and the root becomes `needs_attention` for the user to confirm.
6. **Never delete rows automatically.** Missing items keep their metadata until you explicitly "forget" them.

Automation writes kind, apps, title and suggested tags only while an item is `unreviewed`. After review, the scanner updates file facts only. **Duplicates** are present items that share a hash. They are shown under a filter and never merged. Hashing (`hashlib.file_digest`, sha256) runs in the background for every file once, and again only after a change.

## 6. Previews (feasibility, to be verified on real files)

Thumbnails are WebP in two sizes: about 480 px for the grid and about 1600 px for the inspector. They are contained, never cropped. Files without a preview get a styled type placeholder in the UI (icon and extension), so no placeholder images are generated.

| Format | Approach | New dependency | Status / confidence |
|---|---|---|---|
| PNG, JPEG, WebP, GIF, TIFF, BMP | Pillow (`exif_transpose(..., in_place=True)`, `LOAD_TRUNCATED_IMAGES`, 16-bit `I;16` scaling, in-place downscale before convert) | Pillow | Real NAS pass; cap raised to 350 MP (175 MP `MAX_IMAGE_PIXELS`) for 90–315 MP print/texture scans |
| HEIC | Not needed (`0` HEIC in NAS audit) | — | Skipped per audit |
| SVG | Not rasterized server-side. Browser renders original in `<img>` (served with `CSP: sandbox`, capped at 5 MB) | none | Synthetic pass; browser rendered |
| PDF; AI saved with PDF compatibility | `pypdfium2` page 1 (`%PDF-` check for `.ai`/`.ait`; legacy PostScript `.ai` returns `none` with no Ghostscript) | `pypdfium2>=4.30` (Phase 2c) | **Real NAS pass: 1,026/1,026 `.ai`, 186/186 `.pdf`** |
| PSD / PSDT | Pillow composite reader (`<= 1 GB`); add `psd-tools` only if needed | none | **Real NAS: 869/883 `.psd`**; remaining `14` `.psd` were >512 MB / >80 MP / 0-byte (`3` `.psdt` non-`8BPS`) |
| `.procreate`, `.brush` | ZIP central directory → `QuickLook/Thumbnail.png` / `.jpg` / `shape.png` / `grain.png` (in-memory, no disk extraction) | none | **Real NAS pass: 9/9 `.procreate`** |
| `.brushset` | ZIP central directory → up to 4 brush `QuickLook/Thumbnail.*` tiles on 2×2 dark contact sheet | none | **Real NAS pass: 9/9 `.brushset`** |
| `.af`, `.afphoto`, `.afdesign`, `.afpub` | `mmap` scan for largest embedded PNG (`IHDR`..`IEND`) validated by Pillow (D4; falls back to `none`) | none | **Real NAS pass: 17/17 `.af` (v3), 32/32 `.afdesign`** |
| Fonts (`ttf`, `otf`, `woff`) | Pillow FreeType `"Aa"` + alphabet + family specimen | none | Real NAS pass |
| ZIP | Central-directory listing (`GET /api/items/{id}/members`, capped at 200 entries) + best cover/largest safe image entry | none | Synthetic + container pass; multi-GB ZIPs exempt from whole-file size cap |
| ABR, EPS, `.afbrushes`, RAR/7z, video | Placeholder. EPS/PS excluded on purpose (never execute Ghostscript/PostScript) | — | — |

**Hardening:** preview workers run with `RLIMIT_AS` (1,536 MB), `RLIMIT_CPU` (30 s), a 45 s per-file timeout, and crash-means-`failed`. Pillow `MAX_IMAGE_PIXELS` is set to 175 MP (raising `DecompressionBombError` at 350 MP to allow real ~315 MP canvases while blocking 400 MP+ bombs); source files above 1 GB are skipped (except ZIP cover extraction). ZIP entries are never extracted to disk and are bounded to 1,000 scanned entries, 25 MB per image member, and a 100:1 compression ratio. Failed previews can be retried via `POST /api/scan?retry_failed=true` (or UI Retry button) without affecting user metadata.

## 7. Workflows and UI

1. **Find:** type in search (FTS over title, path, notes, tags, with prefix matching) → refine with filter chips (kind, app, tag, ext, review, status, favorite, availability; collection and project in Phase 2) → open inspector → download, copy NAS path, or (iOS) share.
2. **Triage inbox:** grid of unreviewed items → keyboard (J/K, R = reviewed, D = defer, T = tag) or select multiple → bulk set kind, tags, apps, then mark reviewed.
3. **Organize:** add selected items to a collection, project (with a role) or pack; set project status. No files move.
4. **Recover:** a rescan detects changes, moves and missing files. The Inbox shows ambiguous matches, and unavailable roots show a banner instead of losing data.

**Visual direction** (concept mockups in the planning walkthrough): dark neutral zinc surfaces, one restrained warm-amber accent for selection and primary action, system font stack (Segoe UI on Windows, SF on Apple, no web-font dependency), artwork on slightly lighter tiles shown uncropped, compact chrome, no dashboards, gradients or oversized headers.

- **≥ 1024 px:** left sidebar (Library, Inbox with count, Projects, Packs, Ideas; Collections and Favorites below; root status at the bottom), toolbar (search, filter chips, density slider, grid/list), grid, collapsible right inspector.
- **768–1023 px:** icon rail plus overlay inspector sheet.
- **< 768 px:** bottom tab bar, filters in a bottom-sheet `<dialog>`, full-height inspector, explicit "Select" mode (no hidden long-press), 44 px targets, floating bulk-action bar.
- **States:** skeleton tiles while loading; empty states that say what to do next; error toasts; root-unavailable banner; per-item "missing"/"inaccessible" badges.
- **Accessibility:** WCAG AA contrast, visible focus rings, a grid usable with arrow keys, labelled icon buttons, honoring `prefers-reduced-motion`.

## 8. Security boundaries

- Roots come from server config only. Downloads resolve item id → `realpath(root/rel_path)` → must sit under `realpath(root)` and must not be a symlink → stream it with `attachment`, `nosniff` and `CSP: sandbox`.
- Source files are opened `rb` only. The scanner tests prove it by checksumming the fixture tree before and after.
- Untrusted parsing is isolated as described in §6. API input is validated by FastAPI/Pydantic, and SQL is parameterized only.
- Auth (D9): no auth in local dev (bound to localhost). Remote access goes through the user's existing **Cloudflare Tunnel plus Cloudflare Access** (Google login restricted to the owner), which also provides HTTPS. Phase 3 sets `compose.yaml` to bind `${STASH_BIND:-127.0.0.1}:8000:8000` by default (`read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, `mem_limit: 2g`, `:ro` library mounts) and delegates auth to Cloudflare Access without duplicating JWT verification in-app (set `STASH_BIND=0.0.0.0` only if offline LAN access is explicitly desired). Two side effects to note: Cloudflare's edge sees decrypted traffic (previews and downloads), and Cloudflare limits request bodies to 100 MB (relevant to remote `POST /api/restore/db` and Phase 4 intake uploads).
- No telemetry and no external calls. AI (Phase 4) is off by default, local-first, uses validated structured output, and stores results as suggestions only.

## 9. NAS discovery

**Blocked:** this VM cannot reach your network. Use the read-only, stdlib-only [scripts/nas_audit.py](scripts/nas_audit.py). It does no hashing, skips Synology `@eaDir` and `#recycle`, does not follow symlinks, reads only ZIP central directories, and outputs aggregate Markdown. It was verified on a synthetic tree, including a symlink escape, an unreadable directory, a broken ZIP and a missing root, with the source checksum unchanged.

Run it on the NAS over SSH (`python3 nas_audit.py /volume1/<share> --examples > audit.md`). If DSM has no `python3`: `docker run --rm -v /volume1/<share>:/lib:ro -v $PWD:/s python:3.12-alpine python /s/nas_audit.py /lib --examples`. From Windows with Python: `py nas_audit.py \\NAS\<share>`. Review the output before sharing, because folder names, filename words and `--examples` paths can be private. Hermes can run the same command.

The audit decides preview priorities, rule-based classification keywords, pack patterns and whether HEIC/PSB/RAW need dependencies.

**Audit findings (2026-12-04, anonymized aggregate only):**

- **Scale:** ~14,100 files across ~2,300 directories (~82.6 GB, max depth 11); NAS walk completed in 9 s. 94% of files are under 10 MB; 13 files are ≥ 1 GB (primarily large asset-bundle archives and installers).
- **Format distribution:** ~7,127 fonts (`ttf`/`otf`), ~1,994 raster images (`png`/`jpg`/`tif`/`gif` + 4 `jxl`), ~1,212 `ai`/`pdf`, ~893 `psd`/`psdt`, ~225 `eps`, ~63 `svg`, ~49 Affinity (`afdesign` + 17 Affinity v3 `.af`, plus transient `*~lock~` files), ~21 Procreate (`procreate`/`brushset`/`brush`), ~4 `afbrushes`, ~56 `.sut`, ~25 `.abr`, ~78 archive bundles (`zip`/`rar`/`7z`, up to multi-GB), ~38 `mp4`. **Zero HEIC** and **zero PSB** (`pillow-heif` is not needed).
- **Implications for Phase 2:**
  1. Exclude `*~lock~` by default; allow per-root directory excludes for software installers.
  2. Phase 2c preview priority by impact: **fonts** (~50% of all files), **PDF/AI** via `pypdfium2` (~1,212 files), **PSD/PSDT** (~893 files), **Affinity `.af` (v3) + `.afdesign`**, **Procreate/brushset**, and **ZIP cover/listing** (reading central directory + single small preview entry only, never whole multi-GB archives).
  3. Multiple archive backups and extracted copies coexist across folders — reinforces strict duplicate visibility without auto-merging.

## 10. Milestones

| Phase | Scope | Done when |
|---|---|---|
| **1 Vertical slice** | Config + roots; schema; scanner (walk, excludes, incremental by size+mtime, availability gate, missing marking, no symlinks); raster image thumbnails; FTS search; filters (kind, app, tag, ext, review, favorite, availability); item PATCH (single and bulk via one endpoint); inbox view; responsive shell, grid/list, density, inspector, tag editing; synthetic fixture generator; pytest for acceptance items marked ① | A fixture file is scanned, appears in the UI, is tagged and reviewed, and survives restart and rescan; verified in the browser at 390/820/1440 px; labelled "Fixture library" |
| **2a Organize** | `groups` (collections, projects with status and roles, packs); bulk add/edit; deterministic rules (extension → kind/apps, folder and filename keywords → kind/tags as suggestions) | Grouping persists; bulk flows verified |
| **2b Integrity** | Background hashing, duplicates filter, move reconciliation and possible-move prompts, safety valve, "forget" action, download, copy path, SQLite backup (`Connection.backup`) / validated restore, JSON metadata export | Acceptance items ② pass |
| **2c Previews** | pypdfium2 (`pypdfium2>=4.30`), Procreate/brushset, Affinity (`.af`/`.afdesign`/`.afphoto`/`.afpub`), PSD/PSDT, fonts (`ttf`/`otf`/`woff`), ZIP cover + central-directory listing; **synthetic tests pass**; needs check on 1–2 user-approved real samples per format | Per-format pass/fail recorded on real NAS samples |
| **3 Deploy** | Dockerfile (multi-stage: node build → python slim), `compose.yaml` with `:ro` library mounts, `/data` volume, non-root UID (`PUID`/`PGID`), `read_only` rootfs, `cap_drop: ALL`, `mem_limit: 2g`, healthcheck, localhost-first port bind behind Cloudflare Tunnel/Access, backup/recovery docs; **hardened container smoke-tested on fixture library** | Running on the DS723+ **after approval**; `free -h` & real resource use measured |
| **4 Daily use** | Chosen one at a time from observed friction: pack auto-detection, smart collections, custom covers, writable intake (upload to a separate intake root), reusable rules, optional Ollama enrichment, preferred versions, PWA polish, iOS share-sheet export | Per item |

## 11. Critical acceptance tests

① = automated in Phase 1, ② = Phase 2, B = browser-verified.

- ① Scanning does not modify source files (checksum the tree before and after).
- ① Repeated scans create no duplicate records.
- ① Metadata survives a process restart and rescans (tags, review, kind).
- ① An unavailable root (missing, unmounted or empty dir) marks items inaccessible and keeps all metadata.
- ① Malformed or unsupported files (truncated PNG, zero-byte file, decompression bomb, unknown ext) do not crash the scan.
- ① Search returns the expected records (title, path, tag, prefix).
- ① File retrieval cannot escape roots (`../`, symlinks, absolute paths, unknown id).
- ② A confident move keeps the UUID and metadata; an ambiguous move creates a new item plus a prompt and no merge.
- ② The mass-missing safety valve triggers.
- ② Duplicate detection finds identical content at two paths and keeps both items.
- ② Project and collection relationships persist; backup → restore round-trips the organization.
- ② Untrusted content cannot execute (SVG served sandboxed; ZIP traversal names are never extracted to disk; worker rlimits trip on a bomb).
- Phase 4: an AI provider outage does not affect library operations.
- B Desktop and tablet workflows: navigate, search, filter, select, inspect, tag, bulk, inbox, group; keyboard paths; loading, empty and error states; placeholders. Real iPad and iPhone behavior (install, download, share, file picker) **needs your device verification**.

## 12. Decisions

- D1 Single FastAPI process with stdlib sqlite3; SQLite columns serve as the work queue.
- D2 One `groups` table for collections, projects and packs, which saves about four tables. Packs appear in Phase 2a because they cost almost nothing on this model; automatic pack detection stays in Phase 4.
- D3 The review state doubles as the "user approved" lock against automation.
- D4 (approved 2026-12-04) Affinity previews: port afphoto's PNG-scan technique to about 25 lines of Python instead of adding a Rust build, and verify on real files first. It locates an embedded standard PNG and does not parse the proprietary format.
- D5 No server-side SVG or EPS rendering, for security.
- D6 Ideas start as file-backed items (preset view). Text-only notes are in the backlog.
- D7 No service worker, router or state library until a need shows up.
- D8 (approved) Host on the DS723+ in Docker with read-only library mounts. The NUC is a fallback only.
- D9 (approved) Remote access through the existing Cloudflare Tunnel plus Access (Google, owner only). No auth system of Stash's own.
- D10 (`pypdfium2>=4.30`, Phase 2c) Added for safe, Ghostscript-free page-1 rasterization of `.pdf` and PDF-compatible `.ai`/`.ait` files (~1,212 files in the NAS audit), bounded inside `RLIMIT_AS` (768 MB) preview workers; legacy PostScript `.ai` falls back to `none`.
- D11 (Phase 3) `compose.yaml` binds `${STASH_BIND:-127.0.0.1}:8000:8000` by default (localhost-only for same-host `cloudflared`) with `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, and `mem_limit: 2g`. Auth remains solely at Cloudflare Access (no duplicate in-app JWT verification); set `STASH_BIND=0.0.0.0` only if offline LAN access is explicitly desired.
- D12 (`python-multipart>=0.0.12`, Guarded Write Root / Upload & Organize) FastAPI requires `python-multipart` to stream `multipart/form-data` uploads and Shortcut form fields without writing a custom multipart parser. Writes are **opt-in and off by default** (`[write].enabled = false`, `[write].root = "/library-write"`); `/library` stays `:ro` for scanning. All file mutations route solely through `app/writer.py` (strict containment, exclude enforcement, no overwrite with `" (2)"` auto-suffixing, atomic temp promotion, never delete, and `file_ops` audit log with `move` undo when the original path is free). Schema migrated v5 → v6 (`file_ops` table).

## 13. Risks / experiments

1. Proprietary previews: Affinity (including v3 files), Procreate brushsets, PSD/PSB, non-PDF AI. Needs 2–3 real samples per format.
2. DS723+ capacity (Ryzen R1600, 2 cores) when rendering large PSD/PDF files. The user believes 64 GB RAM is installed; Synology's official maximum is 32 GB, so verify with `free -g` in Phase 3. Benchmark there; the NUC is the fallback.
3. Grid performance at your real item count (paging + lazy images; virtualization only if measured).
4. Cloudflare Tunnel integration: LAN access without internet, and the 100 MB upload limit.
5. iOS Safari specifics: no Web Share Target; `navigator.share` with files and `<a download>` behavior must be tested on device.

## 14. Backlog (deferred, do not scaffold)

Native Windows/iOS clients, File Provider, font management, brush rendering, print-production management, version control, visual similarity/embeddings/vector DB, conversational search, physical reorganization (Organize mode), moodboard canvas, browser extensions, multi-user permissions, billing/SaaS, Hermes MCP, text-only idea notes, video previews, service-worker offline cache.

## Multi-Select, Recoverable Trash & Junk Finder (Schema v7)

- **Schema v7** (`app/db.py`): adds `trash_items` table storing full item + metadata snapshots (`tags`, `groups`, `favorite`, `notes`, `preview`), expands `file_ops.op` (`upload`, `move`, `trash`, `restore`, `purge`) with `batch_id`, and enables undo for `trash` operations alongside `move`.
- **Guarded write & purge (`app/writer.py`)**: adds `trash_file`, `restore_trashed_file` (with auto-suffix `" (2)"` collision handling), and `purge_trashed_file` (strictly enforces containment inside `realpath(write_root / trash_dir)`, rejects `..` and symlinks; this is the **only** real `unlink` path for library assets in the codebase).
- **Config additions (`stash.toml`)**:
  - `[write] trash_dir = "_Stash_Trash"` (default, automatically appended to scanner `exclude` patterns)
  - `[write] trash_retention_days = 0` (default `0` = never auto-purge; `> 0` schedules daily retention purge)
  - `[junk] patterns = ["telegram", "all4designer", "IMPORTANT[", "WARNING [", "License["]`
- **UI**: phone-first (`375px`) multi-select bar with long-press entry, `"N selected"` header (`Select all` with >200 cap warning, `Clear`, `Done`), bulk Tag/Group/Move/Favorite/Delete, single-item Trash in Inspector, delete confirm sheet + 10s Undo toast, Settings `Trash` & `Activity` tabs (confirm `"EMPTY"` to purge), and `Inbox → Cleanup` Junk Finder.

## Duplicates Resolver, Trash Folder Protection & Remote Upload Guard (Schema v8)

- **Schema v8** (`app/db.py`): adds `duplicate_merges` table (`batch_id`, `keep_item_id`, `source_item_ids_json`, `added_tags_json`, `added_groups_json`, `prev_favorite`, `new_favorite`, `reverted`) so duplicate resolution merges tags/groups/favorites onto the kept copy and `Undo` / Trash `Restore` reverses the merge automatically.
- **Duplicates endpoints (`app/duplicates.py`, `app/main.py`)**:
  - `GET /api/duplicates`: groups present items by identical SHA-256 (excluding `_Stash_Trash`), sorts biggest wasted space first (zero-byte & tiny license/readme files sorted last), and highlights a non-mutating **Suggested keep** (favorite → metadata/review richness → `01_Assets`/`00_Active` over loose/root/downloads → oldest).
  - `POST /api/duplicates/resolve`: moves chosen redundant copies to recoverable Trash under one `batch_id` (supporting both single-group and bulk "Resolve all with suggested keep") and merges tags, groups, and favorites onto the kept copy.
- **Protected folder trash (`app/writer.py`, `FolderPicker.tsx`, `GroupsView.tsx`)**: refuses Design root, `00_Active`, `01_Assets`, immediate `00_Active/*` & `01_Assets/*` type folders, `_Zip_Backups`, `_Software_Installers`, and `_Stash_Trash` both server-side (`403`) and in the UI; folders over 100 files require typing the folder name to confirm.
- **Cloudflare 100 MB upload guard (`UploadView.tsx`, `uploadHelpers.ts`, `api.ts`)**: warns before upload when a selected file exceeds 95 MB (noting it fails over `stash.punkandrally.com` and works via home Wi-Fi LAN), uploads multi-file batches strictly one file per request, and translates HTTP `413` / connection drops into a clear LAN-retry message.

## Write Progress, Persistent Jobs & NAS Batch Performance (Schema v9)

- **NAS slowness root cause & fix (`app/db.py`, `app/main.py`)**: `writer.trash_file` already performed same-volume atomic `os.rename`, but the per-file SQLite loop issued **3 synchronous `conn.commit()` fsyncs per item** (`record_file_op`, `record_trash_item`, `remove_item_from_catalog`), **N redundant `_prune_reconcile_hints` table scans**, and **N+1 metadata snapshots / row re-hydrations**. Fixed with `batch_snapshot_item_metadata`, chunked commits every 10 items (or 0.2s), and a single `_prune_reconcile_hints` pass at batch end.
- **Schema v9 & job endpoints (`app/db.py`, `app/main.py`)**: adds `jobs` table (`id`, `kind`, `label`, `batch_id`, `status`, `done`, `total`, `error`, `item_ids_json`, `result_json`, `started_at`, `updated_at`, `finished_at`) with startup cleanup (`fail_stale_running_jobs`). `Move`, `Trash`, `Restore`, `Empty`, and `Duplicates Resolve` accept `async_job: true` (`202 Accepted` + `job_id`), while `GET /api/jobs` and `GET /api/jobs/{id}` (gated behind `write.enabled`) report live progress and recover running or recent jobs across page reloads/phone locks. All mutations keep a single undoable `batch_id` including `duplicate_merges` reversal.
- **Mobile-first progress & failure UX (`web/src/`)**: tapped action buttons disable immediately with `<Loader2>` spinners (`aria-busy`); affected Grid/List/Inspector/Duplicates/Cleanup/Trash items dim with spinner overlays and stay visible until server confirmation (no silent optimistic removal); requests over 25 items or >=1.2s show live `N of M` progress + elapsed time (`aria-live="polite"`); completion toasts report exact server counts + `Undo`, partial failures offer a `Details` modal with failed paths/reasons, network/job errors offer one-tap `Retry`, and `UploadView` adds overall `"X of Y uploaded"` batch progress above per-file XHR bars.
