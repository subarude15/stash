import type { Item } from "./api.ts";

export interface SelectionState {
  selectMode: boolean;
  selectedIds: string[];
}

export function enterSelectModeWithItem(id: string): SelectionState {
  return { selectMode: true, selectedIds: [id] };
}

export function toggleSelectedId(prevIds: string[], id: string): string[] {
  return prevIds.includes(id) ? prevIds.filter((x) => x !== id) : [...prevIds, id];
}

export function selectAllVisible(
  items: { id: string }[],
  total: number,
  cap = 200
): { selectedIds: string[]; warning: string | null } {
  const selectedIds = items.map((i) => i.id);
  if (total > selectedIds.length) {
    return {
      selectedIds,
      warning: `Selected ${selectedIds.length} loaded items (${total} total). Use Load more to include items beyond ${cap}.`,
    };
  }
  if (selectedIds.length > cap) {
    return {
      selectedIds,
      warning: `${selectedIds.length} items selected (large batch over ${cap}).`,
    };
  }
  return { selectedIds, warning: null };
}

export function summarizeTrashTargets(
  items: Pick<Item, "id" | "title" | "size">[],
  limitNames = 4
): { count: number; totalBytes: number; sampleNames: string[]; extraCount: number } {
  let totalBytes = 0;
  const names: string[] = [];
  for (const it of items) {
    totalBytes += it.size || 0;
    if (names.length < limitNames) names.push(it.title);
  }
  return {
    count: items.length,
    totalBytes,
    sampleNames: names,
    extraCount: Math.max(0, items.length - names.length),
  };
}

export interface TrashUndoToast {
  batchId: string;
  count: number;
  label: string;
  expiresAt: number;
}

export function makeTrashUndoToast(batchId: string, count: number, now = Date.now()): TrashUndoToast {
  return {
    batchId,
    count,
    label: `Moved ${count} ${count === 1 ? "item" : "items"} to Trash`,
    expiresAt: now + 10_000,
  };
}

export function resolveNextSelectionAfterDelete(
  prevId: string | null,
  nextId: string | null
): string | null {
  return nextId ?? prevId ?? null;
}

export function isEmptyConfirmTokenValid(token: string): boolean {
  return token.trim() === "EMPTY";
}
