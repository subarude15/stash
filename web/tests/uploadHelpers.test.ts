import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FolderInfo, UploadSuggestionResponse } from "../src/api.ts";
import {
  applySuggestionToDraft,
  filterFolders,
  joinDestinationPath,
  mergeTagsNormalized,
  topQuickFolders,
} from "../src/uploadHelpers.ts";

function makeFolder(path: string, overrides: Partial<FolderInfo> = {}): FolderInfo {
  return {
    path,
    name: path ? path.split("/").pop()! : "Library root",
    depth: path ? path.split("/").length : 0,
    item_count: 1,
    total_count: 1,
    recent_count: 0,
    last_used: 100,
    ...overrides,
  };
}

describe("uploadHelpers", () => {
  it("prioritizes recent and frequent folders and filters tree cleanly", () => {
    const folders: FolderInfo[] = [
      makeFolder("", { item_count: 2, last_used: 50 }),
      makeFolder("Fonts", { item_count: 20, recent_count: 0, last_used: 100 }),
      makeFolder("Textures/Halftone", { item_count: 5, recent_count: 3, last_used: 300 }),
      makeFolder("Brushes/Procreate", { item_count: 12, recent_count: 1, last_used: 250 }),
    ];

    const quick = topQuickFolders(folders, 3);
    assert.deepEqual(
      quick.map((f) => f.path),
      ["Textures/Halftone", "Brushes/Procreate", "Fonts"]
    );

    const filtered = filterFolders(folders, "halftone");
    assert.deepEqual(
      filtered.map((f) => f.path),
      ["Textures/Halftone"]
    );
  });

  it("joins destination folders, new subfolders, and filenames safely", () => {
    assert.equal(joinDestinationPath("Textures", "Summer Pack", "grain.png"), "Textures/Summer Pack/grain.png");
    assert.equal(joinDestinationPath("", "../ignored/NewSub", "file.png"), "ignored/NewSub/file.png");
    assert.equal(joinDestinationPath("Brushes/", "/Stipple/"), "Brushes/Stipple");
  });

  it("respects user edits over suggestions while letting Use suggestion apply cleanly", () => {
    const suggestion: UploadSuggestionResponse = {
      folder: "Textures/Halftone",
      tags: ["halftone", "Grain"],
      reason: "Matched halftone",
      files: [],
    };

    // Untouched draft gets auto-filled
    const untouched = applySuggestionToDraft(
      { folder: "", tags: [] },
      suggestion,
      { userTouchedFolder: false, userTouchedTags: false }
    );
    assert.equal(untouched.folder, "Textures/Halftone");
    assert.deepEqual(untouched.tags, ["halftone", "grain"]);

    // User-edited folder/tags are never overridden silently
    const respected = applySuggestionToDraft(
      { folder: "Projects/Custom", tags: ["vip"] },
      suggestion,
      { userTouchedFolder: true, userTouchedTags: true }
    );
    assert.equal(respected.folder, "Projects/Custom");
    assert.deepEqual(respected.tags, ["vip"]);

    // Explicit "Use suggestion" tap applies suggested folder and merges suggested tags
    const forced = applySuggestionToDraft(
      { folder: "Projects/Custom", tags: ["vip"] },
      suggestion,
      { userTouchedFolder: true, userTouchedTags: true, force: true }
    );
    assert.equal(forced.folder, "Textures/Halftone");
    assert.deepEqual(forced.tags, ["vip", "halftone", "grain"]);
    assert.deepEqual(mergeTagsNormalized(["Brush ", "brush"], ["INK"]), ["brush", "ink"]);
  });
});
