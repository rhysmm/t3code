import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "@t3tools/client-runtime/pull-request-query";
import {
  EnvironmentId,
  MAX_PULL_REQUEST_AUTHOR_FILTERS,
  ProjectId,
  type PullRequestAuthorTeam,
  type PullRequestFilterOptionKind,
  type PullRequestFilterOptionsInput,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { Platform } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useGT } from "gt-react-native";
import { composerPullRequests } from "../../state/pull-requests";
import { useDebouncedValue } from "../../state/queries";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import {
  pullRequestAuthorKey,
  pullRequestFilterChoices,
  pullRequestLabelColors,
  pullRequestTeamKey,
  pullRequestTeamLabel,
  selectedPullRequestAuthors,
  togglePullRequestAuthor,
  toggledPullRequestLabels,
} from "./pullRequestList";
import { PullRequestLabelDot } from "./PullRequestLabelDot";
import { PullRequestSearchSheet } from "./PullRequestSearchSheet";
import { usePullRequestListControls } from "./usePullRequestListControls";

export type PullRequestFilterSearchParams = {
  readonly kind: Extract<PullRequestFilterOptionKind, "labels" | "authors" | "teams">;
  /** The list controls' own key: the environment the list is narrowed to, or every one. */
  readonly environmentId: string | null;
  /** The environments the list reads, which the host search covers as well. */
  readonly environmentIds: readonly string[];
  /** What the loaded rows already carry, offered before the host has answered. */
  readonly suggestions: readonly string[];
  /** Dot colors by lowercased label name, from the loaded rows. */
  readonly labelColors?: Readonly<Record<string, string>>;
};

const optionsFamily = Atom.family((key: string) => {
  const targets: readonly {
    readonly environmentId: EnvironmentId;
    readonly input: PullRequestFilterOptionsInput;
  }[] = JSON.parse(key);
  return Atom.make((get) => {
    const results = targets.map((target) => get(composerPullRequests.filterOptions(target)));
    return {
      values: results.flatMap((result) => Option.toArray(AsyncResult.value(result))),
      waiting: results.some((result) => result.waiting),
      failed: results.some(AsyncResult.isFailure),
    };
  });
});

