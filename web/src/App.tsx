import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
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
  Loader2,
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
  dismissJunkGroup,
  fetchBackups,
  fetchDuplicates,
  fetchFileOps,
  fetchFolders,
  fetchItem,
  fetchItems,
  fetchJob,
  fetchJobs,
  fetchJunkCandidates,
  fetchOrganizeSuggestions,
  fetchState,
  fetchTrash,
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
  startEmptyTrashJob,
  startMoveJob,
  startResolveDuplicatesJob,
  startRestoreJob,
  startTrashJob,
  triggerScan,
  undoFileOp,
  type AppState,
  type BackupsResponse,
  type BucketCount,
  type DuplicateGroup,
  type DuplicatesResponse,
  type FileOp,
  type FolderInfo,
  type GroupType,
  type Item,
  type ItemQuery,
  type JobInfo,
  type JunkGroup,
  type OrganizeSuggestion,
  type PatchPayload,
  type TrashResponse,
  type ViewMode,
} from "./api.ts";
import { GroupBanner, GroupsDirectory } from "./GroupsView.tsx";
import { Inspector, KindGlyph } from "./Inspector.tsx";
import { MoveDialog } from "./MoveDialog.tsx";
import { OrganizeQueue } from "./OrganizeQueue.tsx";
import { CopyCheck, FolderPlus, Sparkles, Tag, Trash2 } from "lucide-react";
import { CleanupView } from "./CleanupView.tsx";
import { DuplicatesView } from "./DuplicatesView.tsx";
import { TrashPanel } from "./TrashPanel.tsx";
import {
  enterSelectModeWithItem,
  resolveNextSelectionAfterDelete,
  selectAllVisible,
  summarizeTrashTargets,
  toggleSelectedId,
} from "./selectionHelpers.ts";
import {
  buildJobToast,
  clearPendingIds,
  formatElapsed,
  mergePendingIds,
  pickRecoverableJobs,
  shouldShowJobProgress,
  type JobFailureLike,
} from "./jobHelpers.ts";
import { getProtectedFolderReasonClient, requiresTypedFolderConfirm } from "./uploadHelpers.ts";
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
  const [newCollectionName, setNewCollectionName] = useState("");
  const [showNewCollection, setShowNewCollection] = useState(false);
  const [restoreStatus, setRestoreStatus] = useState<string | null>(null);
  const [backupsInfo, setBackupsInfo] = useState<BackupsResponse | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [inboxTab, setInboxTab] = useState<"triage" | "organize" | "cleanup" | "duplicates">("triage");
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
  const [junkGroups, setJunkGroups] = useState<JunkGroup[]>([]);
  const [junkDismissed, setJunkDismissed] = useState(0);
  const [junkLoading, setJunkLoading] = useState(false);
  const [junkBusyKey, setJunkBusyKey] = useState<string | null>(null);
  const [pickSubsetGroup, setPickSubsetGroup] = useState<JunkGroup | null>(null);
  const [pickSubsetIds, setPickSubsetIds] = useState<string[]>([]);
  const [dupsData, setDupsData] = useState<DuplicatesResponse | null>(null);
  const [dupsLoading, setDupsLoading] = useState(false);
  const [dupsBusy, setDupsBusy] = useState(false);
  const [dupPickModal, setDupPickModal] = useState<{
    group: DuplicateGroup;
    keepItem: Item;
    selectedTrashIds: string[];
  } | null>(null);
  const [dupResolveConfirm, setDupResolveConfirm] = useState<{
    title: string;
    subtitle: string;
    paths: string[];
    extraCount: number;
    key: string;
    payload: { keep_id: string; trash_ids: string[] }[];
  } | null>(null);
  const [dupsResolvingKey, setDupsResolvingKey] = useState<string | null>(null);
  const [trashFolderModal, setTrashFolderModal] = useState<FolderInfo | null>(null);
  const [trashFolderTypedName, setTrashFolderTypedName] = useState("");
  const [trashFolderBusy, setTrashFolderBusy] = useState(false);
  const [foldersRefreshKey, setFoldersRefreshKey] = useState(0);
  const [selectWarning, setSelectWarning] = useState<string | null>(null);
  const [trashModalTargets, setTrashModalTargets] = useState<{
    items: Item[];
    label?: string;
    advanceInspector?: boolean;
    onAfterTrash?: () => void;
  } | null>(null);
  const [trashBusy, setTrashBusy] = useState(false);
  const [pendingItemIds, setPendingItemIds] = useState<Set<string>>(() => new Set());
  const [activeJob, setActiveJob] = useState<JobInfo | null>(null);
  const [jobNowMs, setJobNowMs] = useState<number>(() => Date.now());
  const [statusToast, setStatusToast] = useState<{
    id: string;
    tone: "success" | "partial" | "error";
    message: string;
    batchId?: string;
    failed?: JobFailureLike[];
    onRetry?: () => void;
    expiresAt?: number;
  } | null>(null);
  const [partialFailuresModal, setPartialFailuresModal] = useState<{
    title: string;
    failures: JobFailureLike[];
  } | null>(null);
  const [bulkTagBusy, setBulkTagBusy] = useState(false);
  const [bulkGroupBusy, setBulkGroupBusy] = useState(false);
  const [bulkFavBusy, setBulkFavBusy] = useState(false);
  const [bulkReviewBusy, setBulkReviewBusy] = useState<"" | "reviewed" | "deferred">("");
  const [groupMoveBusy, setGroupMoveBusy] = useState(false);
  const [batchTagOpen, setBatchTagOpen] = useState(false);
  const [batchTagInput, setBatchTagInput] = useState("");
  const [batchGroupOpen, setBatchGroupOpen] = useState(false);
  const [batchGroupNewName, setBatchGroupNewName] = useState("");
  const [batchGroupNewType, setBatchGroupNewType] = useState<"project" | "pack" | "collection">("project");
  const [settingsTab, setSettingsTab] = useState<"backup" | "trash" | "activity">("backup");
  const [trashInfo, setTrashInfo] = useState<TrashResponse | null>(null);
  const [trashLoading, setTrashLoading] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashPanelBusy, setTrashPanelBusy] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const seenJobIdsRef = useRef<Set<string>>(new Set());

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

  const refreshJunk = useCallback(async () => {
    setJunkLoading(true);
    try {
      const res = await fetchJunkCandidates();
      setJunkGroups(res.groups);
      setJunkDismissed(res.dismissed_count);
    } catch {
      setJunkGroups([]);
    } finally {
      setJunkLoading(false);
    }
  }, []);

  const refreshDuplicates = useCallback(async () => {
    setDupsLoading(true);
    try {
      const res = await fetchDuplicates();
      setDupsData(res);
    } catch {
      setDupsData(null);
    } finally {
      setDupsLoading(false);
    }
  }, []);

  const refreshTrash = useCallback(async () => {
    setTrashLoading(true);
    setTrashError(null);
    try {
      const res = await fetchTrash();
      setTrashInfo(res);
    } catch (e) {
      setTrashError(e instanceof Error ? e.message : "Failed to load Trash");
    } finally {
      setTrashLoading(false);
    }
  }, []);

  useEffect(() => {
    if (query.view === "inbox" && appState?.write_enabled) {
      void refreshOrganize();
      void refreshJunk();
      void refreshDuplicates();
    }
  }, [query.view, appState?.write_enabled, refreshOrganize, refreshJunk, refreshDuplicates]);

  useEffect(() => {
    if (query.group_id && appState?.write_enabled) {
      void fetchFolders()
        .then((res) => setMoveFolders(res.folders))
        .catch(() => {});
    }
  }, [query.group_id, appState?.write_enabled, foldersRefreshKey]);

  useEffect(() => {
    if (!statusToast || !statusToast.expiresAt) return;
    const ms = Math.max(0, statusToast.expiresAt - Date.now());
    const id = window.setTimeout(() => setStatusToast(null), ms);
    return () => window.clearTimeout(id);
  }, [statusToast]);

  useEffect(() => {
    if (!activeJob) return;
    setJobNowMs(Date.now());
    const t = window.setInterval(() => setJobNowMs(Date.now()), 250);
    return () => window.clearInterval(t);
  }, [activeJob]);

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

  const presentJobToast = useCallback(
    (job: JobInfo, retryFn?: () => void) => {
      const desc = buildJobToast(job);
      setStatusToast({
        id: job.id,
        tone: desc.tone,
        message: desc.message,
        batchId: desc.batchId,
        failed: desc.failed.length > 0 ? desc.failed : undefined,
        onRetry: desc.tone === "error" ? retryFn : undefined,
        expiresAt: desc.tone === "success" ? Date.now() + 10_000 : undefined,
      });
    },
    []
  );

  const pollJobUntilDone = useCallback(
    async (
      initialJob: JobInfo,
      affectedIds: string[] = initialJob.item_ids ?? [],
      retryFn?: () => void
    ): Promise<JobInfo> => {
      seenJobIdsRef.current.add(initialJob.id);
      if (affectedIds.length > 0) {
        setPendingItemIds((prev) => mergePendingIds(prev, affectedIds));
      }
      setActiveJob(initialJob);
      let latest = initialJob;
      try {
        while (latest.status === "running") {
          await new Promise((r) => setTimeout(r, 450));
          latest = await fetchJob(latest.id);
          setActiveJob(latest);
        }
        return latest;
      } finally {
        setActiveJob(null);
        if (affectedIds.length > 0) {
          setPendingItemIds((prev) => clearPendingIds(prev, affectedIds));
        }
        void retryFn;
      }
    },
    []
  );

  const didCheckJobsRef = useRef(false);
  useEffect(() => {
    if (!appState?.write_enabled || didCheckJobsRef.current) return;
    didCheckJobsRef.current = true;
    void fetchJobs(10)
      .then(async (res) => {
        const { running, recentFinished } = pickRecoverableJobs(
          res.jobs,
          Date.now() / 1000,
          seenJobIdsRef.current
        );
        if (running) {
          try {
            const done = await pollJobUntilDone(running, running.item_ids ?? []);
            presentJobToast(done);
            setFoldersRefreshKey((k) => k + 1);
            await loadData(query, true);
            if (done.kind === "trash" || done.kind === "trash_folder" || done.kind === "duplicates_resolve") {
              void refreshTrash();
              void refreshJunk();
              void refreshDuplicates();
            }
          } catch {
            // Polling failure during recovery shouldn't break app load
          }
        } else if (recentFinished) {
          seenJobIdsRef.current.add(recentFinished.id);
          presentJobToast(recentFinished);
        }
      })
      .catch(() => {});
  }, [appState?.write_enabled, pollJobUntilDone, presentJobToast, loadData, query, refreshTrash, refreshJunk, refreshDuplicates]);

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
      setPendingItemIds((prev) => mergePendingIds(prev, payload.ids));
      try {
        const res = await patchItems(payload);
        if (inspectorOpen && activeItem && payload.ids.includes(activeItem.id)) {
          const updated = res.items.find((it) => it.id === activeItem.id) ?? activeItem;
          pinInspectedItem(updated, res.items);
        } else {
          await loadData(query, true);
        }
        const okCount = res.items.length;
        const failedList: JobFailureLike[] = (res.failed ?? []).map((f) => ({
          id: f.id,
          path: f.id,
          error: f.error,
        }));
        if (failedList.length > 0) {
          setStatusToast({
            id: `patch-${Date.now()}`,
            tone: okCount > 0 ? "partial" : "error",
            message:
              okCount > 0
                ? `Updated ${okCount} of ${okCount + failedList.length} items; ${failedList.length} failed`
                : `Failed to update ${failedList.length} ${failedList.length === 1 ? "item" : "items"}`,
            failed: failedList,
          });
        } else if (payload.ids.length > 1) {
          setStatusToast({
            id: `patch-${Date.now()}`,
            tone: "success",
            message: `Updated ${okCount} ${okCount === 1 ? "item" : "items"}`,
            expiresAt: Date.now() + 8000,
          });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Failed to save changes";
        setStatusToast({
          id: `patch-err-${Date.now()}`,
          tone: "error",
          message: msg,
          onRetry: () => void handlePatch(payload),
        });
      } finally {
        setPendingItemIds((prev) => clearPendingIds(prev, payload.ids));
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
        setStatusToast({
          id: `fav-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : "Failed to update favorite",
          onRetry: () => void handleToggleFavorite(item),
        });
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
      setPendingItemIds((prev) => mergePendingIds(prev, itemIds));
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
        const okCount = Math.max(0, itemIds.length - (groupRes.failed?.length ?? 0));
        if ((groupRes.failed?.length ?? 0) > 0) {
          setStatusToast({
            id: `grp-${Date.now()}`,
            tone: okCount > 0 ? "partial" : "error",
            message: `Added ${okCount} of ${itemIds.length} items to ${groupRes.name}; ${groupRes.failed!.length} failed`,
            failed: groupRes.failed!.map((f) => ({ id: f.id, path: f.id, error: f.error })),
          });
        } else if (itemIds.length > 1) {
          setStatusToast({
            id: `grp-${Date.now()}`,
            tone: "success",
            message: `Added ${itemIds.length} items to ${groupRes.name}`,
            expiresAt: Date.now() + 8000,
          });
        }
      } catch (e) {
        setStatusToast({
          id: `grp-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : "Failed to add to group",
          onRetry: () => void handleAddGroupItems(groupId, itemIds, role),
        });
      } finally {
        setPendingItemIds((prev) => clearPendingIds(prev, itemIds));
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

  const executeMoveJob = useCallback(
    async (itemIds: string[], folder: string, newSubfolder = "") => {
      const startRes = await startMoveJob(itemIds, folder, newSubfolder);
      const doneJob = await pollJobUntilDone(startRes.job, itemIds);
      const movedIds = doneJob.result.moved_ids ?? [];
      if (inspectorOpen && activeItem && movedIds.includes(activeItem.id)) {
        const updated = await fetchItem(activeItem.id).catch(() => null);
        if (updated) pinInspectedItem(updated);
      }
      setFoldersRefreshKey((k) => k + 1);
      await loadData(query, true);
      if (query.view === "inbox" && appState?.write_enabled) {
        void refreshOrganize();
      }
      presentJobToast(doneJob, () => void executeMoveJob(itemIds, folder, newSubfolder));
      if (doneJob.status === "failed") {
        throw new Error(doneJob.error || "Failed to move items");
      }
    },
    [pollJobUntilDone, inspectorOpen, activeItem, pinInspectedItem, loadData, query, appState?.write_enabled, refreshOrganize, presentJobToast]
  );

  const handleApproveOrganize = useCallback(
    async (sug: OrganizeSuggestion) => {
      if (!sug.suggested_folder) return;
      setOrgBusyId(sug.item.id);
      setPendingItemIds((prev) => mergePendingIds(prev, [sug.item.id]));
      try {
        await moveItems([sug.item.id], sug.suggested_folder);
        if (sug.suggested_tags.length > 0) {
          await patchItems({ ids: [sug.item.id], add_tags: sug.suggested_tags });
        }
        await Promise.all([refreshOrganize(), loadData(query, true)]);
        setStatusToast({
          id: `org-${Date.now()}`,
          tone: "success",
          message: `Moved ${sug.item.title} to ${sug.suggested_folder}`,
          expiresAt: Date.now() + 8000,
        });
      } catch (e) {
        setStatusToast({
          id: `org-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : "Failed to move suggested item",
          onRetry: () => void handleApproveOrganize(sug),
        });
      } finally {
        setPendingItemIds((prev) => clearPendingIds(prev, [sug.item.id]));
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
        if (appState?.write_enabled) {
          setFoldersRefreshKey((k) => k + 1);
          void refreshTrash();
          if (query.view === "inbox") {
            void refreshOrganize();
            void refreshJunk();
            void refreshDuplicates();
          }
        }
      } catch (e) {
        setActivityError(e instanceof Error ? e.message : "Undo failed");
      } finally {
        setUndoBusyId(null);
      }
    },
    [inspectorOpen, activeItem, pinInspectedItem, loadData, query, appState?.write_enabled, refreshOrganize, refreshTrash, refreshJunk, refreshDuplicates]
  );

  const openSettings = useCallback(
    (tab: "backup" | "trash" | "activity" = "backup") => {
      setRestoreStatus(null);
      setActivityError(null);
      setTrashError(null);
      setSettingsTab(tab);
      setMobileNavOpen(false);
      backupDialogRef.current?.showModal();
      void fetchBackups().then(setBackupsInfo).catch(() => {});
      if (appState?.write_enabled) {
        void fetchFileOps(40).then((r) => setFileOps(r.ops)).catch(() => {});
        void refreshTrash();
      }
    },
    [appState?.write_enabled, refreshTrash]
  );

  const requestTrash = useCallback(
    (targets: Item[], advanceInspector = false, label?: string, onAfterTrash?: () => void) => {
      if (targets.length === 0) return;
      setTrashModalTargets({ items: targets, label, advanceInspector, onAfterTrash });
    },
    []
  );

  const requestTrashFolder = useCallback(
    (folder: FolderInfo) => {
      const reason = folder.protected
        ? folder.protected_reason || "Cannot trash protected folder"
        : getProtectedFolderReasonClient(folder.path, appState?.trash_dir);
      if (reason) {
        setError(reason);
        return;
      }
      setTrashFolderTypedName("");
      setTrashFolderModal(folder);
    },
    [appState?.trash_dir]
  );

  const runFolderTrash = useCallback(
    async (f: FolderInfo) => {
      setTrashFolderBusy(true);
      try {
        const startRes = await startTrashJob({ folder: f.path, kind: "trash_folder" });
        const doneJob = await pollJobUntilDone(startRes.job, startRes.job.item_ids ?? []);
        setTrashFolderModal(null);
        setTrashFolderTypedName("");
        setFoldersRefreshKey((k) => k + 1);
        await loadData(query, true);
        if (appState?.write_enabled && query.view === "inbox") {
          void refreshJunk();
          void refreshOrganize();
          void refreshDuplicates();
        }
        presentJobToast(doneJob, () => void runFolderTrash(f));
      } catch (e) {
        setTrashFolderModal(null);
        setStatusToast({
          id: `ftrash-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : `Failed to move folder ${f.path} to Trash`,
          onRetry: () => void runFolderTrash(f),
        });
      } finally {
        setTrashFolderBusy(false);
      }
    },
    [pollJobUntilDone, loadData, query, appState?.write_enabled, refreshJunk, refreshOrganize, refreshDuplicates, presentJobToast]
  );

  const confirmTrashFolder = useCallback(async () => {
    if (!trashFolderModal || trashFolderBusy) return;
    await runFolderTrash(trashFolderModal);
  }, [trashFolderModal, trashFolderBusy, runFolderTrash]);

  const openResolveGroupConfirm = useCallback(
    (group: DuplicateGroup, keepItem: Item, redundant: Item[]) => {
      if (redundant.length === 0) return;
      const totalBytes = redundant.reduce((acc, it) => acc + (it.size || 0), 0);
      setDupResolveConfirm({
        title: `Trash ${redundant.length} duplicate ${redundant.length === 1 ? "copy" : "copies"} (${formatBytes(totalBytes)})?`,
        subtitle: `Keeping ${keepItem.rel_path}. Tags, groups, and favorite status from trashed copies will merge onto the kept copy and reverse if you Undo.`,
        paths: redundant.slice(0, 6).map((it) => it.rel_path),
        extraCount: Math.max(0, redundant.length - 6),
        key: group.hash,
        payload: [{ keep_id: keepItem.id, trash_ids: redundant.map((it) => it.id) }],
      });
    },
    []
  );

  const openResolveAllConfirm = useCallback((data: DuplicatesResponse) => {
    const payload = data.groups
      .map((g) => ({
        keep_id: g.suggested_keep_id,
        trash_ids: g.items.filter((i) => i.id !== g.suggested_keep_id).map((i) => i.id),
      }))
      .filter((p) => p.trash_ids.length > 0);
    if (payload.length === 0) return;
    const allPaths = data.groups.flatMap((g) =>
      g.items.filter((i) => i.id !== g.suggested_keep_id).map((i) => i.rel_path)
    );
    setDupResolveConfirm({
      title: `Resolve all ${data.group_count} duplicate groups (${allPaths.length} files, ${formatBytes(data.total_reclaimable_bytes)})?`,
      subtitle:
        "Every group keeps its Suggested keep copy, merges tags/groups/favorites onto it, and moves the other copies to Trash in one undoable batch.",
      paths: allPaths.slice(0, 6),
      extraCount: Math.max(0, allPaths.length - 6),
      key: "all",
      payload,
    });
  }, []);

  const runDuplicatesResolve = useCallback(
    async (key: string, payload: { keep_id: string; trash_ids: string[] }[]) => {
      const targetIds = payload.flatMap((p) => p.trash_ids);
      setDupsBusy(true);
      setDupsResolvingKey(key);
      setPendingItemIds((prev) => mergePendingIds(prev, targetIds));
      try {
        const startRes = await startResolveDuplicatesJob(payload);
        const doneJob = await pollJobUntilDone(startRes.job, targetIds);
        setDupResolveConfirm(null);
        setDupPickModal(null);
        setFoldersRefreshKey((k) => k + 1);
        await Promise.all([loadData(query, true), refreshDuplicates()]);
        if (appState?.write_enabled && query.view === "inbox") {
          void refreshJunk();
        }
        presentJobToast(doneJob, () => void runDuplicatesResolve(key, payload));
      } catch (e) {
        setDupResolveConfirm(null);
        setStatusToast({
          id: `dup-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : "Failed to resolve duplicates",
          onRetry: () => void runDuplicatesResolve(key, payload),
        });
      } finally {
        setPendingItemIds((prev) => clearPendingIds(prev, targetIds));
        setDupsBusy(false);
        setDupsResolvingKey(null);
      }
    },
    [pollJobUntilDone, loadData, query, refreshDuplicates, appState?.write_enabled, refreshJunk, presentJobToast]
  );

  const confirmResolveDuplicates = useCallback(async () => {
    if (!dupResolveConfirm || dupsBusy) return;
    await runDuplicatesResolve(dupResolveConfirm.key, dupResolveConfirm.payload);
  }, [dupResolveConfirm, dupsBusy, runDuplicatesResolve]);

  const runTrashExecution = useCallback(
    async (targets: Item[], advanceInspector = false, onAfterTrash?: () => void) => {
      const targetAfter = advanceInspector ? resolveNextSelectionAfterDelete(prevId, nextId) : null;
      const targetIds = targets.map((t) => t.id);
      setTrashBusy(true);
      setPendingItemIds((prev) => mergePendingIds(prev, targetIds));
      try {
        const startRes = await startTrashJob({ item_ids: targetIds });
        const doneJob = await pollJobUntilDone(startRes.job, targetIds);
        const trashedSet = new Set(doneJob.result.trashed_item_ids ?? []);
        setTrashModalTargets(null);
        setPickSubsetGroup(null);
        if (trashedSet.size > 0) {
          if (advanceInspector && activeItem && trashedSet.has(activeItem.id)) {
            setPinnedSession(null);
            if (targetAfter && !trashedSet.has(targetAfter)) {
              setSelectedIds([targetAfter]);
              setInspectorOpen(true);
            } else {
              setInspectorOpen(false);
              setSelectedIds([]);
            }
          } else {
            setSelectedIds((prev) => prev.filter((id) => !trashedSet.has(id)));
          }
        }
        setFoldersRefreshKey((k) => k + 1);
        onAfterTrash?.();
        await loadData(query, true);
        if (appState?.write_enabled && query.view === "inbox") {
          void refreshJunk();
          void refreshOrganize();
          void refreshDuplicates();
        }
        presentJobToast(doneJob, () => void runTrashExecution(targets, advanceInspector, onAfterTrash));
      } catch (e) {
        setTrashModalTargets(null);
        setStatusToast({
          id: `trash-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : "Failed to move items to Trash",
          onRetry: () => void runTrashExecution(targets, advanceInspector, onAfterTrash),
        });
      } finally {
        setPendingItemIds((prev) => clearPendingIds(prev, targetIds));
        setTrashBusy(false);
      }
    },
    [prevId, nextId, activeItem, pollJobUntilDone, loadData, query, appState?.write_enabled, refreshJunk, refreshOrganize, refreshDuplicates, presentJobToast]
  );

  const confirmTrash = useCallback(async () => {
    if (!trashModalTargets || trashBusy) return;
    const { items: targets, advanceInspector, onAfterTrash } = trashModalTargets;
    await runTrashExecution(targets, advanceInspector, onAfterTrash);
  }, [trashModalTargets, trashBusy, runTrashExecution]);

  const handleUndoTrashToast = useCallback(
    async (explicitBatchId?: string) => {
      const batchId = explicitBatchId || statusToast?.batchId;
      if (!batchId) return;
      setStatusToast(null);
      try {
        const startRes = await startRestoreJob({ batch_id: batchId });
        const doneJob = await pollJobUntilDone(startRes.job, []);
        setFoldersRefreshKey((k) => k + 1);
        await loadData(query, true);
        if (appState?.write_enabled) {
          void refreshTrash();
          if (query.view === "inbox") {
            void refreshJunk();
            void refreshOrganize();
            void refreshDuplicates();
          }
        }
        presentJobToast(doneJob, () => void handleUndoTrashToast(batchId));
      } catch (e) {
        setStatusToast({
          id: `undo-err-${Date.now()}`,
          tone: "error",
          message: e instanceof Error ? e.message : "Failed to undo Trash",
          onRetry: () => void handleUndoTrashToast(batchId),
        });
      }
    },
    [statusToast?.batchId, pollJobUntilDone, loadData, query, appState?.write_enabled, refreshTrash, refreshJunk, refreshOrganize, refreshDuplicates, presentJobToast]
  );

  const handleDismissJunk = useCallback(
    async (group: JunkGroup) => {
      setJunkBusyKey(group.key);
      try {
        await dismissJunkGroup(group.key);
        await refreshJunk();
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to dismiss group");
      } finally {
        setJunkBusyKey(null);
      }
    },
    [refreshJunk]
  );

  const handleResetDismissedJunk = useCallback(async () => {
    try {
      await dismissJunkGroup(null, true);
      await refreshJunk();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to reset dismissed suggestions");
    }
  }, [refreshJunk]);

  const handleRestoreTrash = useCallback(
    async (payload: { trash_ids?: string[]; batch_id?: string }) => {
      setTrashPanelBusy(true);
      setTrashError(null);
      try {
        const startRes = await startRestoreJob(payload);
        const doneJob = await pollJobUntilDone(startRes.job, []);
        setFoldersRefreshKey((k) => k + 1);
        await Promise.all([refreshTrash(), loadData(query, true)]);
        if (appState?.write_enabled) {
          void fetchFileOps(40).then((r) => setFileOps(r.ops)).catch(() => {});
          if (query.view === "inbox") {
            void refreshJunk();
            void refreshDuplicates();
          }
        }
        if (doneJob.status === "failed" || doneJob.status === "partial") {
          setTrashError(doneJob.error || `${doneJob.result.failed?.length ?? 0} failed`);
        }
        presentJobToast(doneJob, () => void handleRestoreTrash(payload));
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Failed to restore from Trash";
        setTrashError(msg);
        setStatusToast({
          id: `rest-err-${Date.now()}`,
          tone: "error",
          message: msg,
          onRetry: () => void handleRestoreTrash(payload),
        });
      } finally {
        setTrashPanelBusy(false);
      }
    },
    [pollJobUntilDone, refreshTrash, loadData, query, appState?.write_enabled, refreshJunk, refreshDuplicates, presentJobToast]
  );

  const handleEmptyTrash = useCallback(
    async (payload: { trash_ids?: string[]; all?: boolean; confirm: string }) => {
      setTrashPanelBusy(true);
      setTrashError(null);
      try {
        const startRes = await startEmptyTrashJob(payload);
        const doneJob = await pollJobUntilDone(startRes.job, []);
        await Promise.all([refreshTrash(), loadData(query, true)]);
        if (appState?.write_enabled) {
          void fetchFileOps(40).then((r) => setFileOps(r.ops)).catch(() => {});
        }
        if (doneJob.status === "failed" || doneJob.status === "partial") {
          setTrashError(doneJob.error || `${doneJob.result.failed?.length ?? 0} failed`);
        }
        presentJobToast(doneJob, () => void handleEmptyTrash(payload));
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Failed to empty Trash";
        setTrashError(msg);
        setStatusToast({
          id: `empty-err-${Date.now()}`,
          tone: "error",
          message: msg,
          onRetry: () => void handleEmptyTrash(payload),
        });
      } finally {
        setTrashPanelBusy(false);
      }
    },
    [pollJobUntilDone, refreshTrash, loadData, query, appState?.write_enabled, presentJobToast]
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
    setSelectWarning(null);
    if (toggle || selectMode) {
      setSelectedIds((prev) => toggleSelectedId(prev, id));
    } else {
      const switchingAway = activeItem !== null && activeItem.id !== id;
      setPinnedSession(null);
      setSelectedIds([id]);
      setInspectorOpen(true);
      if (switchingAway) flushDirtyRefresh();
    }
  }

  function startCardLongPress(id: string) {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
    }
    longPressFiredRef.current = false;
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      longPressFiredRef.current = true;
      const next = enterSelectModeWithItem(id);
      setSelectMode(next.selectMode);
      setSelectedIds(next.selectedIds);
      setSelectWarning(null);
      setInspectorOpen(false);
    }, 450);
  }

  function cancelCardLongPress() {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }

  function handleCardClick(id: string, toggle: boolean) {
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    selectTile(id, toggle);
  }

  function handleBulkFavorite() {
    if (selectedIds.length === 0 || bulkFavBusy) return;
    const selectedItems = items.filter((it) => selectedIds.includes(it.id));
    const allFav = selectedItems.length > 0 && selectedItems.every((it) => it.favorite);
    setBulkFavBusy(true);
    void handlePatch({ ids: selectedIds, favorite: !allFav }).finally(() => setBulkFavBusy(false));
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
              onClick={() => openSettings("backup")}
              aria-label="Backup and library tools"
              title="Settings, Trash, activity & backup"
              className="md:hidden lg:flex relative min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-0 flex items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-zinc-300 hover:bg-zinc-800"
            >
              <Database className="w-3.5 h-3.5" />
              {appState?.write_enabled && (appState?.counts.trash ?? 0) > 0 && (
                <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-400" aria-hidden="true" />
              )}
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
                setSelectWarning(null);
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

          {selectMode && (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1">
                <span className="text-xs font-semibold text-amber-200 tabular-nums">
                  {selectedIds.length} selected
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const res = selectAllVisible(items, total);
                      setSelectedIds(res.selectedIds);
                      setSelectWarning(res.warning);
                    }}
                    className="min-h-[36px] rounded-md bg-zinc-900 border border-zinc-700 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
                  >
                    Select all
                  </button>
                  {selectedIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedIds([]);
                        setSelectWarning(null);
                      }}
                      className="min-h-[36px] rounded-md bg-zinc-900 border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                    >
                      Clear
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setSelectMode(false);
                      setSelectedIds([]);
                      setSelectWarning(null);
                    }}
                    className="min-h-[36px] rounded-md bg-amber-500 px-2.5 py-1 text-xs font-medium text-zinc-950 hover:bg-amber-400"
                  >
                    Done
                  </button>
                </div>
              </div>
              {selectWarning && (
                <p className="text-[11px] text-amber-300 px-1">{selectWarning}</p>
              )}
            </div>
          )}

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
                aria-busy={groupMoveBusy}
                disabled={groupMoveBusy}
                onClick={() => {
                  const p = groupMovePrompt;
                  setGroupMoveBusy(true);
                  void executeMoveJob(p.itemIds, p.folder)
                    .then(() => setGroupMovePrompt(null))
                    .catch(() => {})
                    .finally(() => setGroupMoveBusy(false));
                }}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded bg-amber-500 px-3 py-1 text-xs font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
              >
                {groupMoveBusy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
                {groupMoveBusy ? "Moving…" : "Move there"}
              </button>
              <button
                type="button"
                disabled={groupMoveBusy}
                onClick={() => setGroupMovePrompt(null)}
                className="min-h-[36px] rounded bg-zinc-800 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-700 disabled:opacity-40"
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
            <div className="inline-flex flex-wrap rounded-lg border border-zinc-800 bg-zinc-900 p-1 mb-3 gap-1 max-w-full">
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
              <button
                type="button"
                onClick={() => {
                  setInboxTab("cleanup");
                  void refreshJunk();
                }}
                className={`min-h-[40px] md:min-h-8 inline-flex items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors ${
                  inboxTab === "cleanup" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                Cleanup ({junkGroups.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setInboxTab("duplicates");
                  void refreshDuplicates();
                }}
                className={`min-h-[40px] md:min-h-8 inline-flex items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors ${
                  inboxTab === "duplicates" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <CopyCheck className="w-3.5 h-3.5" />
                Duplicates ({dupsData?.group_count ?? 0})
              </button>
            </div>
          )}

          {query.view === "upload" ? (
            appState?.write_enabled ? (
              <UploadView
                allTags={allTagNames}
                allGroups={appState.groups}
                maxUploadMb={appState.max_upload_mb}
                trashDir={appState.trash_dir}
                foldersRefreshKey={foldersRefreshKey}
                onTrashFolder={requestTrashFolder}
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
          ) : query.view === "inbox" && !query.group_id && appState?.write_enabled && inboxTab === "duplicates" ? (
            <DuplicatesView
              data={dupsData}
              loading={dupsLoading}
              busy={dupsBusy}
              resolvingKey={dupsResolvingKey}
              pendingItemIds={pendingItemIds}
              onResolveGroup={openResolveGroupConfirm}
              onPickGroup={(group, keepItem) =>
                setDupPickModal({
                  group,
                  keepItem,
                  selectedTrashIds: group.items.filter((i) => i.id !== keepItem.id).map((i) => i.id),
                })
              }
              onResolveAll={openResolveAllConfirm}
              onInspect={(it) => {
                setPinnedSession(null);
                setSelectedIds([it.id]);
                setInspectorOpen(true);
              }}
            />
          ) : query.view === "inbox" && !query.group_id && appState?.write_enabled && inboxTab === "cleanup" ? (
            <CleanupView
              groups={junkGroups}
              loading={junkLoading}
              dismissedCount={junkDismissed}
              busyKey={junkBusyKey}
              pendingItemIds={pendingItemIds}
              onTrashGroup={(group) => requestTrash(group.items, false, group.label, () => void refreshJunk())}
              onPickSome={(group) => {
                setPickSubsetGroup(group);
                setPickSubsetIds(group.items.map((i) => i.id));
              }}
              onDismissGroup={(group) => void handleDismissJunk(group)}
              onResetDismissed={() => void handleResetDismissedJunk()}
              onInspect={(it) => {
                setPinnedSession(null);
                setSelectedIds([it.id]);
                setInspectorOpen(true);
              }}
            />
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
                if (!activeGroup) return null;
                const presentItems = items.filter((i) => i.availability === "present");
                let commonDir = "";
                if (presentItems.length > 0) {
                  const dirParts = presentItems.map((i) => {
                    const idx = i.rel_path.lastIndexOf("/");
                    return idx > 0 ? i.rel_path.slice(0, idx).split("/") : [];
                  });
                  let prefix = dirParts[0];
                  for (const segs of dirParts.slice(1)) {
                    let k = 0;
                    while (k < prefix.length && k < segs.length && prefix[k] === segs[k]) k++;
                    prefix = prefix.slice(0, k);
                  }
                  commonDir = prefix.join("/");
                }
                const bannerFolder: FolderInfo | null = commonDir
                  ? moveFolders.find((f) => f.path === commonDir) ?? {
                      path: commonDir,
                      name: commonDir.split("/").pop() || commonDir,
                      depth: commonDir.split("/").length,
                      item_count: presentItems.length,
                      total_count: presentItems.length,
                      total_size: presentItems.reduce((a, b) => a + (b.size || 0), 0),
                      recent_count: 0,
                      last_used: 0,
                    }
                  : null;
                return (
                  <GroupBanner
                    group={activeGroup}
                    writeEnabled={Boolean(appState?.write_enabled)}
                    bannerFolder={bannerFolder}
                    trashDir={appState?.trash_dir}
                    onTrashFolder={requestTrashFolder}
                    onBack={() => setQuery((p) => ({ ...p, group_id: "" }))}
                    onUpdate={handlePatchGroup}
                    onDelete={handleDeleteGroup}
                  />
                );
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
                    const isPending = pendingItemIds.has(item.id);
                    const imgUrl = previewImageUrl(item, "s");
                    return (
                      <div
                        key={item.id}
                        className={`asset-tile group relative rounded-lg overflow-hidden bg-zinc-900 border transition-all ${
                          isPending
                            ? "opacity-55 border-zinc-800"
                            : selected
                              ? "border-amber-500 ring-1 ring-amber-500"
                              : "border-zinc-800/90 hover:border-zinc-700"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={(e) => handleCardClick(item.id, e.metaKey || e.ctrlKey)}
                          onPointerDown={() => startCardLongPress(item.id)}
                          onPointerMove={cancelCardLongPress}
                          onPointerUp={cancelCardLongPress}
                          onPointerCancel={cancelCardLongPress}
                          onContextMenu={(e) => {
                            if (selectMode) e.preventDefault();
                          }}
                          className="w-full text-left select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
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

                            {isPending && (
                              <span
                                aria-label="Updating item"
                                className="absolute inset-0 z-10 flex items-center justify-center bg-zinc-950/60"
                              >
                                <Loader2 className="w-5 h-5 animate-spin motion-reduce:animate-none text-amber-400" />
                              </span>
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
                    const isPending = pendingItemIds.has(item.id);
                    const imgUrl = previewImageUrl(item, "s");
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={(e) => handleCardClick(item.id, e.metaKey || e.ctrlKey)}
                        onPointerDown={() => startCardLongPress(item.id)}
                        onPointerMove={cancelCardLongPress}
                        onPointerUp={cancelCardLongPress}
                        onPointerCancel={cancelCardLongPress}
                        className={`w-full flex items-center gap-3 px-3 py-2 text-left select-none transition-all ${
                          isPending
                            ? "opacity-55 bg-zinc-900/60"
                            : selected
                              ? "bg-amber-500/10"
                              : "bg-zinc-900/40 hover:bg-zinc-900"
                        }`}
                      >
                        {(selectMode || selected) && (
                          <span
                            className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                              selected
                                ? "bg-amber-500 border-amber-500 text-zinc-950"
                                : "bg-zinc-950/70 border-zinc-500 text-transparent"
                            }`}
                          >
                            <Check className="w-3 h-3" strokeWidth={3} />
                          </span>
                        )}
                        <div className="relative w-11 h-9 rounded bg-zinc-800/70 flex items-center justify-center shrink-0 overflow-hidden p-0.5">
                          {imgUrl ? (
                            <img src={imgUrl} alt="" loading="lazy" className="max-w-full max-h-full object-contain" />
                          ) : (
                            <KindGlyph item={item} className="w-4 h-4 text-zinc-400" />
                          )}
                          {isPending && (
                            <span className="absolute inset-0 flex items-center justify-center bg-zinc-950/70">
                              <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-amber-400" />
                            </span>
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
            isPending={pendingItemIds.has(activeItem.id)}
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
            onTrash={(it) => requestTrash([it], true)}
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
              isPending={pendingItemIds.has(activeItem.id)}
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
              onTrash={(it) => requestTrash([it], true)}
            />
          </div>
        </div>
      )}

      {/* Desktop bulk action bar when >1 selected (or in select mode with >=1 selected) */}
      {selectedIds.length > (selectMode ? 0 : 1) && (
        <div className="hidden md:flex fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex-wrap items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900/95 backdrop-blur px-3 py-2 shadow-2xl max-w-[95vw]">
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

          <button
            type="button"
            onClick={() => {
              setBatchTagInput("");
              setBatchTagOpen(true);
            }}
            className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 inline-flex items-center gap-1"
          >
            <Tag className="w-3.5 h-3.5 text-amber-400" />
            Tag…
          </button>

          <button
            type="button"
            onClick={() => {
              setBatchGroupNewName("");
              setBatchGroupOpen(true);
            }}
            className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 inline-flex items-center gap-1"
          >
            <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
            Group…
          </button>

          <button
            type="button"
            aria-busy={bulkFavBusy}
            disabled={bulkFavBusy}
            onClick={handleBulkFavorite}
            className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 inline-flex items-center gap-1 disabled:opacity-60"
          >
            {bulkFavBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-rose-400" />
            ) : (
              <Heart className="w-3.5 h-3.5 text-rose-400" />
            )}
            {bulkFavBusy ? "Updating…" : "Favorite"}
          </button>

          <button
            type="button"
            aria-busy={bulkReviewBusy === "reviewed"}
            disabled={bulkReviewBusy !== ""}
            onClick={() => {
              setBulkReviewBusy("reviewed");
              void handlePatch({ ids: selectedIds, review: "reviewed" }).finally(() => setBulkReviewBusy(""));
            }}
            className="rounded-md bg-amber-500 px-2.5 py-1 text-xs font-medium text-zinc-950 hover:bg-amber-400 inline-flex items-center gap-1 disabled:opacity-60"
          >
            {bulkReviewBusy === "reviewed" && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
            {bulkReviewBusy === "reviewed" ? "Saving…" : "Mark reviewed"}
          </button>
          <button
            type="button"
            aria-busy={bulkReviewBusy === "deferred"}
            disabled={bulkReviewBusy !== ""}
            onClick={() => {
              setBulkReviewBusy("deferred");
              void handlePatch({ ids: selectedIds, review: "deferred" }).finally(() => setBulkReviewBusy(""));
            }}
            className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 inline-flex items-center gap-1 disabled:opacity-60"
          >
            {bulkReviewBusy === "deferred" && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
            {bulkReviewBusy === "deferred" ? "Saving…" : "Defer"}
          </button>
          {appState?.write_enabled && (
            <>
              <button
                type="button"
                disabled={trashBusy}
                onClick={() => {
                  const targets = items.filter((it) => selectedIds.includes(it.id) && it.availability === "present");
                  if (targets.length > 0) void openMoveDialog(targets);
                }}
                className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 inline-flex items-center gap-1 disabled:opacity-50"
              >
                <FolderInput className="w-3.5 h-3.5 text-amber-400" />
                Move…
              </button>
              <button
                type="button"
                aria-busy={trashBusy}
                disabled={trashBusy}
                onClick={() => {
                  const targets = items.filter((it) => selectedIds.includes(it.id) && it.availability === "present");
                  if (targets.length > 0) requestTrash(targets);
                }}
                className="rounded-md border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-medium text-red-200 hover:bg-red-500/25 inline-flex items-center gap-1 disabled:opacity-60"
              >
                {trashBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-red-300" />
                ) : (
                  <Trash2 className="w-3.5 h-3.5 text-red-400" />
                )}
                {trashBusy ? "Moving…" : "Delete"}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setSelectedIds([]);
              setSelectMode(false);
              setSelectWarning(null);
            }}
            aria-label="Clear selection"
            className="flex items-center justify-center min-w-[36px] min-h-[36px] p-1 text-zinc-400 hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Mobile bottom bar (<768px): multi-select actions OR main navigation */}
      {selectMode ? (
        <div
          role="toolbar"
          aria-label="Multi-select actions"
          className="md:hidden fixed bottom-0 inset-x-0 z-20 flex items-center justify-around border-t border-amber-500/30 bg-zinc-950/95 backdrop-blur pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
        >
          <button
            type="button"
            disabled={selectedIds.length === 0 || bulkTagBusy}
            onClick={() => {
              setBatchTagInput("");
              setBatchTagOpen(true);
            }}
            className="flex-1 min-w-0 flex flex-col items-center justify-center min-h-[48px] px-1 py-1.5 text-[10px] text-zinc-200 disabled:opacity-40"
          >
            {bulkTagBusy ? (
              <Loader2 className="w-5 h-5 mb-0.5 shrink-0 animate-spin motion-reduce:animate-none text-amber-400" />
            ) : (
              <Tag className="w-5 h-5 mb-0.5 shrink-0 text-amber-400" />
            )}
            <span className="truncate max-w-full">Tag</span>
          </button>
          <button
            type="button"
            disabled={selectedIds.length === 0 || bulkGroupBusy}
            onClick={() => {
              setBatchGroupNewName("");
              setBatchGroupOpen(true);
            }}
            className="flex-1 min-w-0 flex flex-col items-center justify-center min-h-[48px] px-1 py-1.5 text-[10px] text-zinc-200 disabled:opacity-40"
          >
            {bulkGroupBusy ? (
              <Loader2 className="w-5 h-5 mb-0.5 shrink-0 animate-spin motion-reduce:animate-none text-amber-400" />
            ) : (
              <FolderPlus className="w-5 h-5 mb-0.5 shrink-0 text-amber-400" />
            )}
            <span className="truncate max-w-full">Group</span>
          </button>
          {appState?.write_enabled && (
            <button
              type="button"
              disabled={selectedIds.length === 0}
              onClick={() => {
                const targets = items.filter((it) => selectedIds.includes(it.id) && it.availability === "present");
                if (targets.length > 0) void openMoveDialog(targets);
              }}
              className="flex-1 min-w-0 flex flex-col items-center justify-center min-h-[48px] px-1 py-1.5 text-[10px] text-zinc-200 disabled:opacity-40"
            >
              <FolderInput className="w-5 h-5 mb-0.5 shrink-0 text-amber-400" />
              <span className="truncate max-w-full">Move</span>
            </button>
          )}
          <button
            type="button"
            aria-busy={bulkFavBusy}
            disabled={selectedIds.length === 0 || bulkFavBusy}
            onClick={handleBulkFavorite}
            className="flex-1 min-w-0 flex flex-col items-center justify-center min-h-[48px] px-1 py-1.5 text-[10px] text-zinc-200 disabled:opacity-40"
          >
            {bulkFavBusy ? (
              <Loader2 className="w-5 h-5 mb-0.5 shrink-0 animate-spin motion-reduce:animate-none text-rose-400" />
            ) : (
              <Heart className="w-5 h-5 mb-0.5 shrink-0 text-rose-400" />
            )}
            <span className="truncate max-w-full">{bulkFavBusy ? "Saving…" : "Favorite"}</span>
          </button>
          {appState?.write_enabled && (
            <button
              type="button"
              aria-busy={trashBusy}
              disabled={selectedIds.length === 0 || trashBusy}
              onClick={() => {
                const targets = items.filter((it) => selectedIds.includes(it.id) && it.availability === "present");
                if (targets.length > 0) requestTrash(targets);
              }}
              className="flex-1 min-w-0 flex flex-col items-center justify-center min-h-[48px] px-1 py-1.5 text-[10px] text-red-300 disabled:opacity-40"
            >
              {trashBusy ? (
                <Loader2 className="w-5 h-5 mb-0.5 shrink-0 animate-spin motion-reduce:animate-none text-red-300" />
              ) : (
                <Trash2 className="w-5 h-5 mb-0.5 shrink-0 text-red-400" />
              )}
              <span className="truncate max-w-full">{trashBusy ? "Moving…" : "Delete"}</span>
            </button>
          )}
        </div>
      ) : (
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
      )}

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

      {/* Native <dialog> Settings: Backup, Trash & Activity */}
      <dialog
        ref={backupDialogRef}
        className="m-auto w-[92vw] max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-zinc-100"
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-medium">Settings &amp; library tools</h2>
          <button
            type="button"
            onClick={() => backupDialogRef.current?.close()}
            aria-label="Close settings dialog"
            className="p-1.5 text-zinc-400 hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {appState?.write_enabled && (
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1 mb-3 text-xs">
            <button
              type="button"
              onClick={() => setSettingsTab("backup")}
              className={`min-h-[36px] rounded-md px-2.5 py-1 font-medium transition-colors ${
                settingsTab === "backup" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Backup &amp; status
            </button>
            <button
              type="button"
              onClick={() => {
                setSettingsTab("trash");
                void refreshTrash();
              }}
              className={`min-h-[36px] inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                settingsTab === "trash" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Trash2 className="w-3.5 h-3.5" />
              Trash ({appState.counts.trash ?? 0})
            </button>
            <button
              type="button"
              onClick={() => {
                setSettingsTab("activity");
                void fetchFileOps(40).then((r) => setFileOps(r.ops)).catch(() => {});
              }}
              className={`min-h-[36px] rounded-md px-2.5 py-1 font-medium transition-colors ${
                settingsTab === "activity" ? "bg-zinc-800 text-amber-300" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Activity
            </button>
          </div>
        )}

        {(!appState?.write_enabled || settingsTab === "backup") && (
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

            {appState?.write_enabled && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    backupDialogRef.current?.close();
                    setInboxTab("cleanup");
                    setQuery((p) => ({ ...p, view: "inbox", group_id: "" }));
                    void refreshJunk();
                  }}
                  className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 py-2 px-3 font-medium text-amber-300 hover:bg-zinc-800"
                >
                  <Sparkles className="w-4 h-4 shrink-0" />
                  <span>Junk Finder</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    backupDialogRef.current?.close();
                    setInboxTab("duplicates");
                    setQuery((p) => ({ ...p, view: "inbox", group_id: "" }));
                    void refreshDuplicates();
                  }}
                  className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 py-2 px-3 font-medium text-amber-300 hover:bg-zinc-800"
                >
                  <CopyCheck className="w-4 h-4 shrink-0" />
                  <span>Duplicates ({dupsData?.group_count ?? 0})</span>
                </button>
              </div>
            )}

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
        )}

        {appState?.write_enabled && settingsTab === "trash" && (
          <TrashPanel
            trash={trashInfo}
            loading={trashLoading}
            busy={trashPanelBusy}
            activeJob={activeJob}
            error={trashError}
            onRefresh={() => void refreshTrash()}
            onRestoreBatch={(batchId) => handleRestoreTrash({ batch_id: batchId })}
            onRestoreItems={(trashIds) => handleRestoreTrash({ trash_ids: trashIds })}
            onEmptySelected={(trashIds, tok) => handleEmptyTrash({ trash_ids: trashIds, confirm: tok })}
            onEmptyAll={(tok) => handleEmptyTrash({ all: true, confirm: tok })}
          />
        )}

        {appState?.write_enabled && settingsTab === "activity" && (
          <div className="space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-zinc-200">Recent file activity</span>
              <span className="text-[11px] text-zinc-500">Uploads, moves, trash &amp; purges</span>
            </div>
            {activityError && <p className="text-[11px] text-red-400">{activityError}</p>}
            {fileOps.length > 0 ? (
              <div className="max-h-80 overflow-y-auto rounded-lg bg-zinc-900 border border-zinc-800 divide-y divide-zinc-800/80">
                {fileOps.map((op) => (
                  <div key={op.id} className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11px]">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="uppercase font-mono text-[10px] text-amber-300">{op.op}</span>
                        <span className="truncate font-medium text-zinc-200">
                          {op.item_title || (op.dst || op.src).split("/").pop()}
                        </span>
                        {op.undone && <span className="text-[10px] text-zinc-500">(undone)</span>}
                      </div>
                      <div className="truncate font-mono text-[10px] text-zinc-400">
                        {op.src && op.dst ? `${op.src} → ${op.dst}` : op.dst || op.src}
                      </div>
                    </div>
                    {(op.op === "move" || op.op === "trash") && !op.undone && (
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
              <p className="text-[11px] text-zinc-500 py-6 text-center">No file operations recorded yet.</p>
            )}
          </div>
        )}
      </dialog>

      <MoveDialog
        open={moveTarget !== null}
        items={moveTarget?.items ?? []}
        folders={moveFolders}
        initialFolder={moveTarget?.initialFolder ?? ""}
        trashDir={appState?.trash_dir}
        activeJob={activeJob}
        onConfirmMove={executeMoveJob}
        onTrashFolder={requestTrashFolder}
        onClose={() => setMoveTarget(null)}
      />

      {/* Batch Tag modal */}
      {batchTagOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Bulk tag selected items"
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/70 p-3"
        >
          <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium text-zinc-100">Tag {selectedIds.length} selected items</h2>
              <button
                type="button"
                disabled={bulkTagBusy}
                onClick={() => setBatchTagOpen(false)}
                aria-label="Close tag dialog"
                className="p-1.5 text-zinc-400 hover:text-zinc-100 disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const clean = batchTagInput.trim().toLowerCase();
                if (!clean || bulkTagBusy) return;
                setBulkTagBusy(true);
                void handlePatch({ ids: selectedIds, add_tags: [clean] })
                  .then(() => setBatchTagInput(""))
                  .finally(() => setBulkTagBusy(false));
              }}
              className="flex gap-2"
            >
              <input
                value={batchTagInput}
                disabled={bulkTagBusy}
                onChange={(e) => setBatchTagInput(e.target.value)}
                list="batch-tag-suggestions"
                placeholder="Add a tag..."
                autoFocus
                className="flex-1 min-h-[44px] rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 disabled:opacity-60"
              />
              <datalist id="batch-tag-suggestions">
                {allTagNames.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
              <button
                type="submit"
                aria-busy={bulkTagBusy}
                disabled={bulkTagBusy || !batchTagInput.trim()}
                className="min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-4 font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
              >
                {bulkTagBusy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
                <span>{bulkTagBusy ? "Tagging…" : "Add tag"}</span>
              </button>
            </form>
            {(() => {
              const selectedTags = Array.from(
                new Set(items.filter((it) => selectedIds.includes(it.id)).flatMap((it) => it.tags))
              ).sort();
              return selectedTags.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-[11px] text-zinc-400">Tags on selected items (tap × to remove):</div>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        disabled={bulkTagBusy}
                        onClick={() => {
                          setBulkTagBusy(true);
                          void handlePatch({ ids: selectedIds, remove_tags: [tag] }).finally(() => setBulkTagBusy(false));
                        }}
                        className="min-h-[32px] inline-flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                      >
                        <span>#{tag}</span>
                        <X className="w-3 h-3 text-zinc-400" />
                      </button>
                    ))}
                  </div>
                </div>
              ) : null;
            })()}
            <div className="flex justify-end">
              <button
                type="button"
                disabled={bulkTagBusy}
                onClick={() => setBatchTagOpen(false)}
                className="min-h-[40px] rounded-lg bg-zinc-800 px-4 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Group modal */}
      {batchGroupOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Add selected items to group"
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/70 p-3"
        >
          <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium text-zinc-100">Add {selectedIds.length} items to group</h2>
              <button
                type="button"
                disabled={bulkGroupBusy}
                onClick={() => setBatchGroupOpen(false)}
                aria-label="Close group dialog"
                className="p-1.5 text-zinc-400 hover:text-zinc-100 disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {(appState?.groups.length ?? 0) > 0 && (
              <div className="max-h-44 overflow-y-auto space-y-1">
                {(appState?.groups ?? []).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    disabled={bulkGroupBusy}
                    onClick={() => {
                      setBulkGroupBusy(true);
                      void handleAddGroupItems(g.id, selectedIds)
                        .then(() => setBatchGroupOpen(false))
                        .finally(() => setBulkGroupBusy(false));
                    }}
                    className="w-full min-h-[40px] flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-left hover:bg-zinc-800 disabled:opacity-60"
                  >
                    <span className="truncate font-medium text-zinc-100">
                      <span className="text-zinc-400 mr-1.5">[{g.type}]</span>
                      {g.name}
                    </span>
                    <span className="text-[11px] text-zinc-500 tabular-nums">
                      {bulkGroupBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" /> : g.item_count}
                    </span>
                  </button>
                ))}
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const clean = batchGroupNewName.trim();
                if (!clean || bulkGroupBusy) return;
                setBulkGroupBusy(true);
                void createGroup({ type: batchGroupNewType, name: clean })
                  .then((created) => handleAddGroupItems(created.id, selectedIds))
                  .then(() => {
                    setBatchGroupNewName("");
                    setBatchGroupOpen(false);
                  })
                  .catch((err) => setError(err instanceof Error ? err.message : "Failed to create group"))
                  .finally(() => setBulkGroupBusy(false));
              }}
              className="border-t border-zinc-800 pt-3 space-y-2"
            >
              <div className="text-[11px] font-medium text-zinc-300">Or create a new group</div>
              <div className="flex gap-2">
                <select
                  aria-label="New group type"
                  disabled={bulkGroupBusy}
                  value={batchGroupNewType}
                  onChange={(e) => setBatchGroupNewType(e.target.value as "project" | "pack" | "collection")}
                  className="min-h-[44px] rounded-lg border border-zinc-700 bg-zinc-900 px-2 text-xs text-zinc-200 disabled:opacity-60"
                >
                  <option value="project">Project</option>
                  <option value="pack">Pack</option>
                  <option value="collection">Collection</option>
                </select>
                <input
                  value={batchGroupNewName}
                  disabled={bulkGroupBusy}
                  onChange={(e) => setBatchGroupNewName(e.target.value)}
                  placeholder="Group name..."
                  className="flex-1 min-h-[44px] rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 disabled:opacity-60"
                />
              </div>
              <button
                type="submit"
                aria-busy={bulkGroupBusy}
                disabled={!batchGroupNewName.trim() || bulkGroupBusy}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-amber-500 font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-60"
              >
                {bulkGroupBusy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
                <span>{bulkGroupBusy ? "Adding items…" : "Create & add items"}</span>
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Pick some modal from Junk Finder */}
      {pickSubsetGroup && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Pick files from ${pickSubsetGroup.label}`}
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/70 p-3"
        >
          <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-sm font-medium text-zinc-100 truncate">Pick files — {pickSubsetGroup.label}</h2>
                <p className="text-[11px] text-zinc-400">{pickSubsetIds.length} of {pickSubsetGroup.items.length} selected</p>
              </div>
              <button
                type="button"
                onClick={() => setPickSubsetGroup(null)}
                aria-label="Close pick files dialog"
                className="p-1.5 text-zinc-400 hover:text-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setPickSubsetIds(pickSubsetGroup.items.map((i) => i.id))}
                className="min-h-[36px] rounded bg-zinc-800 px-2.5 text-zinc-200 hover:bg-zinc-700"
              >
                Select all
              </button>
              <button
                type="button"
                onClick={() => setPickSubsetIds([])}
                className="min-h-[36px] rounded bg-zinc-800 px-2.5 text-zinc-200 hover:bg-zinc-700"
              >
                Select none
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800/70">
              {pickSubsetGroup.items.map((it) => {
                const checked = pickSubsetIds.includes(it.id);
                return (
                  <label
                    key={it.id}
                    className="flex items-center gap-2.5 px-2.5 py-2 min-h-[44px] cursor-pointer hover:bg-zinc-800/60"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setPickSubsetIds((prev) =>
                          prev.includes(it.id) ? prev.filter((x) => x !== it.id) : [...prev, it.id]
                        )
                      }
                      className="w-4 h-4 rounded border-zinc-600 bg-zinc-950 text-amber-500 shrink-0"
                    />
                    <span className="flex-1 min-w-0 truncate font-mono text-[11px] text-zinc-200">{it.rel_path}</span>
                    <span className="shrink-0 text-[11px] text-zinc-500 tabular-nums">{formatBytes(it.size)}</span>
                  </label>
                );
              })}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPickSubsetGroup(null)}
                className="min-h-[44px] rounded-lg bg-zinc-800 px-4 text-zinc-200 hover:bg-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={pickSubsetIds.length === 0}
                onClick={() => {
                  const chosen = pickSubsetGroup.items.filter((i) => pickSubsetIds.includes(i.id));
                  requestTrash(chosen, false, pickSubsetGroup.label, () => void refreshJunk());
                }}
                className="min-h-[44px] rounded-lg bg-red-600 px-4 font-medium text-white hover:bg-red-500 disabled:opacity-40"
              >
                Trash {pickSubsetIds.length} selected
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Move to Trash confirm sheet */}
      {trashModalTargets && (() => {
        const summary = summarizeTrashTargets(trashModalTargets.items);
        const elapsedMs = activeJob ? Math.max(0, jobNowMs - activeJob.started_at * 1000) : 0;
        const showBar = Boolean(
          trashBusy &&
            activeJob &&
            (activeJob.kind === "trash" || activeJob.kind === "junk_trash") &&
            shouldShowJobProgress(activeJob.total, elapsedMs)
        );
        const pct =
          activeJob && activeJob.total > 0 ? Math.min(100, Math.round((activeJob.done / activeJob.total) * 100)) : 0;
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm move to Trash"
            className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/75 p-3"
          >
            <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs shadow-2xl">
              <div className="flex items-start gap-2.5">
                <div className="p-2 rounded-lg bg-red-500/15 text-red-400 shrink-0">
                  <Trash2 className="w-4 h-4" />
                </div>
                <div className="min-w-0 space-y-1">
                  <h2 className="text-sm font-semibold text-zinc-100">
                    Move {summary.count} {summary.count === 1 ? "item" : "items"} ({formatBytes(summary.totalBytes)}) to Trash?
                  </h2>
                  <p className="text-zinc-400">
                    Files move into <code className="font-mono text-zinc-300">{appState?.trash_dir ?? "_Stash_Trash"}</code>{" "}
                    and stay recoverable with tags, groups, favorites, and notes intact.
                  </p>
                </div>
              </div>
              <ul className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 space-y-1 text-[11px] text-zinc-300">
                {summary.sampleNames.map((n, idx) => (
                  <li key={idx} className="truncate font-mono">
                    {n}
                  </li>
                ))}
                {summary.extraCount > 0 && (
                  <li className="text-zinc-500">+ {summary.extraCount} more…</li>
                )}
              </ul>
              {showBar && activeJob && (
                <div
                  role="status"
                  aria-live="polite"
                  className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-red-100 font-medium">
                    <span className="flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-red-300" />
                      <span>
                        Moving {activeJob.done} of {activeJob.total}…
                      </span>
                    </span>
                    <span className="text-[11px] tabular-nums text-red-200">{formatElapsed(elapsedMs)}</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                    <div className="h-full bg-red-500 transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={trashBusy}
                  onClick={() => setTrashModalTargets(null)}
                  className="min-h-[44px] rounded-lg border border-zinc-700 bg-zinc-800 px-4 font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  aria-busy={trashBusy}
                  disabled={trashBusy}
                  onClick={() => void confirmTrash()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-red-600 px-4 font-medium text-white hover:bg-red-500 disabled:opacity-70"
                >
                  {trashBusy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
                  <span>
                    {trashBusy
                      ? `Moving ${summary.count} ${summary.count === 1 ? "item" : "items"} to Trash…`
                      : "Move to Trash"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Pick duplicate copies modal */}
      {dupPickModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Pick duplicate copies to move to Trash"
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/75 p-3"
        >
          <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs shadow-2xl">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-sm font-medium text-zinc-100">Pick duplicate copies to trash</h2>
                <p className="text-[11px] text-zinc-400 truncate">Keeping: {dupPickModal.keepItem.rel_path}</p>
              </div>
              <button
                type="button"
                onClick={() => setDupPickModal(null)}
                aria-label="Close pick duplicates dialog"
                className="p-1.5 text-zinc-400 hover:text-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800/70">
              {dupPickModal.group.items.map((it) => {
                const isKeep = it.id === dupPickModal.keepItem.id;
                const checked = dupPickModal.selectedTrashIds.includes(it.id);
                return (
                  <label
                    key={it.id}
                    className={`flex items-center gap-2.5 px-2.5 py-2 min-h-[44px] ${
                      isKeep ? "opacity-60 cursor-not-allowed bg-amber-500/10" : "cursor-pointer hover:bg-zinc-800/60"
                    }`}
                  >
                    <input
                      type="checkbox"
                      disabled={isKeep}
                      checked={!isKeep && checked}
                      onChange={() => {
                        if (isKeep) return;
                        setDupPickModal((prev) =>
                          prev
                            ? {
                                ...prev,
                                selectedTrashIds: prev.selectedTrashIds.includes(it.id)
                                  ? prev.selectedTrashIds.filter((x) => x !== it.id)
                                  : [...prev.selectedTrashIds, it.id],
                              }
                            : null
                        );
                      }}
                      className="w-4 h-4 rounded border-zinc-600 bg-zinc-950 text-amber-500 shrink-0"
                    />
                    <span className="flex-1 min-w-0 font-mono text-[11px] text-zinc-200 break-all">
                      {isKeep ? "[KEEP] " : ""}
                      {it.rel_path}
                    </span>
                    <span className="shrink-0 text-[11px] text-zinc-500 tabular-nums">{formatBytes(it.size)}</span>
                  </label>
                );
              })}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDupPickModal(null)}
                className="min-h-[44px] rounded-lg bg-zinc-800 px-4 text-zinc-200 hover:bg-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={dupPickModal.selectedTrashIds.length === 0}
                onClick={() => {
                  const chosen = dupPickModal.group.items.filter((i) =>
                    dupPickModal.selectedTrashIds.includes(i.id)
                  );
                  openResolveGroupConfirm(dupPickModal.group, dupPickModal.keepItem, chosen);
                }}
                className="min-h-[44px] rounded-lg bg-red-600 px-4 font-medium text-white hover:bg-red-500 disabled:opacity-40"
              >
                Trash {dupPickModal.selectedTrashIds.length} selected
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Duplicate Resolve sheet */}
      {dupResolveConfirm && (() => {
        const elapsedMs = activeJob ? Math.max(0, jobNowMs - activeJob.started_at * 1000) : 0;
        const showBar = Boolean(
          dupsBusy &&
            activeJob &&
            activeJob.kind === "duplicates_resolve" &&
            shouldShowJobProgress(activeJob.total, elapsedMs)
        );
        const pct =
          activeJob && activeJob.total > 0 ? Math.min(100, Math.round((activeJob.done / activeJob.total) * 100)) : 0;
        const grpCnt = dupResolveConfirm.payload.length;
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm duplicate resolution"
            className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/75 p-3"
          >
            <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs shadow-2xl">
              <div className="flex items-start gap-2.5">
                <div className="p-2 rounded-lg bg-red-500/15 text-red-400 shrink-0">
                  <Trash2 className="w-4 h-4" />
                </div>
                <div className="min-w-0 space-y-1">
                  <h2 className="text-sm font-semibold text-zinc-100">{dupResolveConfirm.title}</h2>
                  <p className="text-zinc-400">{dupResolveConfirm.subtitle}</p>
                </div>
              </div>
              <ul className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 space-y-1 text-[11px] text-zinc-300 max-h-44 overflow-y-auto">
                {dupResolveConfirm.paths.map((p, idx) => (
                  <li key={idx} className="font-mono break-all">
                    {p}
                  </li>
                ))}
                {dupResolveConfirm.extraCount > 0 && (
                  <li className="text-zinc-500">+ {dupResolveConfirm.extraCount} more…</li>
                )}
              </ul>
              {showBar && activeJob && (
                <div
                  role="status"
                  aria-live="polite"
                  className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-red-100 font-medium">
                    <span className="flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-red-300" />
                      <span>
                        Resolving {activeJob.done} of {activeJob.total}…
                      </span>
                    </span>
                    <span className="text-[11px] tabular-nums text-red-200">{formatElapsed(elapsedMs)}</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                    <div className="h-full bg-red-500 transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={dupsBusy}
                  onClick={() => setDupResolveConfirm(null)}
                  className="min-h-[44px] rounded-lg border border-zinc-700 bg-zinc-800 px-4 font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  aria-busy={dupsBusy}
                  disabled={dupsBusy}
                  onClick={() => void confirmResolveDuplicates()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-red-600 px-4 font-medium text-white hover:bg-red-500 disabled:opacity-70"
                >
                  {dupsBusy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
                  <span>
                    {dupsBusy
                      ? `Resolving ${grpCnt} ${grpCnt === 1 ? "group" : "groups"}…`
                      : "Move to Trash"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Confirm Folder Trash sheet */}
      {trashFolderModal && (() => {
        const needsTyped = requiresTypedFolderConfirm(trashFolderModal.total_count);
        const typedValid = !needsTyped || trashFolderTypedName.trim() === trashFolderModal.name;
        const elapsedMs = activeJob ? Math.max(0, jobNowMs - activeJob.started_at * 1000) : 0;
        const showBar = Boolean(
          trashFolderBusy &&
            activeJob &&
            activeJob.kind === "trash_folder" &&
            shouldShowJobProgress(activeJob.total, elapsedMs)
        );
        const pct =
          activeJob && activeJob.total > 0 ? Math.min(100, Math.round((activeJob.done / activeJob.total) * 100)) : 0;
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm move folder to Trash"
            className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/75 p-3"
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (typedValid && !trashFolderBusy) void confirmTrashFolder();
              }}
              className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs shadow-2xl"
            >
              <div className="flex items-start gap-2.5">
                <div className="p-2 rounded-lg bg-red-500/15 text-red-400 shrink-0">
                  <Trash2 className="w-4 h-4" />
                </div>
                <div className="min-w-0 space-y-1">
                  <h2 className="text-sm font-semibold text-zinc-100">
                    Move folder to Trash?
                  </h2>
                  <p className="text-zinc-400">
                    All {trashFolderModal.total_count} {trashFolderModal.total_count === 1 ? "file" : "files"} (
                    {formatBytes(trashFolderModal.total_size ?? 0)}) inside{" "}
                    <code className="font-mono text-zinc-200 break-all">{trashFolderModal.path}</code> will move to{" "}
                    <code className="font-mono text-zinc-300">{appState?.trash_dir ?? "_Stash_Trash"}</code> and remain recoverable.
                  </p>
                </div>
              </div>

              {needsTyped && (
                <label className="block space-y-1 text-[11px] text-amber-200">
                  <span>
                    Large folder (&gt;100 files): type{" "}
                    <code className="font-mono font-semibold text-white">{trashFolderModal.name}</code> to confirm
                  </span>
                  <input
                    value={trashFolderTypedName}
                    disabled={trashFolderBusy}
                    onChange={(e) => setTrashFolderTypedName(e.target.value)}
                    placeholder={trashFolderModal.name}
                    autoFocus
                    className="w-full min-h-[44px] rounded-lg border border-red-500/40 bg-zinc-900 px-3 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-red-400 disabled:opacity-60"
                  />
                </label>
              )}

              {showBar && activeJob && (
                <div
                  role="status"
                  aria-live="polite"
                  className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-red-100 font-medium">
                    <span className="flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-red-300" />
                      <span>
                        Moving {activeJob.done} of {activeJob.total}…
                      </span>
                    </span>
                    <span className="text-[11px] tabular-nums text-red-200">{formatElapsed(elapsedMs)}</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                    <div className="h-full bg-red-500 transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={trashFolderBusy}
                  onClick={() => setTrashFolderModal(null)}
                  className="min-h-[44px] rounded-lg border border-zinc-700 bg-zinc-800 px-4 font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  aria-busy={trashFolderBusy}
                  disabled={!typedValid || trashFolderBusy}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-red-600 px-4 font-medium text-white hover:bg-red-500 disabled:opacity-70"
                >
                  {trashFolderBusy && <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none" />}
                  <span>
                    {trashFolderBusy
                      ? `Moving ${trashFolderModal.total_count} to Trash…`
                      : "Trash folder"}
                  </span>
                </button>
              </div>
            </form>
          </div>
        );
      })()}

      {/* Partial failures detail sheet */}
      {partialFailuresModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Partial failure details"
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/75 p-3"
        >
          <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-4 space-y-3 text-xs shadow-2xl">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                <h2 className="text-sm font-semibold text-zinc-100 truncate">{partialFailuresModal.title}</h2>
              </div>
              <button
                type="button"
                onClick={() => setPartialFailuresModal(null)}
                aria-label="Close details"
                className="p-1.5 text-zinc-400 hover:text-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800/80">
              {partialFailuresModal.failures.map((f, i) => (
                <div key={`${f.id}-${i}`} className="px-3 py-2 space-y-0.5">
                  <div className="font-mono text-[11px] text-zinc-200 break-all">{f.path || f.id}</div>
                  <div className="text-[11px] text-red-400">{f.error}</div>
                </div>
              ))}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setPartialFailuresModal(null)}
                className="min-h-[44px] rounded-lg bg-zinc-800 px-4 font-medium text-zinc-100 hover:bg-zinc-700"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Background / recovered running job progress banner (when no modal is showing it) */}
      {activeJob &&
        !trashModalTargets &&
        !dupResolveConfirm &&
        !trashFolderModal &&
        moveTarget === null && (() => {
          const elapsedMs = Math.max(0, jobNowMs - activeJob.started_at * 1000);
          const pct = activeJob.total > 0 ? Math.min(100, Math.round((activeJob.done / activeJob.total) * 100)) : 0;
          const showBar = shouldShowJobProgress(activeJob.total, elapsedMs);
          return (
            <div
              role="status"
              aria-live="polite"
              className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] md:bottom-16 left-1/2 -translate-x-1/2 z-40 w-[min(92vw,26rem)] rounded-xl border border-amber-500/40 bg-zinc-900/95 backdrop-blur px-3.5 py-2.5 text-xs text-zinc-100 shadow-2xl space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 min-w-0 font-medium">
                  <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin motion-reduce:animate-none text-amber-400" />
                  <span className="truncate">{activeJob.label || "Working…"}</span>
                </span>
                {showBar && (
                  <span className="shrink-0 text-[11px] tabular-nums text-amber-300">
                    {activeJob.done} of {activeJob.total} · {formatElapsed(elapsedMs)}
                  </span>
                )}
              </div>
              {showBar && (
                <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                  <div className="h-full bg-amber-500 transition-all" style={{ width: `${pct}%` }} />
                </div>
              )}
            </div>
          );
        })()}

      {/* Action feedback toast (success + Undo, partial + Details, error + Retry) */}
      {statusToast && (
        <div
          role={statusToast.tone === "error" ? "alert" : "status"}
          aria-live={statusToast.tone === "error" ? "assertive" : "polite"}
          className={`fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] md:bottom-16 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2.5 rounded-xl border backdrop-blur px-3.5 py-2 text-xs shadow-2xl max-w-[92vw] ${
            statusToast.tone === "error"
              ? "border-red-500/50 bg-red-950/95 text-red-100"
              : statusToast.tone === "partial"
                ? "border-amber-500/50 bg-zinc-900/95 text-amber-100"
                : "border-zinc-700 bg-zinc-900/95 text-zinc-100"
          }`}
        >
          {statusToast.tone === "error" ? (
            <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
          ) : statusToast.tone === "partial" ? (
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
          ) : (
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          )}
          <span className="min-w-0 truncate">{statusToast.message}</span>
          {statusToast.batchId && (
            <button
              type="button"
              onClick={() => void handleUndoTrashToast(statusToast.batchId)}
              className="min-h-[36px] shrink-0 rounded-md bg-amber-500 px-2.5 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
            >
              Undo
            </button>
          )}
          {statusToast.failed && statusToast.failed.length > 0 && (
            <button
              type="button"
              onClick={() =>
                setPartialFailuresModal({
                  title: statusToast.message,
                  failures: statusToast.failed ?? [],
                })
              }
              className="min-h-[36px] shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
            >
              Details
            </button>
          )}
          {statusToast.onRetry && (
            <button
              type="button"
              onClick={() => {
                const retry = statusToast.onRetry;
                setStatusToast(null);
                retry?.();
              }}
              className="min-h-[36px] shrink-0 rounded-md bg-red-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-400"
            >
              Retry
            </button>
          )}
          <button
            type="button"
            onClick={() => setStatusToast(null)}
            aria-label="Dismiss notification"
            className="p-1 text-zinc-400 hover:text-zinc-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
