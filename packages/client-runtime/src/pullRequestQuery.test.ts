import { describe, expect, it } from "vite-plus/test";
import {
  applyPullRequestFilterChange,
  combinePullRequestFilters,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "./pullRequestQuery.ts";

describe("reading qualifiers out of a typed query", () => {
  it("keeps quoted values whole and separates negation", () => {
    expect(parsePullRequestQuery('label:"needs design" -label:wip Fix the parser')).toEqual({
      text: "Fix the parser",
      filters: { labels: [["needs design"]], excludedLabels: ["wip"] },
    });
    expect(
      ['"fix bug"', '"" docs', 'label:ui "say \\"hi\\"" now', 'role="button"'].map((query) =>
        parsePullRequestQuery(query),
      ),
    ).toEqual([
      { text: "fix bug", filters: {} },
      { text: "docs", filters: {} },
      { text: 'say "hi" now', filters: { labels: [["ui"]] } },
      { text: 'role="button"', filters: {} },
    ]);
  });

  it("makes each label qualifier its own group, so the groups are an AND", () => {
    expect(parsePullRequestQuery("label:bug label:a,b").filters.labels).toEqual([
      ["bug"],
      ["a", "b"],
    ]);
  });

  it("reads the scalar qualifiers in GitHub's own spelling", () => {
    expect(
      parsePullRequestQuery("author:octocat DRAFT:false review:changes_requested status:failure")
        .filters,
    ).toEqual({
      author: "octocat",
      draft: "hide",
      review: "changes-requested",
      checks: "failing",
    });
    expect(parsePullRequestQuery("-draft:true").filters).toEqual({ draft: "hide" });
    expect(
      ["is:pr is:open is:draft", "-IS:DRAFT", "draft:false is:draft"].map((query) =>
        parsePullRequestQuery(query),
      ),
    ).toEqual([
      { text: "", filters: { draft: "only" } },
      { text: "", filters: { draft: "hide" } },
      { text: "", filters: { draft: "only" } },
    ]);
  });

  // regression: #30131 a query pasted from github.com lists nothing
  it("ignores GitHub's own search qualifiers instead of reading them as labels", () => {
    expect(
      parsePullRequestQuery(
        "is:pr state:open archived:false repo:org/repo org:org user:alice sort:updated-desc -repo:org/fork -state:closed fix",
      ),
    ).toEqual({ text: "fix", filters: {} });
    expect(
      parsePullRequestQuery(
        'assignee:@me review-requested:@me base:main head:feature milestone:"v1.0" -assignee:me -base:main ASSIGNEE:@me fix',
      ),
    ).toEqual({ text: "fix", filters: {} });
    expect(
      parsePullRequestQuery(
        "assignee:@me -base:main author:octocat area:web -area:mobile label:milestone:v1 fix",
      ),
    ).toEqual({
      text: "fix",
      filters: {
        author: "octocat",
        labels: [["area:web"], ["milestone:v1"]],
        excludedLabels: ["area:mobile"],
      },
    });
  });

  it("matches any distinct author named in the query", () => {
    expect(parsePullRequestQuery("author:alice author:bob author:Alice").filters).toEqual({
      authors: ["alice", "bob"],
    });
    expect(parsePullRequestQuery("author:me author:@me").filters).toEqual({ author: "me" });
  });

  it("cuts a typed query back to what the contract carries", () => {
    const many = Array.from({ length: 14 }, (_, index) => `l${index}`).join(",");
    const long = "x".repeat(240);
    const parsed = parsePullRequestQuery(
      `label:${many} label:${long} author:${long} ${"fix ".repeat(80)}`,
    );
    expect(parsed.text.length).toBeLessThanOrEqual(200);
    expect(parsed.filters.labels?.[0]).toHaveLength(10);
    expect(parsed.filters.labels?.[1]?.[0]).toHaveLength(200);
    expect(parsed.filters.author).toHaveLength(200);
  });

  it("skips type:pr but keeps other type labels", () => {
    expect(parsePullRequestQuery("type:pr is:open bug")).toEqual(
      parsePullRequestQuery("is:pr is:open bug"),
    );
    expect(parsePullRequestQuery("TYPE:PR bug")).toEqual({ text: "bug", filters: {} });
    expect(parsePullRequestQuery("type:bug -type:pr label:type:pr").filters).toEqual({
      labels: [["type:bug"], ["type:pr"]],
      excludedLabels: ["type:pr"],
    });
  });
});

it("uses typed authors for this search while preserving the menu selections", () => {
  const menu = {
    authors: ["alice", "bob"],
    authorTeam: { host: "github.com", organization: "acme", slug: "platform" },
    labels: [["bug"]],
  };
  expect(combinePullRequestFilters(menu, parsePullRequestQuery("author:charlie").filters)).toEqual({
    author: "charlie",
    labels: [["bug"]],
  });
  expect(combinePullRequestFilters(menu, parsePullRequestQuery("fix").filters)).toEqual(menu);
});

describe("colon-namespaced labels typed as a search", () => {
  it("reads an unknown key as the label it almost always is", () => {
    expect(parsePullRequestQuery("size:XXL").filters.labels).toEqual([["size:XXL"]]);
    expect(parsePullRequestQuery("vouch:trusted").filters.labels).toEqual([["vouch:trusted"]]);
    expect(parsePullRequestQuery("size:XXL").text).toBe("");
  });

  it("leaves a pasted link alone rather than naming a label after its scheme", () => {
    const parsed = parsePullRequestQuery("https://github.com/pingdotgg/t3code/pull/1");
    expect(parsed.filters.labels).toBeUndefined();
    expect(parsed.text).toBe("https://github.com/pingdotgg/t3code/pull/1");
  });
});

describe("changing a menu filter after typing its qualifier", () => {
  it("replaces or clears a typed author so the menu and request agree", () => {
    const update = applyPullRequestFilterChange("author:alice fix", {}, { author: "bob" });
    expect(update.query).toBe("fix");
    expect({ ...update.filters, ...parsePullRequestQuery(update.query).filters }).toEqual({
      author: "bob",
    });
    expect(
      applyPullRequestFilterChange("author:@me fix", {}, { author: "me", checks: "passing" }),
    ).toEqual({ query: "author:@me fix", filters: { checks: "passing" } });
    expect(applyPullRequestFilterChange("author:@me fix", {}, {})).toEqual({
      query: "fix",
      filters: {},
    });
    expect(
      applyPullRequestFilterChange("author:alice author:bob fix", {}, { author: "me" }),
    ).toEqual({ query: "fix", filters: { author: "me" } });
    expect(
      applyPullRequestFilterChange(
        "author:alice author:bob fix",
        { author: "me" },
        { author: "me" },
      ),
    ).toEqual({ query: "fix", filters: { author: "me" } });
  });

  it("resets the typed author list and the stored team together", () => {
    const menu = { authorTeam: { host: "github.com", organization: "acme", slug: "platform" } };
    const query = "author:alice author:bob fix";
    expect(pullRequestMenuFilters(parsePullRequestQuery(query).filters, menu)).toEqual({
      authors: ["alice", "bob"],
    });
    expect(applyPullRequestFilterChange(query, menu, {}, true)).toEqual({
      query: "fix",
      filters: {},
    });
  });

  it("keeps the typed query and the stored menu draft when another filter changes", () => {
    expect(
      applyPullRequestFilterChange(
        "draft:false fix",
        { draft: "only" },
        { draft: "hide", checks: "passing" },
      ),
    ).toEqual({ query: "draft:false fix", filters: { draft: "only", checks: "passing" } });
  });

  it("replaces or clears a typed checks or status qualifier", () => {
    expect(applyPullRequestFilterChange("checks:passing fix", {}, { checks: "failing" })).toEqual({
      query: "fix",
      filters: { checks: "failing" },
    });
    expect(
      applyPullRequestFilterChange(
        'status:success "checks:passing" fix',
        { checks: "failing" },
        {},
      ),
    ).toEqual({ query: '"checks:passing" fix', filters: {} });
  });

  it("replaces a typed review qualifier and leaves the other typed qualifiers alone", () => {
    expect(
      applyPullRequestFilterChange(
        "review:approved checks:failing draft:true fix",
        {},
        { review: "none", checks: "failing", draft: "only" },
      ),
    ).toEqual({ query: "checks:failing draft:true fix", filters: { review: "none" } });
  });

  it("keeps typed authors and saved author filters when replacing a typed menu qualifier", () => {
    const saved = {
      authors: ["alice", "bob"],
      authorTeam: { host: "github.com", organization: "acme", slug: "platform" },
    };
    const query = "author:charlie author:dana review:approved fix";
    const visible = pullRequestMenuFilters(parsePullRequestQuery(query).filters, saved);
    const update = applyPullRequestFilterChange(query, saved, { ...visible, review: "none" });

    expect(update).toEqual({
      query: "author:charlie author:dana fix",
      filters: { ...saved, review: "none" },
    });
    expect(
      combinePullRequestFilters(update.filters, parsePullRequestQuery(update.query).filters),
    ).toEqual({ authors: ["charlie", "dana"], review: "none" });
  });

  it("keeps text the tokenizer skips, like an unclosed quote, when it strips a qualifier", () => {
    expect(
      applyPullRequestFilterChange('checks:passing "size:XL', {}, { checks: "failing" }).query,
    ).toBe('"size:XL');
    expect(
      applyPullRequestFilterChange("fix  review:approved   wip", {}, { review: "none" }).query,
    ).toBe("fix  wip");
  });

  it("shows typed qualifiers in place of the stored menu values", () => {
    expect(
      pullRequestMenuFilters(
        parsePullRequestQuery("author:alice status:success review:none label:bug fix").filters,
        { author: "bob", checks: "failing", draft: "hide", labels: [["wip"]] },
      ),
    ).toEqual({
      author: "alice",
      checks: "passing",
      review: "none",
      draft: "hide",
      labels: [["wip"]],
    });
    for (const query of ["author:@me", "author:ME", "author:me author:@me"]) {
      expect(pullRequestMenuFilters(parsePullRequestQuery(query).filters, {}).author).toBe("me");
    }
    expect(pullRequestMenuFilters(parsePullRequestQuery("author:OctoCat").filters, {}).author).toBe(
      "OctoCat",
    );
    expect(
      pullRequestMenuFilters(parsePullRequestQuery("author:alice author:bob").filters, {
        author: "me",
      }).author,
    ).toBeUndefined();
  });
});

describe("combining the menu filters with a typed query", () => {
  it("applies typed and picked labels together while typed qualifiers win", () => {
    expect(
      combinePullRequestFilters(
        { labels: [["docs"]], excludedLabels: ["wip"], author: "bob" },
        parsePullRequestQuery("label:bug -label:stale author:alice").filters,
      ),
    ).toEqual({
      labels: [["docs"], ["bug"]],
      excludedLabels: ["wip", "stale"],
      author: "alice",
    });
    expect(combinePullRequestFilters({ draft: "hide" }, {})).toEqual({ draft: "hide" });
    expect(
      combinePullRequestFilters(
        { author: "me" },
        parsePullRequestQuery("author:alice author:bob").filters,
      ),
    ).toStrictEqual({ authors: ["alice", "bob"] });
  });
});
