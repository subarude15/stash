import { formatUploadError } from "./uploadHelpers.ts";

export type ViewMode = "library" | "inbox" | "upload" | "projects" | "packs" | "ideas" | "favorites";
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
  suggested_move?: {
    folder: string;
    count: number;
    total: number;
    item_ids: string[];
  };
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
  first_seen?: number;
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
  write_enabled: boolean;
  loose_folders: string[];
  max_upload_mb: number;
  trash_dir: string;
  trash_retention_days: number;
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
    trash: number;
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

export interface BatchFailure {
  id: string;
  error: string;
}

export function patchItems(payload: PatchPayload): Promise<{ items: Item[]; failed?: BatchFailure[] }> {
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

export function addGroupItems(
  groupId: string,
  itemIds: string[],
  role = ""
): Promise<GroupInfo & { failed?: BatchFailure[] }> {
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

export interface FolderInfo {
  path: string;
  name: string;
  depth: number;
  item_count: number;
  total_count: number;
  total_size?: number;
  recent_count: number;
  last_used: number;
  protected?: boolean;
  protected_reason?: string | null;
}

export interface UploadSuggestionResponse {
  folder: string;
  tags: string[];
  reason: string;
  files: {
    filename: string;
    folder: string;
    tags: string[];
    kind: string;
    score: number;
    confidence: string;
    reason: string;
  }[];
}

export interface OrganizeSuggestion {
  item: Item;
  current_folder: string;
  suggested_folder: string;
  suggested_tags: string[];
  score: number;
  confidence: string;
  reason: string;
}

export interface FileOp {
  id: string;
  op: "upload" | "move" | "undo" | "trash" | "restore" | "purge";
  src: string;
  dst: string;
  item_id: string | null;
  item_title?: string | null;
  item_ext?: string | null;
  item_availability?: string | null;
  batch_id?: string;
  ts: number;
  undone: boolean;
}

export interface TrashItem {
  id: string;
  batch_id: string;
  op_id: string;
  item_id: string;
  root_id: number;
  orig_rel_path: string;
  trash_rel_path: string;
  title: string;
  ext: string;
  size: number;
  trashed_at: number;
  state: "trashed" | "restored" | "purged";
  preview: "pending" | "ok" | "none" | "failed";
  tags: string[];
  favorite: boolean;
}

export interface TrashBatch {
  batch_id: string;
  trashed_at: number;
  total_size: number;
  items: TrashItem[];
}

export interface TrashResponse {
  items: TrashItem[];
  batches: TrashBatch[];
  total_count: number;
  total_size: number;
  trash_dir: string;
  trash_retention_days: number;
}

export interface JunkGroup {
  key: string;
  label: string;
  reason: string;
  count: number;
  total_size: number;
  item_ids: string[];
  items: Item[];
}

export function fetchFolders(): Promise<{ write_enabled: boolean; folders: FolderInfo[] }> {
  return req("/api/folders");
}

export function fetchUploadSuggestions(filenames: string[]): Promise<UploadSuggestionResponse> {
  return req("/api/upload/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filenames }),
  });
}

export function uploadSingleFile(
  file: File,
  opts: {
    folder: string;
    new_subfolder?: string;
    tags: string[];
    group_id?: string;
    note?: string;
  },
  onProgress?: (pct: number) => void
): Promise<{ items: Item[]; ops: FileOp[] }> {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append("files", file);
    fd.append("folder", opts.folder);
    if (opts.new_subfolder?.trim()) fd.append("new_subfolder", opts.new_subfolder.trim());
    if (opts.tags.length > 0) fd.append("tags", opts.tags.join(", "));
    if (opts.group_id) fd.append("group_id", opts.group_id);
    if (opts.note?.trim()) fd.append("note", opts.note.trim());

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as { items: Item[]; ops: FileOp[] });
        } catch {
          reject(new Error("Invalid upload response"));
        }
      } else {
        reject(new Error(formatUploadError(xhr.status, xhr.responseText, file.size)));
      }
    };
    xhr.onerror = () => reject(new Error(formatUploadError(xhr.status, xhr.responseText, file.size)));
    xhr.send(fd);
  });
}

export function moveItems(
  itemIds: string[],
  folder: string,
  newSubfolder = ""
): Promise<{ items: Item[]; ops: FileOp[]; failed?: BatchFailure[] }> {
  return req("/api/items/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_ids: itemIds, folder, new_subfolder: newSubfolder }),
  });
}

