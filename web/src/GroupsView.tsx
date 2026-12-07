import { useState } from "react";
import { ArrowLeft, FolderKanban, Layers, Package, Plus, Trash2 } from "lucide-react";
import { STATUSES, type FolderInfo, type GroupInfo, type GroupType } from "./api.ts";
import { getProtectedFolderReasonClient } from "./uploadHelpers.ts";

interface DirectoryProps {
  type: "project" | "pack";
  groups: GroupInfo[];
  onOpenGroup: (id: string) => void;
  onCreateGroup: (type: GroupType, name: string, status?: string) => Promise<void>;
}

export function GroupsDirectory({ type, groups, onOpenGroup, onCreateGroup }: DirectoryProps) {
  const [name, setName] = useState("");
  const [status, setStatus] = useState("active");
  const filtered = groups.filter((g) => g.type === type);
  const label = type === "project" ? "Projects" : "Packs";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) return;
    setName("");
    await onCreateGroup(type, clean, type === "project" ? status : "");
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold text-zinc-100">{label}</h1>
          <p className="text-xs text-zinc-400">
            {type === "project"
              ? "Logical creative groups across folders — no files are moved."
              : "Asset bundles linking archives, previews, fonts, brushes, and licenses."}
          </p>
        </div>

        <form onSubmit={(e) => void submit(e)} className="flex items-center gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`New ${type} name...`}
            aria-label={`New ${type} name`}
            className="w-44 sm:w-56 rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
          />
          {type === "project" && (
            <select
              aria-label="New project status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="rounded-lg bg-zinc-900 border border-zinc-800 px-2 py-1.5 text-xs text-zinc-200 capitalize"
            >
              {STATUSES.filter(Boolean).map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}
          <button
            type="submit"
            className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-amber-400"
          >
            <Plus className="w-3.5 h-3.5" />
            Create
          </button>
        </form>
      </div>

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center text-center py-16 px-4 rounded-xl border border-dashed border-zinc-800">
          {type === "project" ? (
            <FolderKanban className="w-9 h-9 text-zinc-600 mb-2.5" />
          ) : (
            <Package className="w-9 h-9 text-zinc-600 mb-2.5" />
          )}
          <p className="text-sm font-medium text-zinc-200">No {label.toLowerCase()} yet</p>
          <p className="text-xs text-zinc-500 mt-1 max-w-sm">
            Create a {type} above, then assign items from the Inspector or via multi-select.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {filtered.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => onOpenGroup(g.id)}
              className="group text-left rounded-xl overflow-hidden bg-zinc-900 border border-zinc-800 hover:border-zinc-700 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <div className="aspect-[16/9] bg-zinc-800/55 flex items-center justify-center p-2 overflow-hidden">
                {g.preview_item_id ? (
                  <img
                    src={
                      g.preview_item_ext === "svg"
                        ? `/api/items/${g.preview_item_id}/file`
                        : `/api/items/${g.preview_item_id}/thumb/s`
                    }
                    alt=""
                    loading="lazy"
                    className="max-w-full max-h-full object-contain"
                  />
                ) : type === "project" ? (
                  <FolderKanban className="w-8 h-8 text-zinc-500" />
                ) : (
                  <Package className="w-8 h-8 text-zinc-500" />
                )}
              </div>
              <div className="p-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-zinc-100">{g.name}</div>
                  <div className="text-xs text-zinc-500 mt-0.5 tabular-nums">
                    {g.item_count} {g.item_count === 1 ? "item" : "items"}
                  </div>
                </div>
                {g.status && (
                  <span className="shrink-0 rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] capitalize text-amber-300">
                    {g.status}
                  </span>
                )}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface BannerProps {
  group: GroupInfo;
  writeEnabled?: boolean;
  bannerFolder?: FolderInfo | null;
  trashDir?: string;
  onTrashFolder?: (folder: FolderInfo) => void;
  onBack: () => void;
  onUpdate: (id: string, patch: { status?: string; notes?: string }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function GroupBanner({
  group,
  writeEnabled = false,
  bannerFolder = null,
  trashDir = "_Stash_Trash",
  onTrashFolder,
  onBack,
  onUpdate,
  onDelete,
}: BannerProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const folderProtectedReason = bannerFolder
    ? bannerFolder.protected
      ? bannerFolder.protected_reason || "Protected folder"
      : getProtectedFolderReasonClient(bannerFolder.path, trashDir)
    : null;

  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/90 px-3.5 py-2.5">
      <div className="flex items-center gap-2.5 min-w-0">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="rounded-md p-1.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
        <Layers className="w-4 h-4 text-amber-400 shrink-0" />
        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-zinc-400">
          {group.type}
        </span>
        <span className="truncate text-sm font-semibold text-zinc-100">{group.name}</span>
        <span className="text-xs text-zinc-500 tabular-nums">({group.item_count})</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {writeEnabled && bannerFolder && onTrashFolder && (
          <button
            type="button"
            disabled={Boolean(folderProtectedReason)}
            onClick={() => !folderProtectedReason && onTrashFolder(bannerFolder)}
            title={folderProtectedReason || `Move ${bannerFolder.path} to Trash`}
            className="min-h-[36px] inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-40 disabled:border-zinc-700 disabled:bg-zinc-900 disabled:text-zinc-500"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Trash folder…</span>
          </button>
        )}

        {group.type === "project" && (
          <select
            aria-label="Project status"
            value={group.status}
            onChange={(e) => void onUpdate(group.id, { status: e.target.value })}
            className="rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1 text-xs text-zinc-200 capitalize"
          >
            {STATUSES.map((s) => (
              <option key={s || "none"} value={s}>
                {s || "No status"}
              </option>
            ))}
          </select>
        )}

        {confirmDelete ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void onDelete(group.id)}
              className="rounded-md bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500"
            >
              Delete group
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded-md bg-zinc-800 px-2 py-1 text-xs text-zinc-300"
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            aria-label={`Delete ${group.type}`}
            title="Delete group (files remain untouched)"
            className="rounded-md p-1.5 text-zinc-400 hover:text-red-400 hover:bg-zinc-800"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
