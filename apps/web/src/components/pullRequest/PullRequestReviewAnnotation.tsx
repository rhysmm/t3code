import type {
  EnvironmentId,
  ProjectId,
  PullRequestActor,
  PullRequestDiffSide,
  PullRequestRef,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
  PullRequestThreadComment,
} from "@t3tools/contracts";
import {
  HammerIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
  CircleCheckIcon,
  CircleIcon,
} from "lucide-react";
import { T, useGT, plural, part } from "gt-react";
import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";
import { SpeechTextField, TextFieldSpeechControls } from "~/speech/useTextFieldSpeech";

import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { Button } from "../ui/button";
import { PullRequestEditButton } from "./PullRequestEditButton";
import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import {
  editPullRequestThreadComment,
  mergePullRequestThreadComments,
  visibleBody,
} from "./pullRequestDetail.logic";
import { PullRequestActorAvatar, PullRequestActorLabel } from "./pullRequestPresentation";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";
import { PullRequestReactionBar } from "./PullRequestReactions";
import {
  pullRequestReviewKey,
  usePullRequestReviewStore,
  type PendingReviewComment,
} from "./pullRequestReviewStore";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ConversationDraft {
  readonly open: boolean;
  readonly edit: { readonly id: string; readonly text: string } | null;
}
const NO_CONVERSATION_DRAFT: ConversationDraft = { open: false, edit: null };
// The diff viewer remounts a file's conversations when a push re-keys it, so an open reply box and
// an unsaved comment edit live outside the card. Reply text and its send guard live in the review store.
const conversationDrafts = new Map<string, ConversationDraft>();
const conversationDraftListeners = new Set<() => void>();
const subscribeConversationDrafts = (listener: () => void) => {
  conversationDraftListeners.add(listener);
  return () => {
    conversationDraftListeners.delete(listener);
  };
};
const keepConversationDraft = (key: string, change: Partial<ConversationDraft>) => {
  const next = { ...(conversationDrafts.get(key) ?? NO_CONVERSATION_DRAFT), ...change };
  if (!next.open && next.edit === null) conversationDrafts.delete(key);
  else conversationDrafts.set(key, next);
  for (const listener of conversationDraftListeners) listener();
};

const CARD_CLASS =
  "mx-3 my-2 rounded-xl border border-border/70 bg-background p-3 text-sm shadow-sm";

function submitKeys(input: {
  readonly value: string;
  readonly pending: boolean;
  readonly allowEmpty?: boolean;
  readonly onSubmit: () => void;
  readonly onCancel?: (() => void) | undefined;
}) {
  return (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Unclaimed, an IME Escape would reach the pull requests page and leave it.
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape" && input.onCancel) {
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

export function toViewerSide(side: PullRequestDiffSide) {
  return side === "left" ? ("deletions" as const) : ("additions" as const);
}

export function getReviewPositionAnchor(position: PullRequestReviewPosition): {
  line: number;
  side: PullRequestDiffSide;
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "right" };
    case "deleted":
      return { line: position.oldLine, side: "left" };
    case "context":
      return {
        line: position.side === "left" ? position.oldLine : position.newLine,
        side: position.side,
      };
  }
}

