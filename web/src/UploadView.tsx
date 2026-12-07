import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FolderPlus,
  Loader2,
  RefreshCw,
  Sparkles,
  UploadCloud,
  X,
} from "lucide-react";
import {
  fetchFolders,
  fetchUploadSuggestions,
  formatBytes,
  uploadSingleFile,
  type FolderInfo,
  type GroupInfo,
  type Item,
  type UploadSuggestionResponse,
} from "./api.ts";
import { FolderPicker } from "./FolderPicker.tsx";
import {
  applySuggestionToDraft,
  isOversizedForRemote,
  loadUploadPrefs,
  mergeTagsNormalized,
  saveUploadPrefs,
} from "./uploadHelpers.ts";

interface FileUploadTask {
  id: string;
  file: File;
  status: "queued" | "uploading" | "done" | "error";
  progress: number;
  error?: string;
  item?: Item;
}

interface Props {
  allTags: string[];
  allGroups: GroupInfo[];
  maxUploadMb: number;
  trashDir?: string;
  foldersRefreshKey?: number;
  onTrashFolder?: (folder: FolderInfo) => void;
  onUploaded: () => Promise<void> | void;
  onOpenItem: (item: Item) => void;
}

export function UploadView({
  allTags,
  allGroups,
  maxUploadMb,
  trashDir = "_Stash_Trash",
  foldersRefreshKey = 0,
  onTrashFolder,
  onUploaded,
  onOpenItem,
}: Props) {
  const initialPrefs = loadUploadPrefs();
  const [folders, setFolders] = useState<FolderInfo[]>([]);
  const [folder, setFolder] = useState(initialPrefs.folder);
  const [newSubfolder, setNewSubfolder] = useState("");
  const [tags, setTags] = useState<string[]>(initialPrefs.tags);
  const [tagInput, setTagInput] = useState("");
  const [groupId, setGroupId] = useState("");
  const [note, setNote] = useState("");

  const [userTouchedFolder, setUserTouchedFolder] = useState(initialPrefs.folder !== "");
  const [userTouchedTags, setUserTouchedTags] = useState(initialPrefs.tags.length > 0);
  const [suggestion, setSuggestion] = useState<UploadSuggestionResponse | null>(null);

  const [tasks, setTasks] = useState<FileUploadTask[]>([]);
  const [batchRunIds, setBatchRunIds] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fetchFolders()
      .then((res) => setFolders(res.folders))
      .catch(() => {});
  }, [foldersRefreshKey]);

  async function refreshSuggestions(selectedFiles: File[]) {
    if (selectedFiles.length === 0) {
      setSuggestion(null);
      return;
    }
    try {
      const sug = await fetchUploadSuggestions(selectedFiles.map((f) => f.name));
      setSuggestion(sug);
      const next = applySuggestionToDraft({ folder, tags }, sug, {
        userTouchedFolder,
        userTouchedTags,
        force: false,
      });
      if (!userTouchedFolder && next.folder !== folder) setFolder(next.folder);
      if (!userTouchedTags && next.tags.length > 0) setTags(next.tags);
    } catch {
      setSuggestion(null);
    }
  }

  function handleSelectFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const chosen = Array.from(fileList);
    const nextTasks: FileUploadTask[] = chosen.map((file, idx) => ({
      id: `${file.name}-${file.size}-${Date.now()}-${idx}`,
      file,
      status: "queued",
      progress: 0,
    }));
    setTasks((prev) => [...prev.filter((t) => t.status !== "done"), ...nextTasks]);
    void refreshSuggestions(chosen);
  }

  function addTag(raw: string) {
    const clean = mergeTagsNormalized([], [raw]);
    if (clean.length === 0) return;
    setUserTouchedTags(true);
    setTags((prev) => mergeTagsNormalized(prev, clean));
    setTagInput("");
  }

  function applySuggestionNow() {
    if (!suggestion) return;
    const next = applySuggestionToDraft({ folder, tags }, suggestion, {
      userTouchedFolder,
      userTouchedTags,
      force: true,
    });
    setFolder(next.folder);
    setTags(next.tags);
    setUserTouchedFolder(true);
    setUserTouchedTags(true);
  }

  async function runTask(task: FileUploadTask): Promise<Item | null> {
    setTasks((prev) =>
      prev.map((t) => (t.id === task.id ? { ...t, status: "uploading", progress: 0, error: undefined } : t))
    );
    try {
      const res = await uploadSingleFile(
        task.file,
        { folder, new_subfolder: newSubfolder, tags, group_id: groupId, note },
        (pct) => {
          setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, progress: pct } : t)));
        }
      );
      const created = res.items[0];
      setTasks((prev) =>
        prev.map((t) => (t.id === task.id ? { ...t, status: "done", progress: 100, item: created } : t))
      );
      return created ?? null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Upload failed";
      setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, status: "error", error: msg } : t)));
      return null;
    }
  }

  async function handleUploadAll() {
    const pending = tasks.filter((t) => t.status === "queued" || t.status === "error");
    if (pending.length === 0 || uploading) return;
    setBatchRunIds(pending.map((t) => t.id));
    setUploading(true);
    saveUploadPrefs({ folder, tags });
    let anySuccess = false;
    for (const t of pending) {
      const created = await runTask(t);
      if (created) anySuccess = true;
    }
    setUploading(false);
    if (anySuccess) {
      await fetchFolders().then((r) => setFolders(r.folders)).catch(() => {});
      await onUploaded();
    }
  }

  const completedItems = tasks.filter((t) => t.status === "done" && t.item).map((t) => t.item!);
  const pendingCount = tasks.filter((t) => t.status === "queued" || t.status === "error").length;
  const batchTasks = batchRunIds.length > 0 ? tasks.filter((t) => batchRunIds.includes(t.id)) : [];
  const batchTotal = batchTasks.length;
  const batchDoneCount = batchTasks.filter((t) => t.status === "done").length;
  const batchErrorCount = batchTasks.filter((t) => t.status === "error").length;
  const batchProgressPct =
    batchTotal > 0
      ? Math.round(
          batchTasks.reduce(
            (acc, t) => acc + (t.status === "done" ? 100 : t.status === "error" ? 100 : t.progress),
            0
          ) / batchTotal
        )
      : 0;
  const oversizedPending = tasks.filter(
    (t) => (t.status === "queued" || t.status === "error") && isOversizedForRemote(t.file.size)
  );

  return (
    <div className="mx-auto max-w-2xl space-y-5 pb-6">
      <div>
        <h1 className="text-base font-semibold text-zinc-100">Upload to Library</h1>
        <p className="text-xs text-zinc-400 mt-0.5">
          Files send one at a time, write atomically without overwriting, and index immediately (server cap {maxUploadMb} MB/file; remote tunnel cap 100 MB).
        </p>
      </div>

      {/* File chooser */}
      <div className="rounded-xl border border-dashed border-zinc-700 bg-zinc-900/60 p-4 text-center space-y-3">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={(e) => {
            handleSelectFiles(e.target.files);
            e.target.value = "";
          }}
          className="sr-only"
          aria-label="Select files to upload"
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="w-full min-h-[52px] flex items-center justify-center gap-2 rounded-lg bg-amber-500 px-4 py-3 text-sm font-medium text-zinc-950 hover:bg-amber-400"
        >
          <UploadCloud className="w-5 h-5" />
          <span>Choose photos or files</span>
        </button>

        {oversizedPending.length > 0 && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-2.5 text-left text-xs text-amber-100"
          >
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-medium text-amber-200">
                {oversizedPending.length === 1
                  ? "Selected file is over 95 MB"
                  : `${oversizedPending.length} selected files are over 95 MB`}
              </div>
              <p className="text-[11px] text-amber-100/90">
                Cloudflare Tunnel caps requests at 100 MB, so this will fail through{" "}
                <code className="font-mono text-amber-300">stash.punkandrally.com</code>, but works on home Wi-Fi via
                your NAS LAN address. You can still try uploading if you are on LAN.
              </p>
            </div>
          </div>
        )}

        {tasks.length > 0 && (
          <div className="space-y-2 text-left pt-1">
            {(uploading || (batchTotal > 1 && batchDoneCount + batchErrorCount > 0)) && (
              <div
                role="status"
                aria-live="polite"
                className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs font-medium text-amber-100">
                  <span className="flex items-center gap-1.5">
                    {uploading && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-amber-400" />}
                    <span>
                      {batchDoneCount} of {batchTotal} uploaded
                      {batchErrorCount > 0 ? ` (${batchErrorCount} failed)` : ""}
                    </span>
                  </span>
                  <span className="text-[11px] tabular-nums text-amber-300">{batchProgressPct}%</span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                  <div
                    className={`h-full transition-all ${batchErrorCount > 0 && !uploading ? "bg-amber-400" : "bg-amber-500"}`}
                    style={{ width: `${batchProgressPct}%` }}
                  />
                </div>
              </div>
            )}
            {tasks.map((t) => {
              const over95 = isOversizedForRemote(t.file.size);
              return (
                <div
                  key={t.id}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-zinc-200">{t.file.name}</div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                        <span>
                          {formatBytes(t.file.size)}
                          {t.status === "uploading" && ` • ${t.progress}%`}
                          {t.status === "done" && " • Indexed"}
                        </span>
                        {over95 && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            &gt;95 MB (LAN only)
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 flex items-center gap-1">
                      {t.status === "error" && (
                        <button
                          type="button"
                          onClick={() => void runTask(t).then((c) => c && onUploaded())}
                          className="min-h-[36px] inline-flex items-center gap-1 rounded bg-amber-500/20 px-2.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/30"
                        >
                          <RefreshCw className="w-3 h-3" />
                          Retry
                        </button>
                      )}
                      {t.status === "done" && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
                      {t.status !== "uploading" && t.status !== "done" && (
                        <button
                          type="button"
                          aria-label={`Remove ${t.file.name}`}
                          onClick={() => setTasks((prev) => prev.filter((x) => x.id !== t.id))}
                          className="min-w-[36px] min-h-[36px] flex items-center justify-center text-zinc-500 hover:text-zinc-200"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  {(t.status === "uploading" || t.status === "done") && (
                    <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                      <div
                        className={`h-full transition-all ${t.status === "done" ? "bg-emerald-500" : "bg-amber-500"}`}
                        style={{ width: `${t.progress}%` }}
                      />
                    </div>
                  )}
                  {t.error && (
                    <div className="flex items-start gap-1.5 text-[11px] text-red-400">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{t.error}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* One-tap smart suggestion chip */}
      {suggestion && (suggestion.folder || suggestion.tags.length > 0) && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-0.5 min-w-0">
              <div className="flex items-center gap-1.5 font-medium text-amber-200">
                <Sparkles className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                <span>Suggestion: {suggestion.folder || "Library root"}</span>
              </div>
              <p className="text-[11px] text-zinc-300">{suggestion.reason}</p>
              {suggestion.tags.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-1">
                  {suggestion.tags.map((tg) => (
                    <span key={tg} className="rounded bg-zinc-900/90 px-1.5 py-0.5 text-[10px] text-amber-200">
                      #{tg}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={applySuggestionNow}
              className="shrink-0 min-h-[44px] rounded-lg bg-amber-500 px-3 text-xs font-medium text-zinc-950 hover:bg-amber-400"
            >
              Use suggestion
            </button>
          </div>
        </div>
      )}

      {/* Folder picker */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 space-y-3">
        <FolderPicker
          folders={folders}
          value={folder}
          newSubfolder={newSubfolder}
          onChange={(nextFolder) => {
            setUserTouchedFolder(true);
            setFolder(nextFolder);
          }}
          onNewSubfolderChange={(sub) => {
            setUserTouchedFolder(true);
            setNewSubfolder(sub);
          }}
          onTrashFolder={onTrashFolder}
          trashDir={trashDir}
          idPrefix="upload-fp"
        />
      </div>

      {/* Tags, Group & Note */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 space-y-3 text-xs">
        <div className="space-y-1.5">
          <label htmlFor="upload-tag-input" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Tags
          </label>
          <div className="flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <span key={t} className="inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200">
                #{t}
                <button
                  type="button"
                  aria-label={`Remove upload tag ${t}`}
                  onClick={() => {
                    setUserTouchedTags(true);
                    setTags((prev) => prev.filter((x) => x !== t));
                  }}
                  className="text-zinc-400 hover:text-zinc-100"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-1.5">
            <input
              id="upload-tag-input"
              list="upload-tags-datalist"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTag(tagInput);
                }
              }}
              placeholder="Add tag (e.g. halftone)..."
              className="flex-1 min-w-0 min-h-[44px] md:min-h-9 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
            />
            <datalist id="upload-tags-datalist">
              {allTags.filter((t) => !tags.includes(t)).map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
            <button
              type="button"
              onClick={() => addTag(tagInput)}
              className="min-h-[44px] md:min-h-9 rounded-lg bg-zinc-800 px-3.5 font-medium text-zinc-200 hover:bg-zinc-700"
            >
              Add tag
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="upload-group" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1">
              Group (optional)
            </label>
            <select
              id="upload-group"
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className="w-full min-h-[44px] md:min-h-9 rounded-lg bg-zinc-950 border border-zinc-800 px-2.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
            >
              <option value="">None</option>
              {allGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  [{g.type}] {g.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="upload-note" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1">
              Note (optional)
            </label>
            <input
              id="upload-note"
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Source, license, project context..."
              className="w-full min-h-[44px] md:min-h-9 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
            />
          </div>
        </div>
      </div>

      <button
        type="button"
        aria-busy={uploading}
        disabled={pendingCount === 0 || uploading}
        onClick={() => void handleUploadAll()}
        className="w-full min-h-[48px] flex items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 text-sm font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
      >
        {uploading ? (
          <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" />
        ) : (
          <FolderPlus className="w-4 h-4" />
        )}
        <span>
          {uploading
            ? `Uploading ${Math.min(batchDoneCount + batchErrorCount + 1, batchTotal)} of ${batchTotal}…`
            : pendingCount > 0
              ? `Upload ${pendingCount} ${pendingCount === 1 ? "file" : "files"}`
              : "Select files above to upload"}
        </span>
      </button>

      {/* Summary with links to newly indexed items */}
      {completedItems.length > 0 && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 space-y-2 text-xs">
          <div className="font-medium text-emerald-200">
            Uploaded &amp; indexed {completedItems.length} {completedItems.length === 1 ? "item" : "items"}
          </div>
          <div className="space-y-1.5">
            {completedItems.map((it) => (
              <div
                key={it.id}
                className="flex items-center justify-between gap-2 rounded-lg bg-zinc-950/90 border border-zinc-800 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-100">{it.title}</div>
                  <div className="truncate font-mono text-[10px] text-zinc-400">{it.rel_path}</div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenItem(it)}
                  className="shrink-0 min-h-[36px] rounded-md bg-zinc-800 px-2.5 text-[11px] font-medium text-amber-300 hover:bg-zinc-700"
                >
                  View item
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