export function PullRequestFilterSearchScreen({
  route,
}: StaticScreenProps<PullRequestFilterSearchParams>) {
  const navigation = useNavigation();
  const gt = useGT();
  const { kind, environmentId, environmentIds, suggestions, labelColors } = route.params;
  const listControls = usePullRequestListControls();
  const controls = listControls.controlsFor(environmentId);
  const workspace = useWorkspaceTabs();
  const tab = workspace?.state.tabs.pullRequests;
  const typedQuery = !tab || tab.searchMode === "resting" ? "" : tab.query;
  const typedFilters = parsePullRequestQuery(typedQuery).filters;
  const menuFilters = pullRequestMenuFilters(typedFilters, controls.filters);
  const [query, setQuery] = useState("");
  const typed = query.trim().slice(0, 100);
  const sent = useDebouncedValue(typed, 250);
  // Until the search catches up with the typing, the host's answers are for older text.
  const settled = sent === typed;
  const key = JSON.stringify(
    environmentIds.map((id) => ({
      environmentId: EnvironmentId.make(id),
      input: {
        kind,
        ...(controls.projectId ? { projectId: ProjectId.make(controls.projectId) } : {}),
        ...(sent ? { query: sent } : {}),
      },
    })),
  );
  const hosted = useAtomValue(optionsFamily(key));
  const selectedLabels = controls.filters.labels?.flat() ?? [];
  const selectedTeam = menuFilters.authorTeam;
  const selectedTeamKey = selectedTeam ? pullRequestTeamKey(selectedTeam) : undefined;
  const answers = settled ? hosted.values : [];
  const teams = new Map<string, PullRequestAuthorTeam>();
  for (const answer of answers)
    for (const team of answer.teams ?? []) teams.set(pullRequestTeamKey(team), team);
  if (selectedTeam && selectedTeamKey) teams.set(selectedTeamKey, selectedTeam);
  const selected =
    kind === "teams"
      ? selectedTeamKey
        ? [selectedTeamKey]
        : []
      : kind === "labels"
        ? selectedLabels
        : selectedPullRequestAuthors(menuFilters).map(pullRequestAuthorKey);
  const rows = pullRequestFilterChoices({
    selected,
    suggestions,
    hosted:
      kind === "teams"
        ? [...teams.keys()]
        : answers.flatMap((options) =>
            kind === "labels"
              ? options.labels.map((label) => label.name)
              : options.authors.map((candidate) => pullRequestAuthorKey(candidate.login)),
          ),
    query,
  });
  const hostedColors = pullRequestLabelColors(hosted.values.flatMap((options) => options.labels));
  // A label picked from an earlier search keeps its dot once the host answers a new query without it.
  const [seenColors, setSeenColors] = useState(hostedColors);
  if (Object.entries(hostedColors).some(([name, color]) => seenColors[name] !== color)) {
    setSeenColors((previous) => ({ ...previous, ...hostedColors }));
  }
  const colors = { ...seenColors, ...labelColors };
  const isSelected = (value: string) =>
    selected.some((held) => held.toLowerCase() === value.toLowerCase());
  const choose = (value: string) => {
    if (kind !== "labels") {
      const team = kind === "teams" ? teams.get(value) : undefined;
      if (kind === "teams" && team === undefined) return;
      const next = team
        ? { ...menuFilters, authorTeam: selectedTeamKey === value ? undefined : team }
        : togglePullRequestAuthor(menuFilters, value);
      const update = applyPullRequestFilterChange(typedQuery, controls.filters, next);
      listControls.setControls(environmentId, { ...controls, filters: update.filters });
      if (update.query !== typedQuery)
        workspace?.dispatch({ type: "query", tab: "pullRequests", query: update.query });
      if (kind === "teams") navigation.goBack();
      return;
    }
    const labels = toggledPullRequestLabels(selectedLabels, value);
    listControls.setControls(environmentId, {
      ...controls,
      filters: {
        ...controls.filters,
        labels: labels.length ? labels.map((label) => [label]) : undefined,
      },
    });
  };
  const copy =
    kind === "teams"
      ? {
          title: gt`Filter by GitHub team`,
          placeholder: gt`Search GitHub teams`,
          close: gt`Close team filter`,
          clear: gt`Clear team search`,
          emptyTitle: gt`No matching GitHub teams`,
          emptyDetail: gt`Search teams in the GitHub organizations this list covers.`,
        }
      : kind === "authors"
        ? {
            title: gt`Filter by author`,
            placeholder: gt`Search authors`,
            close: gt`Close author filter`,
            clear: gt`Clear author search`,
            emptyTitle: gt`No matching authors`,
            emptyDetail: gt`Search people by name or handle on the repositories' hosts.`,
          }
        : {
            title: gt`Filter by label`,
            placeholder: gt`Search labels`,
            close: gt`Close label filter`,
            clear: gt`Clear label search`,
            emptyTitle: gt`No matching labels`,
            emptyDetail: gt`Search the labels of the repositories this list covers.`,
          };
  const failure = (
    <EmptyState
      title={gt`Couldn't search the host`}
      detail={gt`The host didn't answer. Try again in a moment.`}
      variant="plain"
    />
  );
  return (
    <PullRequestSearchSheet
      title={copy.title}
      placeholder={copy.placeholder}
      closeAccessibilityLabel={copy.close}
      clearAccessibilityLabel={copy.clear}
      query={query}
      onQueryChange={setQuery}
    >
      {({ paddingBottom }) => (
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={rows}
          keyExtractor={(value) => value.toLowerCase()}
          extraData={{ selected, colors, teams, count: rows.length }}
          estimatedItemSize={56}
          recycleItems
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom }}
          renderItem={({ item, index }) => {
            const team = teams.get(item);
            const checked = isSelected(item);
            return (
              <SelectionRow
                title={
                  team
                    ? pullRequestTeamLabel(team)
                    : item === "me" && kind === "authors"
                      ? gt`Me`
                      : item
                }
                subtitle={team?.host}
                role={kind === "teams" ? "radio" : "checkbox"}
                selected={checked}
                disabled={
                  kind === "authors" &&
                  !checked &&
                  selected.length >= MAX_PULL_REQUEST_AUTHOR_FILTERS
                }
                isFirst={index === 0}
                isLast={index === rows.length - 1}
                leading={
                  kind === "labels" ? (
                    <PullRequestLabelDot
                      color={
                        Object.hasOwn(colors, item.toLowerCase())
                          ? (colors[item.toLowerCase()] ?? null)
                          : null
                      }
                    />
                  ) : undefined
                }
                onPress={() => choose(item)}
              />
            );
          }}
          ListFooterComponent={rows.length > 0 && hosted.failed && settled ? failure : undefined}
          ListEmptyComponent={
            hosted.waiting || !settled ? (
              <AppActivityIndicator className="my-8" />
            ) : hosted.failed ? (
              failure
            ) : (
              <EmptyState title={copy.emptyTitle} detail={copy.emptyDetail} variant="plain" />
            )
          }
        />
      )}
    </PullRequestSearchSheet>
  );
}
