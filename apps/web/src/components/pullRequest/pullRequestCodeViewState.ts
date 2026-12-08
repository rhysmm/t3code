import type { EnvironmentId, PullRequestRef, ScopedThreadRef } from "@t3tools/contracts";
import { pullRequestReviewKey } from "./pullRequestReviewStore";

export interface PullRequestCodeDisplayOptions {
  readonly wordWrapOverride: boolean | null;
  readonly ignoreWhitespaceOverride: boolean | null;
}

export function pullRequestCodeViewKey(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  threadRef: ScopedThreadRef | null,
) {
  return JSON.stringify([
    environmentId,
    pullRequestReviewKey(reference),
    threadRef === null ? null : [threadRef.environmentId, threadRef.threadId],
  ]);
}

export const pullRequestCodeDisplayOptions = new Map<string, PullRequestCodeDisplayOptions>();
export const pullRequestCodeViewCommits = new Map<string, string>();
