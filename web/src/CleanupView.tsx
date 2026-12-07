import { useState } from "react";
import { ChevronDown, ChevronUp, Loader2, Sparkles, Trash2 } from "lucide-react";
import { formatBytes, previewImageUrl, type Item, type JunkGroup } from "./api.ts";
import { KindGlyph } from "./Inspector.tsx";

interface Props {
  groups: JunkGroup[];
  loading: boolean;
  dismissedCount: number;
  busyKey: string | null;
  pendingItemIds?: Set<string>;
  onTrashGroup: (group: JunkGroup) => void;
  onPickSome: (group: JunkGroup) => void;
  onDismissGroup: (group: JunkGroup) => void;
  onResetDismissed: () => void;
  onInspect: (item: Item) => void;
}

export function CleanupView({
  groups,
  loading,
  dismissedCount,
  busyKey,
  pendingItemIds = new Set(),
  onTrashGroup,
  onPickSome,
  onDismissGroup,
  onResetDismissed,
  onInspect,
}: Props) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  return (
    <div className="space-y-3 max-w-4xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2.5 text-xs">
        <div className="space-y-0.5">
          <div className="font-medium text-zinc-100">Cleanup suggestions</div>
          <p className="text-zinc-400">
            Possible junk, license/promo docs, zero-byte files, and cross-pack repeats. Nothing is ever trashed automatically.
          </p>
        </div>
        {dismissedCount > 0 && (
          <button
            type="button"
            onClick={onResetDismissed}
            className="min-h-[36px] rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
          >
            Reset {dismissedCount} dismissed
          </button>
        )}
      </div>

      {loading && groups.length === 0 ? (
        <div className="space-y-2.5">
          {[0, 1].map((i) => (
            <div key={i} className="h-32 rounded-xl border border-zinc-800 bg-zinc-900/70 animate-pulse" />
          ))}
        </div>
      ) : groups.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-zinc-900/40 py-14 px-4 text-center">
          <Sparkles className="w-8 h-8 text-emerald-400 mb-2.5" />
          <p className="text-sm font-medium text-zinc-200">No junk candidates found</p>
          <p className="text-xs text-zinc-500 mt-1 max-w-sm">
            Your library looks clean based on configured patterns, zero-byte files, and recurring promo documents.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {groups.map((group) => {
            const isOpen = Boolean(expanded[group.key]);
            const groupPending = group.items.some((it) => pendingItemIds.has(it.id));
            const isBusy = busyKey === group.key || groupPending;
            const samples = group.items.slice(0, 4);
            return (
              <section
                key={group.key}
                className={`rounded-xl border border-zinc-800 bg-zinc-900/75 p-3 md:p-4 space-y-3 transition-opacity ${
                  groupPending ? "opacity-75" : ""
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-medium text-zinc-100">{group.label}</h3>
                      <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-amber-300 tabular-nums">
                        {group.count} {group.count === 1 ? "file" : "files"} · {formatBytes(group.total_size)}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-400">{group.reason}</p>
                  </div>
                </div>

                {samples.length > 0 && (
                  <div className="grid grid-cols-4 gap-2 max-w-md">
                    {samples.map((it) => {
                      const imgUrl = previewImageUrl(it, "s");
                      const itemPending = pendingItemIds.has(it.id);
                      return (
                        <button
                          key={it.id}
                          type="button"
                          onClick={() => onInspect(it)}
                          title={it.rel_path}
                          className={`group relative aspect-[4/3] rounded-md border border-zinc-800 bg-zinc-950/70 flex items-center justify-center p-1 overflow-hidden hover:border-zinc-600 transition-opacity ${
                            itemPending ? "opacity-55" : ""
                          }`}
                        >
                          {imgUrl ? (
                            <img src={imgUrl} alt={it.title} loading="lazy" className="max-w-full max-h-full object-contain" />
                          ) : (
                            <div className="flex flex-col items-center gap-0.5 text-zinc-400">
                              <KindGlyph item={it} className="w-4 h-4" />
                              <span className="text-[9px] font-mono uppercase text-zinc-500 truncate max-w-[60px]">
                                {it.ext || it.kind}
                              </span>
                            </div>
                          )}
                          {itemPending && (
                            <span className="absolute inset-0 flex items-center justify-center bg-zinc-950/70">
                              <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none text-amber-400" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    aria-busy={isBusy}
                    disabled={isBusy}
                    onClick={() => onTrashGroup(group)}
                    className="min-h-[44px] md:min-h-8 inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-60"
                  >
                    {isBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                    {isBusy ? `Moving ${group.count} to Trash…` : "Trash all in group"}
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onPickSome(group)}
                    className="min-h-[44px] md:min-h-8 inline-flex items-center justify-center rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    Pick some
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onDismissGroup(group)}
                    className="min-h-[44px] md:min-h-8 inline-flex items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 hover:border-zinc-700 disabled:opacity-50"
                  >
                    Not junk
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded((p) => ({ ...p, [group.key]: !p[group.key] }))}
                    className="ml-auto min-h-[44px] md:min-h-8 inline-flex items-center gap-1 px-2 text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    <span>{isOpen ? "Hide files" : `Show ${group.items.length} files`}</span>
                    {isOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </button>
                </div>

                {isOpen && (
                  <div className="max-h-56 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/60 divide-y divide-zinc-800/70">
                    {group.items.map((it) => {
                      const itemPending = pendingItemIds.has(it.id);
                      return (
                        <button
                          key={it.id}
                          type="button"
                          onClick={() => onInspect(it)}
                          className={`w-full min-h-[40px] flex items-center justify-between gap-3 px-2.5 py-1.5 text-left text-xs hover:bg-zinc-900 ${
                            itemPending ? "opacity-55" : ""
                          }`}
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            {itemPending && (
                              <Loader2 className="w-3 h-3 shrink-0 animate-spin motion-reduce:animate-none text-amber-400" />
                            )}
                            <span className="truncate font-mono text-[11px] text-zinc-300">{it.rel_path}</span>
                          </span>
                          <span className="shrink-0 text-[11px] text-zinc-500 tabular-nums">{formatBytes(it.size)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
