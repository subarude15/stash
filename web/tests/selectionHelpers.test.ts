import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  enterSelectModeWithItem,
  isEmptyConfirmTokenValid,
  makeTrashUndoToast,
  resolveNextSelectionAfterDelete,
  selectAllVisible,
  summarizeTrashTargets,
  toggleSelectedId,
} from "../src/selectionHelpers.ts";

describe("selectionHelpers", () => {
  it("enters select mode on long press, toggles ids, and warns on Select all > 200", () => {
    const started = enterSelectModeWithItem("a");
    assert.equal(started.selectMode, true);
    assert.deepEqual(started.selectedIds, ["a"]);

    const added = toggleSelectedId(started.selectedIds, "b");
    assert.deepEqual(added, ["a", "b"]);
    const removed = toggleSelectedId(added, "a");
    assert.deepEqual(removed, ["b"]);

    const loaded200 = Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}` }));
    const res = selectAllVisible(loaded200, 350, 200);
    assert.equal(res.selectedIds.length, 200);
    assert.ok(res.warning && res.warning.includes("350"));

    const resExact = selectAllVisible(loaded200.slice(0, 5), 5, 200);
    assert.equal(resExact.warning, null);
  });

  it("summarizes trash targets, builds 10s undo toast, validates EMPTY confirm, and advances inspector selection", () => {
    const items = [
      { id: "1", title: "A", size: 1000 },
      { id: "2", title: "B", size: 2000 },
      { id: "3", title: "C", size: 3000 },
      { id: "4", title: "D", size: 4000 },
      { id: "5", title: "E", size: 5000 },
    ];
    const sum = summarizeTrashTargets(items, 3);
    assert.equal(sum.count, 5);
    assert.equal(sum.totalBytes, 15000);
    assert.deepEqual(sum.sampleNames, ["A", "B", "C"]);
    assert.equal(sum.extraCount, 2);

    const toast = makeTrashUndoToast("batch-123", 5, 1000);
    assert.equal(toast.batchId, "batch-123");
    assert.equal(toast.expiresAt, 11_000);
    assert.equal(toast.label, "Moved 5 items to Trash");

    assert.equal(isEmptyConfirmTokenValid("EMPTY"), true);
    assert.equal(isEmptyConfirmTokenValid(" empty "), false);
    assert.equal(isEmptyConfirmTokenValid(""), false);

    assert.equal(resolveNextSelectionAfterDelete("prev-1", "next-2"), "next-2");
    assert.equal(resolveNextSelectionAfterDelete("prev-1", null), "prev-1");
    assert.equal(resolveNextSelectionAfterDelete(null, null), null);
  });
});
