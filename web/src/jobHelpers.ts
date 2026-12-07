export interface JobFailureLike {
  id: string;
  path?: string;
  error: string;
}

export interface JobLike {
  id: string;
  kind: string;
  label: string;
  batch_id: string;
  status: "running" | "done" | "partial" | "failed";
  done: number;
  total: number;
  error: string;
  item_ids?: string[];
  result?: {
    batch_id?: string;
    count?: number;
    total_bytes?: number;
    failed?: JobFailureLike[];
    trashed_item_ids?: string[];
    moved_ids?: string[];
  };
  started_at: number;
  updated_at: number;
  finished_at: number | null;
}

export interface JobToastDescriptor {
  tone: "success" | "partial" | "error";
  message: string;
  batchId?: string;
  failed: JobFailureLike[];
}

export function shouldShowJobProgress(total: number, elapsedMs: number): boolean {
  return total > 25 || elapsedMs >= 1200;
}

export function formatElapsed(elapsedMs: number): string {
  const secs = Math.max(0, Math.floor(elapsedMs / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

function actionPastPhrase(kind: string, count: number, total?: number): string {
  const ofTotal = total !== undefined && total > count ? ` of ${total}` : "";
  switch (kind) {
    case "trash":
    case "junk_trash":
      return `Moved ${count}${ofTotal} ${ (total ?? count) === 1 ? "item" : "items" } to Trash`;
    case "trash_folder":
      return `Moved ${count}${ofTotal} ${ (total ?? count) === 1 ? "item" : "items" } from folder to Trash`;
    case "restore":
      return `Restored ${count}${ofTotal} ${ (total ?? count) === 1 ? "item" : "items" }`;
    case "empty_trash":
      return `Permanently deleted ${count}${ofTotal} ${ (total ?? count) === 1 ? "item" : "items" }`;
    case "move":
      return `Moved ${count}${ofTotal} ${ (total ?? count) === 1 ? "item" : "items" }`;
    case "duplicates_resolve":
      return `Moved ${count}${ofTotal} duplicate ${ (total ?? count) === 1 ? "copy" : "copies" } to Trash`;
    default:
      return `Updated ${count}${ofTotal} ${ (total ?? count) === 1 ? "item" : "items" }`;
  }
}

export function formatServerResultLabel(job: JobLike): string {
  const count = job.result?.count ?? job.done ?? 0;
  return actionPastPhrase(job.kind, count);
}

export function buildJobToast(job: JobLike): JobToastDescriptor {
  const count = job.result?.count ?? 0;
  const failed = job.result?.failed ?? [];
  const batchId = job.result?.batch_id || job.batch_id || undefined;
  const undoable =
    batchId &&
    (job.kind === "trash" ||
      job.kind === "junk_trash" ||
      job.kind === "trash_folder" ||
      job.kind === "duplicates_resolve");

  if (job.status === "done") {
    return {
      tone: "success",
      message: formatServerResultLabel(job),
      batchId: undoable && count > 0 ? batchId : undefined,
      failed: [],
    };
  }

  if (job.status === "partial") {
    const total = count + failed.length;
    const base = actionPastPhrase(job.kind, count, total);
    return {
      tone: "partial",
      message: `${base}; ${failed.length} failed`,
      batchId: undoable && count > 0 ? batchId : undefined,
      failed,
    };
  }

  return {
    tone: "error",
    message: job.error || (failed[0]?.error ? `Action failed: ${failed[0].error}` : "Action failed"),
    failed,
  };
}

export function mergePendingIds(current: Set<string>, addIds: Iterable<string>): Set<string> {
  const next = new Set(current);
  for (const id of addIds) {
    if (id) next.add(id);
  }
  return next;
}

export function clearPendingIds(current: Set<string>, removeIds: Iterable<string>): Set<string> {
  const next = new Set(current);
  for (const id of removeIds) {
    next.delete(id);
  }
  return next;
}

export function pickRecoverableJobs<T extends JobLike>(
  jobs: T[],
  nowSec: number,
  seenJobIds: Set<string> = new Set(),
  recentWindowSec = 120,
): { running: T | null; recentFinished: T | null } {
  let running: T | null = null;
  let recentFinished: T | null = null;
  for (const job of jobs) {
    if (seenJobIds.has(job.id)) continue;
    if (job.status === "running") {
      if (!running || job.started_at > running.started_at) {
        running = job;
      }
      continue;
    }
    if (job.finished_at !== null && nowSec - job.finished_at <= recentWindowSec) {
      if (!recentFinished || (job.finished_at ?? 0) > (recentFinished.finished_at ?? 0)) {
        recentFinished = job;
      }
    }
  }
  return { running, recentFinished };
}
