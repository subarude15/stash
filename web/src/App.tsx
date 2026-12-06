import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckSquare,
  Database,
  FolderKanban,
  FolderInput,
  FolderOpen,
  Grid2x2,
  Heart,
  Inbox,
  Layers,
  LayoutList,
  Lightbulb,
  Menu,
  Package,
  PanelRight,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
  UploadCloud,
  X,
} from "lucide-react";
import {
  KINDS,
  addGroupItems,
  confirmMissing,
  createBackup,
  createGroup,
  deleteGroup,
  fetchBackups,
  fetchFileOps,
  fetchFolders,
  fetchItem,
  fetchItems,
  fetchOrganizeSuggestions,
  fetchState,
  forgetItems,
  formatBytes,
  moveItems,
  patchGroup,
  patchItems,
  previewImageUrl,
  reconcileItem,
  removeGroupItems,
  restoreDb,
  setItemFavorite,
  skipOrganizeSuggestion,
  triggerScan,
  undoFileOp,
  type AppState,
  type BackupsResponse,
  type BucketCount,
  type FileOp,
  type FolderInfo,
  type GroupType,
  type Item,
  type ItemQuery,
  type OrganizeSuggestion,
  type PatchPayload,
  type ViewMode,
} from "./api.ts";
import { GroupBanner, GroupsDirectory } from "./GroupsView.tsx";
import { Inspector, KindGlyph } from "./Inspector.tsx";
import { MoveDialog } from "./MoveDialog.tsx";
import { OrganizeQueue } from "./OrganizeQueue.tsx";
import { UploadView } from "./UploadView.tsx";
import { mergeUpdatedItems, resolveInspectorNav, type InspectorPin } from "./inspectorSession.ts";

function queryFromUrl(): ItemQuery {
  const p = new URLSearchParams(window.location.search);
  const v = p.get("view");
  const view: ViewMode =
    v === "inbox" || v === "upload" || v === "projects" || v === "packs" || v === "ideas" || v === "favorites"
      ? v
      : "library";
  const rawTypes = p.getAll("types").flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  const rd = p.get("recent_days") ?? "";
  return {
    view,
    q: p.get("q") ?? "",
    kind: p.get("kind") ?? "",
    app: p.get("app") ?? "",
    tag: p.get("tag") ?? "",
    ext: p.get("ext") ?? "",
    types: Array.from(new Set(rawTypes)),
    recent_days: rd === "7" || rd === "30" || rd === "90" ? rd : "",
    favorite: p.get("favorite") === "true",
    review: p.get("review") ?? "",
    availability: p.get("availability") ?? "",
    group_id: p.get("group") ?? "",
    duplicates: p.get("duplicates") === "true",
    sort: p.get("sort") ?? "newest",
  };
}

function writeQueryToUrl(q: ItemQuery) {
  const p = new URLSearchParams();
  if (q.view !== "library") p.set("view", q.view);
  if (q.q.trim()) p.set("q", q.q.trim());
  if (q.kind) p.set("kind", q.kind);
  if (q.app) p.set("app", q.app);
  if (q.tag) p.set("tag", q.tag);
  if (q.ext) p.set("ext", q.ext);
  if (q.types.length > 0) p.set("types", q.types.join(","));
  if (q.recent_days) p.set("recent_days", q.recent_days);
  if (q.favorite) p.set("favorite", "true");
  if (q.review) p.set("review", q.review);
  if (q.availability) p.set("availability", q.availability);
  if (q.group_id) p.set("group", q.group_id);
  if (q.duplicates) p.set("duplicates", "true");
  if (q.sort && q.sort !== "newest") p.set("sort", q.sort);
  const str = p.toString();
  const next = str ? `${window.location.pathname}?${str}` : window.location.pathname;
  window.history.replaceState(null, "", next);
}

const NAV_ITEMS: { id: ViewMode; label: string; icon: typeof FolderOpen }[] = [
  { id: "library", label: "Library", icon: FolderOpen },
  { id: "inbox", label: "Inbox", icon: Inbox },
  { id: "projects", label: "Projects", icon: FolderKanban },
  { id: "packs", label: "Packs", icon: Package },
  { id: "ideas", label: "Ideas", icon: Lightbulb },
];

