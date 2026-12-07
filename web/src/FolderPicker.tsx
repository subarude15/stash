import { useMemo, useState } from "react";
import { Folder, FolderPlus, Lock, Search, Trash2 } from "lucide-react";
import type { FolderInfo } from "./api.ts";
import {
  filterFolders,
  getProtectedFolderReasonClient,
  joinDestinationPath,
  topQuickFolders,
} from "./uploadHelpers.ts";

interface Props {
  folders: FolderInfo[];
  value: string;
  newSubfolder: string;
  onChange: (folder: string) => void;
  onNewSubfolderChange: (sub: string) => void;
  onTrashFolder?: (folder: FolderInfo) => void;
  trashDir?: string;
  idPrefix?: string;
}

export function FolderPicker({
  folders,
  value,
  newSubfolder,
  onChange,
  onNewSubfolderChange,
  onTrashFolder,
  trashDir = "_Stash_Trash",
  idPrefix = "fp",
}: Props) {
  const [search, setSearch] = useState("");
  const quick = useMemo(() => topQuickFolders(folders, 6), [folders]);
  const visible = useMemo(() => filterFolders(folders, search), [folders, search]);
  const destPreview = joinDestinationPath(value, newSubfolder) || "Library root";
  const selectedInfo = useMemo(
    () => folders.find((f) => f.path === value) ?? null,
    [folders, value]
  );
  const protectedReason = useMemo(() => {
    if (selectedInfo?.protected) {
      return selectedInfo.protected_reason || "Cannot trash protected folder";
    }
    return getProtectedFolderReasonClient(value, trashDir);
  }, [selectedInfo, value, trashDir]);

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-zinc-400">Destination</span>
        <span className="truncate font-mono text-[11px] text-amber-300" title={destPreview}>
          {destPreview}
        </span>
      </div>

      {quick.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Recent &amp; frequent
          </div>
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {quick.map((f) => {
              const active = value === f.path;
              return (
                <button
                  key={`q-${f.path || "root"}`}
                  type="button"
                  onClick={() => onChange(f.path)}
                  className={`min-h-[44px] md:min-h-8 shrink-0 inline-flex items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                    active
                      ? "border-amber-500 bg-amber-500/15 text-amber-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                  }`}
                >
                  <Folder className="w-3.5 h-3.5 shrink-0" />
                  <span>{f.path || "Library root"}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="relative">
        <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id={`${idPrefix}-search`}
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search folders..."
          aria-label="Search folders"
          className="w-full min-h-[44px] md:min-h-9 rounded-lg bg-zinc-950 border border-zinc-800 pl-9 pr-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
        />
      </div>

      <div
        role="listbox"
        aria-label="Library folders"
        className="max-h-48 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950 divide-y divide-zinc-800/60"
      >
        {visible.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-zinc-500">No matching folders</div>
        ) : (
          visible.map((f) => {
            const active = value === f.path;
            const indent = search.trim() ? 0 : Math.min(4, f.depth) * 14;
            const isProt = Boolean(f.protected || getProtectedFolderReasonClient(f.path, trashDir));
            return (
              <button
                key={f.path || "__root__"}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => onChange(f.path)}
                style={{ paddingLeft: `${12 + indent}px` }}
                className={`w-full min-h-[44px] md:min-h-9 flex items-center justify-between gap-2 pr-3 py-2 text-left text-xs transition-colors ${
                  active ? "bg-amber-500/15 text-amber-200 font-medium" : "text-zinc-300 hover:bg-zinc-900"
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Folder className={`w-3.5 h-3.5 shrink-0 ${active ? "text-amber-400" : "text-zinc-500"}`} />
                  <span className="truncate">{f.name}</span>
                  {isProt && <Lock className="w-3 h-3 shrink-0 text-zinc-500" aria-label="Protected folder" />}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
                  {f.total_count}
                </span>
              </button>
            );
          })
        )}
      </div>

      {onTrashFolder && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-950/70 px-2.5 py-2 text-xs">
          <div className="min-w-0 flex-1 basis-40">
            {protectedReason ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400 break-words">
                <Lock className="w-3.5 h-3.5 shrink-0 text-zinc-500" />
                <span>{protectedReason}</span>
              </span>
            ) : (
              <div className="text-[11px] text-zinc-400 truncate" title={value}>
                Folder: <code className="font-mono text-zinc-200">{value}</code>
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={Boolean(protectedReason) || !selectedInfo || selectedInfo.total_count === 0}
            onClick={() => selectedInfo && !protectedReason && onTrashFolder(selectedInfo)}
            title={protectedReason || "Move entire folder to Trash"}
            className="min-h-[36px] shrink-0 inline-flex items-center gap-1.5 rounded-md border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-[11px] font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-40 disabled:border-zinc-700 disabled:bg-zinc-900 disabled:text-zinc-500"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Trash folder…
          </button>
        </div>
      )}

      <div className="relative">
        <FolderPlus className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id={`${idPrefix}-subfolder`}
          type="text"
          value={newSubfolder}
          onChange={(e) => onNewSubfolderChange(e.target.value)}
          placeholder="Optional new subfolder (e.g. Summer2026)..."
          aria-label="New subfolder name"
          className="w-full min-h-[44px] md:min-h-9 rounded-lg bg-zinc-950 border border-zinc-800 pl-9 pr-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
        />
      </div>
    </div>
  );
}
