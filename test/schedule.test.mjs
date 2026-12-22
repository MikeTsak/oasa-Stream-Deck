import assert from "node:assert/strict";
import { departureOrder, nextDepartures, parseTrips, quietUntil } from "../src/schedule.ts";

const at = (h, m, day = 22) => new Date(2026, 11, day, h, m);
const t = (time, day = "01") => `1900-01-${day} ${time}:00`;
const trips = parseTrips({
	go: [
		{ sde_start1: t("05:20"), sde_end1: t("06:10"), sde_start2: t("06:10"), sde_end2: t("07:00") },
		{ sde_start1: t("12:00"), sde_end1: t("12:50") },
		{ sde_start1: t("12:20"), sde_end1: t("13:10") },
		{ sde_start1: t("23:20"), sde_end1: t("23:55") },
	],
	come: [{ sde_start1: null, sde_end1: null, sde_start2: t("05:00"), sde_end2: t("05:50") }],
});
const midnight = parseTrips({ go: [{ sde_start1: t("00:00", "02"), sde_end1: t("00:50", "02") }], come: [] });

// Night: next departures wrap to the morning
assert.deepEqual(nextDepartures(trips, at(23, 30)), ["05:00", "05:20"]);
assert.deepEqual(nextDepartures(trips, at(12, 10)), ["12:20", "23:20"]);
assert.deepEqual(nextDepartures(midnight, at(23, 50)), ["00:00"]);
assert.ok(departureOrder("23:20", at(23, 0)) < departureOrder("05:00", at(23, 0)));
assert.equal(departureOrder(undefined, at(23, 0)), Infinity);

// Quiet: wake 3 min before the 05:00
assert.deepEqual(quietUntil(trips, at(0, 30)), { until: at(4, 57).getTime(), next: "05:00" });
// Quiet across midnight: re-check at 00:05 against the new day's timetable
const early = trips.filter(x => x.start < 1000);
assert.deepEqual(quietUntil(early, at(23, 0)), { until: at(0, 5, 23).getTime(), next: "05:00" });
// Last bus still on the road, including past midnight
assert.equal(quietUntil(trips, at(23, 40)), null);
assert.equal(quietUntil(trips, at(0, 20)), null);
// Daytime, about to depart, imminent midnight bus, nothing known
assert.equal(quietUntil(trips, at(12, 10)), null);
assert.equal(quietUntil(trips, at(4, 57)), null);
assert.equal(quietUntil(midnight, at(23, 50)), null);
assert.equal(quietUntil([], at(3, 0)), null);
// Errors must not look like an empty timetable
assert.throws(() => parseTrips(null));
assert.throws(() => parseTrips({ go: [] }));

console.log("schedule: ok");
