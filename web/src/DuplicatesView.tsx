import { useState } from "react";
import { Check, CopyCheck, Eye, Heart, Loader2, Sparkles, Trash2 } from "lucide-react";
import { formatBytes, previewImageUrl, type DuplicateGroup, type DuplicatesResponse, type Item } from "./api.ts";
import { KindGlyph } from "./Inspector.tsx";

interface Props {
  data: DuplicatesResponse | null;
  loading: boolean;
  busy: boolean;
  resolvingKey?: string | null;
  pendingItemIds?: Set<string>;
  onResolveGroup: (group: DuplicateGroup, keepItem: Item, trashItems: Item[]) => void;
  onPickGroup: (group: DuplicateGroup, keepItem: Item) => void;
  onResolveAll: (data: DuplicatesResponse) => void;
  onInspect: (item: Item) => void;
}

function formatModifiedDate(item: Item): string {
  const sec =
    item.mtime_ns && item.mtime_ns > 0
      ? item.mtime_ns / 1_000_000_000
      : item.first_seen && item.first_seen > 0
        ? item.first_seen
        : 0;
  if (!sec) return "";
  return new Date(sec * 1000).toLocaleDateString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function DuplicatesView({
  data,
  loading,
  busy,
  resolvingKey = null,
  pendingItemIds = new Set(),
  onResolveGroup,
  onPickGroup,
  onResolveAll,
  onInspect,
}: Props) {
  const [chosenKeep, setChosenKeep] = useState<Record<string, string>>({});
  const groups = data?.groups ?? [];
  const groupCount = data?.group_count ?? 0;
  const totalReclaimable = data?.total_reclaimable_bytes ?? 0;
  const isResolvingAll = busy && resolvingKey === "all";

  return (
    <div className="space-y-3 max-w-4xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/75 p-3 md:p-4 text-xs">
        <div className="space-y-0.5 min-w-0">
          <div className="text-sm font-semibold text-zinc-100">
            {groupCount} duplicate {groupCount === 1 ? "group" : "groups"} · {formatBytes(totalReclaimable)} reclaimable
          </div>
          <p className="text-zinc-400">
            Exact SHA-256 matches sorted by wasted space. Keeping merges tags, groups, and favorites from trashed copies and reverses on Undo.
          </p>
        </div>
        {groups.length > 0 && data && (
          <button
            type="button"
            aria-busy={isResolvingAll}
            disabled={busy}
            onClick={() => onResolveAll(data)}
            className="min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
          >
            {isResolvingAll ? (
              <Loader2 className="w-4 h-4 shrink-0 animate-spin motion-reduce:animate-none" />
            ) : (
              <CopyCheck className="w-4 h-4 shrink-0" />
            )}
            <span>
              {isResolvingAll
                ? `Resolving ${groups.length} ${groups.length === 1 ? "group" : "groups"}…`
                : "Resolve all with suggested keep"}
            </span>
          </button>
        )}
      </div>

      {loading && groups.length === 0 ? (
        <div className="space-y-3">
          {[0, 1].map((i) => (
            <div key={i} className="h-44 rounded-xl border border-zinc-800 bg-zinc-900/70 animate-pulse" />
          ))}
        </div>
      ) : groups.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-800/80 bg-zinc-900/40 py-14 px-4 text-center">
          <Sparkles className="w-8 h-8 text-emerald-400 mb-2.5" />
          <p className="text-sm font-medium text-zinc-200">No duplicate files found</p>
          <p className="text-xs text-zinc-500 mt-1 max-w-sm">
            Every hashed asset in your active library is unique (items in Trash are excluded).
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {groups.map((group) => {
            const keepId =
              chosenKeep[group.hash] && group.items.some((i) => i.id === chosenKeep[group.hash])
                ? chosenKeep[group.hash]
                : group.suggested_keep_id;
            const keepItem = group.items.find((i) => i.id === keepId) ?? group.items[0];
            const otherItems = group.items.filter((i) => i.id !== keepItem.id);
            const groupPending = group.items.some((i) => pendingItemIds.has(i.id));
            const isGroupBusy = (busy && resolvingKey === group.hash) || groupPending;

            return (
              <section
                key={group.hash}
                className="rounded-xl border border-zinc-800 bg-zinc-900/75 p-3 md:p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-zinc-100">
                      {group.count} identical copies · {formatBytes(group.copy_size)} each
                    </span>
                    <span className="rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[11px] font-medium text-amber-200 tabular-nums">
                      Save {formatBytes(group.reclaimable_bytes)}
                    </span>
                    {group.is_trivial && (
                      <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400">
                        Empty / doc
                      </span>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  {group.items.map((it) => {
                    const isKeep = it.id === keepItem.id;
                    const isSuggested = it.id === group.suggested_keep_id;
                    const imgUrl = previewImageUrl(it, "s");
                    const modDate = formatModifiedDate(it);
                    const itemPending = pendingItemIds.has(it.id);

                    return (
                      <div
                        key={it.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => setChosenKeep((prev) => ({ ...prev, [group.hash]: it.id }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setChosenKeep((prev) => ({ ...prev, [group.hash]: it.id }));
                          }
                        }}
                        aria-pressed={isKeep}
                        className={`flex items-start gap-2.5 rounded-lg border p-2.5 text-left transition-all cursor-pointer select-none ${
                          itemPending
                            ? "opacity-55 border-zinc-800 bg-zinc-950/70"
                            : isKeep
                              ? "border-amber-500 bg-amber-500/10"
                              : "border-zinc-800 bg-zinc-950/70 hover:border-zinc-700"
                        }`}
                      >
                        <div className="relative w-12 h-11 rounded bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0 overflow-hidden p-0.5">
                          {imgUrl ? (
                            <img src={imgUrl} alt="" loading="lazy" className="max-w-full max-h-full object-contain" />
                          ) : (
                            <KindGlyph item={it} className="w-5 h-5 text-zinc-400" />
                          )}
                          {itemPending && (
                            <span className="absolute inset-0 flex items-center justify-center bg-zinc-950/75">
                              <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none text-amber-400" />
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1 space-y-1 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                isKeep ? "bg-amber-500 text-zinc-950" : "bg-zinc-800 text-zinc-400"
                              }`}
                            >
                              {isKeep && <Check className="w-3 h-3" strokeWidth={3} />}
                              {isKeep ? "Keep" : "Tap to keep"}
                            </span>
                            {isSuggested && (
                              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                                Suggested keep
                              </span>
                            )}
                            {it.favorite && (
                              <span className="inline-flex items-center gap-0.5 text-rose-400 text-[10px] font-medium">
                                <Heart className="w-3 h-3" fill="currentColor" />
                                Fav
                              </span>
                            )}
                          </div>

                          <div className="font-mono text-[11px] text-zinc-200 break-all leading-snug">
                            {it.rel_path}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-zinc-400 tabular-nums">
                            <span>{formatBytes(it.size)}</span>
                            {modDate && <span>Modified {modDate}</span>}
                            <span className="capitalize">{it.review}</span>
                          </div>

                          {(it.tags.length > 0 || it.groups.length > 0) && (
                            <div className="flex flex-wrap gap-1 pt-0.5">
                              {it.tags.map((tg) => (
                                <span key={tg} className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                                  #{tg}
                                </span>
                              ))}
                              {it.groups.map((grp) => (
                                <span
                                  key={grp.id}
                                  className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-amber-300"
                                >
                                  [{grp.type}] {grp.name}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <button
                          type="button"
                          aria-label={`Inspect ${it.rel_path}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onInspect(it);
                          }}
                          className="shrink-0 flex items-center justify-center min-w-[40px] min-h-[40px] rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    aria-busy={isGroupBusy}
                    disabled={busy || isGroupBusy || otherItems.length === 0}
                    onClick={() => onResolveGroup(group, keepItem, otherItems)}
                    className="min-h-[44px] flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-60"
                  >
                    {isGroupBusy ? (
                      <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>
                      {isGroupBusy
                        ? `Moving ${otherItems.length} ${otherItems.length === 1 ? "copy" : "copies"} to Trash…`
                        : `Trash the other ${otherItems.length === 1 ? "copy" : `${otherItems.length} copies`}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={busy || isGroupBusy}
                    onClick={() => onPickGroup(group, keepItem)}
                    className="min-h-[44px] inline-flex items-center justify-center rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    Pick copies…
                  </button>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
