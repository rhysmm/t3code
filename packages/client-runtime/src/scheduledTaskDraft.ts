import {
  isValidScheduleWindow,
  isWebhookDedupeTemplate,
  normalizeScheduleTimes,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  type ScheduledTaskWebhookSignature,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import {
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
} from "./scheduledTaskWebhook.ts";

export type ScheduleDraft = {
  readonly mode: "fixed_time" | "once" | "interval" | "webhook";
  readonly timesOfDay: ReadonlyArray<string>;
  readonly windowed: boolean;
  readonly startTime: string;
  readonly endTime: string;
  /** ISO time for a one-time run. Empty until the user picks the "Once" mode. */
  readonly runAt: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly signature: ScheduledTaskWebhookSignature | null;
  readonly maxDeliveryAgeMinutes: string;
  readonly replayKey: string;
  readonly coalesceKey: string;
  readonly coalesceWindowSeconds: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timesOfDay: ["09:00"],
  windowed: false,
  startTime: "09:00",
  endTime: "17:00",
  runAt: "",
  weekdays: [1, 2, 3, 4, 5],
  intervalMinutes: "15",
  signature: null,
  maxDeliveryAgeMinutes: "",
  replayKey: "",
  coalesceKey: "",
  coalesceWindowSeconds: "",
  filters: [],
  savedFilters: [],
};

export function scheduleDraftForTask(task: Pick<ScheduledTask, "schedule">): ScheduleDraft {
  switch (task.schedule.type) {
    case "windowed_interval":
    case "fixed_times":
    case "fixed_time": {
      const schedule = task.schedule;
      const weekdays = schedule.weekdays?.length
        ? [...new Set(schedule.weekdays)].sort((a, b) => a - b)
        : [0, 1, 2, 3, 4, 5, 6];
      if (schedule.type === "windowed_interval") {
        return {
          ...DEFAULT_SCHEDULE,
          mode: "interval",
          windowed: true,
          intervalMinutes: String(schedule.everyMinutes),
          startTime: schedule.startTime,
          endTime: schedule.endTime,
          weekdays,
        };
      }
      return {
        ...DEFAULT_SCHEDULE,
        timesOfDay:
          schedule.type === "fixed_time"
            ? [schedule.timeOfDay]
            : normalizeScheduleTimes(schedule.timesOfDay),
        weekdays,
      };
    }
    case "once":
      return { ...DEFAULT_SCHEDULE, mode: "once", runAt: task.schedule.runAt };
    case "interval":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "interval",
        intervalMinutes: String(Math.max(1, task.schedule.everyMs / 60_000)),
      };
    case "webhook":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "webhook",
        signature: task.schedule.signature,
        replayKey: task.schedule.dedupe?.replayKey ?? "",
        coalesceKey: task.schedule.dedupe?.coalesceKey ?? "",
        coalesceWindowSeconds:
          task.schedule.dedupe?.coalesceWindowSeconds === undefined
            ? ""
            : String(task.schedule.dedupe.coalesceWindowSeconds),
        maxDeliveryAgeMinutes:
          task.schedule.maxDeliveryAgeMinutes == null
            ? ""
            : String(task.schedule.maxDeliveryAgeMinutes),
        filters: webhookFilterDrafts(task.schedule.filters),
        savedFilters: webhookFilterDrafts(task.schedule.filters),
      };
  }
}

export function parseIntervalMinutes(value: string): number {
  return Number(value.trim().replace(",", "."));
}

export function scheduleFromDraft(draft: ScheduleDraft): ScheduledTaskUpsertSchedule | null {
  if (draft.mode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    const replayKey = draft.replayKey.trim();
    const coalesceKey = draft.coalesceKey.trim();
    if ([replayKey, coalesceKey].some((key) => key && !isWebhookDedupeTemplate(key))) return null;
    const coalesceWindowSeconds = draft.coalesceWindowSeconds?.trim()
      ? Number(draft.coalesceWindowSeconds)
      : undefined;
    if (
      coalesceWindowSeconds !== undefined &&
      (!Number.isInteger(coalesceWindowSeconds) ||
        coalesceWindowSeconds < 10 ||
        coalesceWindowSeconds > 3600)
    )
      return null;
    const parsedFilters = parseWebhookFilterDrafts(draft.filters);
    if (!("filters" in parsedFilters)) return null;
    // No secret is sent, so the server keeps the stored one.
    return {
      type: "webhook",
      signature:
        draft.signature === null
          ? null
          : {
              header: draft.signature.header,
              encoding: draft.signature.encoding,
              prefix: draft.signature.prefix,
            },
      maxDeliveryAgeMinutes,
      ...(replayKey || coalesceKey || coalesceWindowSeconds !== undefined
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : { dedupe: {} }),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
        ? { filters: parsedFilters.filters }
        : {}),
    };
  }
  if (draft.mode === "once") {
    const runAt = DateTime.make(draft.runAt);
    return Option.isNone(runAt) ? null : { type: "once", runAt: DateTime.formatIso(runAt.value) };
  }
  if (draft.mode === "interval" && !draft.windowed) {
    const minutes = parseIntervalMinutes(draft.intervalMinutes);
    const everyMs = Math.round(minutes * 60_000);
    return minutes >= 1 && Number.isSafeInteger(everyMs) ? { type: "interval", everyMs } : null;
  }
  const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
  if (
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  ) {
    return null;
  }
  const days = weekdays.length === 7 ? {} : { weekdays };
  if (draft.mode === "interval") {
    const { startTime, endTime } = draft;
    const everyMinutes = parseIntervalMinutes(draft.intervalMinutes);
    if (!isValidScheduleWindow(startTime, endTime, everyMinutes)) return null;
    return { type: "windowed_interval", everyMinutes, startTime, endTime, ...days };
  }
  const timesOfDay = normalizeScheduleTimes(draft.timesOfDay);
  const [timeOfDay] = timesOfDay;
  if (!timeOfDay || timesOfDay.length !== draft.timesOfDay.length) return null;
  return timesOfDay.length === 1
    ? { type: "fixed_time", timeOfDay, ...days }
    : { type: "fixed_times", timesOfDay, ...days };
}