export function trashItems(payload: {
  item_ids?: string[];
  folder?: string;
}): Promise<{
  batch_id: string;
  batch_slug: string;
  trashed: TrashItem[];
  failed: BatchFailure[];
  ops: FileOp[];
  total_bytes: number;
}> {
  return req("/api/trash", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function fetchTrash(): Promise<TrashResponse> {
  return req("/api/trash");
}

export function restoreTrash(payload: {
  trash_ids?: string[];
  op_ids?: string[];
  batch_id?: string;
}): Promise<{ restored: Item[]; items: Item[]; ops: FileOp[]; failed: BatchFailure[] }> {
  return req("/api/trash/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function emptyTrash(payload: {
  confirm: string;
  trash_ids?: string[];
  batch_id?: string;
  all?: boolean;
}): Promise<{ purged: string[]; ops: FileOp[]; failed: BatchFailure[] }> {
  return req("/api/trash/empty", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function fetchJunkCandidates(): Promise<{ groups: JunkGroup[]; dismissed_count: number }> {
  return req("/api/junk/candidates");
}

export function dismissJunkGroup(key: string | null, reset = false): Promise<{ dismissed_count: number }> {
  return req("/api/junk/dismiss", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, reset }),
  });
}

export function fetchOrganizeSuggestions(): Promise<{
  loose_folders: string[];
  suggestions: OrganizeSuggestion[];
  skipped_count: number;
}> {
  return req("/api/organize/suggestions");
}

export function skipOrganizeSuggestion(itemId: string | null, reset = false): Promise<{ skipped_count: number }> {
  return req("/api/organize/skip", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_id: itemId, reset }),
  });
}

export function fetchFileOps(limit = 50): Promise<{ ops: FileOp[] }> {
  return req(`/api/file-ops?limit=${limit}`);
}

export function undoFileOp(opId: string): Promise<{ status: string; op: FileOp; undo_op: FileOp; item: Item | null }> {
  return req(`/api/file-ops/${opId}/undo`, { method: "POST" });
}

export interface DuplicateGroup {
  hash: string;
  count: number;
  copy_size: number;
  reclaimable_bytes: number;
  is_trivial: boolean;
  suggested_keep_id: string;
  items: Item[];
}

export interface DuplicatesResponse {
  groups: DuplicateGroup[];
  group_count: number;
  total_reclaimable_bytes: number;
  total_redundant_count: number;
}

export function fetchDuplicates(): Promise<DuplicatesResponse> {
  return req("/api/duplicates");
}

export function resolveDuplicates(
  groups: { keep_id: string; trash_ids: string[] }[]
): Promise<{
  batch_id: string;
  batch_slug: string;
  kept_items: Item[];
  trashed: TrashItem[];
  failed: BatchFailure[];
  ops: FileOp[];
  total_bytes: number;
}> {
  return req("/api/duplicates/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ groups }),
  });
}

export interface JobInfo {
  id: string;
  kind: string;
  label: string;
  batch_id: string;
  status: "running" | "done" | "partial" | "failed";
  done: number;
  total: number;
  error: string;
  item_ids: string[];
  result: {
    batch_id?: string;
    count?: number;
    total_bytes?: number;
    failed?: (BatchFailure & { path?: string })[];
    trashed_item_ids?: string[];
    moved_ids?: string[];
  };
  started_at: number;
  updated_at: number;
  finished_at: number | null;
}

export interface JobStartResponse {
  job_id: string;
  job: JobInfo;
}

export function fetchJobs(limit = 15): Promise<{ jobs: JobInfo[] }> {
  return req(`/api/jobs?limit=${limit}`);
}

export function fetchJob(jobId: string): Promise<JobInfo> {
  return req(`/api/jobs/${encodeURIComponent(jobId)}`);
}

export function startMoveJob(
  itemIds: string[],
  folder: string,
  newSubfolder = ""
): Promise<JobStartResponse> {
  return req("/api/items/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_ids: itemIds, folder, new_subfolder: newSubfolder, async_job: true }),
  });
}

export function startTrashJob(payload: {
  item_ids?: string[];
  folder?: string;
  kind?: "trash" | "junk_trash" | "trash_folder";
}): Promise<JobStartResponse> {
  return req("/api/trash", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, async_job: true }),
  });
}

export function startRestoreJob(payload: {
  trash_ids?: string[];
  op_ids?: string[];
  batch_id?: string;
}): Promise<JobStartResponse> {
  return req("/api/trash/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, async_job: true }),
  });
}

export function startEmptyTrashJob(payload: {
  confirm: string;
  trash_ids?: string[];
  batch_id?: string;
  all?: boolean;
}): Promise<JobStartResponse> {
  return req("/api/trash/empty", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, async_job: true }),
  });
}

export function startResolveDuplicatesJob(
  groups: { keep_id: string; trash_ids: string[] }[]
): Promise<JobStartResponse> {
  return req("/api/duplicates/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ groups, async_job: true }),
  });
}

