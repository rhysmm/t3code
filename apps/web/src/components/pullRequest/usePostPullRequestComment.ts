import type {
  EnvironmentId,
  PullRequestRef,
  PullRequestReviewCommentDraft,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";
import { readableFailure } from "./pullRequestDetail.logic";

export function usePostPullRequestComment(environmentId: EnvironmentId, reference: PullRequestRef) {
  const submitReview = useAtomCommand(pullRequestEnvironment.submitReview, {
    reportFailure: false,
  });
  return async (comment: PullRequestReviewCommentDraft): Promise<boolean> => {
    const result = await submitReview({
      environmentId,
      input: { ...reference, verdict: "comment", body: "", comments: [comment] },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("The comment could not be posted")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The host refused the comment. Your draft is still here to try again.")),
        ),
      });
      return false;
    }
    toastManager.add({ type: "success", title: m(msg("Comment posted")) });
    return true;
  };
}
