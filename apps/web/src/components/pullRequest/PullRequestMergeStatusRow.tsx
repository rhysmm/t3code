import type { PullRequestReviewDecision, PullRequestUpdateMethod } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import type { PullRequestBaseFreshness } from "./pullRequestDetail.logic";
import { PullRequestGlyph } from "./pullRequestIcons";
import { reviewDecisionPresentation } from "./pullRequestPresentation";
import { PullRequestMetaRow } from "./PullRequestSummaryTab";
import { PullRequestUpdateBranchButtons } from "./PullRequestUpdateBranchButtons";

/** What the host says stands between an open pull request and merging. */
export function PullRequestMergeStatusRow({
  baseBranch,
  freshness,
  reviewDecision,
  canUpdate,
  pending,
  onUpdate,
}: {
  readonly baseBranch: string;
  readonly freshness: PullRequestBaseFreshness | null;
  readonly reviewDecision: PullRequestReviewDecision | null | undefined;
  readonly canUpdate: boolean;
  readonly pending: boolean;
  readonly onUpdate: (method: PullRequestUpdateMethod) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const update = freshness?.required ? freshness : null;
  const review =
    reviewDecision === "review-required" || reviewDecision === "changes-requested"
      ? reviewDecision
      : null;
  if (update === null && review === null) return null;
  const reviewPresentation = review === null ? null : reviewDecisionPresentation(review);
  return (
    <PullRequestMetaRow
      icon={<PullRequestGlyph.merged className="size-3.5" />}
      label={gt`Merge status`}
    >
      <span className="flex min-w-0 flex-col gap-1.5">
        {update ? (
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <PullRequestGlyph.conflicting
                aria-hidden
                className="size-3.5 shrink-0 text-warning-foreground"
              />
              <span className="min-w-0 wrap-anywhere">
                {update.behindBy === null
                  ? gt`Update required: behind ${{ baseBranch }}`
                  : gt`${plural(
                      { count: update.behindBy },
                      {
                        one: part`Update required: ${{ formatted: update.behindBy.toLocaleString(locale) }} commit behind ${{ baseBranch }}`,
                        other: part`Update required: ${{ formatted: update.behindBy.toLocaleString(locale) }} commits behind ${{ baseBranch }}`,
                      },
                    )}`}
              </span>
            </span>
            {canUpdate ? (
              <span className="flex flex-wrap items-center gap-1.5">
                <PullRequestUpdateBranchButtons
                  methods={update.methods}
                  pending={pending}
                  onUpdate={onUpdate}
                />
              </span>
            ) : null}
          </span>
        ) : null}
        {reviewPresentation ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <reviewPresentation.Icon
              aria-hidden
              className={cn("size-3.5 shrink-0", reviewPresentation.toneClassName)}
            />
            {review === "review-required" ? gt`Review required` : gt`Changes requested`}
          </span>
        ) : null}
      </span>
    </PullRequestMetaRow>
  );
}
