/** A scheduled trip, in minutes since midnight. */
export interface Trip {
	start: number;
	end: number;
}

const DAY = 1440;
const MIN_QUIET = 30; // Don't bother sleeping for gaps shorter than this
const WAKE_BEFORE = 3; // Resume polling this long before the first departure
const LATE_GRACE = 30; // A trip may still be on the road this long after its scheduled end

const mod = (n: number) => ((n % DAY) + DAY) % DAY;
const nowMins = (now: Date) => now.getHours() * 60 + now.getMinutes();
const format = (mins: number) =>
	`${Math.floor(mins / 60).toString().padStart(2, "0")}:${(mins % 60).toString().padStart(2, "0")}`;

function toMins(stamp: unknown): number | null {
	const m = /\s(\d{1,2}):(\d{2})/.exec(String(stamp ?? ""));
	return m ? mod(Number(m[1]) * 60 + Number(m[2])) : null;
}

/** Parses a getDailySchedule response. Throws if malformed, so a bad response is never mistaken for "no buses". */
export function parseTrips(raw: any): Trip[] {
	if (!Array.isArray(raw?.go) || !Array.isArray(raw?.come)) throw new Error("Malformed schedule response");
	const trips: Trip[] = [];
	const add = (startStamp: unknown, endStamp: unknown) => {
		const start = toMins(startStamp);
		if (start !== null) trips.push({ start, end: toMins(endStamp) ?? mod(start + 60) });
	};
	// Each row pairs an outbound (1) and a return (2) trip; "go" lists the former, "come" the latter
	for (const r of raw.go) add(r.sde_start1, r.sde_end1);
	for (const r of raw.come) add(r.sde_start2, r.sde_end2);
	return trips;
}

/** Minutes until the next occurrence of a time of day, wrapping past midnight (1..1440). */
const minsUntil = (start: number, now: Date) => mod(start - nowMins(now) - 1) + 1;

/** The next departures as HH:MM, soonest first. After the last bus these are the next morning's. */
export function nextDepartures(trips: Trip[], now: Date, count = 2): string[] {
	const starts = [...new Set(trips.map(t => t.start))];
	return starts.sort((a, b) => minsUntil(a, now) - minsUntil(b, now)).slice(0, count).map(format);
}

/** Sort key for an HH:MM departure; missing departures go last. */
export function departureOrder(time: string | undefined, now: Date): number {
	return time ? minsUntil(toMins(` ${time}`)!, now) : Infinity;
}

/** If no bus can turn up for a while, returns when to poll again and the departure being waited for. */
export function quietUntil(trips: Trip[], now: Date): { until: number; next: string } | null {
	if (trips.length === 0) return null;
	const cur = nowMins(now);
	// The last bus has left the terminal but may not have reached this stop yet
	if (trips.some(t => mod(cur - t.start) <= mod(t.end - t.start) + LATE_GRACE)) return null;

	const wait = Math.min(...trips.map(t => minsUntil(t.start, now)));
	if (wait <= MIN_QUIET) return null;

	let wakeAt = cur + wait - WAKE_BEFORE;
	// Tomorrow's timetable may differ (weekends, holidays), so re-check just after midnight
	if (wakeAt >= DAY) wakeAt = Math.min(wakeAt, DAY + 5);
	// Built from wall-clock time so DST changes don't shift the wake-up
	const until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, wakeAt).getTime();
	return { until, next: format(mod(cur + wait)) };
}
