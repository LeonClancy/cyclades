import type { MergeResult } from "@cyclades/contract";

export function mergeFailure(
  tip: string,
  commit: string,
  ancestorStatus: number | undefined,
): Exclude<MergeResult, "merged"> | undefined {
  if (tip !== commit) return "commitMismatch";
  if (ancestorStatus === 1) return "notFastForward";
  if (ancestorStatus !== 0) return "pushFailed";
}