export default function App() {
  const [query, setQuery] = useState<ItemQuery>(() => queryFromUrl());
  const [searchInput, setSearchInput] = useState(() => queryFromUrl().q);
  const [appState, setAppState] = useState<AppState | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [buckets, setBuckets] = useState<BucketCount[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [pinnedSession, setPinnedSession] = useState<InspectorPin | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [viewLayout, setViewLayout] = useState<"grid" | "list">("grid");
  const [thumbSize, setThumbSize] = useState(200);
  const [bulkTagInput, setBulkTagInput] = useState("");
  const [newCollectionName, setNewCollectionName] = useState("");
  const [showNewCollection, setShowNewCollection] = useState(false);
  const [restoreStatus, setRestoreStatus] = useState<string | null>(null);
  const [backupsInfo, setBackupsInfo] = useState<BackupsResponse | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [inboxTab, setInboxTab] = useState<"triage" | "organize">("triage");
  const [orgSuggestions, setOrgSuggestions] = useState<OrganizeSuggestion[]>([]);
  const [orgLoading, setOrgLoading] = useState(false);
  const [orgSkippedCount, setOrgSkippedCount] = useState(0);
  const [orgBusyId, setOrgBusyId] = useState<string | null>(null);
  const [moveTarget, setMoveTarget] = useState<{ items: Item[]; initialFolder?: string } | null>(null);
  const [moveFolders, setMoveFolders] = useState<FolderInfo[]>([]);
  const [groupMovePrompt, setGroupMovePrompt] = useState<{
    folder: string;
    itemIds: string[];
    groupName: string;
  } | null>(null);
  const [fileOps, setFileOps] = useState<FileOp[]>([]);
  const [undoBusyId, setUndoBusyId] = useState<string | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);

  const navItems = useMemo(() => {
    if (!appState?.write_enabled) return NAV_ITEMS;
    return [
      NAV_ITEMS[0],
      NAV_ITEMS[1],
      { id: "upload" as ViewMode, label: "Upload", icon: UploadCloud },
      ...NAV_ITEMS.slice(2),
    ];
  }, [appState?.write_enabled]);

  const searchRef = useRef<HTMLInputElement>(null);
  const filterDialogRef = useRef<HTMLDialogElement>(null);
  const backupDialogRef = useRef<HTMLDialogElement>(null);
  const slashGuardRef = useRef(0);
  const dirtyWhileInspectingRef = useRef(false);

  const refreshOrganize = useCallback(async () => {
    setOrgLoading(true);
    try {
      const res = await fetchOrganizeSuggestions();
      setOrgSuggestions(res.suggestions);
      setOrgSkippedCount(res.skipped_count);
    } catch {
      setOrgSuggestions([]);
    } finally {
      setOrgLoading(false);
    }
  }, []);

  useEffect(() => {
    if (query.view === "inbox" && appState?.write_enabled) {
      void refreshOrganize();
    }
  }, [query.view, appState?.write_enabled, refreshOrganize]);

  const loadData = useCallback(async (q: ItemQuery, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const [st, res] = await Promise.all([fetchState(), fetchItems(q)]);
      setAppState(st);
      setItems(res.items);
      setBuckets(res.buckets);
      setTotal(res.total);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load catalog");
    } finally {
      setLoading(false);
    }
  }, []);

  // Debounce search text into query
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery((prev) => {
        if (prev.q === searchInput) return prev;
        const hadQ = prev.q.trim().length > 0;
        const hasQ = searchInput.trim().length > 0;
        let sort = prev.sort;
        if (!hadQ && hasQ && sort === "newest") sort = "relevance";
        if (hadQ && !hasQ && sort === "relevance") sort = "newest";
        return { ...prev, q: searchInput, sort };
      });
    }, 160);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    setPinnedSession(null);
    dirtyWhileInspectingRef.current = false;
    writeQueryToUrl(query);
    void loadData(query);
  }, [query, loadData]);

  // Poll while a background scan is active
  useEffect(() => {
    if (!appState?.scanning) return;
    const id = setInterval(() => {
      void loadData(query, true);
    }, 900);
    return () => clearInterval(id);
  }, [appState?.scanning, query, loadData]);

  const { activeItem, prevId, nextId, anchorIndex } = useMemo(
    () =>
      resolveInspectorNav(
        items,
        inspectorOpen && selectedIds.length === 1 ? selectedIds[0] : null,
        pinnedSession
      ),
    [items, inspectorOpen, selectedIds, pinnedSession]
  );

  const flushDirtyRefresh = useCallback(() => {
    if (!dirtyWhileInspectingRef.current) return;
    dirtyWhileInspectingRef.current = false;
    void loadData(query, true);
  }, [query, loadData]);

  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
    setSelectedIds([]);
    setPinnedSession(null);
    flushDirtyRefresh();
  }, [flushDirtyRefresh]);

  const navigateToItem = useCallback(
    (id: string) => {
      setPinnedSession(null);
      setSelectedIds([id]);
      setInspectorOpen(true);
      flushDirtyRefresh();
    },
    [flushDirtyRefresh]
  );

  const goPrev = useCallback(() => {
    if (prevId) navigateToItem(prevId);
  }, [prevId, navigateToItem]);

  const goNext = useCallback(() => {
    if (nextId) navigateToItem(nextId);
  }, [nextId, navigateToItem]);

  const pinInspectedItem = useCallback(
    (updated: Item, allUpdated: Item[] = [updated]) => {
      setItems((prev) => mergeUpdatedItems(prev, allUpdated));
      setPinnedSession({ item: updated, anchorIndex });
      dirtyWhileInspectingRef.current = true;
    },
    [anchorIndex]
  );

  const handlePatch = useCallback(
    async (payload: PatchPayload) => {
      try {
        const res = await patchItems(payload);
        if (inspectorOpen && activeItem && payload.ids.includes(activeItem.id)) {
          const updated = res.items.find((it) => it.id === activeItem.id) ?? activeItem;
          pinInspectedItem(updated, res.items);
        } else {
          await loadData(query, true);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to save changes");
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, query, loadData]
  );

  const handleToggleFavorite = useCallback(
    async (item: Item) => {
      const next = !item.favorite;
      setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, favorite: next } : it)));
      try {
        const updated = await setItemFavorite(item.id, next);
        if (inspectorOpen && activeItem?.id === item.id) {
          pinInspectedItem(updated);
        } else {
          await loadData(query, true);
        }
      } catch (e) {
        setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, favorite: item.favorite } : it)));
        setError(e instanceof Error ? e.message : "Failed to update favorite");
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, query, loadData]
  );

  const handleScan = useCallback(
    async (retryFailed = false) => {
      try {
        await triggerScan(retryFailed);
        await loadData(query, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to start scan");
      }
    },
    [query, loadData]
  );

  const handleCreateGroup = useCallback(
    async (type: GroupType, name: string, status = "") => {
      try {
        await createGroup({ type, name, status });
        await loadData(query, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to create group");
      }
    },
    [query, loadData]
  );

  const handlePatchGroup = useCallback(
    async (groupId: string, patch: { status?: string; notes?: string }) => {
      try {
        await patchGroup(groupId, patch);
        await loadData(query, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to update group");
      }
    },
    [query, loadData]
  );

  const handleDeleteGroup = useCallback(
    async (groupId: string) => {
      try {
        await deleteGroup(groupId);
        setQuery((p) => (p.group_id === groupId ? { ...p, group_id: "" } : p));
        await loadData(query, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to delete group");
      }
    },
    [query, loadData]
  );

  const handleAddGroupItems = useCallback(
    async (groupId: string, itemIds: string[], role = "") => {
      try {
        const groupRes = await addGroupItems(groupId, itemIds, role);
        if (groupRes.suggested_move && groupRes.suggested_move.item_ids.length > 0) {
          setGroupMovePrompt({
            folder: groupRes.suggested_move.folder,
            itemIds: groupRes.suggested_move.item_ids,
            groupName: groupRes.name,
          });
        }
        if (inspectorOpen && activeItem && itemIds.includes(activeItem.id)) {
          const updated = await fetchItem(activeItem.id);
          pinInspectedItem(updated);
        } else {
          await loadData(query, true);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to add to group");
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, query, loadData]
  );

  const openMoveDialog = useCallback(async (targets: Item[], initialFolder = "") => {
    setMoveTarget({ items: targets, initialFolder });
    try {
      const res = await fetchFolders();
      setMoveFolders(res.folders);
    } catch {
      setMoveFolders([]);
    }
  }, []);

  const handleMoveSuccess = useCallback(
    async (movedItems: Item[]) => {
      if (inspectorOpen && activeItem) {
        const updated = movedItems.find((m) => m.id === activeItem.id);
        if (updated) {
          pinInspectedItem(updated, movedItems);
        }
      }
      await loadData(query, true);
      if (query.view === "inbox" && appState?.write_enabled) {
        void refreshOrganize();
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, loadData, query, appState?.write_enabled, refreshOrganize]
  );

  const handleApproveOrganize = useCallback(
    async (sug: OrganizeSuggestion) => {
      if (!sug.suggested_folder) return;
      setOrgBusyId(sug.item.id);
      try {
        await moveItems([sug.item.id], sug.suggested_folder);
        if (sug.suggested_tags.length > 0) {
          await patchItems({ ids: [sug.item.id], add_tags: sug.suggested_tags });
        }
        await Promise.all([refreshOrganize(), loadData(query, true)]);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to move suggested item");
      } finally {
        setOrgBusyId(null);
      }
    },
    [refreshOrganize, loadData, query]
  );

  const handleSkipOrganize = useCallback(
    async (sug: OrganizeSuggestion) => {
      setOrgBusyId(sug.item.id);
      try {
        await skipOrganizeSuggestion(sug.item.id);
        await refreshOrganize();
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to skip item");
      } finally {
        setOrgBusyId(null);
      }
    },
    [refreshOrganize]
  );

  const handleResetSkippedOrganize = useCallback(async () => {
    try {
      await skipOrganizeSuggestion(null, true);
      await refreshOrganize();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to reset skipped suggestions");
    }
  }, [refreshOrganize]);

  const handleUndoOp = useCallback(
    async (opId: string) => {
      setUndoBusyId(opId);
      setActivityError(null);
      try {
        const res = await undoFileOp(opId);
        const opsRes = await fetchFileOps(40);
        setFileOps(opsRes.ops);
        if (res.item && inspectorOpen && activeItem?.id === res.item.id) {
          pinInspectedItem(res.item);
        }
        await loadData(query, true);
        if (query.view === "inbox" && appState?.write_enabled) {
          void refreshOrganize();
        }
      } catch (e) {
        setActivityError(e instanceof Error ? e.message : "Undo failed");
      } finally {
        setUndoBusyId(null);
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, loadData, query, appState?.write_enabled, refreshOrganize]
  );

  const handleRemoveGroupItems = useCallback(
    async (groupId: string, itemIds: string[]) => {
      try {
        await removeGroupItems(groupId, itemIds);
        if (inspectorOpen && activeItem && itemIds.includes(activeItem.id)) {
          const updated = await fetchItem(activeItem.id);
          pinInspectedItem(updated);
        } else {
          await loadData(query, true);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to remove from group");
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, query, loadData]
  );

  const handleReconcile = useCallback(
    async (itemId: string, targetId: string | null) => {
      try {
        await reconcileItem(itemId, targetId);
        if (inspectorOpen && activeItem?.id === itemId && targetId === null) {
          const updated = await fetchItem(itemId);
          pinInspectedItem(updated);
        } else {
          await loadData(query, true);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to reconcile item");
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, query, loadData]
  );

  const handleForget = useCallback(
    async (ids: string[]) => {
      try {
        await forgetItems(ids);
        if (activeItem && ids.includes(activeItem.id)) {
          setPinnedSession(null);
          dirtyWhileInspectingRef.current = false;
        }
        setSelectedIds((prev) => prev.filter((id) => !ids.includes(id)));
        await loadData(query, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to forget item");
      }
    },
    [activeItem, query, loadData]
  );

  const handleConfirmMissing = useCallback(
    async (rootId: number) => {
      try {
        await confirmMissing(rootId);
        await loadData(query, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to confirm scan");
      }
    },
    [query, loadData]
  );

  const openGroup = useCallback((groupId: string) => {
    setSelectedIds([]);
    setQuery((p) => ({ ...p, group_id: groupId }));
  }, []);

  const loadMore = useCallback(async () => {
    try {
      const res = await fetchItems(query, 200, items.length);
      setItems((prev) => [...prev, ...res.items]);
      setTotal(res.total);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load more items");
    }
  }, [query, items.length]);

  // Keyboard shortcuts
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const inField =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

      if (e.key === "/" && !inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        slashGuardRef.current = Date.now();
        searchRef.current?.focus();
        return;
      }
      if (inField) return;

      if (e.key === "Escape") {
        closeInspector();
        setSelectMode(false);
        return;
      }

      if ((e.key === "j" || e.key === "ArrowRight" || e.key === "k" || e.key === "ArrowLeft") && (items.length > 0 || activeItem)) {
        e.preventDefault();
        const forward = e.key === "j" || e.key === "ArrowRight";
        if (inspectorOpen && activeItem) {
          const targetId = forward ? nextId : prevId;
          if (targetId) navigateToItem(targetId);
          return;
        }
        if (items.length === 0) return;
        const idx = selectedIds.length === 1 ? items.findIndex((i) => i.id === selectedIds[0]) : -1;
        const nextIdx =
          idx === -1
            ? forward
              ? 0
              : items.length - 1
            : Math.max(0, Math.min(items.length - 1, idx + (forward ? 1 : -1)));
        navigateToItem(items[nextIdx].id);
        return;
      }

      if (selectedIds.length > 0 && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        void handlePatch({ ids: selectedIds, review: "reviewed" });
      } else if (selectedIds.length > 0 && (e.key === "d" || e.key === "D")) {
        e.preventDefault();
        void handlePatch({ ids: selectedIds, review: "deferred" });
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, selectedIds, inspectorOpen, activeItem, prevId, nextId, closeInspector, navigateToItem, handlePatch]);

  function selectTile(id: string, toggle: boolean) {
    if (toggle || selectMode) {
      setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    } else {
      const switchingAway = activeItem !== null && activeItem.id !== id;
      setPinnedSession(null);
      setSelectedIds([id]);
      setInspectorOpen(true);
      if (switchingAway) flushDirtyRefresh();
    }
  }

  function clearFilters() {
    setSearchInput("");
    setQuery((prev) => ({
      view: prev.view,
      q: "",
      kind: "",
      app: "",
      tag: "",
      ext: "",
      types: [],
      recent_days: "",
      favorite: false,
      review: "",
      availability: "",
      group_id: prev.group_id,
      duplicates: false,
      sort: "newest",
    }));
  }

  const secondaryFilters = [
    query.kind && { key: "kind", label: `Kind: ${query.kind}` },
    query.app && { key: "app", label: `App: ${query.app}` },
    query.tag && { key: "tag", label: `Tag: ${query.tag}` },
    query.ext && { key: "ext", label: `Ext: ${query.ext}` },
    query.review && { key: "review", label: `Review: ${query.review}` },
    query.availability && { key: "availability", label: `Availability: ${query.availability}` },
    query.duplicates && { key: "duplicates", label: "Duplicates only" },
  ].filter(Boolean) as { key: keyof ItemQuery; val?: string; label: string }[];

  const hasAnyFilter =
    query.q.trim().length > 0 ||
    query.types.length > 0 ||
    Boolean(query.recent_days) ||
    query.favorite ||
    secondaryFilters.length > 0;

  const visibleBuckets = useMemo(() => {
    const base = appState?.facets.buckets ?? buckets;
    const liveMap = new Map(buckets.map((b) => [b.id, b.count]));
    return base
      .filter((b) => b.count > 0 || (liveMap.get(b.id) ?? 0) > 0 || query.types.includes(b.id))
      .map((b) => ({
        ...b,
        count: liveMap.has(b.id) ? liveMap.get(b.id)! : b.count,
      }));
  }, [appState?.facets.buckets, buckets, query.types]);

  const hasFixtureRoot = appState?.roots.some((r) => r.is_fixture) ?? false;
  const unavailableRoots = appState?.roots.filter((r) => r.status === "unavailable") ?? [];
  const attentionRoots = appState?.roots.filter((r) => r.status === "needs_attention") ?? [];
  const allTagNames = appState?.facets.tags.map((t) => t.name) ?? [];

  const filterSelects = (
    <>
      <select
        aria-label="Filter by kind"
        value={query.kind}
        onChange={(e) => setQuery((p) => ({ ...p, kind: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        <option value="">All kinds</option>
        {(appState?.facets.kinds ?? []).map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter by app"
        value={query.app}
        onChange={(e) => setQuery((p) => ({ ...p, app: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        <option value="">All apps</option>
        {(appState?.facets.apps ?? []).map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter by tag"
        value={query.tag}
        onChange={(e) => setQuery((p) => ({ ...p, tag: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        <option value="">All tags</option>
        {(appState?.facets.tags ?? []).map((t) => (
          <option key={t.name} value={t.name}>
            {t.name} ({t.count})
          </option>
        ))}
      </select>
      <select
        aria-label="Filter by file type"
        value={query.ext}
        onChange={(e) => setQuery((p) => ({ ...p, ext: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        <option value="">All types</option>
        {(appState?.facets.exts ?? []).map((ext) => (
          <option key={ext} value={ext}>
            .{ext}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter by review state"
        value={query.review}
        onChange={(e) => setQuery((p) => ({ ...p, review: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        <option value="">Any review</option>
        <option value="unreviewed">Unreviewed</option>
        <option value="reviewed">Reviewed</option>
        <option value="deferred">Deferred</option>
      </select>
      <select
        aria-label="Filter by availability"
        value={query.availability}
        onChange={(e) => setQuery((p) => ({ ...p, availability: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        <option value="">All availability</option>
        <option value="present">Present</option>
        <option value="missing">Missing</option>
        <option value="inaccessible">Inaccessible</option>
      </select>
      <select
        aria-label="Sort items"
        value={query.q.trim() ? query.sort : query.sort === "relevance" ? "newest" : query.sort}
        onChange={(e) => setQuery((p) => ({ ...p, sort: e.target.value }))}
        className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500"
      >
        {query.q.trim() && <option value="relevance">Relevance</option>}
        <option value="newest">Newest</option>
        <option value="name">Name</option>
        <option value="size">Size</option>
      </select>
    </>
  );

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-zinc-950 text-zinc-100">
      {/* Mobile drawer backdrop (<768px) */}
      {mobileNavOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 bg-black/60"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Slide-out drawer (<768px), tablet icon rail (768-1023px), desktop sidebar (>=1024px) */}
      <aside
        aria-label="Library navigation"
        className={`fixed inset-y-0 left-0 z-50 w-72 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] flex flex-col border-r border-zinc-800 bg-zinc-950 transition-transform duration-200 md:static md:translate-x-0 md:pt-0 md:pb-0 md:pl-0 md:w-16 lg:w-56 shrink-0 ${
          mobileNavOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0"
        }`}
      >
        <div className="flex items-center justify-between md:justify-center lg:justify-between px-4 md:px-3 lg:px-4 h-14 border-b border-zinc-800/80">
          <div className="flex items-center gap-2.5">
            <img src="/icon.svg" alt="" className="w-6 h-6 shrink-0" />
            <span className="md:hidden lg:inline font-semibold tracking-tight text-sm">Stash</span>
          </div>
          <div className="flex items-center gap-2">
            {hasFixtureRoot && (
              <span className="md:hidden lg:inline-flex items-center rounded bg-amber-500/15 border border-amber-500/30 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                Fixture library
              </span>
            )}
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              aria-label="Close menu"
              className="md:hidden flex items-center justify-center w-11 h-11 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <nav aria-label="Primary" className="flex-1 p-2 space-y-1 overflow-y-auto">
          {navItems.map(({ id, label, icon: Icon }) => {
            const active = query.view === id && !query.group_id;
            const count =
              id === "inbox"
                ? appState?.counts.inbox
                : id === "ideas"
                  ? appState?.counts.ideas
                  : id === "projects"
                    ? appState?.groups.filter((g) => g.type === "project").length
                    : id === "packs"
                      ? appState?.groups.filter((g) => g.type === "pack").length
                      : appState?.counts.total;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setSelectedIds([]);
                  setQuery((p) => ({ ...p, view: id, group_id: "" }));
                  setMobileNavOpen(false);
                }}
                title={label}
                aria-current={active ? "page" : undefined}
                className={`w-full min-h-[44px] md:min-h-0 flex items-center justify-between md:justify-center lg:justify-between rounded-lg px-2.5 py-2 text-sm transition-colors ${
                  active
                    ? "bg-zinc-800/90 text-zinc-100 font-medium"
                    : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className={`w-4 h-4 shrink-0 ${active ? "text-amber-400" : ""}`} />
                  <span className="md:hidden lg:inline">{label}</span>
                </span>
                {typeof count === "number" && (
                  <span
                    className={`md:hidden lg:inline text-[11px] tabular-nums ${
                      id === "inbox" && count > 0
                        ? "rounded-full bg-amber-500/20 text-amber-300 px-1.5 py-0.5"
                        : "text-zinc-500"
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => {
              setSelectedIds([]);
              setQuery((p) => ({ ...p, view: "favorites", group_id: "" }));
              setMobileNavOpen(false);
            }}
            title="Favorites"
            aria-current={query.view === "favorites" && !query.group_id ? "page" : undefined}
            className={`w-full min-h-[44px] md:min-h-0 flex items-center justify-between md:justify-center lg:justify-between rounded-lg px-2.5 py-2 text-sm transition-colors ${
              query.view === "favorites" && !query.group_id
                ? "bg-zinc-800/90 text-zinc-100 font-medium"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <Star className={`w-4 h-4 shrink-0 ${query.view === "favorites" ? "text-amber-400" : ""}`} />
              <span className="md:hidden lg:inline">Favorites</span>
            </span>
            <span className="md:hidden lg:inline text-[11px] tabular-nums text-zinc-500">
              {appState?.counts.favorites ?? 0}
            </span>
          </button>

          {/* Collections */}
          <div className="md:hidden lg:block pt-4 px-2">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Collections</span>
              <button
                type="button"
                onClick={() => setShowNewCollection((v) => !v)}
                aria-label="New collection"
                className="flex items-center justify-center min-w-[36px] min-h-[36px] lg:min-w-0 lg:min-h-0 p-0.5 rounded text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
            {showNewCollection && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const clean = newCollectionName.trim();
                  if (!clean) return;
                  setNewCollectionName("");
                  setShowNewCollection(false);
                  void handleCreateGroup("collection", clean);
                }}
                className="flex gap-1 mb-1.5"
              >
                <input
                  value={newCollectionName}
                  onChange={(e) => setNewCollectionName(e.target.value)}
                  placeholder="Collection name..."
                  aria-label="New collection name"
                  autoFocus
                  className="flex-1 min-w-0 rounded bg-zinc-900 border border-zinc-700 px-2 py-1 text-xs text-zinc-100 placeholder:text-zinc-500"
                />
              </form>
            )}
            <div className="space-y-0.5">
              {(appState?.groups ?? [])
                .filter((g) => g.type === "collection")
                .map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      setQuery((p) => ({ ...p, view: "library", group_id: p.group_id === c.id ? "" : c.id }));
                      setMobileNavOpen(false);
                    }}
                    className={`w-full min-h-[40px] lg:min-h-0 flex items-center justify-between rounded px-2 py-1 text-xs transition-colors ${
                      query.group_id === c.id
                        ? "bg-amber-500/15 text-amber-300"
                        : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
                    }`}
                  >
                    <span className="flex items-center gap-1.5 truncate">
                      <Layers className="w-3 h-3 shrink-0" />
                      <span className="truncate">{c.name}</span>
                    </span>
                    <span className="text-[11px] text-zinc-500 tabular-nums">{c.item_count}</span>
                  </button>
                ))}
              {(appState?.groups ?? []).filter((g) => g.type === "collection").length === 0 && !showNewCollection && (
                <p className="text-[11px] text-zinc-600 px-2 py-0.5">Click + to create one</p>
              )}
            </div>
          </div>

          {(appState?.facets.tags.length ?? 0) > 0 && (
            <div className="md:hidden lg:block pt-4 px-2">
              <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-1.5">Top tags</div>
              <div className="space-y-0.5">
                {appState!.facets.tags.slice(0, 8).map((t) => (
                  <button
                    key={t.name}
                    type="button"
                    onClick={() => {
                      setQuery((p) => ({ ...p, tag: p.tag === t.name ? "" : t.name }));
                      setMobileNavOpen(false);
                    }}
                    className={`w-full min-h-[40px] lg:min-h-0 flex items-center justify-between rounded px-2 py-1 text-xs transition-colors ${
                      query.tag === t.name
                        ? "bg-amber-500/15 text-amber-300"
                        : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
                    }`}
                  >
                    <span className="truncate">#{t.name}</span>
                    <span className="text-[11px] text-zinc-500 tabular-nums">{t.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </nav>

        <div className="p-2 lg:p-3 border-t border-zinc-800/80 space-y-2">
          <div className="md:hidden lg:block space-y-1">
            {(appState?.roots ?? []).map((r) => (
              <div key={r.id} className="flex items-center justify-between text-xs text-zinc-400">
                <span className="flex items-center gap-1.5 truncate">
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      r.status === "ok"
                        ? "bg-emerald-500"
                        : r.status === "scanning"
                          ? "bg-amber-400 animate-pulse"
                          : "bg-red-500"
                    }`}
                  />
                  <span className="truncate">{r.name}</span>
                </span>
                <span className="text-[11px] text-zinc-500 tabular-nums">{r.item_count}</span>
              </div>
            ))}
            {appState?.last_scheduled_scan_finished && (
              <p className="text-[11px] leading-snug text-zinc-500 pt-1">
                {(() => {
                  const t = new Date(appState.last_scheduled_scan_finished * 1000).toLocaleString([], {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  const c = appState.last_scheduled_scan_counts;
                  if (appState.last_scheduled_scan_status === "skipped") {
                    return `Last auto-scan: ${t}, skipped (scan running)`;
                  }
                  return `Last auto-scan: ${t}, ${c?.added ?? 0} new, ${c?.changed ?? 0} changed, ${c?.removed ?? 0} removed`;
                })()}
              </p>
            )}
          </div>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => void handleScan()}
              disabled={appState?.scanning}
              aria-label="Rescan libraries"
              className="flex-1 min-h-[44px] md:min-h-0 flex items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${appState?.scanning ? "animate-spin text-amber-400" : ""}`} />
              <span className="md:hidden lg:inline">{appState?.scanning ? "Scanning..." : "Rescan"}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setRestoreStatus(null);
                setActivityError(null);
                setMobileNavOpen(false);
                backupDialogRef.current?.showModal();
                void fetchBackups().then(setBackupsInfo).catch(() => {});
                if (appState?.write_enabled) {
                  void fetchFileOps(40).then((r) => setFileOps(r.ops)).catch(() => {});
                }
              }}
              aria-label="Backup and library tools"
              title="Backup, activity & integrity"
              className="md:hidden lg:flex min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-0 flex items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-300 hover:bg-zinc-800"
            >
              <Database className="w-3.5 h-3.5" />
            </button>
          </div>
          {(appState?.counts.failed_previews ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => {
                setMobileNavOpen(false);
                void handleScan(true);
              }}
              disabled={appState?.scanning}
              aria-label="Retry failed previews"
              className="md:hidden lg:flex w-full min-h-[44px] lg:min-h-0 flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
            >
              <RefreshCw className="w-3 h-3" />
              Retry {appState!.counts.failed_previews} failed previews
            </button>
          )}
        </div>
      </aside>

      {/* Main workspace column */}
      <div className="flex-1 flex flex-col min-w-0 overflow-x-hidden">
        {/* Sticky top toolbar with safe-area padding */}
        <header className="sticky top-0 z-20 shrink-0 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur pt-[max(0.625rem,env(safe-area-inset-top))] pb-2.5 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] md:px-4 md:pt-2.5 space-y-2">
          <div className="flex items-center gap-1.5 md:gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open menu"
              className="md:hidden shrink-0 flex items-center justify-center w-11 h-11 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-200"
            >
              <Menu className="w-4 h-4" />
            </button>

            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchRef}
                type="search"
                value={searchInput}
                onChange={(e) => {
                  let val = e.target.value;
                  if (Date.now() - slashGuardRef.current < 150 && val.startsWith("/")) {
                    val = val.slice(1);
                  }
                  slashGuardRef.current = 0;
                  setSearchInput(val);
                }}
                placeholder="Search..."
                aria-label="Search assets"
                className="w-full h-11 md:h-9 rounded-lg bg-zinc-900 border border-zinc-800 pl-9 pr-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
              />
            </div>

            <button
              type="button"
              onClick={() => filterDialogRef.current?.showModal()}
              aria-label="Open filters"
              className="md:hidden shrink-0 flex items-center justify-center w-11 h-11 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-200"
            >
              <SlidersHorizontal className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => {
                setSelectMode((v) => !v);
                if (selectMode) setSelectedIds([]);
              }}
              aria-pressed={selectMode}
              title="Toggle multi-select"
              className={`shrink-0 flex items-center justify-center gap-1.5 rounded-lg border min-w-[44px] h-11 px-2.5 md:min-w-0 md:h-9 text-xs font-medium ${
                selectMode
                  ? "border-amber-500 bg-amber-500/15 text-amber-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
              }`}
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Select</span>
            </button>

            <div className="hidden md:flex items-center gap-2 shrink-0">
              <input
                type="range"
                aria-label="Thumbnail size"
                min={130}
                max={320}
                step={10}
                value={thumbSize}
                onChange={(e) => setThumbSize(Number(e.target.value))}
                className="w-24 accent-amber-500"
              />
              <div className="flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5">
                <button
                  type="button"
                  onClick={() => setViewLayout("grid")}
                  aria-label="Grid view"
                  aria-pressed={viewLayout === "grid"}
                  className={`p-1.5 rounded ${viewLayout === "grid" ? "bg-zinc-800 text-amber-400" : "text-zinc-400"}`}
                >
                  <Grid2x2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewLayout("list")}
                  aria-label="List view"
                  aria-pressed={viewLayout === "list"}
                  className={`p-1.5 rounded ${viewLayout === "list" ? "bg-zinc-800 text-amber-400" : "text-zinc-400"}`}
                >
                  <LayoutList className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleScan()}
              disabled={appState?.scanning}
              aria-label="Rescan"
              className="md:hidden shrink-0 flex items-center justify-center w-11 h-11 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-200 disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${appState?.scanning ? "animate-spin text-amber-400" : ""}`} />
            </button>

            <button
              type="button"
              onClick={() => {
                if (inspectorOpen) closeInspector();
                else setInspectorOpen(true);
              }}
              aria-label="Toggle inspector"
              aria-pressed={inspectorOpen}
              className="hidden md:flex shrink-0 items-center justify-center w-9 h-9 rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
            >
              <PanelRight className="w-4 h-4" />
            </button>
          </div>

          {/* Horizontally scrollable quick filter bar (44px touch targets on phone, compact on desktop) */}
          {query.view !== "upload" && (
            <div
              role="region"
              aria-label="Filter chips"
              className="flex w-full min-w-0 items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              <button
                type="button"
                onClick={() => setQuery((p) => ({ ...p, favorite: !p.favorite }))}
                aria-pressed={query.favorite}
                className={`min-h-[44px] md:min-h-8 shrink-0 inline-flex items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                  query.favorite
                    ? "border-rose-500/60 bg-rose-500/15 text-rose-200"
                    : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <Heart className={`w-3.5 h-3.5 ${query.favorite ? "fill-rose-400 text-rose-400" : ""}`} />
                <span>Favorites</span>
                <span className="tabular-nums text-[11px] opacity-75">{appState?.counts.favorites ?? 0}</span>
              </button>

              <select
                aria-label="Filter by recent"
                value={query.recent_days}
                onChange={(e) => setQuery((p) => ({ ...p, recent_days: e.target.value }))}
                className={`min-h-[44px] md:min-h-8 shrink-0 rounded-full border px-3 text-xs font-medium focus:outline-none focus:border-amber-500 ${
                  query.recent_days
                    ? "border-amber-500 bg-amber-500/15 text-amber-200"
                    : "border-zinc-800 bg-zinc-900 text-zinc-300"
                }`}
              >
                <option value="">Recent</option>
                <option value="7">Recent: 7d</option>
                <option value="30">Recent: 30d</option>
                <option value="90">Recent: 90d</option>
              </select>

              {visibleBuckets.map((b) => {
                const active = query.types.includes(b.id);
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() =>
                      setQuery((p) => ({
                        ...p,
                        types: active ? p.types.filter((t) => t !== b.id) : [...p.types, b.id],
                      }))
                    }
                    aria-pressed={active}
                    className={`min-h-[44px] md:min-h-8 shrink-0 inline-flex items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                      active
                        ? "border-amber-500 bg-amber-500/15 text-amber-200"
                        : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                    }`}
                  >
                    <span>{b.label}</span>
                    <span className="tabular-nums text-[11px] opacity-75">{b.count}</span>
                  </button>
                );
              })}

              <select
                aria-label="Sort results"
                value={query.q.trim() ? query.sort : query.sort === "relevance" ? "newest" : query.sort}
                onChange={(e) => setQuery((p) => ({ ...p, sort: e.target.value }))}
                className="min-h-[44px] md:min-h-8 shrink-0 rounded-full border border-zinc-800 bg-zinc-900 px-3 text-xs font-medium text-zinc-200 focus:outline-none focus:border-amber-500"
              >
                {query.q.trim() && <option value="relevance">Sort: Relevance</option>}
                <option value="newest">Sort: Newest</option>
                <option value="name">Sort: Name</option>
                <option value="size">Sort: Size</option>
              </select>

              {hasAnyFilter && (
                <button
                  type="button"
                  onClick={clearFilters}
                  aria-label="Clear all filters"
                  className="min-h-[44px] md:min-h-8 shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-3 text-xs font-medium text-amber-200 hover:bg-amber-500/25"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          )}

          {/* Desktop/tablet secondary filter bar */}
          {query.view !== "upload" && (
            <div className="hidden md:flex flex-wrap items-center gap-2">
              {filterSelects}
              {(appState?.counts.duplicates ?? 0) > 0 && (
                <button
                  type="button"
                  onClick={() => setQuery((p) => ({ ...p, duplicates: !p.duplicates }))}
                  aria-pressed={query.duplicates}
                  className={`rounded-md border px-2.5 py-1.5 text-xs transition-colors ${
                    query.duplicates
                      ? "border-amber-500 bg-amber-500/15 text-amber-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                  }`}
                >
                  Duplicates ({appState!.counts.duplicates})
                </button>
              )}
              <span className="ml-auto text-xs text-zinc-500 tabular-nums">
                {total} {total === 1 ? "item" : "items"}
              </span>
            </div>
          )}

          {/* Secondary active filter pills (kind/app/tag/ext/review/availability/duplicates) */}
          {query.view !== "upload" && secondaryFilters.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {secondaryFilters.map((f) => (
                <button
                  key={String(f.key)}
                  type="button"
                  onClick={() =>
                    setQuery((p) =>
                      f.key === "duplicates" ? { ...p, duplicates: false } : { ...p, [f.key]: "" }
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs text-zinc-200 hover:bg-zinc-700"
                >
                  {f.label}
                  <X className="w-3 h-3 text-zinc-400" />
                </button>
              ))}
              <button type="button" onClick={clearFilters} className="text-xs text-amber-400 hover:underline ml-1">
                Clear all
              </button>
            </div>
          )}
        </header>

        {/* Status banners */}
        {unavailableRoots.length > 0 && (
          <div className="flex items-center gap-2 bg-amber-500/10 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-200">
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
            <span>
              Library unavailable: <strong>{unavailableRoots.map((r) => r.name).join(", ")}</strong>. Existing catalog
              metadata is preserved.
            </span>
          </div>
        )}
        {attentionRoots.map((r) => (
          <div
            key={r.id}
            className="flex flex-wrap items-center justify-between gap-2 bg-amber-500/15 border-b border-amber-500/40 px-4 py-2 text-xs text-amber-100"
          >
            <span className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
              <span>
                <strong>{r.name}:</strong> {r.scan_error || "Many files missing; confirm before marking missing."}
              </span>
            </span>
            <button
              type="button"
              onClick={() => void handleConfirmMissing(r.id)}
              className="rounded bg-amber-500 px-2.5 py-1 text-[11px] font-medium text-zinc-950 hover:bg-amber-400"
            >
              Confirm mark missing
            </button>
          </div>
        ))}
        {groupMovePrompt && (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-amber-500/10 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-100">
            <span>
              Most items in <strong>{groupMovePrompt.groupName}</strong> live in{" "}
              <code className="font-mono text-amber-300">{groupMovePrompt.folder || "Library root"}</code>. Move added{" "}
              {groupMovePrompt.itemIds.length === 1 ? "item" : `${groupMovePrompt.itemIds.length} items`} there too?
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const p = groupMovePrompt;
                  setGroupMovePrompt(null);
                  void moveItems(p.itemIds, p.folder)
                    .then((res) => handleMoveSuccess(res.items))
                    .catch((e) => setError(e instanceof Error ? e.message : "Failed to move"));
                }}
                className="min-h-[36px] rounded bg-amber-500 px-3 py-1 text-xs font-medium text-zinc-950 hover:bg-amber-400"
              >
                Move there
              </button>
              <button
                type="button"
                onClick={() => setGroupMovePrompt(null)}
                className="min-h-[36px] rounded bg-zinc-800 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-700"
              >
                Keep here
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="flex items-center justify-between bg-red-500/15 border-b border-red-500/30 px-4 py-2 text-xs text-red-200">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="text-red-300 hover:text-white">
              Dismiss
            </button>
          </div>
        )}

        {/* Main scrollable workspace */}
        <main className="flex-1 overflow-y-auto p-3 md:p-4 pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:pb-16">
          {query.view === "inbox" && !query.group_id && appState?.write_enabled && (
            <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-1 mb-3 gap-1">
              <button
                type="button"
                onClick={() => setInboxTab("triage")}
                className={`min-h-[40px] md:min-h-8 rounded-md px-3 text-xs font-medium transition-colors ${
                  inboxTab === "triage" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Review inbox ({appState.counts.inbox})
              </button>
              <button
                type="button"
                onClick={() => {
                  setInboxTab("organize");
                  void refreshOrganize();
                }}
                className={`min-h-[40px] md:min-h-8 rounded-md px-3 text-xs font-medium transition-colors ${
                  inboxTab === "organize" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Suggest a home ({orgSuggestions.length})
              </button>
            </div>
          )}

          {query.view === "upload" ? (
            appState?.write_enabled ? (
              <UploadView
                allTags={allTagNames}
                allGroups={appState.groups}
                maxUploadMb={appState.max_upload_mb}
                onUploaded={() => loadData(query, true)}
                onOpenItem={(it) => {
                  setQuery((p) => ({ ...p, view: "library", group_id: "" }));
                  setSelectedIds([it.id]);
                  setInspectorOpen(true);
                }}
              />
            ) : (
              <div className="py-16 text-center text-xs text-zinc-400">
                Uploads are disabled. Enable <code className="text-amber-300">[write]</code> in <code className="text-amber-300">stash.toml</code> to save files from the browser.
              </div>
            )
          ) : query.view === "inbox" && !query.group_id && appState?.write_enabled && inboxTab === "organize" ? (
            <OrganizeQueue
              suggestions={orgSuggestions}
              loading={orgLoading}
              skippedCount={orgSkippedCount}
              busyId={orgBusyId}
              onApprove={(sug) => void handleApproveOrganize(sug)}
              onChange={(sug) => void openMoveDialog([sug.item], sug.suggested_folder)}
              onSkip={(sug) => void handleSkipOrganize(sug)}
              onResetSkipped={() => void handleResetSkippedOrganize()}
              onInspect={(it) => {
                setPinnedSession(null);
                setSelectedIds([it.id]);
                setInspectorOpen(true);
              }}
            />
          ) : (query.view === "projects" || query.view === "packs") && !query.group_id ? (
            <GroupsDirectory
              type={query.view === "projects" ? "project" : "pack"}
              groups={appState?.groups ?? []}
              onOpenGroup={openGroup}
              onCreateGroup={handleCreateGroup}
            />
          ) : (
            <>
              {query.group_id && (() => {
                const activeGroup = (appState?.groups ?? []).find((g) => g.id === query.group_id);
                return activeGroup ? (
                  <GroupBanner
                    group={activeGroup}
                    onBack={() => setQuery((p) => ({ ...p, group_id: "" }))}
                    onUpdate={handlePatchGroup}
                    onDelete={handleDeleteGroup}
                  />
                ) : null;
              })()}

              {loading && items.length === 0 ? (
                <div
                  className="grid grid-cols-2 md:grid-cols-3 lg:[grid-template-columns:repeat(auto-fill,minmax(var(--thumb),1fr))] gap-2.5 md:gap-3"
                  style={{ ["--thumb" as string]: `${Math.max(140, thumbSize)}px` }}
                >
                  {Array.from({ length: 12 }).map((_, i) => (
                    <div key={i} className="rounded-lg bg-zinc-900 border border-zinc-800/80 aspect-[4/3] animate-pulse" />
                  ))}
                </div>
              ) : items.length === 0 ? (
                <div className="flex flex-col items-center justify-center text-center py-20 px-4">
                  <FolderOpen className="w-10 h-10 text-zinc-600 mb-3" />
                  <p className="text-sm font-medium text-zinc-200">
                    {hasAnyFilter
                      ? "No items match the current search or filters"
                      : query.group_id
                        ? "This group has no items yet"
                        : query.view === "inbox"
                          ? "Inbox is clear — everything has been reviewed"
                          : "No cataloged items yet"}
                  </p>
                  <p className="text-xs text-zinc-500 mt-1 max-w-sm">
                    {hasAnyFilter
                      ? "Try clearing a filter or broadening your search terms."
                      : query.group_id
                        ? "Add items from the Library using the Inspector or multi-select."
                        : query.view === "library"
                          ? "Click Rescan to index your configured library folders."
                          : "Switch back to Library to browse all indexed assets."}
                  </p>
                  {hasAnyFilter && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="mt-4 rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              ) : viewLayout === "grid" ? (
                <div
                  className="grid grid-cols-2 md:grid-cols-3 lg:[grid-template-columns:repeat(auto-fill,minmax(var(--thumb),1fr))] gap-2.5 md:gap-3"
                  style={{ ["--thumb" as string]: `${Math.max(140, thumbSize)}px` }}
                >
                  {items.map((item) => {
                    const selected = selectedIds.includes(item.id);
                    const imgUrl = previewImageUrl(item, "s");
                    return (
                      <div
                        key={item.id}
                        className={`asset-tile group relative rounded-lg overflow-hidden bg-zinc-900 border transition-colors ${
                          selected
                            ? "border-amber-500 ring-1 ring-amber-500"
                            : "border-zinc-800/90 hover:border-zinc-700"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={(e) => selectTile(item.id, e.metaKey || e.ctrlKey)}
                          className="w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                        >
                          <div className="relative aspect-[4/3] bg-zinc-800/55 flex items-center justify-center p-2 overflow-hidden">
                            {imgUrl ? (
                              <img
                                src={imgUrl}
                                alt={item.title}
                                loading="lazy"
                                className="max-w-full max-h-full object-contain"
                              />
                            ) : (
                              <div className="flex flex-col items-center gap-1.5 text-zinc-400">
                                <KindGlyph item={item} className="w-7 h-7" />
                                <span className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-300">
                                  {item.ext || "file"}
                                </span>
                              </div>
                            )}

                            {(selectMode || selected) && (
                              <span
                                className={`absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center border ${
                                  selected
                                    ? "bg-amber-500 border-amber-500 text-zinc-950"
                                    : "bg-zinc-950/70 border-zinc-500 text-transparent"
                                }`}
                              >
                                <Check className="w-3 h-3" strokeWidth={3} />
                              </span>
                            )}

                            {item.availability !== "present" && (
                              <span className="absolute bottom-1.5 left-1.5 rounded bg-amber-500/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-950 capitalize">
                                {item.availability}
                              </span>
                            )}
                            {item.availability === "present" && item.reconcile_candidates.length > 0 && (
                              <span className="absolute bottom-1.5 left-1.5 rounded bg-amber-500/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-950">
                                Possible move
                              </span>
                            )}
                          </div>

                          <div className="px-2.5 py-2 flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-medium text-zinc-200">{item.title}</span>
                            <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-mono uppercase text-zinc-400">
                              {item.ext || item.kind}
                            </span>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleToggleFavorite(item);
                          }}
                          aria-label={item.favorite ? `Remove ${item.title} from favorites` : `Favorite ${item.title}`}
                          aria-pressed={item.favorite}
                          className={`absolute top-1 left-1 z-10 flex items-center justify-center w-9 h-9 md:w-7 md:h-7 rounded-full transition-opacity focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                            item.favorite
                              ? "text-rose-400 bg-zinc-950/75 opacity-100"
                              : "text-zinc-300 bg-zinc-950/55 opacity-85 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 hover:text-rose-300"
                          }`}
                        >
                          <Heart className="w-4 h-4 md:w-3.5 md:h-3.5 drop-shadow" fill={item.favorite ? "currentColor" : "none"} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-lg border border-zinc-800 overflow-hidden divide-y divide-zinc-800/80">
                  {items.map((item) => {
                    const selected = selectedIds.includes(item.id);
                    const imgUrl = previewImageUrl(item, "s");
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={(e) => selectTile(item.id, e.metaKey || e.ctrlKey)}
                        className={`w-full flex items-center gap-3 px-3 py-2 text-left transition-colors ${
                          selected ? "bg-amber-500/10" : "bg-zinc-900/40 hover:bg-zinc-900"
                        }`}
                      >
                        <div className="w-11 h-9 rounded bg-zinc-800/70 flex items-center justify-center shrink-0 overflow-hidden p-0.5">
                          {imgUrl ? (
                            <img src={imgUrl} alt="" loading="lazy" className="max-w-full max-h-full object-contain" />
                          ) : (
                            <KindGlyph item={item} className="w-4 h-4 text-zinc-400" />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-zinc-100">{item.title}</span>
                            {item.favorite && <Heart className="w-3 h-3 text-rose-400 shrink-0" fill="currentColor" />}
                          </div>
                          <div className="truncate text-xs text-zinc-500">{item.rel_path}</div>
                        </div>
                        <div className="hidden lg:flex items-center gap-1">
                          {item.tags.slice(0, 3).map((t) => (
                            <span key={t} className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-300">
                              {t}
                            </span>
                          ))}
                        </div>
                        <span className="text-xs text-zinc-400 capitalize w-20 text-right hidden sm:inline">
                          {item.kind}
                        </span>
                        <span className="text-xs text-zinc-500 tabular-nums w-16 text-right">
                          {formatBytes(item.size)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {items.length < total && (
                <div className="mt-4 flex justify-center">
                  <button
                    type="button"
                    onClick={() => void loadMore()}
                    className="min-h-[44px] md:min-h-0 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    Load more ({items.length} of {total})
                  </button>
                </div>
              )}
            </>
          )}
        </main>
      </div>

      {/* Desktop right inspector (>=1024px) */}
      {inspectorOpen && activeItem && (
        <div className="hidden lg:block w-88 shrink-0 h-full">
          <Inspector
            item={activeItem}
            allTags={allTagNames}
            allGroups={appState?.groups ?? []}
            writeEnabled={Boolean(appState?.write_enabled)}
            hasPrev={prevId !== null}
            hasNext={nextId !== null}
            onPrev={goPrev}
            onNext={goNext}
            onClose={closeInspector}
            onPatch={handlePatch}
            onMove={(it) => void openMoveDialog([it])}
            onAddGroup={handleAddGroupItems}
            onRemoveGroup={handleRemoveGroupItems}
            onOpenGroup={(gid) => {
              closeInspector();
              setQuery((p) => ({ ...p, view: "library", group_id: gid }));
            }}
            onReconcile={handleReconcile}
            onForget={handleForget}
          />
        </div>
      )}

      {/* Full-screen phone (<768px) & tablet overlay inspector (<1024px) */}
      {inspectorOpen && activeItem && (
        <div className="lg:hidden fixed inset-0 z-40 flex justify-end bg-black/60">
          <div className="w-full md:w-[440px] h-full">
            <Inspector
              item={activeItem}
              allTags={allTagNames}
              allGroups={appState?.groups ?? []}
              writeEnabled={Boolean(appState?.write_enabled)}
              hasPrev={prevId !== null}
              hasNext={nextId !== null}
              onPrev={goPrev}
              onNext={goNext}
              onClose={closeInspector}
              onPatch={handlePatch}
              onMove={(it) => void openMoveDialog([it])}
              onAddGroup={handleAddGroupItems}
              onRemoveGroup={handleRemoveGroupItems}
              onOpenGroup={(gid) => {
                closeInspector();
                setQuery((p) => ({ ...p, view: "library", group_id: gid }));
              }}
              onReconcile={handleReconcile}
              onForget={handleForget}
            />
          </div>
        </div>
      )}

      {/* Bulk action bar when >1 selected (or in select mode with >=1 selected) */}
      {selectedIds.length > (selectMode ? 0 : 1) && (
        <div className="fixed bottom-[calc(3.75rem+env(safe-area-inset-bottom))] md:bottom-4 left-1/2 -translate-x-1/2 z-30 flex flex-wrap items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900/95 backdrop-blur px-3 py-2 shadow-2xl max-w-[95vw]">
          <span className="text-xs font-medium text-zinc-200 px-1 tabular-nums">{selectedIds.length} selected</span>

          <select
            aria-label="Bulk set kind"
            defaultValue=""
            onChange={(e) => {
              if (!e.target.value) return;
              void handlePatch({ ids: selectedIds, kind: e.target.value });
              e.target.value = "";
            }}
            className="rounded-md bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs text-zinc-200"
          >
            <option value="">Set kind...</option>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>

          {(appState?.groups.length ?? 0) > 0 && (
            <select
              aria-label="Bulk add to group"
              defaultValue=""
              onChange={(e) => {
                if (!e.target.value) return;
                void handleAddGroupItems(e.target.value, selectedIds);
                e.target.value = "";
              }}
              className="rounded-md bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs text-zinc-200 max-w-36"
            >
              <option value="">Add to group...</option>
              {(appState?.groups ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  [{g.type}] {g.name}
                </option>
              ))}
            </select>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = bulkTagInput.trim().toLowerCase();
              if (!clean) return;
              setBulkTagInput("");
              void handlePatch({ ids: selectedIds, add_tags: [clean] });
            }}
            className="flex items-center gap-1"
          >
            <input
              value={bulkTagInput}
              onChange={(e) => setBulkTagInput(e.target.value)}
              placeholder="Add tag..."
              aria-label="Bulk add tag"
              className="w-24 rounded-md bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs text-zinc-100 placeholder:text-zinc-500"
            />
            <button
              type="submit"
              aria-label="Apply bulk tag"
              className="rounded-md bg-zinc-800 px-2 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
            >
              +
            </button>
          </form>

          <button
            type="button"
            onClick={() => void handlePatch({ ids: selectedIds, review: "reviewed" })}
            className="rounded-md bg-amber-500 px-2.5 py-1 text-xs font-medium text-zinc-950 hover:bg-amber-400"
          >
            Mark reviewed
          </button>
          <button
            type="button"
            onClick={() => void handlePatch({ ids: selectedIds, review: "deferred" })}
            className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
          >
            Defer
          </button>
          {appState?.write_enabled && (
            <button
              type="button"
              onClick={() => {
                const targets = items.filter((it) => selectedIds.includes(it.id) && it.availability === "present");
                if (targets.length > 0) void openMoveDialog(targets);
              }}
              className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 inline-flex items-center gap-1"
            >
              <FolderInput className="w-3.5 h-3.5 text-amber-400" />
              Move…
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setSelectedIds([]);
              setSelectMode(false);
            }}
            aria-label="Clear selection"
            className="flex items-center justify-center min-w-[36px] min-h-[36px] p-1 text-zinc-400 hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Mobile bottom tab bar (<768px) */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 inset-x-0 z-20 flex items-center justify-around border-t border-zinc-800 bg-zinc-950/95 backdrop-blur pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
      >
        {navItems.map(({ id, label, icon: Icon }) => {
          const active = query.view === id && !query.group_id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setSelectedIds([]);
                setQuery((p) => ({ ...p, view: id, group_id: "" }));
              }}
              aria-current={active ? "page" : undefined}
              className={`flex-1 min-w-0 flex flex-col items-center justify-center min-h-[48px] px-1 py-1.5 text-[10px] ${
                active ? "text-amber-400 font-medium" : "text-zinc-400"
              }`}
            >
              <Icon className="w-5 h-5 mb-0.5 shrink-0" />
              <span className="truncate max-w-full">{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Native <dialog> filter sheet for mobile */}
      <dialog
        ref={filterDialogRef}
        className="m-auto w-[92vw] max-w-sm rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-zinc-100"
      >
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium">Filters &amp; sort</h2>
          <button
            type="button"
            onClick={() => filterDialogRef.current?.close()}
            aria-label="Close filters"
            className="p-1.5 text-zinc-400 hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="grid gap-2.5">
          <button
            type="button"
            onClick={() => {
              setQuery((p) => ({ ...p, view: p.view === "favorites" ? "library" : "favorites", group_id: "" }));
              filterDialogRef.current?.close();
            }}
            className={`flex items-center justify-between rounded-md border px-2.5 py-2 text-xs ${
              query.view === "favorites"
                ? "border-amber-500 bg-amber-500/15 text-amber-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Star className="w-3.5 h-3.5" />
              Favorites only
            </span>
            <span className="tabular-nums text-zinc-400">{appState?.counts.favorites ?? 0}</span>
          </button>
          {(appState?.counts.duplicates ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery((p) => ({ ...p, duplicates: !p.duplicates }));
                filterDialogRef.current?.close();
              }}
              className={`flex items-center justify-between rounded-md border px-2.5 py-2 text-xs ${
                query.duplicates
                  ? "border-amber-500 bg-amber-500/15 text-amber-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-200"
              }`}
            >
              <span>Duplicates only</span>
              <span className="tabular-nums text-zinc-400">{appState?.counts.duplicates}</span>
            </button>
          )}
          {(appState?.groups.length ?? 0) > 0 && (
            <select
              aria-label="Filter by collection or group"
              value={query.group_id}
              onChange={(e) => setQuery((p) => ({ ...p, view: "library", group_id: e.target.value }))}
              className="rounded-md bg-zinc-900 border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200"
            >
              <option value="">All collections &amp; groups</option>
              {(appState?.groups ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  [{g.type}] {g.name} ({g.item_count})
                </option>
              ))}
            </select>
          )}
          {filterSelects}
        </div>
        <div className="mt-4 flex justify-between">
          <button
            type="button"
            onClick={() => {
              clearFilters();
              filterDialogRef.current?.close();
            }}
            className="text-xs text-zinc-400 hover:text-zinc-100"
          >
            Reset
          </button>
          <button
            type="button"
            onClick={() => filterDialogRef.current?.close()}
            className="rounded-lg bg-amber-500 px-4 py-1.5 text-xs font-medium text-zinc-950"
          >
            Done
          </button>
        </div>
      </dialog>

      {/* Native <dialog> Backup, restore & integrity tools */}
      <dialog
        ref={backupDialogRef}
        className="m-auto w-[92vw] max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-zinc-100"
      >
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium">Backup &amp; library integrity</h2>
          <button
            type="button"
            onClick={() => backupDialogRef.current?.close()}
            aria-label="Close backup dialog"
            className="p-1.5 text-zinc-400 hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg bg-zinc-900 border border-zinc-800 p-2.5 text-center">
            <div>
              <div className="text-zinc-400">Duplicates</div>
              <div className="font-semibold text-zinc-100 tabular-nums">{appState?.counts.duplicates ?? 0}</div>
            </div>
            <div>
              <div className="text-zinc-400">Missing</div>
              <div className="font-semibold text-zinc-100 tabular-nums">{appState?.counts.missing ?? 0}</div>
            </div>
            <div>
              <div className="text-zinc-400">Inaccessible</div>
              <div className="font-semibold text-zinc-100 tabular-nums">{appState?.counts.inaccessible ?? 0}</div>
            </div>
            <div>
              <div className="text-zinc-400">Failed previews</div>
              <div className="font-semibold text-zinc-100 tabular-nums">{appState?.counts.failed_previews ?? 0}</div>
            </div>
          </div>

          {appState?.last_scheduled_scan_finished && (
            <p className="text-[11px] text-zinc-400">
              {(() => {
                const t = new Date(appState.last_scheduled_scan_finished * 1000).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                });
                const c = appState.last_scheduled_scan_counts;
                if (appState.last_scheduled_scan_status === "skipped") {
                  return `Last auto-scan: ${t}, skipped (scan running)`;
                }
                return `Last auto-scan: ${t}, ${c?.added ?? 0} new, ${c?.changed ?? 0} changed, ${c?.removed ?? 0} removed`;
              })()}
            </p>
          )}

          {(appState?.counts.failed_previews ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => {
                void handleScan(true);
                backupDialogRef.current?.close();
              }}
              disabled={appState?.scanning}
              className="w-full min-h-[44px] rounded-lg border border-amber-500/30 bg-amber-500/15 py-2 font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
            >
              Retry {appState!.counts.failed_previews} failed previews
            </button>
          )}

          <div className="border-t border-zinc-800 pt-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-zinc-200">Nightly database backups</span>
              <button
                type="button"
                disabled={backingUp}
                onClick={() => {
                  setBackingUp(true);
                  setRestoreStatus(null);
                  void createBackup()
                    .then((res) => {
                      setBackupsInfo(res);
                      setRestoreStatus(`Backup created: ${res.backup.name}`);
                    })
                    .catch((err) => {
                      setRestoreStatus(err instanceof Error ? err.message : "Backup failed");
                    })
                    .finally(() => setBackingUp(false));
                }}
                className="min-h-[36px] rounded-md bg-amber-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
              >
                {backingUp ? "Backing up..." : "Back up now"}
              </button>
            </div>
            {backupsInfo?.last_backup?.status === "failed" && (
              <p className="text-[11px] text-red-400">
                Last backup failed: {backupsInfo.last_backup.error || "integrity check failed"}
              </p>
            )}
            {backupsInfo && backupsInfo.backups.length > 0 ? (
              <div className="max-h-36 overflow-y-auto rounded-lg bg-zinc-900 border border-zinc-800 divide-y divide-zinc-800/80">
                {backupsInfo.backups.map((b) => (
                  <div key={b.name} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-zinc-200">
                        {new Date(b.created * 1000).toLocaleString([], {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </div>
                      <div className="truncate text-[10px] text-zinc-500">{b.name}</div>
                    </div>
                    <div className="shrink-0 flex items-center gap-2">
                      <span className="text-zinc-400 tabular-nums">{formatBytes(b.size)}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          b.integrity_ok ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"
                        }`}
                      >
                        {b.integrity_ok ? "Integrity OK" : "Unverified"}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-zinc-500">
                {backupsInfo
                  ? `No saved backups yet (runs nightly at ${backupsInfo.backup_time}, keeps ${backupsInfo.backup_keep}).`
                  : "Loading backups..."}
              </p>
            )}
          </div>

          {appState?.write_enabled && (
            <div className="border-t border-zinc-800 pt-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-zinc-200">Recent file activity</span>
                <span className="text-[11px] text-zinc-500">Uploads, moves &amp; undos</span>
              </div>
              {activityError && <p className="text-[11px] text-red-400">{activityError}</p>}
              {fileOps.length > 0 ? (
                <div className="max-h-44 overflow-y-auto rounded-lg bg-zinc-900 border border-zinc-800 divide-y divide-zinc-800/80">
                  {fileOps.map((op) => (
                    <div key={op.id} className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11px]">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="uppercase font-mono text-[10px] text-amber-300">{op.op}</span>
                          <span className="truncate font-medium text-zinc-200">
                            {op.item_title || op.dst.split("/").pop()}
                          </span>
                          {op.undone && <span className="text-[10px] text-zinc-500">(undone)</span>}
                        </div>
                        <div className="truncate font-mono text-[10px] text-zinc-400">
                          {op.src ? `${op.src} → ${op.dst}` : op.dst}
                        </div>
                      </div>
                      {op.op === "move" && !op.undone && (
                        <button
                          type="button"
                          disabled={undoBusyId === op.id}
                          onClick={() => void handleUndoOp(op.id)}
                          className="shrink-0 min-h-[36px] inline-flex items-center gap-1 rounded bg-zinc-800 px-2.5 text-[11px] font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" />
                          {undoBusyId === op.id ? "Undoing..." : "Undo"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-[11px] text-zinc-500">No uploads or folder moves recorded yet.</p>
              )}
            </div>
          )}

          <div className="flex gap-2">
            <a
              href="/api/backup/db"
              download
              className="flex-1 text-center rounded-lg bg-zinc-800 py-2 font-medium text-zinc-100 hover:bg-zinc-700"
            >
              Download SQLite backup
            </a>
            <a
              href="/api/backup/json"
              download
              className="flex-1 text-center rounded-lg bg-zinc-800 py-2 font-medium text-zinc-100 hover:bg-zinc-700"
            >
              Export JSON metadata
            </a>
          </div>

          <div className="border-t border-zinc-800 pt-3 space-y-2">
            <label htmlFor="restore-db-input" className="block font-medium text-zinc-300">
              Restore SQLite backup
            </label>
            <input
              id="restore-db-input"
              type="file"
              accept=".db,.sqlite,.sqlite3"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setRestoreStatus("Validating and restoring...");
                void restoreDb(f)
                  .then(() => {
                    setRestoreStatus("Backup restored cleanly.");
                    void loadData(query, true);
                  })
                  .catch((err) => {
                    setRestoreStatus(err instanceof Error ? err.message : "Restore failed");
                  });
              }}
              className="block w-full text-xs text-zinc-400 file:mr-3 file:rounded-md file:border-0 file:bg-zinc-800 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-zinc-200 hover:file:bg-zinc-700"
            />
            {restoreStatus && <p className="text-amber-300">{restoreStatus}</p>}
          </div>
        </div>
      </dialog>

      <MoveDialog
        open={moveTarget !== null}
        items={moveTarget?.items ?? []}
        folders={moveFolders}
        initialFolder={moveTarget?.initialFolder ?? ""}
        onClose={() => setMoveTarget(null)}
        onMoved={handleMoveSuccess}
      />
    </div>
  );
}
