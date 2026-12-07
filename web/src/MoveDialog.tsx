import { useEffect, useRef, useState } from "react";
import { ArrowRight, FolderInput, X } from "lucide-react";
import { moveItems, type FolderInfo, type Item } from "./api.ts";
import { FolderPicker } from "./FolderPicker.tsx";
import { joinDestinationPath } from "./uploadHelpers.ts";

interface Props {
  open: boolean;
  items: Item[];
  folders: FolderInfo[];
  initialFolder?: string;
  trashDir?: string;
  onTrashFolder?: (folder: FolderInfo) => void;
  onClose: () => void;
  onMoved: (movedItems: Item[]) => Promise<void> | void;
}

export function MoveDialog({
  open,
  items,
  folders,
  initialFolder = "",
  trashDir = "_Stash_Trash",
  onTrashFolder,
  onClose,
  onMoved,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [folder, setFolder] = useState(initialFolder);
  const [newSubfolder, setNewSubfolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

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
    if (items.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await moveItems(
        items.map((i) => i.id),
        folder,
        newSubfolder
      );
      await onMoved(res.items);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to move file(s)");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={ref}
      onClose={onClose}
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
          onClick={onClose}
          aria-label="Close move dialog"
          className="flex items-center justify-center min-w-[44px] min-h-[44px] -mr-2 text-zinc-400 hover:text-zinc-100"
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
            onTrashFolder
              ? (f) => {
                  onClose();
                  onTrashFolder(f);
                }
              : undefined
          }
          trashDir={trashDir}
          idPrefix="move-fp"
        />

        {err && <p className="text-xs text-red-400">{err}</p>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="min-h-[44px] rounded-lg border border-zinc-800 bg-zinc-900 px-4 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || items.length === 0}
            onClick={() => void handleConfirm()}
            className="min-h-[44px] rounded-lg bg-amber-500 px-4 text-xs font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
          >
            {busy ? "Moving..." : "Confirm move"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
