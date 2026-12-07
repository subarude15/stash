import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildJobToast,
  clearPendingIds,
  formatElapsed,
  mergePendingIds,
  pickRecoverableJobs,
  shouldShowJobProgress,
  type JobLike,
} from "../src/jobHelpers.ts";

function makeJob(overrides: Partial<JobLike> = {}): JobLike {
  return {
    id: "job-1",
    kind: "trash",
    label: "Moving 12 items to Trash…",
    batch_id: "batch-1",
    status: "done",
    done: 12,
    total: 12,
    error: "",
    item_ids: ["a", "b"],
    result: { batch_id: "batch-1", count: 12, failed: [] },
    started_at: 1000,
    updated_at: 1002,
    finished_at: 1002,
    ...overrides,
  };
}

test("shouldShowJobProgress triggers for >25 items immediately or >=1.2s elapsed", () => {
  assert.equal(shouldShowJobProgress(1, 0), false);
  assert.equal(shouldShowJobProgress(25, 500), false);
  assert.equal(shouldShowJobProgress(26, 0), true);
  assert.equal(shouldShowJobProgress(3, 1200), true);
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(15400), "15s");
  assert.equal(formatElapsed(75000), "1m 15s");
});

test("buildJobToast uses server counts, undo batchId, and partial/failure details", () => {
  const ok = buildJobToast(makeJob({ kind: "trash", result: { batch_id: "b-9", count: 12, failed: [] } }));
  assert.equal(ok.tone, "success");
  assert.equal(ok.message, "Moved 12 items to Trash");
  assert.equal(ok.batchId, "b-9");

  const partial = buildJobToast(
    makeJob({
      kind: "trash",
      status: "partial",
      done: 12,
      total: 12,
      error: "1 failed",
      result: {
        batch_id: "b-part",
        count: 11,
        failed: [{ id: "x", path: "bad.png", error: "Protected" }],
      },
    }),
  );
  assert.equal(partial.tone, "partial");
  assert.equal(partial.message, "Moved 11 of 12 items to Trash; 1 failed");
  assert.equal(partial.failed.length, 1);
  assert.equal(partial.batchId, "b-part");

  const err = buildJobToast(
    makeJob({
      kind: "empty_trash",
      status: "failed",
      error: "Nothing emptied",
      result: { count: 0, failed: [{ id: "x", path: "x", error: "Outside trash" }] },
    }),
  );
  assert.equal(err.tone, "error");
  assert.equal(err.message, "Nothing emptied");
  assert.equal(err.batchId, undefined);
});

test("pending item set merges and clears cleanly without optimistic removal", () => {
  const s1 = mergePendingIds(new Set(["i1"]), ["i2", "i3"]);
  assert.deepEqual([...s1], ["i1", "i2", "i3"]);
  const s2 = clearPendingIds(s1, ["i2"]);
  assert.deepEqual([...s2], ["i1", "i3"]);
});

test("pickRecoverableJobs finds running or recent unseen job on reload", () => {
  const jobs: JobLike[] = [
    makeJob({ id: "old-done", status: "done", finished_at: 800 }),
    makeJob({ id: "recent-done", status: "done", finished_at: 990 }),
    makeJob({ id: "active-1", status: "running", finished_at: null, started_at: 995 }),
  ];
  const res1 = pickRecoverableJobs(jobs, 1000, new Set());
  assert.equal(res1.running?.id, "active-1");
  assert.equal(res1.recentFinished?.id, "recent-done");

  const res2 = pickRecoverableJobs(jobs, 1000, new Set(["active-1", "recent-done"]));
  assert.equal(res2.running, null);
  assert.equal(res2.recentFinished, null);
});
