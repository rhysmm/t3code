import { MAX_PULL_REQUEST_AUTHOR_FILTERS, type PullRequestListFilters } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const REVIEW_VALUES: Record<string, PullRequestListFilters["review"]> = {
  approved: "approved",
  changes_requested: "changes-requested",
  "changes-requested": "changes-requested",
  required: "review-required",
  "review-required": "review-required",
  none: "none",
};
const CHECKS_VALUES: Record<string, PullRequestListFilters["checks"]> = {
  success: "passing",
  passing: "passing",
  failure: "failing",
  failing: "failing",
};
// GitHub's own PR search qualifiers the list cannot apply: dropped, not read as namespaced
// labels, so a pasted GitHub query keeps its results. `label:team:x` still reaches such labels.
const IGNORED_QUALIFIERS = new Set(
  `archived assignee base closed commenter comments created head in interactions involves
  language linked mentions merged milestone no org project reactions repo review-involves
  review-requested reviewed-by sort state team team-review-requested
  team-review-requested-user updated user user-review-requested`
    .trim()
    .split(/\s+/),
);

// `\"` escapes a quote unless a space, comma or the end follows: then it closes after a literal `\`.
const QUOTED = String.raw`"((?:[^"\\]|\\"(?![\s,]|$)|\\)*)"`;
const QUERY_TOKEN = new RegExp(String.raw`(?:[^\s"]|${QUOTED})+`, "g");
const QUOTED_PHRASE = new RegExp(String.raw`^${QUOTED}$`);
const QUOTED_OR_STRAY_QUOTE = new RegExp(String.raw`${QUOTED}|"`, "g");
const LIST_ITEM = new RegExp(String.raw`(?:[^,"]|${QUOTED})+`, "g");
const MAX_QUALIFIER_VALUES = 10;
const MAX_QUALIFIER_LENGTH = 200;
const MAX_TEXT_LENGTH = 200;

function boundedText(value: string, limit: number): string {
  return value.slice(0, splitsSurrogatePair(value, limit) ? limit - 1 : limit).trim();
}

function qualifierValue(raw: string): string {
  return raw
    .replace(QUOTED_OR_STRAY_QUOTE, (_, quoted?: string) => (quoted ?? "").replaceAll('\\"', '"'))
    .trim();
}

function splitQualifierList(raw: string): string[] {
  return (raw.match(LIST_ITEM) ?? [])
    .map((part) => qualifierValue(part))
    .filter((part) => part.length > 0);
}

/** `me` and `@me` both name the viewer; logins are case-insensitive. */
function authorKey(login: string): string {
  return login.toLowerCase().replace(/^@me$/, "me");
}

function boundedNames(names: ReadonlyArray<string>): string[] {
  return uniqueBy(
    names.map((name) => boundedText(name, MAX_QUALIFIER_LENGTH)).filter((name) => name.length > 0),
    labelKey,
  ).slice(0, MAX_QUALIFIER_VALUES);
}

