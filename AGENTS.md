# AGENTS.md — Stash project rules

Persistent rules for any agent working in this repository. `PROJECT_PLAN.md` is the canonical source for requirements, architecture, decisions and milestones; keep it current.

## Product safety (never negotiable)

- Library roots are **read-only**. Code may only open source files with `"rb"`. No code path may move, rename, delete, write or touch the metadata of original files.
- Library roots come only from server configuration. API input must never select arbitrary filesystem paths.
- File retrieval resolves by item id. The resolved real path must stay inside the root's real path; symlinks are never followed.
- An unavailable root or directory is never evidence of deletion. Catalog rows and user metadata are never deleted automatically. Users "forget" items explicitly.
- Automation (scanner, rules, AI) never overwrites user-approved metadata. Once an item is reviewed, the scanner may only update file facts (size, mtime, hash, availability, preview).
- Identical content at different paths is never silently merged. Only an unambiguous one-to-one hash match may carry identity across a move. Everything else goes to the Inbox for review.
- Every file is untrusted: parse it in bounded worker processes (memory and CPU limits, size caps, ZIP member and ratio caps). Never execute PostScript (no Ghostscript). Never render SVG server-side. Originals are served with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.
- Private data (artwork, previews, filenames, paths, NAS inventories) never goes into Git, docs, test fixtures or external services. AI providers are optional, off by default, and local unless the user explicitly approves otherwise.
- Never place the live SQLite database on a network share.

## Ponytail engineering rules

The always-on ruleset is [.agents/rules/ponytail.md](.agents/rules/ponytail.md) (vendored, MIT, from DietrichGebert/ponytail @ ebd8654). Review and audit skills: `.agents/skills/ponytail-review`, `.agents/skills/ponytail-audit`.

Before writing code, stop at the first rung that fully works:

1. Can the requirement be met without new code?
2. Does existing project code already do it?
3. Does the Python/JS standard library do it?
4. Does the browser, OS or framework do it (e.g. `<dialog>`, `<datalist>`, `loading="lazy"`, `URLSearchParams`, SQLite FTS5)?
5. Does an existing dependency do it?
6. Can a small direct implementation do it?
7. Only then add new functionality, and if needed a dependency, with a written reason in `PROJECT_PLAN.md`.

Project specifics:

- One backend process (FastAPI + stdlib `sqlite3`, no ORM). One SPA (React + Vite + Tailwind). No router or state library, no microservices, no Redis/Celery/Postgres, no vector database. Pending work lives in SQLite columns (`preview='pending'`, `hash IS NULL`), not in a job service.
- Do not scaffold deferred features: no placeholder tables, endpoints or empty screens. Add them to the backlog in `PROJECT_PLAN.md` instead.
- Keep the frontend to a few files. Split a component only when it is reused or plainly too large to read.
- Tests cover business behavior and safety (the acceptance list in `PROJECT_PLAN.md`), use synthetic fixtures, and do not test framework internals.
- Mark known limits as `shortcut: <limit>, <when to upgrade>`.
- Never cut validation at trust boundaries, data-loss protection, security, accessibility or approved functionality to reduce line count.

## Milestone protocol

At the end of each milestone: run tests → build → verify real workflows in the browser (390, ~820 and 1440 px widths) → `/ponytail-review` simplification pass → remove what is unneeded → security and data-integrity review → update `PROJECT_PLAN.md`/`README.md` → review `git diff` → local commit only when authorized → concise report (implemented, tested, passed or failed, limitations, dependencies added and why, simplifications, decisions made without guidance, next milestone). Never claim completion without evidence. Never push, force-push or rewrite history without authorization.

## Approval gates

Ask before: global installs or global agent config changes, deployment, NAS access beyond approved roots, any change to the security boundary, new infrastructure or paid services, sending data to external providers, pushing to GitHub, or any physical file operation on libraries.
