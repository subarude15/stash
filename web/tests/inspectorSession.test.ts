import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Item } from "../src/api.ts";
import { mergeUpdatedItems, resolveInspectorNav } from "../src/inspectorSession.ts";

function makeItem(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    root_id: 1,
    rel_path: `${id}.png`,
    filename: `${id}.png`,
    ext: "png",
    size: 100,
    mtime_ns: 1000,
    hash: null,
    title: id,
    kind: "image",
    apps: [],
    review: "unreviewed",
    favorite: true,
    status: "",
    notes: "",
    tags: [],
    groups: [],
    preview: "ready",
    preview_l: true,
    availability: "present",
    missing_since: null,
    duplicate_count: 1,
    reconcile_candidates: [],
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

describe("resolveInspectorNav", () => {
  it("keeps un-hearted item open in Favorites and navigates from its last position", () => {
    const a = makeItem("a", { favorite: true });
    const b = makeItem("b", { favorite: true });
    const c = makeItem("c", { favorite: true });
    const items = [a, b, c];

    // Before edit: b is at index 1 between a and c.
    const initial = resolveInspectorNav(items, "b", null);
    assert.equal(initial.activeItem?.id, "b");
    assert.equal(initial.prevId, "a");
    assert.equal(initial.nextId, "c");
    assert.equal(initial.anchorIndex, 1);

    // After un-hearting while pinned in-place: heart shows off and prev/next stay valid.
    const unheartedB = { ...b, favorite: false };
    const inPlaceItems = mergeUpdatedItems(items, [unheartedB]);
    const pinnedState = { item: unheartedB, anchorIndex: initial.anchorIndex };
    const whileInPlace = resolveInspectorNav(inPlaceItems, "b", pinnedState);
    assert.equal(whileInPlace.activeItem?.favorite, false);
    assert.equal(whileInPlace.prevId, "a");
    assert.equal(whileInPlace.nextId, "c");

    // Re-hearting updates activeItem cleanly back to favorite: true.
    const reheartedB = { ...unheartedB, favorite: true };
    const afterReheart = resolveInspectorNav(
      mergeUpdatedItems(inPlaceItems, [reheartedB]),
      "b",
      { item: reheartedB, anchorIndex: initial.anchorIndex }
    );
    assert.equal(afterReheart.activeItem?.favorite, true);
    assert.equal(afterReheart.prevId, "a");
    assert.equal(afterReheart.nextId, "c");

    // Even if a background refresh removes b from the filtered list [a, c],
    // b stays open in the detail view and prev/next still resolve to a and c.
    const droppedItems = [a, c];
    const whileDropped = resolveInspectorNav(droppedItems, "b", pinnedState);
    assert.equal(whileDropped.activeItem?.id, "b");
    assert.equal(whileDropped.activeItem?.favorite, false);
    assert.equal(whileDropped.prevId, "a");
    assert.equal(whileDropped.nextId, "c");
  });

  it("handles boundary anchor positions when open item drops from filtered list", () => {
    const a = makeItem("a");
    const b = makeItem("b");
    const c = makeItem("c");

    // First item (index 0) drops out -> [b, c]: no prev, next is b.
    const firstDropped = resolveInspectorNav([b, c], "a", {
      item: { ...a, review: "reviewed" },
      anchorIndex: 0,
    });
    assert.equal(firstDropped.activeItem?.review, "reviewed");
    assert.equal(firstDropped.prevId, null);
    assert.equal(firstDropped.nextId, "b");

    // Last item (index 2) drops out -> [a, b]: prev is b, no next.
    const lastDropped = resolveInspectorNav([a, b], "c", {
      item: { ...c, tags: [] },
      anchorIndex: 2,
    });
    assert.equal(lastDropped.activeItem?.id, "c");
    assert.equal(lastDropped.prevId, "b");
    assert.equal(lastDropped.nextId, null);

    // Only item (index 0) drops out -> []: stays visible with no prev/next.
    const soloDropped = resolveInspectorNav([], "a", {
      item: { ...a, favorite: false },
      anchorIndex: 0,
    });
    assert.equal(soloDropped.activeItem?.id, "a");
    assert.equal(soloDropped.prevId, null);
    assert.equal(soloDropped.nextId, null);
  });

  it("returns null once closed (selectedId cleared)", () => {
    const a = makeItem("a");
    const closed = resolveInspectorNav([a], null, null);
    assert.equal(closed.activeItem, null);
    assert.equal(closed.prevId, null);
    assert.equal(closed.nextId, null);
  });
});
