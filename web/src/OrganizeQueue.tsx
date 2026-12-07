import { Check, FolderInput, Loader2, SkipForward } from "lucide-react";
import { previewImageUrl, type Item, type OrganizeSuggestion } from "./api.ts";
import { KindGlyph } from "./Inspector.tsx";

interface Props {
  suggestions: OrganizeSuggestion[];
  loading: boolean;
  skippedCount: number;
  busyId: string | null;
  onApprove: (sug: OrganizeSuggestion) => void;
  onChange: (sug: OrganizeSuggestion) => void;
  onSkip: (sug: OrganizeSuggestion) => void;
  onResetSkipped: () => void;
  onInspect: (item: Item) => void;
}

export function OrganizeQueue({
  suggestions,
  loading,
  skippedCount,
  busyId,
  onApprove,
  onChange,
  onSkip,
  onResetSkipped,
  onInspect,
}: Props) {
  if (loading && suggestions.length === 0) {
    return <div className="py-12 text-center text-xs text-zinc-500">Scanning loose folders for suggestions...</div>;
  }

  if (suggestions.length === 0) {
    return (
      <div className="py-16 text-center space-y-2">
        <p className="text-sm font-medium text-zinc-200">No loose-folder items waiting for review</p>
        <p className="text-xs text-zinc-500">Nothing moves without your approval.</p>
        {skippedCount > 0 && (
          <button
            type="button"
            onClick={onResetSkipped}
            className="mt-2 min-h-[44px] rounded-lg bg-zinc-800 px-3.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
          >
            Show {skippedCount} skipped item{skippedCount === 1 ? "" : "s"}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-zinc-400">
        <span>{suggestions.length} loose item{suggestions.length === 1 ? "" : "s"} awaiting approval</span>
        {skippedCount > 0 && (
          <button type="button" onClick={onResetSkipped} className="text-amber-400 hover:underline">
            Reset {skippedCount} skipped
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {suggestions.map((sug) => {
          const img = previewImageUrl(sug.item, "s");
          const busy = busyId === sug.item.id;
          return (
            <div
              key={sug.item.id}
              className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 flex flex-col gap-3"
            >
              <div className="flex items-start gap-3">
                <button
                  type="button"
                  onClick={() => onInspect(sug.item)}
                  className="w-16 h-16 shrink-0 rounded-lg bg-zinc-800/80 overflow-hidden flex items-center justify-center p-1"
                >
                  {img ? (
                    <img src={img} alt={sug.item.title} className="max-w-full max-h-full object-contain" />
                  ) : (
                    <KindGlyph item={sug.item} className="w-6 h-6 text-zinc-400" />
                  )}
                </button>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate text-sm font-medium text-zinc-100">{sug.item.title}</div>
                  <div className="truncate font-mono text-[11px] text-zinc-500">
                    Current: {sug.item.rel_path}
                  </div>
                  <div className="text-xs text-amber-300 font-medium">
                    Suggest: {sug.suggested_folder || "Pick a folder"}
                  </div>
                  <div className="text-[11px] text-zinc-400">{sug.reason}</div>
                  {sug.suggested_tags.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {sug.suggested_tags.map((tg) => (
                        <span key={tg} className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                          #{tg}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  aria-busy={busy}
                  disabled={busy || !sug.suggested_folder}
                  onClick={() => onApprove(sug)}
                  className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-2 text-xs font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
                >
                  {busy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  {busy ? "Moving…" : "Approve"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onChange(sug)}
                  className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-2 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-40"
                >
                  <FolderInput className="w-3.5 h-3.5" />
                  Change
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSkip(sug)}
                  className="min-h-[44px] flex items-center justify-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950 px-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900 disabled:opacity-40"
                >
                  <SkipForward className="w-3.5 h-3.5" />
                  Skip
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
