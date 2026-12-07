import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileText,
  FolderArchive,
  FolderInput,
  Heart,
  Layers,
  Loader2,
  Paintbrush,
  Trash2,
  Type,
  X,
} from "lucide-react";
import {
  APPS,
  KINDS,
  REVIEWS,
  ROLES,
  STATUSES,
  displayPathFor,
  downloadUrl,
  fetchItemMembers,
  formatBytes,
  previewImageUrl,
  type GroupInfo,
  type Item,
  type PatchPayload,
  type ZipMember,
} from "./api.ts";

interface Props {
  item: Item;
  allTags: string[];
  allGroups: GroupInfo[];
  writeEnabled?: boolean;
  isPending?: boolean;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onPatch: (payload: PatchPayload) => Promise<void>;
  onMove?: (item: Item) => void;
  onAddGroup: (groupId: string, itemIds: string[], role?: string) => Promise<void>;
  onRemoveGroup: (groupId: string, itemIds: string[]) => Promise<void>;
  onOpenGroup: (groupId: string) => void;
  onReconcile: (itemId: string, targetId: string | null) => Promise<void>;
  onForget: (ids: string[]) => Promise<void>;
  onTrash?: (item: Item) => void;
}

export function KindGlyph({ item, className = "w-8 h-8" }: { item: Item; className?: string }) {
  if (item.kind === "brush") return <Paintbrush className={className} />;
  if (item.kind === "font") return <Type className={className} />;
  if (item.kind === "archive") return <FolderArchive className={className} />;
  if (item.kind === "script") return <FileCode2 className={className} />;
  if (item.kind === "document") return <FileText className={className} />;
  return <Layers className={className} />;
}

