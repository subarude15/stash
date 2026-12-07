import type { FolderInfo, UploadSuggestionResponse } from "./api.ts";

const UPLOAD_PREFS_KEY = "stash.uploadPrefs.v1";

export interface UploadPrefs {
  folder: string;
  tags: string[];
}

export function topQuickFolders(folders: FolderInfo[], limit = 6): FolderInfo[] {
  const candidates = folders.filter((f) => f.path !== "" || f.recent_count > 0 || f.item_count > 0);
  const scored = [...candidates].sort((a, b) => {
    if (b.recent_count !== a.recent_count) return b.recent_count - a.recent_count;
    if (b.last_used !== a.last_used) return b.last_used - a.last_used;
    if (b.item_count !== a.item_count) return b.item_count - a.item_count;
    return a.path.localeCompare(b.path);
  });
  return scored.slice(0, limit);
}

export function filterFolders(folders: FolderInfo[], search: string): FolderInfo[] {
  const q = search.trim().toLowerCase();
  if (!q) return folders;
  return folders.filter(
    (f) => f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)
  );
}

export function normalizeSubfolder(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .join("/");
}

export function joinDestinationPath(folder: string, newSubfolder: string, filename = ""): string {
  const cleanFolder = folder.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const cleanSub = normalizeSubfolder(newSubfolder);
  const parts = [cleanFolder, cleanSub, filename.trim()].filter((p) => p.length > 0);
  return parts.join("/");
}

export function mergeTagsNormalized(existing: string[], incoming: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...existing, ...incoming]) {
    const clean = raw.trim().replace(/\s+/g, " ").toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export interface UploadDraft {
  folder: string;
  tags: string[];
}

/**
 * Applies a server suggestion to the upload form draft.
 * When `force` is false, fields explicitly touched by the user are never overwritten ("Josh's choice always wins").
 * When `force` is true (user tapped "Use suggestion"), updates folder (if non-empty) and merges/applies suggested tags.
 */
export function applySuggestionToDraft(
  draft: UploadDraft,
  suggestion: UploadSuggestionResponse,
  opts: { userTouchedFolder: boolean; userTouchedTags: boolean; force?: boolean }
): UploadDraft {
  const force = Boolean(opts.force);
  const nextFolder =
    force || !opts.userTouchedFolder
      ? suggestion.folder || draft.folder
      : draft.folder;
  const nextTags = force
    ? mergeTagsNormalized(draft.tags, suggestion.tags)
    : !opts.userTouchedTags
      ? mergeTagsNormalized([], suggestion.tags)
      : draft.tags;
  return { folder: nextFolder, tags: nextTags };
}

export function loadUploadPrefs(): UploadPrefs {
  try {
    if (typeof localStorage === "undefined") return { folder: "", tags: [] };
    const raw = localStorage.getItem(UPLOAD_PREFS_KEY);
    if (!raw) return { folder: "", tags: [] };
    const parsed = JSON.parse(raw) as Partial<UploadPrefs>;
    return {
      folder: typeof parsed.folder === "string" ? parsed.folder : "",
      tags: Array.isArray(parsed.tags)
        ? mergeTagsNormalized([], parsed.tags.filter((x): x is string => typeof x === "string"))
        : [],
    };
  } catch {
    return { folder: "", tags: [] };
  }
}

export function saveUploadPrefs(prefs: UploadPrefs): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      UPLOAD_PREFS_KEY,
      JSON.stringify({
        folder: prefs.folder,
        tags: mergeTagsNormalized([], prefs.tags),
      })
    );
  } catch {
    // Storage full or restricted in private browsing; safely ignore.
  }
}

export const CF_REMOTE_WARN_BYTES = 95 * 1024 * 1024;

export function isOversizedForRemote(sizeBytes: number): boolean {
  return sizeBytes > CF_REMOTE_WARN_BYTES;
}

export function formatUploadError(status: number, responseText: string, fileSizeBytes: number): string {
  if (status === 413 || (status === 0 && isOversizedForRemote(fileSizeBytes))) {
    return "Too big for remote upload (Cloudflare caps requests at 100 MB). Try again at home on Wi-Fi via the LAN address.";
  }
  if (status === 0) {
    return "Connection dropped during upload — if this is a large file over stash.punkandrally.com, try again on home Wi-Fi via the LAN address.";
  }
  try {
    const parsed = JSON.parse(responseText) as { detail?: string };
    if (parsed.detail) return parsed.detail;
  } catch {
    // Non-JSON error body
  }
  return responseText || `HTTP ${status}`;
}

export function getProtectedFolderReasonClient(folder: string, trashDir = "_Stash_Trash"): string | null {
  const norm = folder.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!norm || norm === ".") return "Cannot trash the Design root folder";
  const parts = norm.split("/").filter(Boolean);
  if (parts.length === 0) return "Cannot trash the Design root folder";
  const top = parts[0].toLowerCase();
  if (top === trashDir.trim().toLowerCase()) return `Cannot trash '${trashDir}' itself`;
  if (top === "_zip_backups" || top === "_software_installers") {
    return `Cannot trash protected folder '${parts[0]}'`;
  }
  if (parts.length === 1 && (top === "00_active" || top === "01_assets")) {
    return `Cannot trash protected top-level folder '${parts[0]}'`;
  }
  if (parts.length === 2 && (top === "00_active" || top === "01_assets")) {
    return `Cannot trash protected type folder '${parts[0]}/${parts[1]}'`;
  }
  return null;
}

export function requiresTypedFolderConfirm(totalCount: number): boolean {
  return totalCount > 100;
}
