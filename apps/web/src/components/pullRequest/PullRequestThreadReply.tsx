import { useAtomValue } from "@effect/atom-react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PullRequestDetailView, PullRequestRef } from "@t3tools/contracts";
import { msg, T, useGT } from "gt-react";
import { useRef } from "react";

import { m } from "~/i18n/messages";
import {
  SpeechTextField,
  TextFieldDictationCover,
  TextFieldSpeechControls,
} from "~/speech/useTextFieldSpeech";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { trimCommentBody } from "./pullRequestDetail.logic";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

export function usePullRequestThreadReply(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  detail: PullRequestDetailView,
  onRefresh: () => void,
) {
  const allowed = useAtomValue(pullRequestEnvironment.replyToThread.permissionAtom(environmentId));
  const post = useAtomCommand(pullRequestEnvironment.replyToThread, { reportFailure: false });
  if (!allowed || !detail.capabilities.review.reply || !detail.viewerPermissions.comment)
    return null;

  return async (threadId: string, body: string) => {
    const result = await post({ environmentId, input: { ...reference, threadId, body } });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: m(msg("Reply could not be posted")) });
      return false;
    }
    onRefresh();
    return true;
  };
}

function submitKeys(input: {
  readonly value: string;
  readonly pending: boolean;
  readonly allowEmpty: boolean;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  return (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Unclaimed, an IME Escape would reach the pull requests page and leave it.
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      input.onCancel();
    }
    if (isCommentSubmitShortcut(event, input.value, input.pending, input.allowEmpty)) {
      event.preventDefault();
      input.onSubmit();
    }
  };
}

export function PullRequestThreadReply({
  environmentId,
  reference,
  threadId,
  completionScope,
  pending = false,
  onReply,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  threadId: string;
  completionScope: PullRequestCompletionScope | null;
  pending?: boolean;
  onReply: (body: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const replyKey = JSON.stringify([environmentId, pullRequestReviewKey(reference), threadId]);
  const reply = usePullRequestReviewStore((store) => store.replies[replyKey]);
  const pendingReply = usePullRequestReviewStore((store) => store.pendingReplies.has(replyKey));
  const replyDisabled = pending || pendingReply;
  const setReply = (text: string) => usePullRequestReviewStore.getState().setReply(replyKey, text);
  const cancelReply = () => usePullRequestReviewStore.getState().clearReply(replyKey);

  const send = async (text: string) => {
    const trimmed = trimCommentBody(text);
    const store = usePullRequestReviewStore.getState();
    if (trimmed.length === 0 || pending || !store.beginReply(replyKey)) return;
    const submittedDraft = store.replies[replyKey] ?? "";
    const result = await settlePromise(() => onReply(trimmed));
    store.finishReply(replyKey);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    if (result.value) store.clearReply(replyKey, submittedDraft);
  };

  if (reply === undefined) {
    return (
      <Button size="xs" variant="ghost" className="mt-2" onClick={() => setReply("")}>
        <T context="verb, button">Reply</T>
      </Button>
    );
  }
  return (
    <SpeechTextField
      environmentId={environmentId}
      projectId={reference.projectId}
      ownerKey={`pr-reply:${replyKey}`}
      text={reply}
      textareaRef={replyRef}
      onTextChange={setReply}
      disabled={replyDisabled}
    >
      {(speech) => (
        <div className="mt-2">
          <TextFieldDictationCover speech={speech}>
            <PullRequestMarkdownTextarea
              ref={replyRef}
              readOnly={speech.freezesEditor}
              autoFocus={reply.length === 0}
              size="sm"
              completionScope={completionScope}
              value={reply}
              placeholder={gt({ context: "noun, placeholder" })`Reply`}
              aria-label={gt`Reply to this conversation`}
              onValueChange={setReply}
              onKeyDown={submitKeys({
                value: reply,
                pending: replyDisabled,
                allowEmpty: speech.blocksSubmission,
                onSubmit: () => speech.submitAfterDictation((text) => void send(text)),
                onCancel: () => (speech.state.phase === "idle" ? cancelReply() : speech.cancel()),
              })}
            />
          </TextFieldDictationCover>
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            <TextFieldSpeechControls speech={speech} disabled={replyDisabled} />
            <Button size="xs" variant="ghost" onClick={cancelReply}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              disabled={
                speech.preparing ||
                replyDisabled ||
                (!speech.blocksSubmission && reply.trim().length === 0)
              }
              onClick={() => speech.submitAfterDictation((text) => void send(text))}
            >
              <T context="verb, button">Reply</T>
            </Button>
          </div>
        </div>
      )}
    </SpeechTextField>
  );
}