export function Inspector({
  item,
  allTags,
  allGroups,
  writeEnabled = false,
  isPending = false,
  hasPrev = false,
  hasNext = false,
  onPrev,
  onNext,
  onClose,
  onPatch,
  onMove,
  onAddGroup,
  onRemoveGroup,
  onOpenGroup,
  onReconcile,
  onForget,
  onTrash,
}: Props) {
  const [title, setTitle] = useState(item.title);
  const [notes, setNotes] = useState(item.notes);
  const [tagInput, setTagInput] = useState("");
  const [copied, setCopied] = useState(false);
  const [pickGroupId, setPickGroupId] = useState("");
  const [pickRole, setPickRole] = useState("");
  const [confirmForget, setConfirmForget] = useState(false);
  const [members, setMembers] = useState<{ items: ZipMember[]; total: number } | null>(null);
  const [membersLoading, setMembersLoading] = useState(false);
  const [savingPatch, setSavingPatch] = useState(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const isZipBased = ["zip", "procreate", "brush", "brushset"].includes(item.ext.toLowerCase());

  useEffect(() => {
    setTitle(item.title);
    setNotes(item.notes);
    setTagInput("");
    setCopied(false);
    setPickGroupId("");
    setPickRole("");
    setConfirmForget(false);
  }, [item.id, item.title, item.notes]);

  useEffect(() => {
    setMembers(null);
    if (!isZipBased || item.availability !== "present") {
      setMembersLoading(false);
      return;
    }
    let cancelled = false;
    setMembersLoading(true);
    fetchItemMembers(item.id)
      .then((res) => {
        if (!cancelled) setMembers({ items: res.members, total: res.total });
      })
      .catch(() => {
        if (!cancelled) setMembers(null);
      })
      .finally(() => {
        if (!cancelled) setMembersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item.id, item.mtime_ns, item.availability, isZipBased]);

  const imgUrl = previewImageUrl(item, "l");
  const fullPath = displayPathFor(item);

  async function runPatch(payload: PatchPayload) {
    if (savingPatch) return;
    setSavingPatch(true);
    try {
      await onPatch(payload);
    } finally {
      setSavingPatch(false);
    }
  }

  async function saveTitle() {
    const clean = title.trim();
    if (clean && clean !== item.title) {
      await runPatch({ ids: [item.id], title: clean });
    } else {
      setTitle(item.title);
    }
  }

  async function saveNotes() {
    if (notes !== item.notes) {
      await runPatch({ ids: [item.id], notes });
    }
  }

  async function addTag(raw: string) {
    const clean = raw.trim().toLowerCase();
    if (!clean) return;
    setTagInput("");
    await runPatch({ ids: [item.id], add_tags: [clean] });
  }

  function toggleApp(appName: string) {
    const next = item.apps.includes(appName)
      ? item.apps.filter((a) => a !== appName)
      : [...item.apps, appName];
    void runPatch({ ids: [item.id], apps: next });
  }

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(fullPath);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API requires HTTPS or localhost; silently ignore if blocked.
    }
  }

  return (
    <aside
      aria-label="Asset inspector"
      className="flex flex-col h-full bg-zinc-900 border-l border-zinc-800 text-zinc-100 overflow-y-auto"
    >
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 px-4 pb-2.5 pt-[max(0.75rem,env(safe-area-inset-top))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] border-b border-zinc-800 bg-zinc-900/95 backdrop-blur shrink-0">
        <div className="flex items-center gap-1">
          {(onPrev || onNext) && (
            <>
              <button
                type="button"
                onClick={onPrev}
                disabled={!hasPrev}
                aria-label="Previous item"
                className="flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-8 lg:min-h-8 rounded-md text-zinc-300 hover:bg-zinc-800 disabled:opacity-30"
              >
                <ChevronLeft className="w-5 h-5 lg:w-4 lg:h-4" />
              </button>
              <button
                type="button"
                onClick={onNext}
                disabled={!hasNext}
                aria-label="Next item"
                className="flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-8 lg:min-h-8 rounded-md text-zinc-300 hover:bg-zinc-800 disabled:opacity-30"
              >
                <ChevronRight className="w-5 h-5 lg:w-4 lg:h-4" />
              </button>
            </>
          )}
          <span className="text-xs font-medium uppercase tracking-wider text-zinc-400 pl-1">Details</span>
          {savingPatch && (
            <Loader2 className="w-3.5 h-3.5 ml-1 animate-spin motion-reduce:animate-none text-amber-400" />
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-busy={savingPatch}
            disabled={savingPatch || isPending}
            onClick={() => void runPatch({ ids: [item.id], favorite: !item.favorite })}
            aria-label={item.favorite ? "Remove from favorites" : "Add to favorites"}
            aria-pressed={item.favorite}
            className={`flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-8 lg:min-h-8 rounded-md hover:bg-zinc-800 transition-colors disabled:opacity-60 ${
              item.favorite ? "text-rose-400" : "text-zinc-400"
            }`}
          >
            <Heart className="w-4 h-4" fill={item.favorite ? "currentColor" : "none"} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="flex items-center justify-center gap-1 min-w-[44px] min-h-[44px] lg:min-w-8 lg:min-h-8 px-2.5 lg:px-2 rounded-md bg-zinc-800/80 lg:bg-transparent text-zinc-200 lg:text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
            <span className="lg:hidden text-xs font-medium">Close</span>
          </button>
        </div>
      </div>

      <div className="p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5">
        {/* Large uncropped preview with swipe & arrow support */}
        <div
          onTouchStart={(e) => {
            const t = e.changedTouches[0];
            touchStartRef.current = { x: t.clientX, y: t.clientY };
          }}
          onTouchEnd={(e) => {
            const start = touchStartRef.current;
            touchStartRef.current = null;
            if (!start) return;
            const t = e.changedTouches[0];
            const dx = t.clientX - start.x;
            const dy = t.clientY - start.y;
            if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
              if (dx > 0 && hasPrev && onPrev) onPrev();
              else if (dx < 0 && hasNext && onNext) onNext();
            }
          }}
          className="relative flex items-center justify-center rounded-lg bg-zinc-800/70 border border-zinc-800 aspect-[4/3] overflow-hidden p-2 touch-pan-y"
        >
          {imgUrl ? (
            <img src={imgUrl} alt={item.title} className="max-w-full max-h-full object-contain rounded" />
          ) : (
            <div className="flex flex-col items-center gap-2 text-zinc-400">
              <KindGlyph item={item} className="w-10 h-10 text-zinc-400" />
              <span className="text-xs font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-300">
                {item.ext || "file"}
              </span>
              {item.preview === "failed" && (
                <span className="text-[11px] text-amber-400">Preview failed (file malformed or oversized)</span>
              )}
            </div>
          )}
        </div>

        {item.availability !== "present" && (
          <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
              <span>
                File is currently <strong>{item.availability}</strong>. Organization metadata is preserved.
              </span>
            </div>
            {confirmForget ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void onForget([item.id])}
                  className="rounded bg-red-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-500"
                >
                  Confirm forget (files untouched)
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmForget(false)}
                  className="rounded bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmForget(true)}
                className="text-[11px] text-amber-300 underline hover:text-amber-200"
              >
                Forget from catalog
              </button>
            )}
          </div>
        )}

        {item.reconcile_candidates.length > 0 && (
          <div className="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-xs">
            <div className="font-medium text-amber-200">Possible move detected</div>
            <p className="text-[11px] text-zinc-300">
              Identical content matched {item.reconcile_candidates.length} catalog item(s). Choose whether to inherit
              metadata or keep separate:
            </p>
            <div className="space-y-1.5">
              {item.reconcile_candidates.map((cand) => (
                <div
                  key={cand.id}
                  className="flex items-center justify-between gap-2 rounded bg-zinc-950/90 border border-zinc-800 px-2 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-zinc-200">{cand.title}</div>
                    <div className="truncate text-[10px] text-zinc-500">{cand.rel_path}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void onReconcile(item.id, cand.id)}
                    className="shrink-0 rounded bg-amber-500 px-2 py-1 text-[11px] font-medium text-zinc-950 hover:bg-amber-400"
                  >
                    Merge
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void onReconcile(item.id, null)}
              className="w-full rounded bg-zinc-800 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
            >
              Keep separate
            </button>
          </div>
        )}

        {/* Title */}
        <div>
          <label htmlFor="insp-title" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1">
            Title
          </label>
          <input
            id="insp-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void saveTitle()}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            className="w-full rounded-md bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-sm text-zinc-100 focus:outline-none focus:border-amber-500"
          />
        </div>

        {/* Review state */}
        <div>
          <span className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1.5">
            Review state
          </span>
          <div className="grid grid-cols-3 gap-1.5">
            {REVIEWS.map((rev) => {
              const active = item.review === rev;
              return (
                <button
                  key={rev}
                  type="button"
                  onClick={() => void onPatch({ ids: [item.id], review: rev })}
                  className={`py-1.5 px-2 rounded-md text-xs font-medium capitalize border transition-colors ${
                    active
                      ? "bg-amber-500 text-zinc-950 border-amber-500"
                      : "bg-zinc-950 text-zinc-300 border-zinc-800 hover:border-zinc-700"
                  }`}
                >
                  {rev}
                </button>
              );
            })}
          </div>
        </div>

        {/* Tags */}
        <div>
          <label htmlFor="insp-tag" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1.5">
            Tags
          </label>
          <div className="flex flex-wrap gap-1.5 mb-2">
            {item.tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-2 py-1 text-xs text-zinc-200"
              >
                {tag}
                <button
                  type="button"
                  onClick={() => void onPatch({ ids: [item.id], remove_tags: [tag] })}
                  aria-label={`Remove tag ${tag}`}
                  className="text-zinc-400 hover:text-zinc-100"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
            {item.tags.length === 0 && <span className="text-xs text-zinc-500">No tags yet</span>}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void addTag(tagInput);
            }}
            className="flex gap-1.5"
          >
            <input
              id="insp-tag"
              list="stash-all-tags"
              placeholder="Add tag..."
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              className="flex-1 min-w-0 rounded-md bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
            />
            <datalist id="stash-all-tags">
              {allTags.filter((t) => !item.tags.includes(t)).map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
            <button
              type="submit"
              className="rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
            >
              Add
            </button>
          </form>
        </div>

        {/* Kind & Status */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="insp-kind" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1">
              Kind
            </label>
            <select
              id="insp-kind"
              value={item.kind}
              onChange={(e) => void onPatch({ ids: [item.id], kind: e.target.value })}
              className="w-full rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1.5 text-xs text-zinc-100 capitalize focus:outline-none focus:border-amber-500"
            >
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="insp-status" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1">
              Creative status
            </label>
            <select
              id="insp-status"
              value={item.status}
              onChange={(e) => void onPatch({ ids: [item.id], status: e.target.value })}
              className="w-full rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1.5 text-xs text-zinc-100 capitalize focus:outline-none focus:border-amber-500"
            >
              {STATUSES.map((s) => (
                <option key={s || "none"} value={s}>
                  {s || "—"}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Compatible apps */}
        <div>
          <span className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1.5">
            Compatible apps
          </span>
          <div className="flex flex-wrap gap-1.5">
            {APPS.map((app) => {
              const active = item.apps.includes(app);
              return (
                <button
                  key={app}
                  type="button"
                  onClick={() => toggleApp(app)}
                  className={`rounded-md px-2 py-1 text-xs border transition-colors ${
                    active
                      ? "bg-amber-500/15 border-amber-500/60 text-amber-300"
                      : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {app}
                </button>
              );
            })}
          </div>
        </div>

        {/* Projects, collections & packs */}
        <div>
          <span className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1.5">
            Projects, collections &amp; packs
          </span>
          <div className="space-y-1.5 mb-2">
            {item.groups.map((g) => (
              <div
                key={g.id}
                className="flex items-center justify-between gap-1.5 rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1 text-xs"
              >
                <button
                  type="button"
                  onClick={() => onOpenGroup(g.id)}
                  className="flex items-center gap-1.5 min-w-0 text-left hover:text-amber-300"
                >
                  <span className="text-[10px] uppercase text-zinc-500 shrink-0">{g.type}</span>
                  <span className="truncate text-zinc-200">{g.name}</span>
                </button>
                <div className="flex items-center gap-1 shrink-0">
                  {g.type === "project" && (
                    <select
                      aria-label={`Role in ${g.name}`}
                      value={g.role}
                      onChange={(e) => void onAddGroup(g.id, [item.id], e.target.value)}
                      className="rounded bg-zinc-900 border border-zinc-700 px-1.5 py-0.5 text-[11px] text-amber-300 capitalize"
                    >
                      {ROLES.map((r) => (
                        <option key={r || "none"} value={r}>
                          {r || "role..."}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    onClick={() => void onRemoveGroup(g.id, [item.id])}
                    aria-label={`Remove from ${g.name}`}
                    className="p-0.5 text-zinc-500 hover:text-zinc-100"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
            ))}
            {item.groups.length === 0 && <span className="text-xs text-zinc-500">Not in any group</span>}
          </div>

          {allGroups.length > 0 && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!pickGroupId) return;
                const g = allGroups.find((x) => x.id === pickGroupId);
                void onAddGroup(pickGroupId, [item.id], g?.type === "project" ? pickRole : "");
                setPickGroupId("");
                setPickRole("");
              }}
              className="flex flex-wrap gap-1.5"
            >
              <select
                aria-label="Add item to group"
                value={pickGroupId}
                onChange={(e) => setPickGroupId(e.target.value)}
                className="flex-1 min-w-0 rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1.5 text-xs text-zinc-200"
              >
                <option value="">Add to project / collection / pack...</option>
                {allGroups
                  .filter((g) => !item.groups.some((ig) => ig.id === g.id))
                  .map((g) => (
                    <option key={g.id} value={g.id}>
                      [{g.type}] {g.name}
                    </option>
                  ))}
              </select>
              {allGroups.find((g) => g.id === pickGroupId)?.type === "project" && (
                <select
                  aria-label="Project role"
                  value={pickRole}
                  onChange={(e) => setPickRole(e.target.value)}
                  className="rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1.5 text-xs text-zinc-200 capitalize"
                >
                  {ROLES.map((r) => (
                    <option key={r || "none"} value={r}>
                      {r || "role..."}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="submit"
                disabled={!pickGroupId}
                className="rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              >
                Add
              </button>
            </form>
          )}
        </div>

        {/* Notes */}
        <div>
          <label htmlFor="insp-notes" className="block text-[11px] font-medium uppercase tracking-wider text-zinc-400 mb-1">
            Notes
          </label>
          <textarea
            id="insp-notes"
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => void saveNotes()}
            placeholder="Usage notes, licensing, print specs..."
            className="w-full rounded-md bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
          />
        </div>

        {/* Archive contents */}
        {isZipBased && item.availability === "present" && (
          <div className="border-t border-zinc-800 pt-4">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Archive contents
              </span>
              {members && (
                <span className="text-[11px] text-zinc-500">
                  {members.total > members.items.length
                    ? `${members.items.length} of ${members.total}`
                    : `${members.total} ${members.total === 1 ? "entry" : "entries"}`}
                </span>
              )}
            </div>
            {membersLoading ? (
              <p className="text-xs text-zinc-500">Reading archive...</p>
            ) : members && members.items.length > 0 ? (
              <div className="max-h-36 overflow-y-auto rounded-md bg-zinc-950 border border-zinc-800 divide-y divide-zinc-800/60">
                {members.items.map((m, idx) => (
                  <div key={`${m.name}-${idx}`} className="flex items-center justify-between gap-2 px-2 py-1 text-[11px]">
                    <span className="truncate font-mono text-zinc-300" title={m.name}>
                      {m.name}
                    </span>
                    {!m.is_dir && (
                      <span className="shrink-0 text-zinc-500">{formatBytes(m.size)}</span>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-zinc-500">No entries listed.</p>
            )}
          </div>
        )}

        {/* File facts & actions */}
        <div className="border-t border-zinc-800 pt-4 space-y-2.5 text-xs">
          <div className="flex justify-between text-zinc-400">
            <span>Format</span>
            <span className="font-mono uppercase text-zinc-200">{item.ext || "—"}</span>
          </div>
          <div className="flex justify-between text-zinc-400">
            <span>Size</span>
            <span className="text-zinc-200">{formatBytes(item.size)}</span>
          </div>
          {item.preview_w && item.preview_h && (
            <div className="flex justify-between text-zinc-400">
              <span>Dimensions</span>
              <span className="text-zinc-200">
                {item.preview_w} × {item.preview_h}
              </span>
            </div>
          )}
          <div className="pt-1">
            <span className="block text-[11px] text-zinc-500 mb-1">Location ({item.root_name})</span>
            <div className="flex items-center gap-1.5">
              <code className="flex-1 min-w-0 truncate rounded bg-zinc-950 border border-zinc-800 px-2 py-1.5 text-[11px] text-zinc-300">
                {fullPath}
              </code>
              <button
                type="button"
                onClick={() => void copyPath()}
                aria-label="Copy path"
                className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-8 lg:min-h-8 rounded bg-zinc-800 p-2 text-zinc-300 hover:bg-zinc-700"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-amber-400" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>
          {writeEnabled && item.availability === "present" && onTrash && (
            <button
              type="button"
              aria-busy={isPending}
              disabled={isPending}
              onClick={() => onTrash(item)}
              className="mt-2 flex items-center justify-center gap-2 w-full min-h-[44px] rounded-md border border-red-500/40 bg-red-500/15 text-red-200 font-medium py-2.5 text-xs hover:bg-red-500/25 transition-colors disabled:opacity-60"
            >
              {isPending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-red-300" />
              ) : (
                <Trash2 className="w-3.5 h-3.5 text-red-400" />
              )}
              {isPending ? "Moving to Trash…" : "Delete (Move to Trash)"}
            </button>
          )}
          {writeEnabled && item.availability === "present" && onMove && (
            <button
              type="button"
              disabled={isPending}
              onClick={() => onMove(item)}
              className="mt-2 flex items-center justify-center gap-2 w-full min-h-[44px] rounded-md border border-zinc-700 bg-zinc-800 text-zinc-100 font-medium py-2.5 text-xs hover:bg-zinc-700 transition-colors disabled:opacity-60"
            >
              <FolderInput className="w-3.5 h-3.5 text-amber-400" />
              Move to folder…
            </button>
          )}
          {item.availability === "present" && (
            <a
              href={downloadUrl(item)}
              download
              className="mt-2 flex items-center justify-center gap-2 w-full min-h-[44px] rounded-md bg-zinc-100 text-zinc-950 font-medium py-2.5 text-xs hover:bg-white transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Download original
            </a>
          )}
        </div>
      </div>
    </aside>
  );
}
