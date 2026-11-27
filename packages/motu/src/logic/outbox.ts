import type { ExecutionEvent, WorkId } from "@cyclades/contract";

export type Report = { motuSeq: number; event: ExecutionEvent };

export function nextReport(
  event: ExecutionEvent,
  last: number,
  confirmed: number,
): Report {
  return { motuSeq: Math.max(last, confirmed) + 1, event };
}

export function pendingReplay(reports: readonly Report[]) {
  const latest = new Map<WorkId, number>();
  for (const { motuSeq, event } of reports) latest.set(event.workId, motuSeq);
  return [...latest].map(([workId, motuSeq]) => ({ workId, motuSeq }));
}