export function parsePullRequestQuery(raw: string): {
  readonly text: string;
  readonly filters: PullRequestListFilters;
} {
  const text: string[] = [];
  const labels: string[][] = [];
  const excludedLabels: string[] = [];
  const authors = new Map<string, string>();
  let draft: PullRequestListFilters["draft"];
  let review: PullRequestListFilters["review"];
  let checks: PullRequestListFilters["checks"];
  for (const [token] of raw.matchAll(QUERY_TOKEN)) {
    const qualifier = /^(-?)([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(token);
    const value = qualifier === null ? "" : qualifierValue(qualifier[3] ?? "");
    const negated = qualifier?.[1] === "-";
    const qualifierKey = value.length === 0 ? "" : (qualifier?.[2]?.toLowerCase() ?? "");
    switch (qualifierKey) {
      case "label": {
        const names = boundedNames(splitQualifierList(qualifier?.[3] ?? ""));
        if (names.length === 0) break;
        if (negated) excludedLabels.push(...names);
        else labels.push(names);
        continue;
      }
      case "author": {
        if (negated) continue;
        const login = boundedText(value, MAX_QUALIFIER_LENGTH);
        const key = authorKey(login);
        if (login && authors.size < MAX_PULL_REQUEST_AUTHOR_FILTERS && !authors.has(key)) {
          authors.set(key, login);
        }
        continue;
      }
      case "draft":
        if (value.toLowerCase() !== "true" && value.toLowerCase() !== "false") break;
        draft = (value.toLowerCase() === "true") !== negated ? "only" : "hide";
        continue;
      case "review": {
        const key = value.toLowerCase();
        if (!Object.hasOwn(REVIEW_VALUES, key)) break;
        // The list has no "not" for a scalar filter, so a negated one is dropped, not searched.
        if (!negated) review = REVIEW_VALUES[key];
        continue;
      }
      case "status":
      case "checks": {
        const key = value.toLowerCase();
        // GitHub's `status:pending` has no list filter; dropped like other GitHub-only qualifiers.
        if (qualifierKey === "status" && key === "pending") continue;
        if (!Object.hasOwn(CHECKS_VALUES, key)) break;
        if (!negated) checks = CHECKS_VALUES[key];
        continue;
      }
      // GitHub's own scope qualifier; only is:draft maps to a filter.
      case "is":
        if (value.toLowerCase() === "draft") draft = negated ? "hide" : "only";
        continue;
      case "":
        break;
      default:
        if (IGNORED_QUALIFIERS.has(qualifierKey)) continue;
        // GitHub also scopes PR searches with `type:pr`; keep other `type:*` tokens as labels.
        if (!negated && qualifierKey === "type" && value.toLowerCase() === "pr") continue;
        if (!value.startsWith("/")) {
          const namespace = `${qualifier?.[2] ?? ""}:`;
          const names = boundedNames(
            splitQualifierList(`${namespace}${qualifier?.[3] ?? ""}`)
              .map((name, index) =>
                index === 0 || name.includes(":") ? name : `${namespace}${name}`,
              )
              .filter((name, index) => index > 0 || name !== namespace),
          );
          if (names.length === 0) break;
          if (negated) excludedLabels.push(...names);
          else labels.push(names);
          continue;
        }
    }
    // Hosts search the text as words or quote it whole, so a phrase's own quotes would be searched.
    const words = QUOTED_PHRASE.test(token) ? qualifierValue(token) : token;
    if (words.length > 0) text.push(words);
  }
  const selectedAuthors = [...authors.values()];
  const firstAuthor = selectedAuthors[0];
  return {
    text: boundedText(text.join(" "), MAX_TEXT_LENGTH),
    filters: {
      ...(labels.length === 0
        ? {}
        : { labels: uniqueBy(labels, labelGroupKey).slice(0, MAX_QUALIFIER_VALUES) }),
      ...(excludedLabels.length === 0
        ? {}
        : { excludedLabels: uniqueBy(excludedLabels, labelKey).slice(0, MAX_QUALIFIER_VALUES) }),
      ...(selectedAuthors.length === 1 && firstAuthor !== undefined ? { author: firstAuthor } : {}),
      ...(selectedAuthors.length > 1 ? { authors: selectedAuthors } : {}),
      ...(draft === undefined ? {} : { draft }),
      ...(review === undefined ? {} : { review }),
      ...(checks === undefined ? {} : { checks }),
    },
  };
}

function uniqueBy<T>(values: ReadonlyArray<T>, key: (value: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const value of values) if (!byKey.has(key(value))) byKey.set(key(value), value);
  return [...byKey.values()];
}

const labelKey = (name: string) => name.trim().toLowerCase();
const labelGroupKey = (group: ReadonlyArray<string>) =>
  JSON.stringify([...new Set(group.map(labelKey))].sort());

/**
 * Typed qualifiers outrank the menu's values, but label groups from both apply together. Not
 * capped, so local filtering keeps every group; `boundPullRequestFilters` fits it to a request.
 */
export function combinePullRequestFilters(
  menuFilters: PullRequestListFilters,
  typed: PullRequestListFilters,
): PullRequestListFilters {
  const labels = uniqueBy([...(menuFilters.labels ?? []), ...(typed.labels ?? [])], labelGroupKey);
  const excludedLabels = uniqueBy(
    [...(menuFilters.excludedLabels ?? []), ...(typed.excludedLabels ?? [])],
    labelKey,
  );
  const { author, authors, authorTeam, ...otherFilters } = menuFilters;
  return {
    ...otherFilters,
    ...(hasAuthorFilter(typed) ? {} : authorFilters({ author, authors, authorTeam })),
    ...typed,
    ...(labels.length === 0 ? {} : { labels }),
    ...(excludedLabels.length === 0 ? {} : { excludedLabels }),
  };
}

/** Cuts combined filters to what a list request carries; the client still applies the rest. */
export function boundPullRequestFilters(filters: PullRequestListFilters): PullRequestListFilters {
  return {
    ...filters,
    ...(filters.labels ? { labels: filters.labels.slice(0, MAX_QUALIFIER_VALUES) } : {}),
    ...(filters.excludedLabels
      ? { excludedLabels: filters.excludedLabels.slice(0, MAX_QUALIFIER_VALUES) }
      : {}),
  };
}

function authorFilters({
  author,
  authors,
  authorTeam,
}: PullRequestListFilters): PullRequestListFilters {
  return {
    ...(author === undefined ? {} : { author }),
    ...(authors === undefined ? {} : { authors }),
    ...(authorTeam === undefined ? {} : { authorTeam }),
  };
}

function hasAuthorFilter(filters: PullRequestListFilters): boolean {
  return (
    filters.author !== undefined ||
    filters.authors !== undefined ||
    filters.authorTeam !== undefined
  );
}

function menuAuthor(author: string): string {
  return authorKey(author) === "me" ? "me" : author;
}

export function pullRequestAuthorScopeKey({
  author,
  authors,
  authorTeam,
}: PullRequestListFilters): string {
  return JSON.stringify([
    (authors ?? (author === undefined ? [] : [author])).map(authorKey).sort(),
    authorTeam &&
      [authorTeam.host, authorTeam.organization, authorTeam.slug].map((part) => part.toLowerCase()),
  ]);
}

const MENU_QUALIFIERS = ["author", "draft", "review", "checks"] as const;
type MenuQualifier = (typeof MENU_QUALIFIERS)[number];

export function pullRequestMenuFilters(
  typed: PullRequestListFilters,
  menuFilters: PullRequestListFilters,
): PullRequestListFilters {
  const { author: _author, authors: _authors, authorTeam: _team, ...menu } = menuFilters;
  const { author, authors, authorTeam } = hasAuthorFilter(typed) ? typed : menuFilters;
  return {
    ...menu,
    ...authorFilters({
      author: author === undefined ? undefined : menuAuthor(author),
      authors: authors?.map(menuAuthor),
      authorTeam,
    }),
    draft: typed.draft ?? menuFilters.draft,
    review: typed.review ?? menuFilters.review,
    checks: typed.checks ?? menuFilters.checks,
  };
}

/**
 * Picking another menu value takes the matching typed qualifier out of the query: left in, it
 * would keep outranking whatever the menu stores. A reset clears both typed and stored filters.
 */
export function applyPullRequestFilterChange(
  query: string,
  menuFilters: PullRequestListFilters,
  next: PullRequestListFilters,
  reset = false,
) {
  const typed = parsePullRequestQuery(query).filters;
  const shown = pullRequestMenuFilters(typed, menuFilters);
  const authorChanged = pullRequestAuthorScopeKey(next) !== pullRequestAuthorScopeKey(shown);
  const changed = (key: MenuQualifier) =>
    reset || (key === "author" ? authorChanged : next[key] !== shown[key]);
  const hasTyped = (key: MenuQualifier, filters: PullRequestListFilters) =>
    key === "author" ? hasAuthorFilter(filters) : filters[key] !== undefined;
  const replaced = MENU_QUALIFIERS.filter((key) => hasTyped(key, typed) && changed(key));
  const removes = (token: string) => {
    const filters = parsePullRequestQuery(token).filters;
    return replaced.some((key) => hasTyped(key, filters));
  };
  const { author: _author, authors: _authors, authorTeam: _team, ...otherFilters } = next;
  const cuts = [...query.matchAll(QUERY_TOKEN)].filter((match) => removes(match[0]));
  return {
    // Cut by source span so text the tokenizer skips, like an unclosed quote, stays as typed.
    query:
      cuts.length === 0
        ? query
        : cuts
            .reduceRight(
              (rest, match) =>
                rest.slice(0, match.index) + rest.slice(match.index + match[0].length).trimStart(),
              query,
            )
            .trim(),
    filters: {
      ...otherFilters,
      ...authorFilters(changed("author") ? next : menuFilters),
      draft: changed("draft") ? next.draft : menuFilters.draft,
      review: changed("review") ? next.review : menuFilters.review,
      checks: changed("checks") ? next.checks : menuFilters.checks,
    },
  };
}
