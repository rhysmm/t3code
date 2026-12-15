import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
} from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it.each([
    { from: "2026-11-01T05:00:00.000Z", expected: "2026-11-01T05:30:00.000Z" },
    { from: "2026-11-01T05:31:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
    { from: "2026-11-01T06:00:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
  ])("schedules a repeated fall-back time once from $from", ({ from, expected }) => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "01:30", weekdays: [0] },
      DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe(expected);
  });

  it("keeps the previous weekday's fixed time when the clock moves it past midnight", () => {
    const from = DateTime.makeZonedUnsafe("2027-03-28T00:05:00-01:00", {
      timeZone: "America/Nuuk",
    });
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "23:30", weekdays: [6] },
      from,
    );
    expect(next && DateTime.formatIso(next)).toBe("2027-03-28T01:30:00.000Z");
  });

  const halifax = (iso: string) => DateTime.makeZonedUnsafe(iso, { timeZone: "America/Halifax" });
  const workday = {
    type: "windowed_interval",
    startTime: "9:00",
    endTime: "17:00",
    everyMinutes: 60,
    weekdays: [1, 2, 3, 4, 5],
  } as const;

  it.each([
    ["2026-03-06T08:59-04:00", "2026-03-06T09:00-04:00"],
    ["2026-03-06T09:07-04:00", "2026-03-06T10:00-04:00"],
    ["2026-03-06T16:00-04:00", "2026-03-09T09:00-03:00"],
  ])("anchors restricted intervals to the local window after %s", (from, expected) => {
    expect(nextScheduledRunAt(workday, halifax(from))).toEqual(halifax(expected));
  });

  it("skips nonexistent local times without moving other runs during spring forward", () => {
    const legacy = { type: "fixed_time", timeOfDay: "02:30" } as const;
    expect(nextScheduledRunAt(legacy, halifax("2026-03-08T03:05-03:00"))).toEqual(
      halifax("2026-03-08T03:30-03:00"),
    );
    const from = halifax("2026-03-08T01:59-04:00");
    const fixed = { type: "fixed_times", timesOfDay: ["02:30", "03:00"] } as const;
    expect(nextScheduledRunAt(fixed, from)).toEqual(halifax("2026-03-08T03:00-03:00"));
    const gap = { ...workday, startTime: "02:00", endTime: "03:00", weekdays: [0] };
    expect(nextScheduledRunAt(gap, from)).toEqual(halifax("2026-03-15T02:00-03:00"));
  });

  it("recognizes later slots after downtime without running past closing", () => {
    const due = halifax("2026-03-06T09:00-04:00");
    const now = halifax("2026-03-06T10:10-04:00");
    expect(isMissedFixedTimeRun(workday, due, now)).toBe(true);
    expect(currentFixedTimeSlot(workday, now)).toEqual(halifax("2026-03-06T10:00-04:00"));
    const frequent = { ...workday, everyMinutes: 5 };
    expect(currentFixedTimeSlot(frequent, halifax("2026-03-06T16:59-04:00"))).toEqual(
      halifax("2026-03-06T16:55-04:00"),
    );
    expect(currentFixedTimeSlot(frequent, halifax("2026-03-06T17:00-04:00"))).toBeNull();
  });

  it("picks the next time on the same day before advancing to the next selected day", () => {
    const schedule = { type: "fixed_times", timesOfDay: ["13:00", "7:00"], weekdays: [5] } as const;
    const afternoon = halifax("2026-03-06T13:00-04:00");
    expect(nextScheduledRunAt(schedule, halifax("2026-03-06T07:00-04:00"))).toEqual(afternoon);
    expect(nextScheduledRunAt(schedule, afternoon)).toEqual(halifax("2026-03-13T07:00-03:00"));
  });

  it("compares schedules structurally", () => {
    expect(isSameSchedule(workday, { ...workday, startTime: "09:00" })).toBe(true);
    expect(isSameSchedule(workday, { ...workday, everyMinutes: 30 })).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_times", timesOfDay: ["7:00", "13:00"] },
        { type: "fixed_times", timesOfDay: ["13:00", "07:00"] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 120_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });
});
