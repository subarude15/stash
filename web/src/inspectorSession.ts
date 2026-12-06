import type { Item } from "./api.ts";

export interface InspectorPin {
  item: Item;
  anchorIndex: number;
}

/**
 * Resolves the active inspected item and prev/next navigation targets.
 * Keeps an open item visible in the detail view and preserves prev/next
 * navigation from its last list position even after an edit causes it to
 * stop matching the active filters.
 */
export function resolveInspectorNav(
  items: Item[],
  selectedId: string | null,
  pin: InspectorPin | null
): {
  activeItem: Item | null;
  prevId: string | null;
  nextId: string | null;
  anchorIndex: number;
} {
  if (!selectedId) {
    return { activeItem: null, prevId: null, nextId: null, anchorIndex: -1 };
  }
  const idx = items.findIndex((i) => i.id === selectedId);
  if (idx >= 0) {
    const activeItem = pin && pin.item.id === selectedId ? pin.item : items[idx];
    return {
      activeItem,
      prevId: idx > 0 ? items[idx - 1].id : null,
      nextId: idx < items.length - 1 ? items[idx + 1].id : null,
      anchorIndex: idx,
    };
  }
  if (pin && pin.item.id === selectedId) {
    const anchor = Math.max(0, Math.min(pin.anchorIndex, items.length));
    const prevIdx = anchor - 1;
    const nextIdx = anchor;
    return {
      activeItem: pin.item,
      prevId: prevIdx >= 0 && prevIdx < items.length ? items[prevIdx].id : null,
      nextId: nextIdx >= 0 && nextIdx < items.length ? items[nextIdx].id : null,
      anchorIndex: anchor,
    };
  }
  return { activeItem: null, prevId: null, nextId: null, anchorIndex: -1 };
}

export function mergeUpdatedItems(items: Item[], updated: Item[]): Item[] {
  if (updated.length === 0) return items;
  const byId = new Map(updated.map((it) => [it.id, it]));
  return items.map((it) => byId.get(it.id) ?? it);
}
