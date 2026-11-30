import type { Machine, Work } from "@cyclades/contract";
import { failure } from "./routing";

export function mergeTarget(
  work: Work,
  features: Machine["repoFeatures"],
  completion:
    | { branch?: string | undefined; commit?: string | undefined }
    | undefined,
  commit: string,
  hasActiveMerge: boolean,
) {
  if (work.state !== "completed")
    return failure("conflict", "Work is not completed.");
  if (completion?.commit !== commit)
    return failure(
      "conflict",
      "The selected commit is no longer the latest completed commit.",
    );
  const { branch } = completion;
  if (branch !== `cyclades/${work.id}` || features[work.repo]?.merge !== true)
    return failure("invalid", "Merge is unavailable for this work.");
  if (hasActiveMerge)
    return failure(
      "conflict",
      "Work already has a pending or successful merge.",
    );
  return { ok: true, branch } as const;
}
