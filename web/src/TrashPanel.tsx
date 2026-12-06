import { useState } from "react";
import { FileText, RotateCcw, Trash2 } from "lucide-react";
import { formatBytes, type TrashResponse } from "./api.ts";
import { isEmptyConfirmTokenValid } from "./selectionHelpers.ts";

interface Props {
  trash: TrashResponse | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  onRefresh: () => void;
  onRestoreBatch: (batchId: string) => void;
  onRestoreItems: (trashIds: string[]) => void;
  onEmptySelected: (trashIds: string[], confirmToken: string) => void;
  onEmptyAll: (confirmToken: string) => void;
}

export function TrashPanel({
  trash,
  loading,
  busy,
  error,
  onRefresh,
  onRestoreBatch,
  onRestoreItems,
  onEmptySelected,
  onEmptyAll,
}: Props) {
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [emptyTarget, setEmptyTarget] = useState<"selected" | "all" | null>(null);
  const [confirmToken, setConfirmToken] = useState("");

  const batches = trash?.batches ?? [];
  const totalCount = trash?.total_count ?? 0;
  const totalSize = trash?.total_size ?? 0;
  const retentionDays = trash?.trash_retention_days ?? 0;

  const toggleChecked = (id: string) => {
    setCheckedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const validConfirm = isEmptyConfirmTokenValid(confirmToken);

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <div className="space-y-0.5">
          <div className="font-medium text-zinc-100">
            {totalCount} {totalCount === 1 ? "item" : "items"} in Trash ({formatBytes(totalSize)})
          </div>
          <p className="text-[11px] text-zinc-400">
            Stored in <code className="font-mono text-zinc-300">{trash?.trash_dir ?? "_Stash_Trash"}</code> ·{" "}
            {retentionDays > 0
              ? `Auto-purges items older than ${retentionDays} days.`
              : "Auto-purge is off (kept until you empty Trash)."}
          </p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading || busy}
          className="min-h-[36px] rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
        >
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {error && <p className="text-xs text-red-400">{error}</p>}

      {totalCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {checkedIds.length > 0 && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  onRestoreItems(checkedIds);
                  setCheckedIds([]);
                }}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Restore selected ({checkedIds.length})
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setEmptyTarget("selected");
                  setConfirmToken("");
                }}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-md border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Empty selected ({checkedIds.length})
              </button>
            </>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setEmptyTarget("all");
              setConfirmToken("");
            }}
            className="ml-auto min-h-[36px] inline-flex items-center gap-1.5 rounded-md border border-red-500/40 bg-red-500/15 px-3 py-1 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Empty all
          </button>
        </div>
      )}

      {emptyTarget && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!validConfirm) return;
            const tok = confirmToken.trim();
            if (emptyTarget === "all") {
              onEmptyAll(tok);
              setCheckedIds([]);
            } else {
              onEmptySelected(checkedIds, tok);
              setCheckedIds([]);
            }
            setEmptyTarget(null);
            setConfirmToken("");
          }}
          className="rounded-lg border border-red-500/40 bg-red-950/30 p-3 space-y-2.5"
        >
          <p className="font-medium text-red-200">
            {emptyTarget === "all"
              ? `Permanently delete all ${totalCount} items (${formatBytes(totalSize)}) from Trash?`
              : `Permanently delete ${checkedIds.length} selected items from Trash?`}{" "}
            This cannot be undone.
          </p>
          <label className="block text-[11px] text-red-200/80">
            Type <code className="font-mono font-semibold text-white">EMPTY</code> to confirm
            <input
              value={confirmToken}
              onChange={(e) => setConfirmToken(e.target.value)}
              placeholder="EMPTY"
              autoFocus
              className="mt-1 w-full rounded-md border border-red-500/40 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-red-400"
            />
          </label>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setEmptyTarget(null);
                setConfirmToken("");
              }}
              className="min-h-[36px] rounded-md bg-zinc-800 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!validConfirm || busy}
              className="min-h-[36px] rounded-md bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-40"
            >
              Permanently delete
            </button>
          </div>
        </form>
      )}

      {loading && batches.length === 0 ? (
        <div className="h-28 rounded-lg bg-zinc-900 border border-zinc-800 animate-pulse" />
      ) : batches.length === 0 ? (
        <p className="text-center text-zinc-500 py-8">Trash is empty.</p>
      ) : (
        <div className="max-h-72 overflow-y-auto space-y-2.5 pr-0.5">
          {batches.map((batch) => {
            const dt = new Date(batch.trashed_at * 1000).toLocaleString([], {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            });
            return (
              <div key={batch.batch_id} className="rounded-lg border border-zinc-800 bg-zinc-900 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/90 px-3 py-2">
                  <div className="min-w-0">
                    <span className="font-medium text-zinc-200">{dt}</span>
                    <span className="ml-2 text-[11px] text-zinc-400 tabular-nums">
                      {batch.items.length} {batch.items.length === 1 ? "item" : "items"} · {formatBytes(batch.total_size)}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRestoreBatch(batch.batch_id)}
                    className="min-h-[36px] inline-flex items-center gap-1 rounded bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Restore batch
                  </button>
                </div>
                <div className="divide-y divide-zinc-800/70">
                  {batch.items.map((it) => {
                    const checked = checkedIds.includes(it.id);
                    const hasThumb = it.preview && it.preview !== "failed" && it.preview !== "none";
                    return (
                      <div key={it.id} className="flex items-center gap-2 px-2.5 py-1.5 min-h-[44px]">
                        <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleChecked(it.id)}
                            aria-label={`Select ${it.title || it.orig_rel_path}`}
                            className="w-4 h-4 rounded border-zinc-600 bg-zinc-950 text-amber-500 focus:ring-amber-500 shrink-0"
                          />
                          <div className="w-9 h-8 rounded bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0 overflow-hidden">
                            {hasThumb ? (
                              <img
                                src={`/api/items/${encodeURIComponent(it.item_id)}/thumb/s`}
                                alt=""
                                loading="lazy"
                                className="max-w-full max-h-full object-contain"
                              />
                            ) : (
                              <FileText className="w-3.5 h-3.5 text-zinc-500" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-zinc-200">{it.title}</div>
                            <div className="truncate font-mono text-[10px] text-zinc-500">
                              {it.orig_rel_path} · {formatBytes(it.size)}
                            </div>
                          </div>
                        </label>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onRestoreItems([it.id])}
                          className="shrink-0 min-h-[36px] rounded bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                        >
                          Restore
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
