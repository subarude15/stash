export type ViewMode = "library" | "inbox" | "projects" | "packs" | "ideas" | "favorites";
export type GroupType = "collection" | "project" | "pack";

export const KINDS = [
  "image",
  "texture",
  "mockup",
  "screenshot",
  "reference",
  "vector",
  "brush",
  "font",
  "source",
  "document",
  "archive",
  "script",
  "other",
] as const;

export const APPS = [
  "Affinity Designer",
  "Affinity Photo",
  "Affinity Publisher",
  "Procreate",
  "Photoshop",
  "Illustrator",
  "Clip Studio Paint",
  "Cricut",
] as const;

export const STATUSES = ["", "concept", "active", "finished", "abandoned"] as const;
export const REVIEWS = ["unreviewed", "reviewed", "deferred"] as const;
export const ROLES = ["", "source", "reference", "export", "mockup", "print-ready"] as const;

export interface ItemGroupRef {
  id: string;
  type: GroupType;
  name: string;
  role: string;
}

export interface GroupInfo {
  id: string;
  type: GroupType;
  name: string;
  status: string;
  notes: string;
  cover_item_id: string | null;
  preview_item_id: string | null;
  preview_item_ext?: string | null;
  item_count: number;
  created: number;
}

export interface ReconcileCandidate {
  id: string;
  rel_path: string;
  title: string;
  kind: string;
  availability: string;
  review: string;
}

export interface Item {
  id: string;
  root_id: number;
  root_name: string;
  root_display_path: string;
  is_fixture: boolean;
  rel_path: string;
  ext: string;
  size: number;
  mtime_ns: number;
  kind: string;
  title: string;
  notes: string;
  status: string;
  favorite: boolean;
  review: "unreviewed" | "reviewed" | "deferred";
  availability: "present" | "missing" | "inaccessible";
  preview: "pending" | "ok" | "none" | "failed";
  preview_w: number | null;
  preview_h: number | null;
  apps: string[];
  tags: string[];
  groups: ItemGroupRef[];
  reconcile_candidates: ReconcileCandidate[];
}

export interface RootInfo {
  id: number;
  name: string;
  display_path: string;
  is_fixture: boolean;
  status: string;
  scan_started: number | null;
  scan_finished: number | null;
  scan_error: string | null;
  item_count: number;
}

export interface BucketCount {
  id: string;
  label: string;
  count: number;
}

export interface AppState {
  scanning: boolean;
  roots: RootInfo[];
  counts: {
    total: number;
    inbox: number;
    ideas: number;
    favorites: number;
    missing: number;
    inaccessible: number;
    failed_previews: number;
    duplicates: number;
  };
  facets: {
    kinds: string[];
    apps: string[];
    tags: { name: string; count: number }[];
    exts: string[];
    buckets: BucketCount[];
  };
  groups: GroupInfo[];
  last_scheduled_scan_started: number | null;
  last_scheduled_scan_finished: number | null;
  last_scheduled_scan_status: string | null;
  last_scheduled_scan_counts: { added: number; changed: number; removed: number } | null;
}

export interface ItemQuery {
  view: ViewMode;
  q: string;
  kind: string;
  app: string;
  tag: string;
  ext: string;
  types: string[];
  recent_days: string;
  favorite: boolean;
  review: string;
  availability: string;
  group_id: string;
  duplicates: boolean;
  sort: string;
}

