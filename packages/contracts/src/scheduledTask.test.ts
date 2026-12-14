import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("requires distinct times and a non-empty same-day interval window", () => {
    for (const timesOfDay of [[], ["09:00"], ["9:00", "09:00"], ["09:00", "24:00"]]) {
      expect(() => decodeUpsertSchedule({ type: "fixed_times", timesOfDay })).toThrow();
    }
    const window = {
      type: "windowed_interval",
      startTime: "9:00",
      endTime: "17:00",
      everyMinutes: 60,
    };
    expect(decodeUpsertSchedule(window)).toEqual(window);
    for (const invalid of [
      { everyMinutes: 0 },
      { everyMinutes: 1.5 },
      { endTime: "09:00" },
      { endTime: "08:00" },
    ]) {
      expect(() => decodeUpsertSchedule({ ...window, ...invalid })).toThrow();
    }
  });

  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);
