import assert from "node:assert/strict";
import test from "node:test";

import { getSyncDates, matchesSyncDates } from "../sync-date";

test("quick sync filters include today and use local calendar dates across year and leap boundaries", () => {
  const now = new Date(2027, 0, 3, 0, 5);
  assert.deepEqual(getSyncDates({ preset: "all" }, now), { since: "", until: "" });
  assert.deepEqual(getSyncDates({ preset: "today" }, now), { since: "2027-01-03", until: "2027-01-03" });
  assert.deepEqual(getSyncDates({ preset: "week" }, now), { since: "2026-12-28", until: "2027-01-03" });
  assert.deepEqual(getSyncDates({ preset: "month" }, new Date(2024, 2, 1)), {
    since: "2024-02-01", until: "2024-03-01",
  });
  assert.equal(now.getDate(), 3);
});

test("custom sync dates include both days and support open ends without silently reversing invalid dates", () => {
  const dates = getSyncDates({ preset: "custom", since: "2026-12-20", until: "2026-12-21" }, new Date(2026, 11, 24));
  assert.deepEqual(dates, { since: "2026-12-20", until: "2026-12-21" });
  assert.ok(matchesSyncDates("2026-12-20T00:00:00", dates));
  assert.ok(matchesSyncDates("2026-12-21T23:59:59", dates));
  assert.ok(!matchesSyncDates("2026-12-19T23:59:59", dates));
  assert.ok(!matchesSyncDates("2026-12-22T00:00:00", dates));
  assert.ok(matchesSyncDates("2026-12-22T00:00:00", { ...dates, until: "" }));
  assert.ok(matchesSyncDates("2026-12-19T00:00:00", { ...dates, since: "" }));
  assert.ok(!matchesSyncDates("2026-12-21T12:00:00", { since: dates.until, until: dates.since }));
});
