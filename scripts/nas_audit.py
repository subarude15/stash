#!/usr/bin/env python3
"""Stash Phase 0 read-only library audit. Stdlib only. Never writes to, hashes or follows links out of the roots.

    python3 nas_audit.py /volume1/Design [/volume1/Other ...] [--zips 200] [--examples] > audit.md

Output is aggregate Markdown. Folder names, filename tokens and (--examples) sample paths may be private:
review the output before sharing it.
"""
import argparse, collections, os, re, sys, time, zipfile

SKIP_DIRS = {"@eaDir", "#recycle", "#snapshot", ".git", "node_modules", "__MACOSX", ".Trashes", ".Spotlight-V100"}
SKIP_FILES = {".DS_Store", "Thumbs.db", "desktop.ini"}
PREVIEW_EXTS = {"afdesign", "afphoto", "afpub", "afbrushes", "procreate", "brushset", "brush", "psd", "psb", "ai",
                "eps", "pdf", "svg", "abr", "heic", "tif", "tiff", "otf", "ttf", "woff2", "zip", "rar", "7z"}
BUCKETS = [(1 << 20, "<1 MB"), (10 << 20, "1-10 MB"), (100 << 20, "10-100 MB"), (1 << 30, "100 MB-1 GB"), (float("inf"), ">=1 GB")]


def ext_of(name):
    return os.path.splitext(name)[1].lower().lstrip(".") or "(none)"


def human(n):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024:
            return f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} PB"


def audit(root, zips, examples):
    s = collections.Counter()
    ext_n, ext_b, tops, tokens, buckets, zip_members = (collections.Counter() for _ in range(6))
    samples, errors = collections.defaultdict(list), []
    zip_paths = []
    root = os.path.abspath(root)
    for dirpath, dirnames, filenames in os.walk(root, onerror=lambda e: errors.append(str(e)), followlinks=False):
        rel = os.path.relpath(dirpath, root)
        depth = 0 if rel == "." else rel.count(os.sep) + 1
        s["max_depth"] = max(s["max_depth"], depth)
        s["excluded_dirs"] += sum(d in SKIP_DIRS for d in dirnames)
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not os.path.islink(os.path.join(dirpath, d))]
        s["dirs"] += len(dirnames)
        top = "(root)" if rel == "." else rel.split(os.sep)[0]
        for name in filenames:
            path = os.path.join(dirpath, name)
            if name in SKIP_FILES or name.startswith("._"):
                s["excluded_files"] += 1
                continue
            try:
                st = os.lstat(path)
            except OSError as e:
                errors.append(str(e))
                continue
            if os.path.islink(path):
                s["symlinks"] += 1
                continue
            e = ext_of(name)
            s["files"] += 1
            s["bytes"] += st.st_size
            ext_n[e] += 1
            ext_b[e] += st.st_size
            tops[top] += 1
            buckets[next(label for limit, label in BUCKETS if st.st_size < limit)] += 1
            tokens.update(t for t in re.split(r"[^a-z0-9]+", os.path.splitext(name)[0].lower()) if len(t) > 2 and not t.isdigit())
            if examples and e in PREVIEW_EXTS and len(samples[e]) < 3:
                samples[e].append(os.path.relpath(path, root))
            if e == "zip" and len(zip_paths) < zips:
                zip_paths.append(path)
    for p in zip_paths:  # reads only the central directory, never extracts
        try:
            with zipfile.ZipFile(p) as z:
                zip_members.update(ext_of(i.filename) for i in z.infolist() if not i.is_dir() and "__MACOSX" not in i.filename)
        except (zipfile.BadZipFile, OSError, ValueError) as e:
            errors.append(f"{p}: {e}")
    return s, ext_n, ext_b, tops, tokens, buckets, zip_members, samples, errors, len(zip_paths)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("roots", nargs="+")
    ap.add_argument("--zips", type=int, default=200, help="max ZIP central directories to sample per root (0 = none)")
    ap.add_argument("--examples", action="store_true", help="list up to 3 sample paths per previewable extension")
    a = ap.parse_args()
    print(f"# Stash library audit\n\nGenerated {time.strftime('%Y-%m-%d %H:%M')} (read-only, no hashing)\n")
    for root in a.roots:
        if not os.path.isdir(root):
            print(f"## {root}\n\nNOT ACCESSIBLE\n")
            continue
        t0 = time.time()
        s, ext_n, ext_b, tops, tokens, buckets, zm, samples, errors, nz = audit(root, a.zips, a.examples)
        print(f"## {root}\n\n- Files: {s['files']:,}  Dirs: {s['dirs']:,}  Size: {human(s['bytes'])}  Max depth: {s['max_depth']}")
        print(f"- Skipped: {s['excluded_dirs']} system dirs, {s['excluded_files']} system files, {s['symlinks']} symlinks; {len(errors)} errors; {time.time() - t0:.0f}s\n")
        print("### Extensions\n\n| ext | files | size |\n|---|---:|---:|")
        for e, n in ext_n.most_common(60):
            print(f"| {e} | {n:,} | {human(ext_b[e])} |")
        print("\n### File sizes\n\n" + "\n".join(f"- {label}: {buckets[label]:,}" for _, label in BUCKETS))
        print("\n### Top-level folders (file counts)\n\n" + "\n".join(f"- {k}: {v:,}" for k, v in tops.most_common(40)))
        print("\n### Common filename words\n\n" + ", ".join(f"{k} ({v})" for k, v in tokens.most_common(60)))
        if nz:
            print(f"\n### Extensions inside {nz} sampled ZIPs\n\n" + ", ".join(f"{k} ({v})" for k, v in zm.most_common(40)))
        if samples:
            print("\n### Sample files for preview testing\n\n" + "\n".join(f"- {e}: " + "; ".join(p) for e, p in sorted(samples.items())))
        if errors:
            print("\n### First errors\n\n" + "\n".join(f"- {e}" for e in errors[:15]))
        print()


if __name__ == "__main__":
    sys.exit(main())
