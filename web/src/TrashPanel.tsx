import { useEffect, useState } from "react";
import { FileText, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { formatBytes, type JobInfo, type TrashResponse } from "./api.ts";
import { formatElapsed, shouldShowJobProgress } from "./jobHelpers.ts";
import { isEmptyConfirmTokenValid } from "./selectionHelpers.ts";

interface Props {
  trash: TrashResponse | null;
  loading: boolean;
  busy: boolean;
  activeJob?: JobInfo | null;
  error: string | null;
  onRefresh: () => void;
  onRestoreBatch: (batchId: string) => Promise<void> | void;
  onRestoreItems: (trashIds: string[]) => Promise<void> | void;
  onEmptySelected: (trashIds: string[], confirmToken: string) => Promise<void> | void;
  onEmptyAll: (confirmToken: string) => Promise<void> | void;
}

type ActiveTrashOp =
  | { kind: "restore-batch"; batchId: string; ids: Set<string> }
  | { kind: "restore-selected"; ids: Set<string> }
  | { kind: "restore-one"; id: string; ids: Set<string> }
  | { kind: "empty"; ids: Set<string> };

export function TrashPanel({
  trash,
  loading,
  busy,
  activeJob = null,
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
  const [activeOp, setActiveOp] = useState<ActiveTrashOp | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const isBusy = busy || activeOp !== null;

  useEffect(() => {
    if (!isBusy) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(t);
  }, [isBusy]);

  const batches = trash?.batches ?? [];
  const totalCount = trash?.total_count ?? 0;
  const totalSize = trash?.total_size ?? 0;
  const retentionDays = trash?.trash_retention_days ?? 0;

  const toggleChecked = (id: string) => {
    setCheckedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const validConfirm = isEmptyConfirmTokenValid(confirmToken);
  const elapsedMs = activeJob ? Math.max(0, nowMs - activeJob.started_at * 1000) : 0;
  const showJobBar = Boolean(
    activeJob &&
      (activeJob.kind === "restore" || activeJob.kind === "empty_trash") &&
      shouldShowJobProgress(activeJob.total, elapsedMs)
  );
  const jobPct = activeJob && activeJob.total > 0 ? Math.min(100, Math.round((activeJob.done / activeJob.total) * 100)) : 0;

  async function runOp(op: ActiveTrashOp, fn: () => Promise<void> | void, clearOnDone?: () => void) {
    if (isBusy) return;
    setActiveOp(op);
    try {
      await fn();
      clearOnDone?.();
    } finally {
      setActiveOp(null);
    }
  }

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
          disabled={loading || isBusy}
          className="min-h-[36px] rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
        >
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {showJobBar && activeJob && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2 text-amber-100 font-medium">
            <span className="flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-amber-400" />
              <span>
                {activeJob.kind === "empty_trash" ? "Deleting" : "Restoring"} {activeJob.done} of {activeJob.total}…
              </span>
            </span>
            <span className="text-[11px] tabular-nums text-amber-300">{formatElapsed(elapsedMs)}</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
            <div className="h-full bg-amber-500 transition-all" style={{ width: `${jobPct}%` }} />
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-400">{error}</p>}

      {totalCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {checkedIds.length > 0 && (
            <>
              <button
                type="button"
                aria-busy={activeOp?.kind === "restore-selected"}
                disabled={isBusy}
                onClick={() =>
                  void runOp(
                    { kind: "restore-selected", ids: new Set(checkedIds) },
                    () => onRestoreItems(checkedIds),
                    () => setCheckedIds([])
                  )
                }
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-60"
              >
                {activeOp?.kind === "restore-selected" ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                {activeOp?.kind === "restore-selected"
                  ? `Restoring ${checkedIds.length}…`
                  : `Restore selected (${checkedIds.length})`}
              </button>
              <button
                type="button"
                disabled={isBusy}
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
            disabled={isBusy}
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
            if (!validConfirm || isBusy) return;
            const tok = confirmToken.trim();
            const targetIds =
              emptyTarget === "all"
                ? new Set((trash?.items ?? []).map((i) => i.id))
                : new Set(checkedIds);
            void runOp(
              { kind: "empty", ids: targetIds },
              () => (emptyTarget === "all" ? onEmptyAll(tok) : onEmptySelected(checkedIds, tok)),
              () => {
                setCheckedIds([]);
                setEmptyTarget(null);
                setConfirmToken("");
              }
            );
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
              disabled={isBusy}
              onChange={(e) => setConfirmToken(e.target.value)}
              placeholder="EMPTY"
              autoFocus
              className="mt-1 w-full rounded-md border border-red-500/40 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-red-400 disabled:opacity-60"
            />
          </label>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                setEmptyTarget(null);
                setConfirmToken("");
              }}
              className="min-h-[36px] rounded-md bg-zinc-800 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="submit"
              aria-busy={activeOp?.kind === "empty"}
              disabled={!validConfirm || isBusy}
              className="min-h-[36px] inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-60"
            >
              {activeOp?.kind === "empty" && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
              <span>{activeOp?.kind === "empty" ? "Permanently deleting…" : "Permanently delete"}</span>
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
            const restoringThisBatch = activeOp?.kind === "restore-batch" && activeOp.batchId === batch.batch_id;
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
                    aria-busy={restoringThisBatch}
                    disabled={isBusy}
                    onClick={() =>
                      void runOp(
                        { kind: "restore-batch", batchId: batch.batch_id, ids: new Set(batch.items.map((x) => x.id)) },
                        () => onRestoreBatch(batch.batch_id)
                      )
                    }
                    className="min-h-[36px] inline-flex items-center gap-1 rounded bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-zinc-700 disabled:opacity-60"
                  >
                    {restoringThisBatch ? (
                      <Loader2 className="w-3 h-3 animate-spin motion-reduce:animate-none" />
                    ) : (
                      <RotateCcw className="w-3 h-3" />
                    )}
                    {restoringThisBatch ? "Restoring…" : "Restore batch"}
                  </button>
                </div>
                <div className="divide-y divide-zinc-800/70">
                  {batch.items.map((it) => {
                    const checked = checkedIds.includes(it.id);
                    const hasThumb = it.preview && it.preview !== "failed" && it.preview !== "none";
                    const itemPending = Boolean(activeOp?.ids.has(it.id));
                    const restoringThisOne = activeOp?.kind === "restore-one" && activeOp.id === it.id;
                    return (
                      <div
                        key={it.id}
                        className={`flex items-center gap-2 px-2.5 py-1.5 min-h-[44px] transition-opacity ${
                          itemPending ? "opacity-55" : ""
                        }`}
                      >
                        <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isBusy}
                            onChange={() => toggleChecked(it.id)}
                            aria-label={`Select ${it.title || it.orig_rel_path}`}
                            className="w-4 h-4 rounded border-zinc-600 bg-zinc-950 text-amber-500 focus:ring-amber-500 shrink-0"
                          />
                          <div className="relative w-9 h-8 rounded bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0 overflow-hidden">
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
                            {itemPending && (
                              <span className="absolute inset-0 flex items-center justify-center bg-zinc-950/75">
                                <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-amber-400" />
                              </span>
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
                          aria-busy={restoringThisOne}
                          disabled={isBusy}
                          onClick={() =>
                            void runOp(
                              { kind: "restore-one", id: it.id, ids: new Set([it.id]) },
                              () => onRestoreItems([it.id])
                            )
                          }
                          className="shrink-0 min-h-[36px] inline-flex items-center gap-1 rounded bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-60"
                        >
                          {restoringThisOne && <Loader2 className="w-3 h-3 animate-spin motion-reduce:animate-none" />}
                          {restoringThisOne ? "Restoring…" : "Restore"}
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