export interface PatchPayload {
  ids: string[];
  kind?: string;
  title?: string;
  notes?: string;
  status?: string;
  favorite?: boolean;
  review?: string;
  apps?: string[];
  add_tags?: string[];
  remove_tags?: string[];
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export function fetchState(): Promise<AppState> {
  return req("/api/state");
}

export function fetchItems(
  query: ItemQuery,
  limit = 200,
  offset = 0
): Promise<{ items: Item[]; total: number; buckets: BucketCount[] }> {
  const p = new URLSearchParams();
  p.set("view", query.view === "projects" || query.view === "packs" ? "library" : query.view);
  if (query.q.trim()) p.set("q", query.q.trim());
  if (query.kind) p.set("kind", query.kind);
  if (query.app) p.set("app", query.app);
  if (query.tag) p.set("tag", query.tag);
  if (query.ext) p.set("ext", query.ext);
  if (query.types.length > 0) p.set("types", query.types.join(","));
  if (query.recent_days) p.set("recent_days", query.recent_days);
  if (query.favorite) p.set("favorite", "true");
  if (query.review) p.set("review", query.review);
  if (query.availability) p.set("availability", query.availability);
  if (query.group_id) p.set("group_id", query.group_id);
  if (query.duplicates) p.set("duplicates", "true");
  if (query.sort) p.set("sort", query.sort);
  p.set("limit", String(limit));
  p.set("offset", String(offset));
  return req(`/api/items?${p.toString()}`);
}

export function fetchItem(itemId: string): Promise<Item> {
  return req(`/api/items/${itemId}`);
}

export function setItemFavorite(itemId: string, favorite: boolean): Promise<Item> {
  return req(`/api/items/${itemId}/favorite`, { method: favorite ? "PUT" : "DELETE" });
}

export function patchItems(payload: PatchPayload): Promise<{ items: Item[] }> {
  return req("/api/items", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function createGroup(payload: { type: GroupType; name: string; status?: string; notes?: string }): Promise<GroupInfo> {
  return req("/api/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function patchGroup(
  groupId: string,
  payload: { name?: string; status?: string; notes?: string }
): Promise<GroupInfo> {
  return req(`/api/groups/${groupId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function deleteGroup(groupId: string): Promise<{ status: string }> {
  return req(`/api/groups/${groupId}`, { method: "DELETE" });
}

export function addGroupItems(groupId: string, itemIds: string[], role = ""): Promise<GroupInfo> {
  return req(`/api/groups/${groupId}/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_ids: itemIds, role }),
  });
}

export function removeGroupItems(groupId: string, itemIds: string[]): Promise<GroupInfo> {
  return req(`/api/groups/${groupId}/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_ids: itemIds }),
  });
}

export function confirmMissing(rootId: number): Promise<{ status: string }> {
  return req(`/api/roots/${rootId}/confirm-missing`, { method: "POST" });
}

export function forgetItems(ids: string[]): Promise<{ forgotten: number }> {
  return req("/api/items/forget", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
}

export function reconcileItem(itemId: string, targetId: string | null): Promise<Item> {
  return req(`/api/items/${itemId}/reconcile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target_id: targetId }),
  });
}

export async function restoreDb(file: File): Promise<{ status: string }> {
  return req("/api/restore/db", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });
}

export function triggerScan(retryFailed = false): Promise<{ status: string }> {
  return req(retryFailed ? "/api/scan?retry_failed=true" : "/api/scan", { method: "POST" });
}

export interface BackupEntry {
  name: string;
  size: number;
  created: number;
  integrity_ok: boolean;
}

export interface BackupsResponse {
  backups: BackupEntry[];
  last_backup: {
    started: number;
    finished: number;
    status: string;
    file: string | null;
    size: number;
    error: string | null;
  } | null;
  backup_time: string;
  backup_keep: number;
  timezone: string;
}

export function fetchBackups(): Promise<BackupsResponse> {
  return req("/api/backups");
}

export function createBackup(): Promise<BackupsResponse & { backup: BackupEntry }> {
  return req("/api/backups", { method: "POST" });
}

export interface ZipMember {
  name: string;
  size: number;
  is_dir: boolean;
}

export function fetchItemMembers(itemId: string): Promise<{ members: ZipMember[]; total: number }> {
  return req(`/api/items/${itemId}/members`);
}

export const SVG_PREVIEW_CAP = 5 * 1024 * 1024;

export function previewImageUrl(item: Item, size: "s" | "l"): string | null {
  if (item.availability === "inaccessible") return null;
  if (item.preview === "ok") {
    return `/api/items/${item.id}/thumb/${size}?v=${item.mtime_ns}`;
  }
  if (item.ext === "svg" && item.size > 0 && item.size <= SVG_PREVIEW_CAP) {
    return `/api/items/${item.id}/file?v=${item.mtime_ns}`;
  }
  return null;
}

export function downloadUrl(item: Item): string {
  return `/api/items/${item.id}/file`;
}

export function displayPathFor(item: Item): string {
  const base = item.root_display_path.replace(/[\\/]+$/, "");
  const sep = base.includes("\\") ? "\\" : "/";
  const rel = sep === "\\" ? item.rel_path.replaceAll("/", "\\") : item.rel_path;
  return `${base}${sep}${rel}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let val = bytes / 1024;
  for (const u of units) {
    if (val < 1024 || u === "GB") return `${val.toFixed(val < 10 ? 1 : 0)} ${u}`;
    val /= 1024;
  }
  return `${bytes} B`;
}