export function PendingReviewCommentCard({
  comment,
  reviewKey,
  environmentId,
  projectId,
  completionScope,
}: {
  comment: PendingReviewComment;
  reviewKey: string;
  environmentId?: EnvironmentId;
  projectId?: ProjectId;
  completionScope: PullRequestCompletionScope | null;
}) {
  const gt = useGT();
  const editText = usePullRequestReviewStore(
    (store) => store.commentEdits[reviewKey]?.[comment.id],
  );
  const reviewPending = usePullRequestReviewStore((store) => store.pendingReviews.has(reviewKey));
  const [focusEditor, setFocusEditor] = useState(false);
  return (
    <div
      className={cn(CARD_CLASS, "group border-dashed")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <MessageSquareIcon className="size-3.5" />
        <span>
          <T>Pending. Sent when you submit the review</T>
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {editText === undefined ? (
            <PullRequestEditButton
              aria-label={gt`Edit this comment`}
              disabled={reviewPending}
              onClick={() => {
                if (usePullRequestReviewStore.getState().beginCommentEdit(reviewKey, comment.id))
                  setFocusEditor(true);
              }}
            />
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Discard this comment`}
            disabled={reviewPending}
            onClick={() =>
              usePullRequestReviewStore.getState().removeComment(reviewKey, comment.id)
            }
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        </div>
      </div>
      {editText === undefined ? (
        <p className="mt-2 whitespace-pre-wrap leading-relaxed">{comment.body}</p>
      ) : (
        <div className="-mx-3 -mb-2">
          <DiffCommentAnnotation
            environmentId={environmentId}
            projectId={projectId}
            ownerKey={`pr-pending-edit:${comment.id}`}
            kind="draft"
            rangeLabel={`${comment.path}:${getReviewPositionAnchor(comment.position).line}`}
            text={editText}
            onTextChange={(body) =>
              usePullRequestReviewStore.getState().setCommentEditBody(reviewKey, comment.id, body)
            }
            focusOnMount={focusEditor}
            onFocus={() => setFocusEditor(false)}
            completionScope={completionScope}
            submitLabel={gt`Save`}
            shortcutHint={gt`⌘/Ctrl Enter to save`}
            onCancel={() =>
              usePullRequestReviewStore.getState().cancelCommentEdit(reviewKey, comment.id)
            }
            onComment={(body) =>
              usePullRequestReviewStore.getState().saveCommentEdit(reviewKey, comment.id, body)
            }
          />
        </div>
      )}
    </div>
  );
}

/** The conversations on one diff line. Resolved ones hide behind their authors' avatars. */
export function InlineReviewThreads({
  threads,
  renderThread,
}: {
  threads: ReadonlyArray<PullRequestReviewThread>;
  renderThread: (thread: PullRequestReviewThread, hidden: boolean) => ReactNode;
}) {
  const gt = useGT();
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  // A conversation seen open stays shown once resolved, so it does not vanish under the reader.
  const open = threads.filter((thread) => !thread.isResolved);
  if (open.some((thread) => !shown.has(thread.id))) {
    setShown(new Set([...shown, ...open.map((thread) => thread.id)]));
  }
  const resolved = threads.filter((thread) => thread.isResolved);
  const expanded = resolved.every((thread) => shown.has(thread.id));
  const authors = new Map<string, PullRequestActor | null>();
  for (const comment of resolved.flatMap((thread) => thread.comments)) {
    authors.set(comment.author?.login ?? "ghost", comment.author);
  }
  if (authors.size === 0) authors.set("ghost", null);
  const label = gt`${plural(
    { count: resolved.length },
    {
      "=1": "Resolved conversation",
      other: part`${{ count: resolved.length }} resolved conversations`,
    },
  )}`;
  return (
    <>
      {resolved.length > 0 ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              data-resolved-threads
              aria-label={label}
              aria-expanded={expanded}
              // Sits on the commented line, which is the row above this annotation.
              className="absolute right-3 bottom-full flex h-[var(--diffs-line-height,20px)] cursor-pointer items-center -space-x-1 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              contentEditable={false}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() =>
                setShown(new Set((expanded ? open : threads).map((thread) => thread.id)))
              }
            />
          }
          label={label}
          side="left"
        >
          {[...authors].slice(0, 3).map(([login, author]) => (
            <PullRequestActorAvatar key={login} actor={author} className="ring-1 ring-background" />
          ))}
        </SharedTooltipTrigger>
      ) : null}
      {threads.map((thread) => renderThread(thread, thread.isResolved && !shown.has(thread.id)))}
    </>
  );
}

export function ReviewThreadCard({
  thread,
  workspaceRoot,
  canReply,
  canResolve,
  canReact,
  environmentId,
  reference,
  completionScope,
  pending,
  fixPending,
  fixLabel,
  onFix,
  onAddToChat,
  onReply,
  onLoadMore,
  canEditComment,
  onEditComment,
  onToggleResolved,
  onReacted,
  hidden,
}: {
  thread: PullRequestReviewThread;
  workspaceRoot: string;
  canReply: boolean;
  canResolve: boolean;
  canReact: boolean;
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  completionScope: PullRequestCompletionScope | null;
  pending: boolean;
  fixPending?: boolean;
  fixLabel?: string;
  onFix?: () => void;
  /**
   * Absent where there is no composer beside the panel to add the conversation to. Handed the
   * thread with every comment the reader has loaded, not only the first page.
   */
  onAddToChat?: (thread: PullRequestReviewThread) => void;
  onReply: (body: string) => Promise<boolean>;
  onLoadMore: (cursor: string) => Promise<PullRequestThreadCommentsResult | null>;
  canEditComment: (comment: PullRequestThreadComment) => boolean;
  onEditComment: (commentId: string, body: string) => Promise<boolean>;
  onToggleResolved: () => void;
  onReacted: () => void;
  /** Set on a diff line. Hidden draws nothing but stays mounted, so an unsent reply survives. */
  hidden?: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(hidden !== undefined || !thread.isResolved);
  const replyKey = JSON.stringify([environmentId, pullRequestReviewKey(reference), thread.id]);
  const reply = usePullRequestReviewStore((store) => store.replies[replyKey] ?? "");
  const pendingReply = usePullRequestReviewStore((store) => store.pendingReplies.has(replyKey));
  const replyDisabled = pending || pendingReply;
  const setReply = (text: string) => usePullRequestReviewStore.getState().setReply(replyKey, text);
  const { open: replying, edit } = useSyncExternalStore(
    subscribeConversationDrafts,
    () => conversationDrafts.get(replyKey) ?? NO_CONVERSATION_DRAFT,
  );
  const setReplying = (open: boolean) => keepConversationDraft(replyKey, { open });
  const cancelReply = () => {
    usePullRequestReviewStore.getState().clearReply(replyKey);
    setReplying(false);
  };
  const editingId = edit?.id ?? null;
  const setEdit = (next: { id: string; text: string } | null) =>
    keepConversationDraft(replyKey, { edit: next });
  const [savingEdit, setSavingEdit] = useState(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const [loadedPage, setLoadedPage] = useState<
    (PullRequestThreadCommentsResult & { readonly threadId: string }) | null
  >(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const currentPage = loadedPage?.threadId === thread.id ? loadedPage : null;
  const comments = mergePullRequestThreadComments(thread.comments, currentPage?.comments ?? []);
  const nextCommentsCursor =
    currentPage === null ? (thread.nextCommentsCursor ?? null) : currentPage.nextCursor;
  const commentCount = thread.commentCount ?? comments.length;

  const saveEdit = async (commentId: string, body: string) => {
    if (savingEdit) return;
    setSavingEdit(true);
    const saved = await onEditComment(commentId, body);
    setSavingEdit(false);
    if (saved) {
      setLoadedPage((previous) =>
        previous?.threadId === thread.id
          ? {
              ...previous,
              comments: editPullRequestThreadComment(previous.comments, commentId, body),
            }
          : previous,
      );
      // A remounted card may hold a newer draft than the one this save sent.
      const current = conversationDrafts.get(replyKey)?.edit;
      if (current?.id === commentId && current.text === body) setEdit(null);
    }
  };

  const send = async (text: string) => {
    const trimmed = text.trim();
    const store = usePullRequestReviewStore.getState();
    if (trimmed.length === 0 || pending || !store.beginReply(replyKey)) return;
    const submittedDraft = store.replies[replyKey] ?? "";
    const result = await settlePromise(async () => {
      if (!(await onReply(trimmed))) return;
      // Replies return no comment; retain loaded data and reopen pagination for a later read.
      setLoadedPage((previous) =>
        previous?.threadId === thread.id
          ? {
              ...previous,
              nextCursor: previous.nextCursor ?? thread.nextCommentsCursor ?? null,
            }
          : previous,
      );
      store.clearReply(replyKey, submittedDraft);
      setReplying(false);
    });
    store.finishReply(replyKey);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  };
  const loadMore = async () => {
    if (nextCommentsCursor === null || loadingMore) return;
    setLoadingMore(true);
    const result = await settlePromise(() => onLoadMore(nextCommentsCursor));
    setLoadingMore(false);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const page = result.value;
    if (page === null) return;
    setLoadedPage((previous) => ({
      threadId: thread.id,
      comments: mergePullRequestThreadComments(
        previous?.threadId === thread.id ? previous.comments : [],
        page.comments,
      ),
      nextCursor: page.nextCursor,
    }));
  };

  if (hidden) return null;

  return (
    <div
      className={cn(CARD_CLASS, !expanded && "py-1")}
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {thread.isResolved ? (
          <CircleCheckIcon className="size-3.5 text-success-foreground" />
        ) : (
          <CircleIcon className="size-3.5" />
        )}
        <button
          type="button"
          className="hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {thread.isResolved
            ? gt({ context: "review thread state" })`Resolved`
            : gt({ context: "review thread state" })`Open`}{" "}
          ·{" "}
          {gt`${plural(
            { count: commentCount },
            {
              one: part`${{ count: commentCount }} comment`,
              other: part`${{ count: commentCount }} comments`,
            },
          )}`}
        </button>
        {thread.isOutdated ? (
          <span>
            <T context="review thread state">Outdated</T>
          </span>
        ) : null}
        {onFix ? (
          <Button
            size="compact"
            variant="ghost"
            className="ml-auto"
            disabled={pending || fixPending}
            onClick={onFix}
          >
            <HammerIcon className="size-3" />
            {fixPending ? gt`Preparing...` : (fixLabel ?? gt`Fix in a thread`)}
          </Button>
        ) : null}
        {onAddToChat && comments.some((comment) => visibleBody(comment.body) !== null) ? (
          <Button
            size="compact"
            variant="ghost"
            className={onFix ? undefined : "ml-auto"}
            onClick={() => onAddToChat({ ...thread, comments })}
          >
            <MessageSquarePlusIcon className="size-3" />
            <T>Add to chat</T>
          </Button>
        ) : null}
        {canResolve ? (
          <Button
            size="compact"
            variant="ghost"
            className={onFix || onAddToChat ? undefined : "ml-auto"}
            disabled={pending}
            onClick={onToggleResolved}
          >
            {thread.isResolved ? gt`Unresolve` : gt`Resolve`}
          </Button>
        ) : null}
      </div>

      {expanded ? (
        <>
          <div className="mt-2 space-y-3">
            {comments.map((comment) => (
              <article key={comment.id} className="group min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <PullRequestActorLabel actor={comment.author} />
                  <span>
                    <RelativeTime timestamp={comment.createdAt} />
                  </span>
                  <PullRequestReactionBar
                    className="ml-auto justify-end"
                    reactions={comment.reactions ?? []}
                    canReact={canReact}
                    subjectId={comment.id}
                    environmentId={environmentId}
                    reference={reference}
                    onRefresh={onReacted}
                  />
                </div>
                {editingId === comment.id ? (
                  <PullRequestMarkdownEditor
                    className="mt-1"
                    value={edit?.text ?? comment.body}
                    onDraftChange={(text) => setEdit({ id: comment.id, text })}
                    cwd={workspaceRoot}
                    environmentId={environmentId}
                    completionScope={completionScope}
                    label={gt`Edit comment`}
                    saving={savingEdit}
                    onSave={(body) => void saveEdit(comment.id, body)}
                    onCancel={() => setEdit(null)}
                  />
                ) : (
                  <div className="mt-1 flex items-start gap-1">
                    <PullRequestMarkdown
                      className="min-w-0 flex-1 text-sm"
                      text={comment.body}
                      cwd={workspaceRoot}
                      environmentId={environmentId}
                    />
                    {canEditComment(comment) ? (
                      <PullRequestEditButton
                        aria-label={gt`Edit comment`}
                        onClick={() => setEdit({ id: comment.id, text: comment.body })}
                      />
                    ) : null}
                  </div>
                )}
              </article>
            ))}
          </div>
          {nextCommentsCursor !== null ? (
            <div className="mt-2">
              <Button
                size="xs"
                variant="ghost"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? gt`Loading...` : gt`Load more comments`}
              </Button>
            </div>
          ) : null}

          {canReply ? (
            replying || reply.length > 0 ? (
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
                    <PullRequestMarkdownTextarea
                      ref={replyRef}
                      readOnly={speech.freezesEditor}
                      autoFocus={replying}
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
                        onCancel: () =>
                          speech.state.phase === "idle" ? cancelReply() : speech.cancel(),
                      })}
                    />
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
            ) : (
              <Button size="xs" variant="ghost" className="mt-2" onClick={() => setReplying(true)}>
                <T context="verb, button">Reply</T>
              </Button>
            )
          ) : null}
        </>
      ) : null}
    </div>
  );
}
