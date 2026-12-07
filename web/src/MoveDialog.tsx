import { useEffect, useRef, useState } from "react";
import { ArrowRight, FolderInput, Loader2, X } from "lucide-react";
import { moveItems, type FolderInfo, type Item, type JobInfo } from "./api.ts";
import { FolderPicker } from "./FolderPicker.tsx";
import { formatElapsed, shouldShowJobProgress } from "./jobHelpers.ts";
import { joinDestinationPath } from "./uploadHelpers.ts";

interface Props {
  open: boolean;
  items: Item[];
  folders: FolderInfo[];
  initialFolder?: string;
  trashDir?: string;
  activeJob?: JobInfo | null;
  onConfirmMove?: (itemIds: string[], folder: string, newSubfolder: string) => Promise<void>;
  onTrashFolder?: (folder: FolderInfo) => void;
  onClose: () => void;
  onMoved?: (movedItems: Item[]) => Promise<void> | void;
}

export function MoveDialog({
  open,
  items,
  folders,
  initialFolder = "",
  trashDir = "_Stash_Trash",
  activeJob = null,
  onConfirmMove,
  onTrashFolder,
  onClose,
  onMoved,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [folder, setFolder] = useState(initialFolder);
  const [newSubfolder, setNewSubfolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    if (!busy) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(t);
  }, [busy]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open) {
      setFolder(initialFolder);
      setNewSubfolder("");
      setErr(null);
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open, initialFolder]);

  const targetDir = joinDestinationPath(folder, newSubfolder);
  const sampleSrc = items.length === 1 ? items[0].rel_path : `${items.length} selected items`;
  const sampleDst =
    items.length === 1
      ? joinDestinationPath(folder, newSubfolder, items[0].rel_path.split("/").pop() || items[0].title)
      : targetDir
        ? `${targetDir}/…`
        : "Library root/…";

  async function handleConfirm() {
    if (items.length === 0 || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const ids = items.map((i) => i.id);
      if (onConfirmMove) {
        await onConfirmMove(ids, folder, newSubfolder);
      } else {
        const res = await moveItems(ids, folder, newSubfolder);
        if (onMoved) await onMoved(res.items);
      }
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to move file(s)");
    } finally {
      setBusy(false);
    }
  }

  const jobElapsedMs = activeJob ? Math.max(0, nowMs - activeJob.started_at * 1000) : 0;
  const showBar = Boolean(busy && activeJob && shouldShowJobProgress(activeJob.total, jobElapsedMs));
  const pct = activeJob && activeJob.total > 0 ? Math.min(100, Math.round((activeJob.done / activeJob.total) * 100)) : 0;

  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      onClose={() => {
        if (!busy) onClose();
      }}
      aria-label="Move to folder"
      className="m-auto w-[94vw] max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-zinc-100"
    >
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <FolderInput className="w-4 h-4 text-amber-400" />
          <h2 className="text-sm font-medium">Move to folder</h2>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          aria-label="Close move dialog"
          className="flex items-center justify-center min-w-[44px] min-h-[44px] -mr-2 text-zinc-400 hover:text-zinc-100 disabled:opacity-40"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="space-y-3">
        {/* From -> To explicit preview */}
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-2.5 text-xs space-y-1.5">
          <div className="flex items-center gap-1.5 text-zinc-400">
            <span className="text-[10px] uppercase tracking-wider shrink-0 w-10">From</span>
            <code className="truncate text-zinc-200 font-mono text-[11px]">{sampleSrc}</code>
          </div>
          <div className="flex items-center gap-1.5 text-amber-300">
            <span className="text-[10px] uppercase tracking-wider shrink-0 w-10 flex items-center gap-0.5">
              To <ArrowRight className="w-3 h-3" />
            </span>
            <code className="truncate font-mono text-[11px]">{sampleDst}</code>
          </div>
        </div>

        <FolderPicker
          folders={folders}
          value={folder}
          newSubfolder={newSubfolder}
          onChange={setFolder}
          onNewSubfolderChange={setNewSubfolder}
          onTrashFolder={
            onTrashFolder && !busy
              ? (f) => {
                  onClose();
                  onTrashFolder(f);
                }
              : undefined
          }
          trashDir={trashDir}
          idPrefix="move-fp"
        />

        {showBar && activeJob && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 space-y-1.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2 text-amber-100">
              <span>
                Moving {activeJob.done} of {activeJob.total}…
              </span>
              <span className="text-[11px] tabular-nums text-amber-300">{formatElapsed(jobElapsedMs)}</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
              <div className="h-full bg-amber-500 transition-all" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}

        {err && <p className="text-xs text-red-400">{err}</p>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="min-h-[44px] rounded-lg border border-zinc-800 bg-zinc-900 px-4 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            aria-busy={busy}
            disabled={busy || items.length === 0}
            onClick={() => void handleConfirm()}
            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-4 text-xs font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
            <span>
              {busy
                ? `Moving ${items.length} ${items.length === 1 ? "item" : "items"}…`
                : "Confirm move"}
            </span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
