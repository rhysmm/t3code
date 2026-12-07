import { ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  pullRequestReviewKey,
  type PendingReviewComment,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({
      drafts: {},
      summaries: {},
      commentBodies: {},
      commentEdits: {},
      pendingReviews: new Set(),
      replies: {},
      pendingReplies: new Set(),
    });
  });

  it("saves an edit in place and removes only the line comments included in a submission", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const edited = {
      ...comment("edited"),
      oldPath: "src/old-app.ts",
      startPosition: { kind: "added" as const, newLine: 1 },
      position: { kind: "added" as const, newLine: 3 },
    };
    store.addComment("review-a", edited);
    store.beginCommentEdit("review-a", "edited");
    store.saveCommentEdit("review-a", "edited", "Revised");
    const snapshot = usePullRequestReviewStore.getState().drafts["review-a"] ?? [];
    expect(snapshot).toEqual([comment("submitted"), { ...edited, body: "Revised" }]);

    expect(store.beginReviewSubmission("review-a")).toBe(true);
    store.addComment("review-a", comment("added-in-flight"));
    store.removeSubmittedComments("review-a", snapshot);
    store.finishReviewSubmission("review-a");

    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
      comment("added-in-flight"),
    ]);
  });

  it("guards edits and review submission and closes deleted editors", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("first"));
    store.addComment("review-a", comment("second"));
    store.addComment("review-b", comment("other"));

    expect(store.beginReviewSubmission("review-a")).toBe(true);
    expect(store.beginReviewSubmission("review-a")).toBe(false);
    expect(store.beginCommentEdit("review-a", "first")).toBe(false);
    expect(store.beginCommentEdit("review-b", "other")).toBe(true);
    store.finishReviewSubmission("review-a");

    expect(store.beginCommentEdit("review-a", "first")).toBe(true);
    expect(store.beginCommentEdit("review-a", "second")).toBe(true);
    store.setCommentEditBody("review-a", "second", "Revised");
    expect(store.beginReviewSubmission("review-a")).toBe(false);

    store.removeComment("review-a", "first");
    store.setCommentEditBody("review-a", "first", "Stale editor");
    expect(usePullRequestReviewStore.getState().commentEdits["review-a"]).toEqual({
      second: "Revised",
    });
    store.clear("review-a");
    expect(usePullRequestReviewStore.getState().commentEdits).toEqual({
      "review-b": { other: "other" },
    });
    expect(store.beginReviewSubmission("review-a")).toBe(true);
  });

  it("keeps drafts on different hosts separate when a thread reviews the same repository and number", () => {
    const reference = {
      projectId: ProjectId.make("project-a"),
      repository: "owner/repo",
      number: 7,
    };
    const publicKey = pullRequestReviewKey({ ...reference, host: "github.com" });
    const enterpriseKey = pullRequestReviewKey({ ...reference, host: "github.example.com" });
    const store = usePullRequestReviewStore.getState();
    store.addComment(publicKey, comment("public"));
    store.setSummary(publicKey, "Public review");

    expect(usePullRequestReviewStore.getState().drafts[enterpriseKey]).toBeUndefined();
    expect(usePullRequestReviewStore.getState().summaries[enterpriseKey]).toBeUndefined();

    store.addComment(enterpriseKey, comment("enterprise"));
    store.setSummary(enterpriseKey, "Enterprise review");
    store.clear(enterpriseKey);
    store.clearSummary(enterpriseKey, "Enterprise review");

    expect(usePullRequestReviewStore.getState().drafts[publicKey]).toEqual([comment("public")]);
    expect(usePullRequestReviewStore.getState().summaries[publicKey]).toBe("Public review");
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    usePullRequestReviewStore.getState().setSummary("review-a", "Revised body");
    usePullRequestReviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(usePullRequestReviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  it("guards an in-flight reply across editors and keeps text revised during submission", () => {
    const store = usePullRequestReviewStore.getState();
    store.setReply("thread-a", "Submitted reply");
    expect(store.beginReply("thread-a")).toBe(true);
    expect(usePullRequestReviewStore.getState().beginReply("thread-a")).toBe(false);
    store.setReply("thread-a", "Revised reply");
    store.clearReply("thread-a", "Submitted reply");
    store.finishReply("thread-a");

    expect(usePullRequestReviewStore.getState().replies["thread-a"]).toBe("Revised reply");
    expect(store.beginReply("thread-a")).toBe(true);
  });

  // regression: #42078 line comments and the summary were lost when the window reloaded
  it("keeps unsubmitted line comments, the summary and a comment across a reload", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const before = await import("./pullRequestReviewStore");
      before.usePullRequestReviewStore.getState().addComment("review-a", comment("drafted"));
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Drafted summary");
      before.usePullRequestReviewStore.getState().setCommentBody("review-a", "Drafted comment");
      await vi.runAllTimersAsync();

      vi.resetModules();
      const after = await import("./pullRequestReviewStore");
      await vi.runAllTimersAsync();

      expect(after.usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
        comment("drafted"),
      ]);
      expect(after.usePullRequestReviewStore.getState().summaries["review-a"]).toBe(
        "Drafted summary",
      );
      expect(after.usePullRequestReviewStore.getState().commentBodies["review-a"]).toBe(
        "Drafted comment",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("syncs review drafts across tabs without overwriting another tab's saves", async () => {
    const storageKey = "t3code:pull-request-review-drafts:v1";
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./pullRequestReviewStore");
      vi.resetModules();
      const otherTab = await import("./pullRequestReviewStore");

      otherTab.usePullRequestReviewStore.getState().addComment("review-b", comment("from-b"));
      otherTab.usePullRequestReviewStore.getState().setSummary("review-b", "Summary B");
      otherTab.usePullRequestReviewStore.getState().setCommentBody("review-b", "Comment B");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));

      thisTab.usePullRequestReviewStore.getState().setCommentBody("review-a", "Comment A");

      const saved = JSON.parse(String(sharedStorage.getItem(storageKey))) as {
        state: unknown;
      };
      expect(saved.state).toEqual({
        drafts: { "review-b": [comment("from-b")] },
        summaries: { "review-b": "Summary B" },
        commentBodies: { "review-b": "Comment B", "review-a": "Comment A" },
        commentEdits: {},
      });

      const localStore = thisTab.usePullRequestReviewStore.getState();
      expect(localStore.beginCommentEdit("review-b", "from-b")).toBe(true);
      localStore.setCommentEditBody("review-b", "from-b", "Revised");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));
      const remoteStore = otherTab.usePullRequestReviewStore.getState();
      expect(remoteStore.commentEdits["review-b"]).toEqual({ "from-b": "Revised" });
      expect(remoteStore.beginReviewSubmission("review-b")).toBe(false);
      remoteStore.removeSubmittedComments("review-b", [comment("from-b")]);
      expect(otherTab.usePullRequestReviewStore.getState().drafts["review-b"]).toEqual([
        comment("from-b"),
      ]);
      remoteStore.removeComment("review-b", "from-b");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));
      expect(thisTab.usePullRequestReviewStore.getState().commentEdits["review-b"]).toBeUndefined();
      expect(localStore.beginReviewSubmission("review-b")).toBe(true);

      sharedStorage.removeItem(storageKey);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      const cleared = thisTab.usePullRequestReviewStore.getState();
      expect({
        drafts: cleared.drafts,
        summaries: cleared.summaries,
        commentBodies: cleared.commentBodies,
      }).toEqual({ drafts: {}, summaries: {}, commentBodies: {} });
      expect(sharedStorage.getItem(storageKey)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
